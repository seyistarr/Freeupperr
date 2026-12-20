/**
 * Recoverable E2EE device lifecycle.
 *
 * Creates ECDH + ECDSA identities, immediately wraps both private JWK records
 * with the user's high-entropy recovery kit, and persists only non-extractable
 * CryptoKeys locally. The returned recovery envelope is opaque server storage
 * material; the kit is shown to the user once and must never be uploaded.
 */
import {
  generateE2EERecoveryKit, encodeE2EERecoveryBundle,
  encryptE2EERecoveryBundle, decryptE2EERecoveryBundle,
  decodeE2EERecoveryBundle, importRecoverableIdentityPrivateKey
} from './chat-private-recovery-crypto.js';
import { generateRecoverableIdentityKeyPair } from './chat-private-recovery-crypto.js';
import { fingerprintSigningPublicKey } from './chat-private-device-signing.js';

const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 2;
const STORE_NAME = 'device-keys';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const encoder = new TextEncoder();

function assertInputs({ deviceId, accountId, backupId, keyVersion }) {
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) ||
      !UUID.test(accountId || '') || !UUID.test(backupId || '') ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new TypeError('Valid device, account and backup context is required');
  }
}
function openDb(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable');
  return new Promise((resolve, reject) => {
    const request = indexedDBImpl.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME))
        db.createObjectStore(STORE_NAME, { keyPath: 'deviceId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open E2EE key storage'));
    request.onblocked = () => reject(new Error('E2EE key storage upgrade is blocked'));
  });
}
function fingerprintEcdh(jwk) {
  const canonical = JSON.stringify({ crv:jwk.crv, kty:jwk.kty, x:jwk.x, y:jwk.y });
  return crypto.subtle.digest('SHA-256', encoder.encode(canonical)).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''));
}
async function generateFreshDeviceIdentity() {
  // Recovery must never clone another device's ECDH/ECDSA identity. Generate
  // fresh, non-extractable private keys on this device and export public keys only.
  const agreement = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']
  );
  const signing = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', agreement.publicKey);
  const signingPublicKeyJwk = await crypto.subtle.exportKey('jwk', signing.publicKey);
  return {
    privateKey: agreement.privateKey,
    publicKeyJwk,
    fingerprint: await fingerprintEcdh(publicKeyJwk),
    signingPrivateKey: signing.privateKey,
    signingPublicKeyJwk,
    signingFingerprint: await fingerprintSigningPublicKey(signingPublicKeyJwk)
  };
}

async function persistNewIdentity(record, indexedDBImpl) {
  const db = await openDb(indexedDBImpl);
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const get = store.get(record.deviceId);
      let failure;
      get.onsuccess = () => {
        if (get.result) {
          failure = new Error('Device identity already exists; refusing replacement');
          tx.abort();
          return;
        }
        store.add(record);
      };
      get.onerror = () => { failure = get.error; tx.abort(); };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(failure || tx.error || new Error('Unable to persist recoverable device identity'));
      tx.onabort = () => reject(failure || tx.error || new Error('Unable to persist recoverable device identity'));
    });
  } finally { db.close(); }
}

/**
 * First-time enrollment only. Returns the recovery kit once and an encrypted
 * recovery-authorization envelope. This foundation does NOT back up conversation
 * keys or message history; never present it as full history recovery. Caller must
 * durably store the envelope and kit separately.
 */
export async function createRecoverableDeviceIdentity({
  deviceId, accountId, backupId, keyVersion = 1, label = 'This device',
  indexedDBImpl
} = {}) {
  assertInputs({ deviceId, accountId, backupId, keyVersion });
  const db = await openDb(indexedDBImpl);
  try {
    const existing = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(deviceId);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    if (existing) throw new Error('Device identity already exists; use explicit recovery or rotation');
  } finally { db.close(); }

  const agreement = await generateRecoverableIdentityKeyPair('device-agreement');
  const signing = await generateRecoverableIdentityKeyPair('device-signing');
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', agreement.publicKey);
  const signingPublicKeyJwk = await crypto.subtle.exportKey('jwk', signing.publicKey);
  const fingerprint = await fingerprintEcdh(publicKeyJwk);
  const signingFingerprint = await fingerprintSigningPublicKey(signingPublicKeyJwk);
  const { kit, secret } = generateE2EERecoveryKit();
  const context = { accountId, backupId, keyVersion };
  try {
    // Schema 2 deliberately contains no device identity private keys. A
    // restored device must receive a fresh identity and be independently approved.
    const bundle = encodeE2EERecoveryBundle({
      schema: 3, accountId, backupId, keyVersion,
      purpose: 'encrypted-history-recovery',
      historyIdentity: {
        deviceId,
        keyVersion,
        agreementPrivateKey: agreement.backupRecord,
        signingPublicKeyJwk,
        signingFingerprint
      }
    });
    const envelope = await encryptE2EERecoveryBundle({ secret, bundle, context });
    await persistNewIdentity({
      deviceId, privateKey: agreement.privateKey, publicKeyJwk, fingerprint,
      signingPrivateKey: signing.privateKey, signingPublicKeyJwk, signingFingerprint,
      signingKeyVersion: 1, keyAlgorithm: 'ECDH-P256', schemaVersion: 2,
      label: String(label).trim().slice(0, 80) || 'This device',
      registrationState: 'pending', recoveryBackupId: backupId,
      recoveryKeyVersion: keyVersion, recoveryState: 'backup_pending',
      savedAt: Date.now()
    }, indexedDBImpl);
    return Object.freeze({
      deviceId, fingerprint, signingFingerprint, recoveryKit: kit,
      encryptedBackup: envelope, backupId, keyVersion,
      privateKeysNonExtractable: true
    });
  } finally {
    secret.fill(0);
  }
}

