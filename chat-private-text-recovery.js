/*
 * FreeUpper E2EE message-key envelope re-issuance.
 *
 * A trusted device can add a new device envelope without decrypting message
 * plaintext. Because the existing sender signature covers every envelope,
 * the original sender's authenticated signing key must also re-sign the
 * amended payload. This module never sends plaintext or key material anywhere.
 */
import { signPrivateTextPayload } from './chat-private-text-signatures.js?v=e2ee-default-v12';

const encoder = new TextEncoder();
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function subtle() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues)
    throw new Error('WebCrypto is required for private-message recovery');
  return globalThis.crypto.subtle;
}
function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new TypeError('Invalid encrypted key envelope encoding');
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const result = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  if (length && result.byteLength !== length) throw new TypeError('Invalid encrypted key envelope length');
  return result;
}
function encode(value) {
  let binary = '';
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function assertDevice(device) {
  if (!device || !UUID.test(device.account_id || '') ||
      !DEVICE_ID.test(device.device_id || '') || device.status !== 'trusted' ||
      !Number.isSafeInteger(device.key_version) || device.key_version < 1 ||
      !device.public_key_jwk || device.public_key_jwk.kty !== 'EC' ||
      device.public_key_jwk.crv !== 'P-256' || 'd' in device.public_key_jwk ||
      typeof device.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(device.fingerprint))
    throw new TypeError('A validated trusted device is required');
}
function assertPrivateKey(key) {
  if (!key || key.type !== 'private' || key.extractable !== false ||
      key.algorithm?.name !== 'ECDH' || key.algorithm?.namedCurve !== 'P-256' ||
      !key.usages?.includes('deriveBits'))
    throw new TypeError('A non-extractable P-256 ECDH key is required');
}
async function unwrapContentKey(payload, context, sourceDevice, sourcePrivateKey, sourceEnvelope) {
  assertPrivateKey(sourcePrivateKey);
  // The source envelope normally rides in the signed payload; history
  // sync wraps live outside it, so a device that was itself synced can
  // pass its sync envelope explicitly and keep the chain going.
  const matches = sourceEnvelope ? [sourceEnvelope]
    : payload.keyEnvelopes.filter(item =>
        item.accountId === sourceDevice.account_id && item.deviceId === sourceDevice.device_id);
  if (matches.length !== 1 || matches[0].accountId !== sourceDevice.account_id ||
      matches[0].deviceId !== sourceDevice.device_id ||
      matches[0].keyVersion !== sourceDevice.key_version ||
      matches[0].fingerprint !== sourceDevice.fingerprint)
    throw new Error('No unique matching envelope exists for the trusted source device');
  const envelope = matches[0];
  const api = subtle();
  const ephemeral = await api.importKey('jwk', envelope.ephemeralPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await api.deriveBits({ name: 'ECDH', public: ephemeral }, sourcePrivateKey, 256);
  const material = await api.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, sourceDevice.account_id, sourceDevice.device_id,
    String(sourceDevice.key_version)].join('|'));
  const wrappingKey = await api.deriveKey({ name: 'HKDF', hash: 'SHA-256',
    salt: decode(envelope.salt, 16), info }, material,
    { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const aad = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, sourceDevice.account_id, sourceDevice.device_id,
    String(sourceDevice.key_version)].join('|'));
  const raw = await api.decrypt({ name: 'AES-GCM', iv: decode(envelope.nonce, 12),
    additionalData: aad, tagLength: 128 }, wrappingKey, decode(envelope.wrappedKey));
  if (raw.byteLength !== 32) throw new Error('Recovered message key has an invalid length');
  return new Uint8Array(raw);
}
async function wrapContentKey(rawKey, context, target) {
  assertDevice(target);
  const api = subtle();
  const recipient = await api.importKey('jwk', target.public_key_jwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await api.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = await api.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await api.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, target.account_id, target.device_id, String(target.key_version)].join('|'));
  const wrappingKey = await api.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(['freeupper-private-text-envelope-v1', context.conversationId,
    context.messageId, target.account_id, target.device_id, String(target.key_version)].join('|'));
  const wrappedKey = await api.encrypt({ name: 'AES-GCM', iv: nonce,
    additionalData: aad, tagLength: 128 }, wrappingKey, rawKey);
  return { accountId: target.account_id, deviceId: target.device_id,
    keyVersion: target.key_version, fingerprint: target.fingerprint,
    ephemeralPublicKey: await api.exportKey('jwk', ephemeral.publicKey),
    salt: encode(salt), nonce: encode(nonce), wrappedKey: encode(new Uint8Array(wrappedKey)) };
}

