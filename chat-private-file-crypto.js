/*
 * FreeUpper private-file encryption (default-E2EE Phase 3: media/documents).
 *
 * Chunked AES-256-GCM with a fresh random content key per file. The wire
 * format is deliberately minimal because all metadata travels in the
 * descriptor, which must only ever be sent inside the E2EE message envelope
 * (it contains the content key: never upload it in plaintext, log it, or
 * store it next to the ciphertext on the server):
 *
 *   ciphertext = "FUPF1" || chunk*
 *   chunk      = u32be(ciphertextLength) || AES-256-GCM(plaintextChunk)
 *
 * Plaintext chunks are `descriptor.chunkSize` bytes except the last. The
 * nonce for chunk i is noncePrefix (8 random bytes) || u32be(i); the key is
 * unique per file, so (key, nonce) pairs never repeat. Every chunk's AAD
 * binds the assetId, chunk index, chunk count, total size, chunkSize and
 * mime, so descriptor metadata cannot be altered, and chunks cannot be
 * reordered, dropped, duplicated or spliced from another file, without
 * decryption failing.
 *
 * This module only encrypts/decrypts bytes. It does not authenticate the
 * sender, authorize upload/download, or decide how decrypted bytes are
 * rendered. Note image/svg+xml is an allowed type: callers must render it
 * only through an <img>/blob-URL context (or sanitize it), never inline it
 * into the DOM, because SVG can carry script.
 */

export const PRIVATE_FILE_DEFAULT_CHUNK_SIZE = 1024 * 1024; // 1 MiB
export const PRIVATE_FILE_MIN_CHUNK_SIZE = 16 * 1024; // 16 KiB (also the test floor)
export const PRIVATE_FILE_MAX_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB

const MAGIC = new TextEncoder().encode('FUPF1');
const KEY_BYTES = 32; // AES-256
const NONCE_PREFIX_BYTES = 8; // + u32be chunk index = 12-byte GCM nonce
const TAG_BYTES = 16; // 128-bit GCM tag, appended to each chunk by WebCrypto
const MAX_CHUNK_COUNT = 0xffffffff; // chunk index must fit the u32 nonce suffix
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Broad media families. The subtype is restricted to RFC 6838 token
// characters so a mime can never smuggle separators into the AAD string.
const MEDIA_MIME_RE = /^(?:image|video|audio)\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
// Documents, text and archives allowed in addition to image/video/audio.
// Anything executable or script-bearing (text/html, XHTML, JavaScript, ...)
// is intentionally absent and therefore rejected.
const DOCUMENT_MIMES = new Set([
  'application/pdf',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/gzip',
  'application/x-tar',
  'application/epub+zip',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf',
  'application/json',
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/calendar',
  'text/vcard',
]);
const DESCRIPTOR_KEYS = ['assetId', 'key', 'noncePrefix', 'chunkSize', 'size', 'mime'];

function webCrypto() {
  const c = globalThis.crypto;
  if (!c?.subtle || !c.getRandomValues) throw new Error('WebCrypto is required');
  return c;
}

function bytesToB64Url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

// Strict canonical unpadded base64url of exactly `expectedBytes` bytes.
// Re-encoding must reproduce the input, which also rejects non-zero trailing
// bits in the final character.
function b64UrlToBytes(value, expectedBytes, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error(`Invalid private file descriptor: ${label}`);
  }
  let bytes;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
    bytes = Uint8Array.from(atob(padded), ch => ch.charCodeAt(0));
  } catch {
    throw new Error(`Invalid private file descriptor: ${label}`);
  }
  if (bytes.length !== expectedBytes || bytesToB64Url(bytes) !== value) {
    throw new Error(`Invalid private file descriptor: ${label}`);
  }
  return bytes;
}

function isAllowedMime(mime) {
  return typeof mime === 'string' && (MEDIA_MIME_RE.test(mime) || DOCUMENT_MIMES.has(mime));
}

