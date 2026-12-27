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
} from './chat-private-recovery-crypto.js?v=e2ee-default-v7';
import { generateRecoverableIdentityKeyPair } from './chat-private-recovery-crypto.js?v=e2ee-default-v7';
import { fingerprintSigningPublicKey } from './chat-private-device-signing.js?v=e2ee-default-v7';

const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 2;
const STORE_NAME = 'device-keys';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const encoder = new TextEncoder();
function base64url(bytes) { let s=''; for(const b of new Uint8Array(bytes))s+=String.fromCharCode(b); return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/g,''); }
function recoveryTranscript(challenge) {
  if(!challenge||typeof challenge.challengeId!=='string'||typeof challenge.accountId!=='string'||
     typeof challenge.backupId!=='string'||typeof challenge.deviceId!=='string'||
     typeof challenge.nonce!=='string'||!Number.isSafeInteger(challenge.expiresAt)||
     typeof challenge.ecdhFingerprint!=='string'||typeof challenge.signingFingerprint!=='string'||
     typeof challenge.recoveryFingerprint!=='string'||!Number.isSafeInteger(challenge.trustEpoch)||challenge.trustEpoch<1) throw new TypeError('Invalid recovery challenge');
  return JSON.stringify(['freeupper-e2ee-recovery-v1',challenge.challengeId,challenge.accountId,
    challenge.backupId,challenge.deviceId,challenge.nonce,String(challenge.expiresAt),
    challenge.ecdhFingerprint,challenge.signingFingerprint,challenge.recoveryFingerprint,String(challenge.trustEpoch)]);
}
export async function signE2EERecoveryChallenge(privateKey, challenge) {
  if(!privateKey||privateKey.type!=='private'||privateKey.algorithm?.name!=='ECDSA')
    throw new TypeError('Recovery authority private key required');
  if(challenge.expiresAt<=Date.now()) throw new Error('Recovery challenge expired');
  const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},privateKey,
    encoder.encode(recoveryTranscript(challenge)));
  return base64url(signature);
}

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
/** Create or load the account recovery authority on an already registered device.
 * The private CryptoKey remains non-extractable; only its encrypted backup record
 * is passed into the recovery-kit-encrypted history bundle. */