/**
 * Re-issue a message content-key envelope for a newly trusted device.
 * The source must be an existing device belonging to the original sender;
 * the target must belong to one of the two conversation participants. The
 * signing key must be the authenticated original sender key. Caller must persist both
 * returned objects atomically; do not overwrite the message if either write
 * fails. No server-side plaintext or private key is involved.
 */
export async function reissuePrivateTextDeviceEnvelope({
  payload, context, sourceDevice, sourcePrivateKey, targetDevice, senderSigningPrivateKey,
  participantAccountIds
}) {
  if (!payload || payload.version !== 1 || payload.algorithm !== 'A256GCM' ||
      !Array.isArray(payload.keyEnvelopes) || payload.keyEnvelopes.length < 1 ||
      payload.keyEnvelopes.length >= 100)
    throw new TypeError('Invalid or full private-message envelope set');
  if (!context || !UUID.test(context.conversationId || '') ||
      !UUID.test(context.messageId || '') || !UUID.test(context.senderId || ''))
    throw new TypeError('Invalid private-message context');
  assertDevice(sourceDevice);
  assertDevice(targetDevice);
  // The existing v1 signature covers the complete envelope list. Therefore
  // only the original sender can authorize a new envelope without changing
  // the signature protocol; never let a recipient device rewrite it.
  if (!Array.isArray(participantAccountIds) || participantAccountIds.length !== 2 ||
      participantAccountIds.some(id => !UUID.test(id)) ||
      !participantAccountIds.includes(context.senderId) ||
      !participantAccountIds.includes(targetDevice.account_id) ||
      sourceDevice.account_id !== context.senderId)
    throw new Error('Envelope recovery requires an original sender device and a device belonging to one of the two conversation participants');
  if (payload.keyEnvelopes.some(item => item.accountId === targetDevice.account_id &&
      item.deviceId === targetDevice.device_id))
    throw new Error('The target device already has a message-key envelope');
  const rawKey = await unwrapContentKey(payload, context, sourceDevice, sourcePrivateKey);
  try {
    const envelope = await wrapContentKey(rawKey, context, targetDevice);
    const updatedPayload = { ...payload, keyEnvelopes: [...payload.keyEnvelopes, envelope] };
    const signature = await signPrivateTextPayload(updatedPayload, context, senderSigningPrivateKey);
    return Object.freeze({ payload: updatedPayload, signature });
  } finally {
    rawKey.fill(0);
  }
}


/**
 * Wrap a message content key for one more participant device WITHOUT
 * touching the signed payload (history sync). Any participant device
 * that can already decrypt — sender or recipient, via a payload envelope
 * or an earlier sync wrap passed as sourceEnvelope — can do this; the
 * returned envelope is stored in e2ee_message_key_wraps, never merged
 * into the payload, so the original sender signature stays valid.
 * Callers must verify that signature before trusting the message, and
 * must not overwrite an existing wrap for the target device.
 */