// Encrypt-side normalization: Blob/File types may carry parameters or mixed
// case. The descriptor always stores the canonical bare lowercase type, and
// descriptor validation (below) requires that exact form. An unknown type
// falls back to application/octet-stream rather than failing the send.
function normalizeMimeForEncrypt(type) {
  const mime = String(type || '').split(';', 1)[0].trim().toLowerCase();
  return mime || 'application/octet-stream';
}

function assertChunkSize(chunkSize) {
  if (!Number.isInteger(chunkSize) ||
      chunkSize < PRIVATE_FILE_MIN_CHUNK_SIZE ||
      chunkSize > PRIVATE_FILE_MAX_CHUNK_SIZE) {
    throw new Error('Invalid private file chunk size');
  }
}

function chunkCountFor(size, chunkSize) {
  const count = Math.ceil(size / chunkSize);
  if (count > MAX_CHUNK_COUNT) throw new Error('Private file is too large');
  return count;
}

function aadFor({ assetId, mime, size, chunkSize }, index, count) {
  // assetId/mime cannot contain '|' (uuid / mime validation), numbers are
  // decimal, so this encoding is unambiguous.
  return new TextEncoder().encode(
    ['freeupper-private-file-v1', assetId, index, count, size, chunkSize, mime].join('|'));
}

function nonceFor(prefix, index) {
  const nonce = new Uint8Array(12);
  nonce.set(prefix, 0);
  new DataView(nonce.buffer).setUint32(8, index, false);
  return nonce;
}

function u32be(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

/**
 * Validate a private-file descriptor received inside an E2EE envelope.
 * Throws on any deviation; returns true when valid. The descriptor must have
 * exactly the fields encryptPrivateFile produced — no missing or extra keys,
 * canonical unpadded base64url key (32 bytes) and noncePrefix (8 bytes),
 * a uuid assetId, size > 0, chunkSize within bounds, and an allowlisted
 * lowercase mime with no parameters.
 */
export function validatePrivateFileDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error('Invalid private file descriptor');
  }
  const keys = Object.keys(descriptor);
  if (keys.length !== DESCRIPTOR_KEYS.length ||
      !DESCRIPTOR_KEYS.every(key => Object.hasOwn(descriptor, key))) {
    throw new Error('Invalid private file descriptor: fields');
  }
  const { assetId, key, noncePrefix, chunkSize, size, mime } = descriptor;
  if (typeof assetId !== 'string' || !UUID_RE.test(assetId)) {
    throw new Error('Invalid private file descriptor: assetId');
  }
  b64UrlToBytes(key, KEY_BYTES, 'key');
  b64UrlToBytes(noncePrefix, NONCE_PREFIX_BYTES, 'noncePrefix');
  assertChunkSize(chunkSize);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Invalid private file descriptor: size');
  }
  chunkCountFor(size, chunkSize);
  if (!isAllowedMime(mime)) {
    throw new Error('Invalid private file descriptor: mime');
  }
  return true;
}

/**
 * Encrypt a Blob/File for one private-chat asset.
 * Returns { ciphertext, descriptor }; upload only the ciphertext, and send
 * the descriptor exclusively inside the E2EE message envelope.
 */
