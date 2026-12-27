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

/*
 * Automatic encrypted backup envelope (version 2).
 *
 * The recovery code is a uniformly random 160-bit secret shown once. The
 * backup key is derived locally with PBKDF2-HMAC-SHA-256 (600,000
 * iterations, unique 256-bit salt stored in the envelope) and AES-256-GCM
 * encrypts the snapshot bundle. The code and the derived key never leave
 * the device: automatic snapshots reuse a non-extractable CryptoKey copy
 * of the derived key held in this browser's IndexedDB, so the server only
 * ever stores the ciphertext envelope below. AAD binds account, backup,
 * key version, snapshot version and writer device, so a tampered or
 * substituted envelope fails authentication on restore.
 */
export const AUTO_BACKUP_KDF = 'PBKDF2-HMAC-SHA-256';
export const AUTO_BACKUP_KDF_ITERATIONS = 600000;
const AUTO_BACKUP_VERSION = 2;
const CODE_PREFIX = 'FU2';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function assertAutoContext(context) {
  assertContext(context);
  if (!Number.isSafeInteger(context.snapshotVersion) || context.snapshotVersion < 1 ||
      typeof context.writerDeviceId !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(context.writerDeviceId))
    throw new TypeError('Invalid automatic backup snapshot context');
}
function assertAutoCounts(context) {
  const hasCounts = context.messageKeyCount !== undefined ||
    context.groupKeyCount !== undefined;
  if (hasCounts &&
      (!Number.isSafeInteger(context.messageKeyCount) || context.messageKeyCount < 0 ||
       !Number.isSafeInteger(context.groupKeyCount) || context.groupKeyCount < 0))
    throw new TypeError('Invalid automatic backup key counts');
  return hasCounts;
}
function autoAad(context) {
  assertAutoContext(context);
  const parts = [
    'freeupper-e2ee-auto-backup', String(AUTO_BACKUP_VERSION),
    context.accountId.toLowerCase(), context.backupId.toLowerCase(),
    String(context.keyVersion), String(context.snapshotVersion),
    context.writerDeviceId
  ];
  // Key counts are AAD-bound envelope metadata so the server can refuse
  // an empty snapshot replacing a non-empty recovery point without ever
  // seeing plaintext or keys. Legacy envelopes without counts keep the
  // original AAD and remain decryptable.
  if (assertAutoCounts(context))
    parts.push(String(context.messageKeyCount), String(context.groupKeyCount));
  return encoder.encode(parts.join('|'));
}