export async function ensureE2EERecoveryAuthority({ deviceId, indexedDBImpl, rotate = false } = {}) {
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) throw new TypeError('Valid device ID required');
  const db = await openDb(indexedDBImpl);
  try {
    const existing = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(deviceId);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    if (!existing?.privateKey || !existing?.signingPrivateKey || !existing?.signingPublicKeyJwk)
      throw new Error('A fully registered local device identity is required');
    // rotate:true mints a fresh authority for a new backup generation, so a
    // previously saved envelope + old recovery kit can no longer authorize
    // recovery against the new backup.
    if (!rotate && existing.recoveryAuthorityPrivateKey && existing.recoveryAuthorityBackupCiphertext &&
        existing.recoveryAuthorityBackupIv && existing.recoveryAuthorityWrapKey &&
        existing.recoveryAuthorityPublicKeyJwk && existing.recoveryAuthorityFingerprint) {
      const plaintext = await crypto.subtle.decrypt({
        name:'AES-GCM', iv:existing.recoveryAuthorityBackupIv,
        additionalData:encoder.encode('freeupper-e2ee-recovery-authority-local-v1|' + deviceId)
      }, existing.recoveryAuthorityWrapKey, existing.recoveryAuthorityBackupCiphertext);
      return { privateKey:existing.recoveryAuthorityPrivateKey,
        backupRecord:JSON.parse(new TextDecoder().decode(plaintext)),
        publicKeyJwk:existing.recoveryAuthorityPublicKeyJwk,
        fingerprint:existing.recoveryAuthorityFingerprint };
    }
    const authority = await generateRecoverableIdentityKeyPair('device-signing');
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', authority.publicKey);
    const fingerprint = await fingerprintSigningPublicKey(publicKeyJwk);
    const wrapKey = await crypto.subtle.generateKey(
      {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const backupCiphertext = await crypto.subtle.encrypt({
      name:'AES-GCM',iv,
      additionalData:encoder.encode('freeupper-e2ee-recovery-authority-local-v1|' + deviceId)
    }, wrapKey, encoder.encode(JSON.stringify(authority.backupRecord)));
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const get = store.get(deviceId);
      let failure;
      get.onsuccess = () => {
        const current = get.result;
        if (!current || (!rotate && current.recoveryAuthorityPrivateKey) ||
            (rotate && current.recoveryAuthorityFingerprint !==
              (existing.recoveryAuthorityFingerprint || undefined) &&
             current.recoveryAuthorityFingerprint)) {
          failure = new Error('Recovery authority changed concurrently; reload device state');
          tx.abort(); return;
        }
        store.put({ ...current, recoveryAuthorityPrivateKey:authority.privateKey,
          recoveryAuthorityWrapKey:wrapKey, recoveryAuthorityBackupIv:iv,
          recoveryAuthorityBackupCiphertext,
          recoveryAuthorityPublicKeyJwk:publicKeyJwk,
          recoveryAuthorityFingerprint:fingerprint, recoveryAuthorityCreatedAt:Date.now() });
      };
      get.onerror = () => { failure = get.error; tx.abort(); };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(failure || tx.error || new Error('Unable to persist recovery authority'));
      tx.onabort = () => reject(failure || tx.error || new Error('Unable to persist recovery authority'));
    });
    return { privateKey:authority.privateKey, backupRecord:authority.backupRecord, publicKeyJwk, fingerprint };
  } finally { db.close(); }
}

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
  const recoveryAuthority = await generateRecoverableIdentityKeyPair('device-signing');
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
      schema: 2, accountId, backupId, keyVersion,
      purpose: 'device-recovery-authorization-v1',
      recoveryAuthorityPrivateKey: recoveryAuthority.backupRecord
    });
    const envelope = await encryptE2EERecoveryBundle({ secret, bundle, context });
    await persistNewIdentity({
      deviceId, privateKey: agreement.privateKey, publicKeyJwk, fingerprint,
      signingPrivateKey: signing.privateKey, signingPublicKeyJwk, signingFingerprint,
      recoveryAuthorityPublicKeyJwk: await crypto.subtle.exportKey('jwk', recoveryAuthority.publicKey),
      signingKeyVersion: 1, keyAlgorithm: 'ECDH-P256', schemaVersion: 2,
      label: String(label).trim().slice(0, 80) || 'This device',
      registrationState: 'pending', recoveryBackupId: backupId,
      recoveryKeyVersion: keyVersion, recoveryState: 'backup_pending',
      savedAt: Date.now()
    }, indexedDBImpl);
    return Object.freeze({
      deviceId, fingerprint, signingFingerprint,
      recoveryAuthorityPublicKeyJwk: await crypto.subtle.exportKey('jwk', recoveryAuthority.publicKey),
      recoveryAuthorityFingerprint: await fingerprintSigningPublicKey(await crypto.subtle.exportKey('jwk', recoveryAuthority.publicKey)),
      recoveryKit: kit,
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
  const secret = (await import('./chat-private-recovery-crypto.js?v=e2ee-default-v7')).parseE2EERecoveryKit(recoveryKit);
  let decoded;
  try {
    const plaintext = await decryptE2EERecoveryBundle({
      secret, envelope: encryptedBackup,
      expectedContext: { accountId, backupId, keyVersion }
    });
    decoded = decodeE2EERecoveryBundle(plaintext);
    if (!decoded || decoded.schema !== 2 || decoded.accountId !== accountId ||
        decoded.backupId !== backupId || decoded.keyVersion !== keyVersion ||
        !['device-recovery-authorization-v1', 'private-text-history-and-device-recovery-v1'].includes(decoded.purpose) ||
        !decoded.recoveryAuthorityPrivateKey)
      throw new Error('Recovery bundle does not match the expected recovery format');
    const fresh = await generateFreshDeviceIdentity();
    const recoveryAuthorityPrivateKey = await importRecoverableIdentityPrivateKey(decoded.recoveryAuthorityPrivateKey);
    const record = {
      deviceId, privateKey: fresh.privateKey, publicKeyJwk: fresh.publicKeyJwk,
      fingerprint: fresh.fingerprint,
      signingPrivateKey: fresh.signingPrivateKey,
      signingPublicKeyJwk: fresh.signingPublicKeyJwk,
      signingFingerprint: fresh.signingFingerprint,
      recoveryAuthorityPrivateKey,
      signingKeyVersion: 1, keyAlgorithm: 'ECDH-P256',
      schemaVersion: 2, label: String(label).trim().slice(0, 80) || 'Recovered device',
      registrationState: 'pending', recoveryBackupId: backupId,
      recoveryKeyVersion: keyVersion, recoveryState: 'restored_pending_approval',
      savedAt: Date.now()
    };
    await persistNewIdentity(record, indexedDBImpl);
    return {
      deviceId, fingerprint: fresh.fingerprint,
      publicKeyJwk: fresh.publicKeyJwk,
      signingFingerprint: fresh.signingFingerprint,
      signingPublicKeyJwk: fresh.signingPublicKeyJwk,
      recoveryAuthorityPrivateKey,
      recoveryAuthorityPublicKeyJwk: {
        kty: decoded.recoveryAuthorityPrivateKey.privateJwk.kty,
        crv: decoded.recoveryAuthorityPrivateKey.privateJwk.crv,
        x: decoded.recoveryAuthorityPrivateKey.privateJwk.x,
        y: decoded.recoveryAuthorityPrivateKey.privateJwk.y
      },
      recoveryAuthorityFingerprint: await fingerprintSigningPublicKey({
        kty: decoded.recoveryAuthorityPrivateKey.privateJwk.kty,
        crv: decoded.recoveryAuthorityPrivateKey.privateJwk.crv,
        x: decoded.recoveryAuthorityPrivateKey.privateJwk.x,
        y: decoded.recoveryAuthorityPrivateKey.privateJwk.y
      }),
      status: 'fresh_identity_pending_approval', identityRotated: true,
      historyRestored: false, requiresConversationKeyRestore: true
    };
  } finally {
    secret.fill(0);
  }
}
