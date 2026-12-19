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
