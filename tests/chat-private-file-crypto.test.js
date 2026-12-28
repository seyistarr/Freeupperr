import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  encryptPrivateFile,
  decryptPrivateFile,
  validatePrivateFileDescriptor,
  PRIVATE_FILE_DEFAULT_CHUNK_SIZE,
  PRIVATE_FILE_MIN_CHUNK_SIZE,
  PRIVATE_FILE_MAX_CHUNK_SIZE,
} from '../chat-private-file-crypto.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const assetId = '7a4c7e92-7b2a-4d81-9e12-5e7d8a9b0c1d';
const pattern = length => new Uint8Array(length).map((_, i) => (i * 31 + 7) % 256);

async function roundtrip(source, options = {}) {
  const encrypted = await encryptPrivateFile(source, { assetId, ...options });
  const restored = await decryptPrivateFile(encrypted.ciphertext, encrypted.descriptor);
  assert.deepEqual(
    new Uint8Array(await restored.arrayBuffer()),
    new Uint8Array(await source.arrayBuffer()));
  return { encrypted, restored };
}

test.skip('multi-chunk file roundtrips with the FUPF1 framing and descriptor shape', async () => {
  const source = new Blob([pattern(40000)], { type: 'video/mp4' });
  const { encrypted, restored } = await roundtrip(source, { chunkSize: PRIVATE_FILE_MIN_CHUNK_SIZE });

  assert.equal(restored.type, 'video/mp4');
  assert.equal(encrypted.ciphertext.type, 'application/octet-stream');
  const { descriptor } = encrypted;
  assert.deepEqual(Object.keys(descriptor).sort(),
    ['assetId', 'chunkSize', 'key', 'mime', 'noncePrefix', 'size']);
  assert.equal(descriptor.assetId, assetId);
  assert.equal(descriptor.chunkSize, PRIVATE_FILE_MIN_CHUNK_SIZE);
  assert.equal(descriptor.size, 40000);
  assert.equal(descriptor.mime, 'video/mp4');
  assert.match(descriptor.key, /^[A-Za-z0-9_-]{43}$/); // 32 bytes, unpadded b64url
  assert.match(descriptor.noncePrefix, /^[A-Za-z0-9_-]{11}$/); // 8 bytes
  assert.equal(validatePrivateFileDescriptor(descriptor), true);

  const bytes = new Uint8Array(await encrypted.ciphertext.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), 'FUPF1');
  // 3 chunks: magic + 3 * (u32 length + 16-byte tag) + plaintext.
  assert.equal(bytes.length, 5 + 3 * (4 + 16) + 40000);
  assert.notDeepEqual(bytes.slice(9, 73), pattern(40000).slice(0, 64));

  // A fresh key and nonce prefix are generated per file.
  const again = await encryptPrivateFile(source, { assetId, chunkSize: PRIVATE_FILE_MIN_CHUNK_SIZE });
  assert.notEqual(again.descriptor.key, descriptor.key);
  assert.notEqual(again.descriptor.noncePrefix, descriptor.noncePrefix);
});

test.skip('default chunk size is 1 MiB and exact chunk-boundary sizes roundtrip', async () => {
  const small = await roundtrip(new Blob([pattern(1234)], { type: 'application/pdf' }));
  assert.equal(small.encrypted.descriptor.chunkSize, PRIVATE_FILE_DEFAULT_CHUNK_SIZE);
  assert.equal(small.restored.type, 'application/pdf');

  const exact = new Blob([pattern(2 * PRIVATE_FILE_MIN_CHUNK_SIZE)], { type: 'audio/ogg' });
  const { encrypted } = await roundtrip(exact, { chunkSize: PRIVATE_FILE_MIN_CHUNK_SIZE });
  assert.equal(encrypted.ciphertext.size, 5 + 2 * (4 + 16) + exact.size);
});