export async function createPrivateTextHistoryWrap({
  payload, context, sourceDevice, sourcePrivateKey, sourceEnvelope,
  targetDevice, participantAccountIds
}) {
  if (!payload || payload.version !== 1 || payload.algorithm !== 'A256GCM' ||
      !Array.isArray(payload.keyEnvelopes) || payload.keyEnvelopes.length < 1)
    throw new TypeError('Invalid private-message envelope set');
  if (!context || !UUID.test(context.conversationId || '') ||
      !UUID.test(context.messageId || '') || !UUID.test(context.senderId || ''))
    throw new TypeError('Invalid private-message context');
  assertDevice(sourceDevice);
  assertDevice(targetDevice);
  if (!Array.isArray(participantAccountIds) || participantAccountIds.length !== 2 ||
      participantAccountIds.some(id => !UUID.test(id)) ||
      !participantAccountIds.includes(context.senderId) ||
      !participantAccountIds.includes(sourceDevice.account_id) ||
      !participantAccountIds.includes(targetDevice.account_id))
    throw new Error('History sync requires a participant source device and a device belonging to one of the two conversation participants');
  if (payload.keyEnvelopes.some(item => item.accountId === targetDevice.account_id &&
      item.deviceId === targetDevice.device_id))
    throw new Error('The target device already has a message-key envelope');
  const rawKey = await unwrapContentKey(
    payload, context, sourceDevice, sourcePrivateKey, sourceEnvelope);
  try {
    return await wrapContentKey(rawKey, context, targetDevice);
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Export a historical message content key from ANY currently trusted
 * participant device that already has an envelope. The original sender's
 * device is not required. The original signed payload is verified before its
 * key is admitted to the recovery bundle; no message plaintext is produced.
 *
 * The returned record is sensitive key material. It MUST be placed only inside
 * the recovery-kit-encrypted bundle and must never be uploaded separately.
 */
export async function exportPrivateTextHistoryKey({
  payload, signature, context, sourceDevice, sourcePrivateKey, sourceEnvelope,
  senderSigningPublicKeyJwk, senderSigningFingerprint
}) {
  if (!payload || payload.version !== 1 || payload.algorithm !== 'A256GCM' ||
      !Array.isArray(payload.keyEnvelopes) || payload.keyEnvelopes.length < 1 ||
      !context || !UUID.test(context.conversationId || '') ||
      !UUID.test(context.messageId || '') || !UUID.test(context.senderId || ''))
    throw new TypeError('Invalid historical private-message recovery input');
  assertDevice(sourceDevice);
  if (!sourceEnvelope && sourceDevice.account_id !== context.senderId &&
      !payload.keyEnvelopes.some(item => item.accountId === sourceDevice.account_id &&
        item.deviceId === sourceDevice.device_id))
    throw new Error('The trusted source device is not a recipient of this message');
  const { verifyPrivateTextPayload } = await import('./chat-private-text-signatures.js?v=e2ee-default-v12');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v12');
  if (await fingerprintSigningPublicKey(senderSigningPublicKeyJwk) !== senderSigningFingerprint)
    throw new Error('Historical sender signing-key fingerprint mismatch');
  if (!await verifyPrivateTextPayload(payload, context, signature, senderSigningPublicKeyJwk))
    throw new Error('Original message signature verification failed');
  const rawKey = await unwrapContentKey(payload, context, sourceDevice, sourcePrivateKey, sourceEnvelope);
  try {
    return Object.freeze({
      schema: 1,
      purpose: 'private-text-history-content-key',
      conversationId: context.conversationId,
      messageId: context.messageId,
      senderId: context.senderId,
      sourceAccountId: sourceDevice.account_id,
      sourceDeviceId: sourceDevice.device_id,
      sourceKeyVersion: sourceDevice.key_version,
      contentKey: encode(rawKey),
      senderSigningPublicKeyJwk,
      senderSigningFingerprint,
      originalSignature: signature
    });
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Decrypt an unchanged historical ciphertext using a content key restored from
 * the locally decrypted recovery bundle. Verify the original sender signature
 * and public-key fingerprint again before releasing plaintext.
 */
export async function decryptPrivateTextWithRecoveredHistoryKey({
  payload, context, record
}) {
  if (!record || record.schema !== 1 ||
      record.purpose !== 'private-text-history-content-key' ||
      record.conversationId !== context?.conversationId ||
      record.messageId !== context?.messageId ||
      record.senderId !== context?.senderId ||
      !/^[a-f0-9]{64}$/.test(record.senderSigningFingerprint || ''))
    throw new Error('Historical recovery key does not match this message');
  const { verifyPrivateTextPayload } = await import('./chat-private-text-signatures.js?v=e2ee-default-v12');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v12');
  if (await fingerprintSigningPublicKey(record.senderSigningPublicKeyJwk) !==
      record.senderSigningFingerprint)
    throw new Error('Historical sender signing-key fingerprint mismatch');
  if (!await verifyPrivateTextPayload(payload, context, record.originalSignature,
      record.senderSigningPublicKeyJwk))
    throw new Error('Original message signature verification failed');
  const rawKey = decode(record.contentKey, 32);
  try {
    const key = await subtle().importKey('raw', rawKey,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const aad = encoder.encode(['freeupper-private-text-v1', context.conversationId,
      context.messageId, context.senderId, '1'].join('|'));
    const plaintext = await subtle().decrypt({
      name: 'AES-GCM', iv: decode(payload.nonce, 12),
      additionalData: aad, tagLength: 128
    }, key, decode(payload.ciphertext));
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } finally {
    rawKey.fill(0);
  }
}
