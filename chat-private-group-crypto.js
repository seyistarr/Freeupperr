/*
 * FreeUpper group-text encryption primitives (payload version 2).
 *
 * A group conversation has one random AES-256 epoch key per epoch. Every
 * message in an epoch is encrypted directly under that epoch key; the epoch
 * key itself is wrapped independently for each trusted member device with
 * the same ECDH + HKDF construction as the 1:1 content-key envelopes.
 * Membership changes rotate the epoch, and current members distribute every
 * epoch key they hold to devices that are missing it, so a new member (or a
 * new device) can read the full group history while a removed member never
 * receives later epoch keys.
 *
 * Raw epoch keys are caller-owned: functions here copy them for WebCrypto
 * and zero their own copies, but never zero (or persist) the caller's key.
 * Callers keep raw keys in memory only; the server-side device wraps are
 * the durable source of truth. This module does not decide whether a
 * conversation is encrypted; callers must fail closed.
 */
import { fingerprintDevicePublicKey } from './chat-private-media-device-proof.js?v=e2ee-default-v13';

const VERSION = 2;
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
function assertContext({ conversationId, messageId, senderId } = {}) {
  if (![conversationId, messageId, senderId].every(
      value => typeof value === 'string' && UUID.test(value)))
    throw new TypeError('A valid conversation, message and sender identity are required');
}
function assertEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 1)
    throw new TypeError('A valid group key epoch is required');
}
function assertConversationEpoch({ conversationId, epoch } = {}) {
  if (typeof conversationId !== 'string' || !UUID.test(conversationId))
    throw new TypeError('A valid conversation identity is required');
  assertEpoch(epoch);
}
function assertRawKey(rawKey) {
  if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32)
    throw new TypeError('A 32-byte group epoch key is required');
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
function messageAad(context, epoch) {
  return encoder.encode(['freeupper-group-text-v2', context.conversationId,
    context.messageId, context.senderId, String(epoch)].join('|'));
}
function wrapContextBytes(conversationId, epoch, accountId, deviceId, keyVersion) {
  return encoder.encode(['freeupper-group-key-wrap-v1', conversationId,
    String(epoch), accountId, deviceId, String(keyVersion)].join('|'));
}

/** Generate a fresh random epoch key. The caller owns (and must guard) it. */
export function generateGroupEpochKey() {
  return randomBytes(32);
}

/** Encrypt UTF-8 text under an epoch key. The signature is added by callers. */
export async function encryptGroupText(plaintext, context, epoch, rawKey) {
  assertContext(context);
  assertEpoch(epoch);
  assertRawKey(rawKey);
  if (typeof plaintext !== 'string' || !plaintext.length) throw new TypeError('Message text is required');
  if (encoder.encode(plaintext).byteLength > 64 * 1024) throw new Error('Private text message is too large');
  const subtle = cryptoApi().subtle;
  const keyCopy = new Uint8Array(rawKey);
  try {
    const contentKey = await subtle.importKey('raw', keyCopy,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const nonce = randomBytes(12);
    const ciphertext = await subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: messageAad(context, epoch), tagLength: 128 },
      contentKey, encoder.encode(plaintext));
    return { version: VERSION, algorithm: 'A256GCM', epoch,
      nonce: bytesToB64(nonce), ciphertext: bytesToB64(new Uint8Array(ciphertext)) };
  } finally { keyCopy.fill(0); }
}

/**
 * Decrypt a version-2 payload with the epoch key for payload.epoch. A key
 * from any other epoch fails the AEAD check because the epoch is bound into
 * the additional data, as are the conversation, message and sender.
 */
export async function decryptGroupText(payload, context, rawKey) {
  assertContext(context);
  assertRawKey(rawKey);
  if (!payload || payload.version !== VERSION || payload.algorithm !== 'A256GCM')
    throw new Error('Unsupported group message payload');
  assertEpoch(payload.epoch);
  const nonce = b64ToBytes(payload.nonce, 12);
  const ciphertext = b64ToBytes(payload.ciphertext);
  // At least one plaintext byte plus the 128-bit tag.
  if (ciphertext.length < 17) throw new Error('Invalid encrypted message length');
  const subtle = cryptoApi().subtle;
  const keyCopy = new Uint8Array(rawKey);
  try {
    const contentKey = await subtle.importKey('raw', keyCopy,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: messageAad(context, payload.epoch), tagLength: 128 },
      contentKey, ciphertext);
    return decoder.decode(plain);
  } finally { keyCopy.fill(0); }
}