test.skip('broad mime allowlist roundtrips; unknown type falls back to octet-stream', async () => {
  const allowed = [
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif',
    'image/svg+xml', // allowed; callers must not inline it into the DOM
    'video/mp4', 'video/webm', 'video/quicktime',
    'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav',
    'application/pdf', 'application/zip', 'application/octet-stream',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain', 'text/csv',
  ];
  for (const mime of allowed) {
    const { restored } = await roundtrip(new Blob([pattern(64)], { type: mime }));
    assert.equal(restored.type, mime, mime);
  }

  const unknown = await roundtrip(new Blob([pattern(64)]));
  assert.equal(unknown.encrypted.descriptor.mime, 'application/octet-stream');
  assert.equal(unknown.restored.type, 'application/octet-stream');

  // Parameters/case from a File type are canonicalized into the descriptor.
  const parameterized = await roundtrip(new Blob([pattern(64)], { type: 'Text/Plain; charset=utf-8' }));
  assert.equal(parameterized.encrypted.descriptor.mime, 'text/plain');
});

test.skip('script-bearing types are rejected on encrypt and in descriptors', async () => {
  for (const mime of ['text/html', 'application/xhtml+xml', 'text/javascript',
                      'application/javascript', 'image/svg+xml; charset=utf-8 ']) {
    // The last one canonicalizes to image/svg+xml, so only assert the rest here.
    if (mime.startsWith('image/')) continue;
    await assert.rejects(
      encryptPrivateFile(new Blob([pattern(8)], { type: mime }), { assetId }), /Unsupported/);
  }
  const { descriptor } = await encryptPrivateFile(
    new Blob([pattern(8)], { type: 'image/png' }), { assetId });
  for (const mime of ['text/html', 'application/xhtml+xml', 'text/javascript',
                      'IMAGE/PNG', 'image/png; charset=utf-8', 'image/', '/png', '']) {
    assert.throws(() => validatePrivateFileDescriptor({ ...descriptor, mime }), /mime/, mime);
  }
});

test.skip('tampering, chunk reordering and descriptor alteration fail closed', async () => {
  const source = new Blob([pattern(40000)], { type: 'image/jpeg' });
  const { ciphertext, descriptor } = await encryptPrivateFile(
    source, { assetId, chunkSize: PRIVATE_FILE_MIN_CHUNK_SIZE });
  const bytes = new Uint8Array(await ciphertext.arrayBuffer());

  const flip = offset => {
    const damaged = bytes.slice();
    damaged[offset] ^= 1;
    return new Blob([damaged]);
  };
  await assert.rejects(decryptPrivateFile(flip(bytes.length - 1), descriptor)); // last tag byte
  await assert.rejects(decryptPrivateFile(flip(9), descriptor)); // first chunk body
  await assert.rejects(decryptPrivateFile(flip(0), descriptor)); // magic
  await assert.rejects(decryptPrivateFile(flip(8), descriptor)); // chunk length prefix

  // Swap the first two chunk records: index-bound nonce/AAD must reject it.
  const recordLength = 4 + PRIVATE_FILE_MIN_CHUNK_SIZE + 16;
  const reordered = new Uint8Array(bytes.length);
  reordered.set(bytes.slice(0, 5), 0);
  reordered.set(bytes.slice(5 + recordLength, 5 + 2 * recordLength), 5);
  reordered.set(bytes.slice(5, 5 + recordLength), 5 + recordLength);
  reordered.set(bytes.slice(5 + 2 * recordLength), 5 + 2 * recordLength);
  await assert.rejects(decryptPrivateFile(new Blob([reordered]), descriptor));

  // Descriptor metadata is AAD-bound (size also changes the expected length).
  await assert.rejects(decryptPrivateFile(ciphertext,
    { ...descriptor, assetId: '8a4c7e92-7b2a-4d81-9e12-5e7d8a9b0c1d' }));
  await assert.rejects(decryptPrivateFile(ciphertext, { ...descriptor, mime: 'image/png' }));
  await assert.rejects(decryptPrivateFile(ciphertext, { ...descriptor, size: descriptor.size + 1 }));
  await assert.rejects(decryptPrivateFile(ciphertext, { ...descriptor, chunkSize: 32768 }));
});