/**
 * Decrypt and validate a device-recovery authorization locally. This does not
 * restore conversation keys or history. Never import the old
 * device's identity keys: create fresh ECDH/ECDSA keys for this device.
 * Registration and trust still require the existing two-proof approval flow.
 */
export async function restoreRecoverableDeviceIdentity({
  deviceId, accountId, backupId, keyVersion, recoveryKit, encryptedBackup,
  label = 'Recovered device', indexedDBImpl
} = {}) {
  assertInputs({ deviceId, accountId, backupId, keyVersion });
  const secret = (await import('./chat-private-recovery-crypto.js')).parseE2EERecoveryKit(recoveryKit);
  let decoded;
  try {
    const plaintext = await decryptE2EERecoveryBundle({
      secret, envelope: encryptedBackup,
      expectedContext: { accountId, backupId, keyVersion }
    });
    decoded = decodeE2EERecoveryBundle(plaintext);
    if (!decoded || decoded.schema !== 3 || decoded.accountId !== accountId ||
        decoded.backupId !== backupId || decoded.keyVersion !== keyVersion ||
        decoded.purpose !== 'encrypted-history-recovery' ||
        !decoded.historyIdentity || decoded.historyIdentity.keyVersion !== keyVersion ||
        typeof decoded.historyIdentity.deviceId !== 'string' ||
        !DEVICE_ID.test(decoded.historyIdentity.deviceId) ||
        decoded.historyIdentity.agreementPrivateKey?.purpose !== 'device-agreement' ||
        decoded.historyIdentity.signingPublicKeyJwk?.kty !== 'EC' ||
        decoded.historyIdentity.signingPublicKeyJwk?.crv !== 'P-256' ||
        'd' in decoded.historyIdentity.signingPublicKeyJwk ||
        typeof decoded.historyIdentity.signingFingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(decoded.historyIdentity.signingFingerprint))
      throw new Error('Recovery bundle does not match the expected recovery format');
    const historyPrivateKey = await importRecoverableIdentityPrivateKey(
      decoded.historyIdentity.agreementPrivateKey
    );
    const historySigningFingerprint = await fingerprintSigningPublicKey(
      decoded.historyIdentity.signingPublicKeyJwk
    );
    if (historySigningFingerprint !== decoded.historyIdentity.signingFingerprint)
      throw new Error('Recovered history signing-key fingerprint mismatch');
    const fresh = await generateFreshDeviceIdentity();
    const record = {
      deviceId, privateKey: fresh.privateKey, publicKeyJwk: fresh.publicKeyJwk,
      fingerprint: fresh.fingerprint,
      signingPrivateKey: fresh.signingPrivateKey,
      signingPublicKeyJwk: fresh.signingPublicKeyJwk,
      signingFingerprint: fresh.signingFingerprint,
      signingKeyVersion: 1, keyAlgorithm: 'ECDH-P256',
      schemaVersion: 2, label: String(label).trim().slice(0, 80) || 'Recovered device',
      registrationState: 'pending', recoveryBackupId: backupId,
      recoveryKeyVersion: keyVersion, recoveryState: 'restored_pending_approval',
      savedAt: Date.now()
    };
    await persistNewIdentity(record, indexedDBImpl);
    await persistNewIdentity({
      deviceId: 'history_' + backupId.replaceAll('-', ''),
      accountId,
      historyOnly: true,
      historicalDeviceId: decoded.historyIdentity.deviceId,
      historicalKeyVersion: decoded.historyIdentity.keyVersion,
      privateKey: historyPrivateKey,
      signingPublicKeyJwk: decoded.historyIdentity.signingPublicKeyJwk,
      signingFingerprint: decoded.historyIdentity.signingFingerprint,
      keyAlgorithm: 'ECDH-P256',
      schemaVersion: 3,
      recoveryBackupId: backupId,
      savedAt: Date.now()
    }, indexedDBImpl);
    return {
      deviceId, fingerprint: fresh.fingerprint,
      signingFingerprint: fresh.signingFingerprint,
      status: 'fresh_identity_pending_approval', identityRotated: true,
      historyRestored: true, historyDeviceId: decoded.historyIdentity.deviceId,
      requiresConversationKeyRestore: false
    };
  } finally {
    secret.fill(0);
  }
}

/** Load separately-scoped historical decryption keys; never use them for registration or new sends. */
export async function loadRecoveredHistoryIdentities(accountId, indexedDBImpl) {
  if (typeof accountId !== 'string' || !UUID.test(accountId))
    throw new TypeError('A valid account ID is required');
  const db = await openDb(indexedDBImpl);
  try {
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error || new Error('Unable to load recovery history keys'));
    });
    return records.filter(record => record?.historyOnly === true && record.accountId === accountId &&
      record.privateKey?.type === 'private' && record.privateKey.extractable === false &&
      record.privateKey.algorithm?.name === 'ECDH' && record.privateKey.algorithm?.namedCurve === 'P-256' &&
      record.privateKey.usages?.includes('deriveBits') && DEVICE_ID.test(record.historicalDeviceId || '') &&
      Number.isSafeInteger(record.historicalKeyVersion) && record.historicalKeyVersion > 0)
      .map(record => ({ deviceId: record.historicalDeviceId, keyVersion: record.historicalKeyVersion,
        privateKey: record.privateKey, signingPublicKeyJwk: record.signingPublicKeyJwk,
        signingFingerprint: record.signingFingerprint }));
  } finally { db.close(); }
}