/** Generate a recovery code. Display it once; it cannot be retrieved. */
export function generateRecoveryCode() {
  const secret = crypto.getRandomValues(new Uint8Array(20)); // 160 bits
  let bits = 0, value = 0, encoded = '';
  for (const byte of secret) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { encoded += CROCKFORD[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) encoded += CROCKFORD[(value << (5 - bits)) & 31];
  const groups = encoded.match(/.{4}/g).join('-');
  return { code: CODE_PREFIX + '-' + groups, secret };
}

/** Parse a user-entered recovery code (grouping/case tolerant). */
export function parseRecoveryCode(code) {
  if (typeof code !== 'string') throw new TypeError('Invalid recovery code');
  const normalized = code.trim().toUpperCase().replace(/[\s-]+/g, '');
  const body = normalized.startsWith(CODE_PREFIX) ? normalized.slice(CODE_PREFIX.length) : normalized;
  if (body.length !== 32 || [...body].some(char => !CROCKFORD.includes(char)))
    throw new TypeError('Invalid recovery code');
  const secret = new Uint8Array(20);
  let bits = 0, value = 0, index = 0;
  for (const char of body) {
    value = (value << 5) | CROCKFORD.indexOf(char); bits += 5;
    if (bits >= 8) { secret[index++] = (value >>> (bits - 8)) & 255; bits -= 8; }
  }
  if (index !== 20) throw new TypeError('Invalid recovery code');
  return secret;
}
export function isRecoveryCode(value) {
  try { parseRecoveryCode(value); return true; } catch { return false; }
}

/**
 * Derive the non-extractable backup key from a recovery code. The returned
 * CryptoKey may be stored in IndexedDB for automatic snapshots; the code
 * itself must never be stored or sent anywhere.
 */
export async function deriveRecoveryCodeKey({ code, secret, salt, iterations = AUTO_BACKUP_KDF_ITERATIONS }) {
  const codeBytes = secret ? bytes(secret, 'Recovery code secret') : parseRecoveryCode(code);
  if (codeBytes.byteLength !== 20) throw new TypeError('Invalid recovery code');
  const saltBytes = typeof salt === 'string' ? unbase64url(salt) : bytes(salt, 'Backup salt');
  if (saltBytes.byteLength !== 32) throw new TypeError('Invalid backup salt');
  if (!Number.isSafeInteger(iterations) || iterations < 100000 || iterations > 2000000)
    throw new TypeError('Invalid backup KDF iterations');
  const material = await crypto.subtle.importKey('raw', codeBytes, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export function generateAutoBackupSalt() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Encrypt one snapshot bundle with the locally held backup key. */
export async function encryptAutoBackupBundle({ key, bundle, context, salt, iterations = AUTO_BACKUP_KDF_ITERATIONS }) {
  bytes(bundle, 'Automatic backup bundle');
  assertAutoContext(context);
  if (!key || key.type !== 'secret' || key.extractable !== false ||
      key.algorithm?.name !== 'AES-GCM')
    throw new TypeError('A non-extractable backup key is required');
  if (bundle.byteLength < 1 || bundle.byteLength > 4 * 1024 * 1024)
    throw new RangeError('Automatic backup bundle size is invalid');
  const saltBytes = typeof salt === 'string' ? unbase64url(salt) : bytes(salt, 'Backup salt');
  if (saltBytes.byteLength !== 32) throw new TypeError('Invalid backup salt');
  if (!Number.isSafeInteger(iterations) || iterations < 100000 || iterations > 2000000)
    throw new TypeError('Invalid backup KDF iterations');
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: nonce, additionalData: autoAad(context), tagLength: 128
  }, key, bundle);
  return Object.freeze({
    format: 'freeupper-e2ee-backup',
    version: AUTO_BACKUP_VERSION,
    accountId: context.accountId.toLowerCase(),
    backupId: context.backupId.toLowerCase(),
    keyVersion: context.keyVersion,
    snapshotVersion: context.snapshotVersion,
    writerDeviceId: context.writerDeviceId,
    ...(assertAutoCounts(context) ? {
      messageKeyCount: context.messageKeyCount,
      groupKeyCount: context.groupKeyCount
    } : {}),
    kdf: AUTO_BACKUP_KDF,
    kdfIterations: iterations,
    cipher: 'AES-256-GCM',
    salt: base64url(saltBytes),
    nonce: base64url(nonce),
    ciphertext: base64url(new Uint8Array(ciphertext))
  });
}

export function autoBackupEnvelopeContext(envelope) {
  if (!envelope || envelope.format !== 'freeupper-e2ee-backup' ||
      envelope.version !== AUTO_BACKUP_VERSION || envelope.kdf !== AUTO_BACKUP_KDF ||
      envelope.cipher !== 'AES-256-GCM')
    throw new Error('Automatic backup envelope is invalid');
  const context = {
    accountId: envelope.accountId, backupId: envelope.backupId,
    keyVersion: envelope.keyVersion, snapshotVersion: envelope.snapshotVersion,
    writerDeviceId: envelope.writerDeviceId,
    ...(envelope.messageKeyCount !== undefined || envelope.groupKeyCount !== undefined
      ? { messageKeyCount: envelope.messageKeyCount,
          groupKeyCount: envelope.groupKeyCount } : {})
  };
  assertAutoContext(context);
  if (!Number.isSafeInteger(envelope.kdfIterations) ||
      envelope.kdfIterations < 100000 || envelope.kdfIterations > 2000000)
    throw new Error('Automatic backup envelope is invalid');
  return context;
}

/**
 * Decrypt an automatic-backup envelope locally with either the recovery
 * code (restore/enable) or the locally held backup key (self-verify).
 * A wrong code, tampering, or another account's envelope all fail here
 * with the same error; the server is never asked to test a guess.
 */
export async function decryptAutoBackupBundle({ code, secret, key, envelope, expectedAccountId }) {
  const context = autoBackupEnvelopeContext(envelope);
  if (expectedAccountId && context.accountId !== String(expectedAccountId).toLowerCase())
    throw new Error('This backup belongs to a different account');
  const salt = unbase64url(envelope.salt);
  const nonce = unbase64url(envelope.nonce);
  const ciphertext = unbase64url(envelope.ciphertext);
  if (salt.byteLength !== 32 || nonce.byteLength !== 12 ||
      ciphertext.byteLength < 16 || ciphertext.byteLength > 4 * 1024 * 1024 + 16)
    throw new Error('Automatic backup envelope is invalid');
  const backupKey = key || await deriveRecoveryCodeKey({
    code, secret, salt, iterations: envelope.kdfIterations
  });
  try {
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: nonce, additionalData: autoAad(context), tagLength: 128
    }, backupKey, ciphertext);
    return new Uint8Array(plaintext);
  } catch {
    throw new Error('Recovery code is incorrect or the encrypted backup was modified');
  }
}

/** SHA-256 hex of the ciphertext string, for server-side integrity checks. */
export async function autoBackupCiphertextChecksum(envelope) {
  if (typeof envelope?.ciphertext !== 'string' || !B64URL.test(envelope.ciphertext))
    throw new TypeError('Invalid automatic backup ciphertext');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(envelope.ciphertext));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
