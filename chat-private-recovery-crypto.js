/**
 * FreeUpper client-only E2EE recovery envelope primitives.
 * Handles only an opaque key bundle; never pass plaintext messages.
 */
const VERSION = 1;
const KIT_PREFIX = 'FUER1';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const B64URL = /^[A-Za-z0-9_-]+$/;

function bytes(value, name) {
  if (!(value instanceof Uint8Array)) throw new TypeError(name + ' must be Uint8Array');
  return value;
}
function base64url(input) {
  let binary = '';
  for (const byte of input) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}
function unbase64url(value) {
  if (typeof value !== 'string' || !B64URL.test(value) || value.length % 4 === 1)
    throw new TypeError('Invalid recovery encoding');
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
function assertContext(context) {
  if (!context || !UUID.test(context.accountId || '') ||
      !UUID.test(context.backupId || '') ||
      !Number.isSafeInteger(context.keyVersion) || context.keyVersion < 1)
    throw new TypeError('Invalid recovery backup context');
}
function aadFor(context) {
  assertContext(context);
  return encoder.encode([
    'freeupper-e2ee-recovery', String(VERSION), context.accountId.toLowerCase(),
    context.backupId.toLowerCase(), String(context.keyVersion)
  ].join('|'));
}
async function deriveWrappingKey(secret, salt, context, usages) {
  const material = await crypto.subtle.importKey('raw', bytes(secret, 'Recovery secret'),
    'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: encoder.encode('freeupper-e2ee-recovery-wrap-v1|' + context.accountId.toLowerCase() +
      '|' + context.backupId.toLowerCase() + '|' + context.keyVersion)
  }, material, { name: 'AES-GCM', length: 256 }, false, usages);
}

/** Generate a 256-bit recovery secret. Display the returned kit once to the user. */
export function generateE2EERecoveryKit() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return { kit: KIT_PREFIX + '-' + base64url(secret), secret };
}

/** Parse a user-entered recovery kit. The caller should clear UI input immediately. */
export function parseE2EERecoveryKit(kit) {
  if (typeof kit !== 'string' || !kit.startsWith(KIT_PREFIX + '-'))
    throw new TypeError('Invalid FreeUpper recovery kit');
  const secret = unbase64url(kit.slice(KIT_PREFIX.length + 1));
  if (secret.byteLength !== 32) throw new TypeError('Invalid FreeUpper recovery kit');
  return secret;
}

/** Encrypt a serialized key bundle locally. The server receives only this envelope. */
export async function encryptE2EERecoveryBundle({ secret, bundle, context }) {
  bytes(bundle, 'Recovery bundle');
  assertContext(context);
  if (bundle.byteLength < 1 || bundle.byteLength > 4 * 1024 * 1024)
    throw new RangeError('Recovery bundle size is invalid');
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveWrappingKey(secret, salt, context, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: nonce, additionalData: aadFor(context), tagLength: 128
  }, key, bundle);
  return Object.freeze({
    format: 'freeupper-e2ee-backup',
    version: VERSION,
    accountId: context.accountId.toLowerCase(),
    backupId: context.backupId.toLowerCase(),
    keyVersion: context.keyVersion,
    kdf: 'HKDF-SHA-256',
    cipher: 'AES-256-GCM',
    salt: base64url(salt),
    nonce: base64url(nonce),
    ciphertext: base64url(new Uint8Array(ciphertext))
  });
}

/** Authenticate and decrypt an opaque backup locally; tampering fails closed. */
export async function decryptE2EERecoveryBundle({ secret, envelope, expectedContext }) {
  assertContext(expectedContext);
  if (!envelope || envelope.format !== 'freeupper-e2ee-backup' ||
      envelope.version !== VERSION || envelope.kdf !== 'HKDF-SHA-256' ||
      envelope.cipher !== 'AES-256-GCM' ||
      envelope.accountId !== expectedContext.accountId.toLowerCase() ||
      envelope.backupId !== expectedContext.backupId.toLowerCase() ||
      envelope.keyVersion !== expectedContext.keyVersion)
    throw new Error('Recovery backup metadata does not match this account or key version');
  const salt = unbase64url(envelope.salt);
  const nonce = unbase64url(envelope.nonce);
  const ciphertext = unbase64url(envelope.ciphertext);
  if (salt.byteLength !== 32 || nonce.byteLength !== 12 ||
      ciphertext.byteLength < 16 || ciphertext.byteLength > 4 * 1024 * 1024 + 16)
    throw new Error('Recovery backup envelope is invalid');
  const key = await deriveWrappingKey(secret, salt, expectedContext, ['decrypt']);
  try {
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: nonce, additionalData: aadFor(expectedContext), tagLength: 128
    }, key, ciphertext);
    return new Uint8Array(plaintext);
  } catch {
    throw new Error('Recovery kit is incorrect or the encrypted backup was modified');
  }
}