/**
 * Wrap an epoch key for one trusted device. The device public key is
 * fingerprint-checked before use, and the wrap is bound to the conversation,
 * epoch and exact device identity through both the HKDF info and the AEAD
 * additional data, so a wrap cannot be replayed for another epoch, group or
 * device.
 */
export async function wrapGroupEpochKey(rawKey, { conversationId, epoch } = {}, device) {
  assertRawKey(rawKey);
  assertConversationEpoch({ conversationId, epoch });
  assertDevice(device);
  const actualFingerprint = await fingerprintDevicePublicKey(device.public_key_jwk);
  if (actualFingerprint !== device.fingerprint)
    throw new Error('Trusted device public-key fingerprint mismatch');
  const subtle = cryptoApi().subtle;
  const recipient = await subtle.importKey('jwk', device.public_key_jwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = new Uint8Array(await subtle.deriveBits(
    { name: 'ECDH', public: recipient }, ephemeral.privateKey, 256));
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const keyCopy = new Uint8Array(rawKey);
  try {
    const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const contextBytes = wrapContextBytes(conversationId, epoch,
      device.account_id, device.device_id, device.key_version);
    const wrappingKey = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: contextBytes },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const wrapped = await subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: contextBytes, tagLength: 128 },
      wrappingKey, keyCopy);
    return { accountId: device.account_id, deviceId: device.device_id,
      keyVersion: device.key_version, fingerprint: device.fingerprint,
      ephemeralPublicKey: await subtle.exportKey('jwk', ephemeral.publicKey),
      salt: bytesToB64(salt), nonce: bytesToB64(nonce),
      wrappedKey: bytesToB64(new Uint8Array(wrapped)) };
  } finally { shared.fill(0); keyCopy.fill(0); }
}

/**
 * Unwrap an epoch key addressed to the caller's exact trusted device
 * identity. Returns the raw 32-byte epoch key; the caller owns it and must
 * keep it in memory only.
 */
export async function unwrapGroupEpochKey(envelope, { conversationId, epoch } = {},
    { accountId, deviceId, keyVersion, privateKey } = {}) {
  assertConversationEpoch({ conversationId, epoch });
  if (typeof accountId !== 'string' || !UUID.test(accountId) ||
      typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      !privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDH' || privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('deriveBits'))
    throw new Error('A valid local trusted-device private key is required');
  if (!envelope || envelope.accountId !== accountId || envelope.deviceId !== deviceId ||
      envelope.keyVersion !== keyVersion ||
      !envelope.ephemeralPublicKey || envelope.ephemeralPublicKey.kty !== 'EC' ||
      envelope.ephemeralPublicKey.crv !== 'P-256' || 'd' in envelope.ephemeralPublicKey)
    throw new Error('No matching group epoch-key wrap for this device key version');
  const subtle = cryptoApi().subtle;
  const ephemeral = await subtle.importKey('jwk', envelope.ephemeralPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits(
    { name: 'ECDH', public: ephemeral }, privateKey, 256));
  try {
    const salt = b64ToBytes(envelope.salt, 16);
    const nonce = b64ToBytes(envelope.nonce, 12);
    // 32-byte epoch key plus the 128-bit tag, nothing else.
    const wrapped = b64ToBytes(envelope.wrappedKey, 48);
    const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const contextBytes = wrapContextBytes(conversationId, epoch, accountId, deviceId, keyVersion);
    const wrappingKey = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: contextBytes },
      material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const raw = await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: contextBytes, tagLength: 128 },
      wrappingKey, wrapped);
    const rawKey = new Uint8Array(raw);
    if (rawKey.length !== 32) { rawKey.fill(0); throw new Error('Invalid group epoch key length'); }
    return rawKey;
  } finally { shared.fill(0); }
}
