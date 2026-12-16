/*
 * FreeUpper encrypted view-once media primitives.
 *
 * This module only encrypts/decrypts bytes. It does NOT authenticate device
 * public keys, persist private keys, authorize uploads/opens, or enforce expiry.
 * Do not enable the feature until those systems and their tests are complete.
 */
const VERSION = 1;
const MAGIC = new Uint8Array([0x46, 0x55, 0x56, 0x4f, 0x31]); // "FUVO1"
const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const MAX_CHUNK_SIZE = 4 * 1024 * 1024;
const TAG_BYTES = 16;

function webCrypto() {
  const c = globalThis.crypto;
  if (!c?.subtle || !c.getRandomValues) throw new Error('WebCrypto is required');
  return c;
}
function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64ToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}
function randomBytes(length) {
  return webCrypto().getRandomValues(new Uint8Array(length));
}
function concatBytes(...parts) {
  const size = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}
function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}
function readU32(view, offset) { return view.getUint32(offset, false); }
function aadFor(assetId, index, count, size, mime) {
  return new TextEncoder().encode(['freeupper-view-once-v1', assetId, index, count, size, mime].join('|'));
}
function nonceFor(prefix, index) {
  const nonce = new Uint8Array(12);
  nonce.set(prefix, 0);
  new DataView(nonce.buffer).setUint32(8, index, false);
  return nonce;
}
function assertAssetId(assetId) {
  if (typeof assetId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(assetId)) {
    throw new Error('A valid immutable asset ID is required');
  }
}
function assertMime(mime) {
  if (!/^(image\/(jpeg|png|webp|avif|gif)|video\/(mp4|webm|quicktime))$/i.test(mime || '')) {
    throw new Error('Unsupported private media type');
  }
}

/**
 * Generate a P-256 device identity. Persist the returned non-extractable
 * CryptoKey in IndexedDB; publish publicKeyJwk only through an authenticated,
 * signed device-key registry. The registry/trust layer is intentionally
 * outside this primitive.
 */
export async function generateDeviceKeyPair() {
  const subtle = webCrypto().subtle;
  // For ECDH key pairs WebCrypto keeps the public key exportable while
  // applying extractable=false to the private key. Never export private JWK
  // material into JavaScript memory.
  const generated = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await subtle.exportKey('jwk', generated.publicKey);
  if (Object.prototype.hasOwnProperty.call(publicKeyJwk, 'd')) {
    throw new Error('WebCrypto returned private material in the public device key');
  }
  if (generated.privateKey.extractable !== false) {
    throw new Error('Device private key must be non-extractable');
  }
  return { publicKeyJwk, privateKey: generated.privateKey };
}

async function makeKeyEnvelope(rawContentKey, assetId, device) {
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId ||
      !device.publicKeyJwk || device.publicKeyJwk.kty !== 'EC' ||
      device.publicKeyJwk.crv !== 'P-256') throw new Error('Invalid recipient device key');
  const subtle = webCrypto().subtle;
  const recipientPublic = await subtle.importKey('jwk', device.publicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipientPublic }, ephemeral.privateKey, 256);
  const salt = randomBytes(16);
  const wrappingKey = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const wrapKey = await subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: new TextEncoder().encode('freeupper-view-once-key-wrap-v1|' + assetId + '|' + device.deviceId)
  }, wrappingKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const nonce = randomBytes(12);
  const aad = new TextEncoder().encode('freeupper-view-once-envelope-v1|' + assetId + '|' + device.deviceId);
  const wrappedKey = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, wrapKey, rawContentKey);
  const ephemeralPublicKey = await subtle.exportKey('jwk', ephemeral.publicKey);
  return { deviceId: device.deviceId, ephemeralPublicKey, salt: bytesToB64(salt),
    nonce: bytesToB64(nonce), wrappedKey: bytesToB64(new Uint8Array(wrappedKey)) };
}

/**
 * Encrypt a Blob in independently authenticated AES-256-GCM chunks.
 * Each recipient device gets its own ECDH/HKDF-wrapped content key envelope.
 */