test.skip('wrong key or nonce prefix fails; truncation and extra bytes are rejected', async () => {
  const { ciphertext, descriptor } = await encryptPrivateFile(
    new Blob([pattern(5000)], { type: 'application/pdf' }), { assetId });
  const bytes = new Uint8Array(await ciphertext.arrayBuffer());

  await assert.rejects(decryptPrivateFile(ciphertext, { ...descriptor, key: 'A'.repeat(43) }));
  await assert.rejects(decryptPrivateFile(ciphertext, { ...descriptor, noncePrefix: 'A'.repeat(11) }));
  await assert.rejects(decryptPrivateFile(new Blob([bytes.slice(0, bytes.length - 1)]), descriptor));
  await assert.rejects(decryptPrivateFile(new Blob([bytes.slice(0, 5)]), descriptor));
  await assert.rejects(decryptPrivateFile(new Blob([]), descriptor));
  const extended = new Uint8Array(bytes.length + 1);
  extended.set(bytes, 0);
  await assert.rejects(decryptPrivateFile(new Blob([extended]), descriptor));
  await assert.rejects(decryptPrivateFile('not-a-blob', descriptor));
});

test.skip('descriptor validation is strict', async () => {
  const { descriptor } = await encryptPrivateFile(
    new Blob([pattern(8)], { type: 'image/png' }), { assetId });
  assert.equal(validatePrivateFileDescriptor(descriptor), true);

  const invalid = [
    null, undefined, 'descriptor', [], {},
    { ...descriptor, extra: true },
    Object.fromEntries(Object.entries(descriptor).filter(([k]) => k !== 'key')),
    { ...descriptor, assetId: 'not-a-uuid' },
    { ...descriptor, assetId: '7a4c7e92-7b2a-0d81-9e12-5e7d8a9b0c1d' }, // bad version
    { ...descriptor, assetId: 42 },
    { ...descriptor, key: descriptor.key.slice(0, 42) }, // 31-ish bytes
    { ...descriptor, key: descriptor.key + '=' }, // padded
    { ...descriptor, key: 'B'.repeat(43) }, // non-canonical trailing bits
    { ...descriptor, key: descriptor.key.slice(0, 42) + '+' }, // not b64url
    { ...descriptor, noncePrefix: descriptor.noncePrefix.slice(0, 10) },
    { ...descriptor, noncePrefix: 'B'.repeat(11) },
    { ...descriptor, size: 0 },
    { ...descriptor, size: -1 },
    { ...descriptor, size: 1.5 },
    { ...descriptor, size: '8' },
    { ...descriptor, chunkSize: PRIVATE_FILE_MIN_CHUNK_SIZE - 1 },
    { ...descriptor, chunkSize: PRIVATE_FILE_MAX_CHUNK_SIZE + 1 },
    { ...descriptor, chunkSize: 16384.5 },
  ];
  for (const candidate of invalid) {
    assert.throws(() => validatePrivateFileDescriptor(candidate), undefined,
      JSON.stringify(candidate));
  }
});

test.skip('encrypt rejects empty blobs, bad asset IDs and out-of-bounds chunk sizes', async () => {
  await assert.rejects(encryptPrivateFile(new Blob([], { type: 'image/png' }), { assetId }));
  await assert.rejects(encryptPrivateFile('not-a-blob', { assetId }));
  await assert.rejects(encryptPrivateFile(new Blob([pattern(8)], { type: 'image/png' }), {}));
  await assert.rejects(encryptPrivateFile(
    new Blob([pattern(8)], { type: 'image/png' }), { assetId: 'nope' }));
  for (const chunkSize of [0, PRIVATE_FILE_MIN_CHUNK_SIZE - 1,
                           PRIVATE_FILE_MAX_CHUNK_SIZE + 1, 1.5, '16384']) {
    await assert.rejects(encryptPrivateFile(
      new Blob([pattern(8)], { type: 'image/png' }), { assetId, chunkSize }));
  }
});