export async function encryptPrivateFile(blob, { assetId, chunkSize = PRIVATE_FILE_DEFAULT_CHUNK_SIZE } = {}) {
  if (!(blob instanceof Blob) || blob.size <= 0) {
    throw new Error('A non-empty Blob is required');
  }
  if (typeof assetId !== 'string' || !UUID_RE.test(assetId)) {
    throw new Error('A valid immutable asset ID is required');
  }
  assertChunkSize(chunkSize);
  const mime = normalizeMimeForEncrypt(blob.type);
  if (!isAllowedMime(mime)) throw new Error('Unsupported private file type');
  const size = blob.size;
  const count = chunkCountFor(size, chunkSize);

  const subtle = webCrypto().subtle;
  const rawKey = webCrypto().getRandomValues(new Uint8Array(KEY_BYTES));
  const noncePrefix = webCrypto().getRandomValues(new Uint8Array(NONCE_PREFIX_BYTES));
  const descriptor = {
    assetId,
    key: bytesToB64Url(rawKey),
    noncePrefix: bytesToB64Url(noncePrefix),
    chunkSize,
    size,
    mime,
  };
  try {
    const contentKey = await subtle.importKey(
      'raw', rawKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const pieces = [MAGIC];
    for (let index = 0; index < count; index++) {
      const start = index * chunkSize;
      const plain = await blob.slice(start, Math.min(start + chunkSize, size)).arrayBuffer();
      const encrypted = await subtle.encrypt({
        name: 'AES-GCM',
        iv: nonceFor(noncePrefix, index),
        additionalData: aadFor(descriptor, index, count),
        tagLength: 128,
      }, contentKey, plain);
      pieces.push(u32be(encrypted.byteLength), new Uint8Array(encrypted));
    }
    return { ciphertext: new Blob(pieces, { type: 'application/octet-stream' }), descriptor };
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Decrypt ciphertext produced by encryptPrivateFile. Fails closed on any
 * descriptor deviation, wrong key, tampered/reordered chunk, truncation or
 * trailing bytes; returns a Blob typed with the descriptor mime.
 */
export async function decryptPrivateFile(ciphertext, descriptor) {
  validatePrivateFileDescriptor(descriptor);
  if (!(ciphertext instanceof Blob)) throw new Error('Invalid encrypted private file');
  const { chunkSize, size, mime } = descriptor;
  const count = chunkCountFor(size, chunkSize);
  // Exact-length check up front rejects truncation and extra bytes before
  // any decryption is attempted.
  const expectedLength = MAGIC.length + count * (4 + TAG_BYTES) + size;
  if (!Number.isSafeInteger(expectedLength) || ciphertext.size !== expectedLength) {
    throw new Error('Encrypted private file length mismatch');
  }
  const magic = new Uint8Array(await ciphertext.slice(0, MAGIC.length).arrayBuffer());
  if (!MAGIC.every((byte, i) => magic[i] === byte)) {
    throw new Error('Unknown encrypted private file format');
  }

  const rawKey = b64UrlToBytes(descriptor.key, KEY_BYTES, 'key');
  const noncePrefix = b64UrlToBytes(descriptor.noncePrefix, NONCE_PREFIX_BYTES, 'noncePrefix');
  try {
    const subtle = webCrypto().subtle;
    const contentKey = await subtle.importKey(
      'raw', rawKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const chunks = [];
    let offset = MAGIC.length;
    for (let index = 0; index < count; index++) {
      const expectedPlain = Math.min(chunkSize, size - index * chunkSize);
      const record = new Uint8Array(
        await ciphertext.slice(offset, offset + 4 + expectedPlain + TAG_BYTES).arrayBuffer());
      const declaredLength = new DataView(record.buffer, record.byteOffset, 4).getUint32(0, false);
      if (declaredLength !== expectedPlain + TAG_BYTES) {
        throw new Error('Invalid encrypted private file chunk length');
      }
      let plain;
      try {
        plain = await subtle.decrypt({
          name: 'AES-GCM',
          iv: nonceFor(noncePrefix, index),
          additionalData: aadFor(descriptor, index, count),
          tagLength: 128,
        }, contentKey, record.subarray(4));
      } catch {
        throw new Error('Private file decryption failed');
      }
      if (plain.byteLength !== expectedPlain) {
        throw new Error('Private file decryption failed');
      }
      chunks.push(plain);
      offset += record.length;
    }
    if (offset !== ciphertext.size) throw new Error('Encrypted private file length mismatch');
    return new Blob(chunks, { type: mime });
  } finally {
    rawKey.fill(0);
  }
}
