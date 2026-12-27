/*
 * FreeUpper private-text (1:1 and group) encryption primitives.
 *
 * Uses the existing non-extractable P-256 ECDH device identity and trusted
 * public-device directory. Every trusted member device receives an
 * independently wrapped AES-256-GCM content key. This module does not decide
 * whether a conversation is encrypted; callers must fail closed.
 */
import { fingerprintDevicePublicKey } from './chat-private-media-device-proof.js';

const VERSION = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cryptoApi() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues)
    throw new Error('WebCrypto is required for encrypted messages');
  return globalThis.crypto;
}
function bytesToB64(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function b64ToBytes(value, expectedLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new Error('Invalid encrypted message encoding');
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  if (expectedLength && bytes.length !== expectedLength) throw new Error('Invalid encrypted message length');
  return bytes;
}
function randomBytes(length) { return cryptoApi().getRandomValues(new Uint8Array(length)); }
function assertContext({ conversationId, messageId, senderId }) {
  if (![conversationId, messageId].every(value => typeof value === 'string' && UUID.test(value)) ||
      typeof senderId !== 'string' || !UUID.test(senderId))
    throw new TypeError('A valid conversation, message and sender identity are required');
}
function assertDevice(device) {
  if (!device || typeof device.account_id !== 'string' || !UUID.test(device.account_id) ||
      typeof device.device_id !== 'string' || !DEVICE_ID.test(device.device_id) ||
      device.status !== 'trusted' || !Number.isSafeInteger(device.key_version) || device.key_version < 1 ||
      !device.public_key_jwk || device.public_key_jwk.kty !== 'EC' ||
      device.public_key_jwk.crv !== 'P-256' || 'd' in device.public_key_jwk ||
      typeof device.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(device.fingerprint))
    throw new TypeError('Only validated trusted device public keys are accepted');
}
function aad(context) {
  return encoder.encode(['freeupper-private-text-v1', context.conversationId,
    context.messageId, context.senderId, String(VERSION)].join('|'));
}
async function wrapContentKey(rawKey, context, device) {
  assertDevice(device);
  const subtle = cryptoApi().subtle;
  const recipient = await subtle.importKey('jwk', device.public_key_jwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256);
  const salt = randomBytes(16);
  const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, device.account_id, device.device_id, String(device.key_version)].join('|'));
  const wrappingKey = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const nonce = randomBytes(12);
  const envelopeAad = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, device.account_id, device.device_id, String(device.key_version)].join('|'));
  const wrapped = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: envelopeAad, tagLength: 128 },
    wrappingKey, rawKey);
  return { accountId: device.account_id, deviceId: device.device_id, keyVersion: device.key_version,
    fingerprint: device.fingerprint, ephemeralPublicKey: await subtle.exportKey('jwk', ephemeral.publicKey),
    salt: bytesToB64(salt), nonce: bytesToB64(nonce), wrappedKey: bytesToB64(new Uint8Array(wrapped)) };
}

/** Encrypt UTF-8 text and wrap its random content key for every trusted device. */
export async function encryptPrivateText(plaintext, context, trustedDevices) {
  assertContext(context);
  if (typeof plaintext !== 'string' || !plaintext.length) throw new TypeError('Message text is required');
  if (encoder.encode(plaintext).byteLength > 64 * 1024) throw new Error('Private text message is too large');
  // One device is enough: when no other member has a device yet the content
  // key is wrapped for the sender's devices only and re-wrapped later.
  // Zero devices would mean no envelope at all, which must never send.
  // The 500-device cap matches the database envelope limit.
  if (!Array.isArray(trustedDevices) || trustedDevices.length < 1 || trustedDevices.length > 500)
    throw new Error('At least one trusted device is required before encrypted messaging');
  const seen = new Set();
  for (const device of trustedDevices) {
    assertDevice(device);
    const actualFingerprint = await fingerprintDevicePublicKey(device.public_key_jwk);
    if (actualFingerprint !== device.fingerprint)
      throw new Error('Trusted device public-key fingerprint mismatch');
    const key = device.account_id + ':' + device.device_id;
    if (seen.has(key)) throw new Error('Duplicate trusted device in recipient directory');
    seen.add(key);
  }
  const subtle = cryptoApi().subtle;
  const contentKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const rawKey = new Uint8Array(await subtle.exportKey('raw', contentKey));
  const nonce = randomBytes(12);
  try {
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(context), tagLength: 128 },
      contentKey, encoder.encode(plaintext));
    const envelopes = [];
    for (const device of trustedDevices) envelopes.push(await wrapContentKey(rawKey, context, device));
    return { version: VERSION, algorithm: 'A256GCM', nonce: bytesToB64(nonce),
      ciphertext: bytesToB64(new Uint8Array(ciphertext)), keyEnvelopes: envelopes };
  } finally { rawKey.fill(0); }
}

/** Decrypt only the envelope matching the caller's exact trusted device identity. */
export async function decryptPrivateText(payload, context, { accountId, deviceId, keyVersion, privateKey }) {
  assertContext(context);
  if (!payload || payload.version !== VERSION || payload.algorithm !== 'A256GCM' ||
      !Array.isArray(payload.keyEnvelopes) || !payload.keyEnvelopes.length)
    throw new Error('Unsupported private message payload');
  if (typeof accountId !== 'string' || !UUID.test(accountId) ||
      typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      !privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDH' || privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('deriveBits'))
    throw new Error('A valid local trusted-device private key is required');
  const matches = payload.keyEnvelopes.filter(item => item.accountId === accountId && item.deviceId === deviceId);
  if (matches.length !== 1 || matches[0].keyVersion !== keyVersion)
    throw new Error('No matching content-key envelope for this device key version');
  const envelope = matches[0];
  const subtle = cryptoApi().subtle;
  const ephemeral = await subtle.importKey('jwk', envelope.ephemeralPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: ephemeral }, privateKey, 256);
  const salt = b64ToBytes(envelope.salt, 16);
  const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, accountId, deviceId, String(keyVersion)].join('|'));
  const wrappingKey = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info },
    material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const envelopeAad = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, accountId, deviceId, String(keyVersion)].join('|'));
  const rawKey = await subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(envelope.nonce, 12),
    additionalData: envelopeAad, tagLength: 128 }, wrappingKey, b64ToBytes(envelope.wrappedKey));
  const contentKey = await subtle.importKey('raw', rawKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  try {
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(payload.nonce, 12),
      additionalData: aad(context), tagLength: 128 }, contentKey, b64ToBytes(payload.ciphertext));
    return decoder.decode(plain);
  } finally { new Uint8Array(rawKey).fill(0); }
}
