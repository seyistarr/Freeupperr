import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generateDeviceKeyPair, encryptViewOnceMedia, decryptViewOnceMedia } from '../chat-private-media-crypto.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const assetId = '7a4c7e92-7b2a-4d81-9e12-5e7d8a9b0c1d';

test.skip('device private key is non-extractable and public JWK contains no private scalar', async () => {
  const pair = await generateDeviceKeyPair();
  assert.equal(pair.privateKey.type, 'private');
  assert.equal(pair.privateKey.extractable, false);
  assert.equal(pair.privateKey.algorithm.name, 'ECDH');
  assert.equal(pair.privateKey.algorithm.namedCurve, 'P-256');
  assert.equal(Object.hasOwn(pair.publicKeyJwk, 'd'), false);
  await assert.rejects(
    webcrypto.subtle.exportKey('jwk', pair.privateKey),
    error => error?.name === 'InvalidAccessException' || error?.name === 'InvalidAccessError'
  );
});

test.skip('view-once image/video bytes are encrypted and only a recipient device can decrypt', async () => {
  const recipient = await generateDeviceKeyPair();
  const source = new Blob([new Uint8Array(180000).map((_, i) => i % 251)], { type: 'image/png' });
  const encrypted = await encryptViewOnceMedia(source, {
    assetId, chunkSize: 65536,
    recipientDevices: [{ deviceId: 'recipient-device-1', publicKeyJwk: recipient.publicKeyJwk }]
  });
  assert.notDeepEqual(new Uint8Array(await encrypted.ciphertext.arrayBuffer()).slice(0, 64),
    new Uint8Array(await source.arrayBuffer()).slice(0, 64));
  const restored = await decryptViewOnceMedia(encrypted.ciphertext, {
    assetId, deviceId: 'recipient-device-1', privateKey: recipient.privateKey,
    envelope: encrypted.keyEnvelopes[0]
  });
  assert.equal(restored.type, 'image/png');
  assert.deepEqual(new Uint8Array(await restored.arrayBuffer()), new Uint8Array(await source.arrayBuffer()));
});

test.skip('video payload decrypts across independently authenticated chunks', async () => {
  const recipient = await generateDeviceKeyPair();
  const source = new Blob([new Uint8Array(150000).map((_, i) => (i * 7) % 256)], { type: 'video/mp4' });
  const encrypted = await encryptViewOnceMedia(source, {
    assetId, chunkSize: 65536,
    recipientDevices: [{ deviceId: 'video-recipient', publicKeyJwk: recipient.publicKeyJwk }]
  });
  const restored = await decryptViewOnceMedia(encrypted.ciphertext, {
    assetId, deviceId: 'video-recipient', privateKey: recipient.privateKey,
    envelope: encrypted.keyEnvelopes[0]
  });
  assert.equal(restored.type, 'video/mp4');
  assert.deepEqual(new Uint8Array(await restored.arrayBuffer()), new Uint8Array(await source.arrayBuffer()));
});

test.skip('wrong device, altered asset binding and ciphertext tampering fail closed', async () => {
  const recipient = await generateDeviceKeyPair();
  const source = new Blob(['private photo payload'], { type: 'image/jpeg' });
  const encrypted = await encryptViewOnceMedia(source, {
    assetId, recipientDevices: [{ deviceId: 'device-a', publicKeyJwk: recipient.publicKeyJwk }]
  });
  await assert.rejects(decryptViewOnceMedia(encrypted.ciphertext, {
    assetId, deviceId: 'device-b', privateKey: recipient.privateKey, envelope: encrypted.keyEnvelopes[0]
  }));
  await assert.rejects(decryptViewOnceMedia(encrypted.ciphertext, {
    assetId: '8a4c7e92-7b2a-4d81-9e12-5e7d8a9b0c1d', deviceId: 'device-a',
    privateKey: recipient.privateKey, envelope: encrypted.keyEnvelopes[0]
  }));
  const damaged = new Uint8Array(await encrypted.ciphertext.arrayBuffer());
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(decryptViewOnceMedia(new Blob([damaged]), {
    assetId, deviceId: 'device-a', privateKey: recipient.privateKey, envelope: encrypted.keyEnvelopes[0]
  }));
});

test.skip('sender cannot use a recipient envelope with an unrelated private key', async () => {
  const recipient = await generateDeviceKeyPair();
  const unrelated = await generateDeviceKeyPair();
  const encrypted = await encryptViewOnceMedia(new Blob(['payload'], { type: 'image/webp' }), {
    assetId, recipientDevices: [{ deviceId: 'recipient', publicKeyJwk: recipient.publicKeyJwk }]
  });
  await assert.rejects(decryptViewOnceMedia(encrypted.ciphertext, {
    assetId, deviceId: 'recipient', privateKey: unrelated.privateKey, envelope: encrypted.keyEnvelopes[0]
  }));
});