export async function encryptViewOnceMedia(blob, { assetId, recipientDevices, chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
  assertAssetId(assetId);
  if (!(blob instanceof Blob) || !blob.size) throw new Error('A non-empty media Blob is required');
  assertMime(blob.type);
  if (!Number.isInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > MAX_CHUNK_SIZE) throw new Error('Invalid chunk size');
  if (!Array.isArray(recipientDevices) || !recipientDevices.length) throw new Error('At least one recipient device is required');
  const count = Math.ceil(blob.size / chunkSize);
  if (count > 0xffffffff) throw new Error('Media is too large');
  const subtle = webCrypto().subtle;
  const contentKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const rawContentKey = new Uint8Array(await subtle.exportKey('raw', contentKey));
  const noncePrefix = randomBytes(8);
  const header = { version: VERSION, algorithm: 'AES-256-GCM-CHUNKED', assetId,
    mime: blob.type, size: blob.size, chunkSize, chunkCount: count, noncePrefix: bytesToB64(noncePrefix) };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  if (headerBytes.length > 4096) throw new Error('Media header too large');
  const pieces = [MAGIC, u32(headerBytes.length), headerBytes];
  for (let index = 0; index < count; index++) {
    const start = index * chunkSize;
    const plain = await blob.slice(start, Math.min(start + chunkSize, blob.size)).arrayBuffer();
    const encrypted = await subtle.encrypt({
      name: 'AES-GCM', iv: nonceFor(noncePrefix, index),
      additionalData: aadFor(assetId, index, count, blob.size, blob.type), tagLength: 128
    }, contentKey, plain);
    pieces.push(u32(encrypted.byteLength), new Uint8Array(encrypted));
  }
  const keyEnvelopes = [];
  for (const device of recipientDevices) keyEnvelopes.push(await makeKeyEnvelope(rawContentKey, assetId, device));
  rawContentKey.fill(0);
  return { ciphertext: new Blob(pieces, { type: 'application/octet-stream' }), header, keyEnvelopes };
}

async function unwrapContentKey(envelope, assetId, deviceId, privateKey) {
  if (!envelope || envelope.deviceId !== deviceId || !privateKey) throw new Error('No key envelope for this device');
  const subtle = webCrypto().subtle;
  const ephemeralPublic = await subtle.importKey('jwk', envelope.ephemeralPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: ephemeralPublic }, privateKey, 256);
  const salt = b64ToBytes(envelope.salt);
  const wrappingKey = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const wrapKey = await subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: new TextEncoder().encode('freeupper-view-once-key-wrap-v1|' + assetId + '|' + deviceId)
  }, wrappingKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const aad = new TextEncoder().encode('freeupper-view-once-envelope-v1|' + assetId + '|' + deviceId);
  const raw = await subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(envelope.nonce), additionalData: aad, tagLength: 128 },
    wrapKey, b64ToBytes(envelope.wrappedKey));
  return subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}

/** Decrypts only after the caller has received an authorized ciphertext response. */
export async function decryptViewOnceMedia(ciphertext, { assetId, deviceId, privateKey, envelope } = {}) {
  assertAssetId(assetId);
  if (!(ciphertext instanceof Blob) || ciphertext.size < MAGIC.length + 4) throw new Error('Invalid encrypted media');
  const bytes = new Uint8Array(await ciphertext.arrayBuffer());
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) throw new Error('Unknown encrypted media format');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = readU32(view, MAGIC.length);
  const headerStart = MAGIC.length + 4;
  if (!headerLength || headerLength > 4096 || headerStart + headerLength > bytes.length) throw new Error('Invalid encrypted media header');
  const header = JSON.parse(new TextDecoder().decode(bytes.slice(headerStart, headerStart + headerLength)));
  if (header.version !== VERSION || header.algorithm !== 'AES-256-GCM-CHUNKED' ||
      header.assetId !== assetId || !Number.isSafeInteger(header.size) || header.size <= 0 ||
      !Number.isInteger(header.chunkSize) || header.chunkSize < 64 * 1024 || header.chunkSize > MAX_CHUNK_SIZE ||
      !Number.isInteger(header.chunkCount) || header.chunkCount !== Math.ceil(header.size / header.chunkSize)) {
    throw new Error('Encrypted media metadata mismatch');
  }
  assertMime(header.mime);
  const key = await unwrapContentKey(envelope, assetId, deviceId, privateKey);
  const noncePrefix = b64ToBytes(header.noncePrefix);
  if (noncePrefix.length !== 8) throw new Error('Invalid nonce prefix');
  const subtle = webCrypto().subtle;
  const chunks = [];
  let offset = headerStart + headerLength;
  let plainTotal = 0;
  for (let index = 0; index < header.chunkCount; index++) {
    if (offset + 4 > bytes.length) throw new Error('Truncated encrypted media');
    const length = readU32(view, offset); offset += 4;
    const expectedPlain = Math.min(header.chunkSize, header.size - index * header.chunkSize);
    if (length !== expectedPlain + TAG_BYTES || offset + length > bytes.length) throw new Error('Invalid encrypted chunk length');
    const encrypted = bytes.slice(offset, offset + length); offset += length;
    const plain = await subtle.decrypt({
      name: 'AES-GCM', iv: nonceFor(noncePrefix, index),
      additionalData: aadFor(assetId, index, header.chunkCount, header.size, header.mime), tagLength: 128
    }, key, encrypted);
    plainTotal += plain.byteLength;
    chunks.push(plain);
  }
  if (offset !== bytes.length || plainTotal !== header.size) throw new Error('Encrypted media length mismatch');
  return new Blob(chunks, { type: header.mime });
}