export function encodeE2EERecoveryBundle(value) {
  return encoder.encode(JSON.stringify(value));
}
export function decodeE2EERecoveryBundle(value) {
  return JSON.parse(decoder.decode(bytes(value, 'Decrypted recovery bundle')));
}


const RECOVERABLE_CURVES = new Set(['P-256']);
const IDENTITY_PURPOSES = new Set(['device-agreement', 'device-signing']);

/**
 * Create an identity pair whose private key is immediately converted into a
 * non-extractable runtime key. The JWK is returned only to the caller so it can
 * be placed inside encryptE2EERecoveryBundle(); never send it to a server.
 */
export async function generateRecoverableIdentityKeyPair(purpose) {
  if (!IDENTITY_PURPOSES.has(purpose)) throw new TypeError('Unsupported identity key purpose');
  const algorithm = purpose === 'device-agreement'
    ? { name: 'ECDH', namedCurve: 'P-256' }
    : { name: 'ECDSA', namedCurve: 'P-256' };
  const usages = purpose === 'device-agreement' ? ['deriveBits'] : ['sign'];
  const generationUsages = purpose === 'device-agreement' ? ['deriveKey', 'deriveBits'] : ['sign', 'verify'];
  const pair = await crypto.subtle.generateKey(algorithm, true, generationUsages);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateKey = await crypto.subtle.importKey(
    'jwk', privateJwk, algorithm, false, usages
  );
  const publicUsages = purpose === 'device-agreement' ? [] : ['verify'];
  const publicKey = await crypto.subtle.importKey(
    'jwk', publicJwk, algorithm, true, publicUsages
  );
  return Object.freeze({
    privateKey,
    publicKey,
    backupRecord: Object.freeze({
      type: 'ec-identity-private-jwk',
      version: 1,
      purpose,
      algorithm: purpose === 'device-agreement' ? 'ECDH' : 'ECDSA',
      namedCurve: 'P-256',
      privateJwk
    })
  });
}

/** Restore a supported identity key as a non-extractable runtime CryptoKey. */
export async function importRecoverableIdentityPrivateKey(record) {
  if (!record || record.type !== 'ec-identity-private-jwk' || record.version !== 1 ||
      !IDENTITY_PURPOSES.has(record.purpose) || !RECOVERABLE_CURVES.has(record.namedCurve) ||
      record.algorithm !== (record.purpose === 'device-agreement' ? 'ECDH' : 'ECDSA') ||
      !record.privateJwk || record.privateJwk.kty !== 'EC' ||
      record.privateJwk.crv !== 'P-256' || typeof record.privateJwk.d !== 'string')
    throw new TypeError('Unsupported or invalid recoverable identity key');
  const algorithm = { name: record.algorithm, namedCurve: record.namedCurve };
  const usages = record.purpose === 'device-agreement' ? ['deriveBits'] : ['sign'];
  return crypto.subtle.importKey('jwk', record.privateJwk, algorithm, false, usages);
}

/**
 * Create a conversation AES-256-GCM key with a non-extractable runtime copy.
 * The raw backup copy must be included only in the client-encrypted bundle.
 */
export async function generateRecoverableConversationKey() {
  const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', generated));
  try {
    const backupRecord = Object.freeze({
      type: 'conversation-aes-gcm', version: 1, algorithm: 'AES-GCM',
      length: 256, raw: base64url(raw)
    });
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return Object.freeze({ key, backupRecord });
  } finally {
    raw.fill(0);
  }
}

/** Restore a conversation key as a non-extractable runtime CryptoKey. */
export async function importRecoverableConversationKey(record) {
  if (!record || record.type !== 'conversation-aes-gcm' || record.version !== 1 ||
      record.algorithm !== 'AES-GCM' || record.length !== 256)
    throw new TypeError('Unsupported or invalid conversation key');
  const raw = unbase64url(record.raw);
  if (raw.byteLength !== 32) throw new TypeError('Invalid conversation key material');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
