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
} from './chat-private-recovery-crypto.js?v=e2ee-default-v13';
import { generateRecoverableIdentityKeyPair } from './chat-private-recovery-crypto.js?v=e2ee-default-v13';
import { fingerprintSigningPublicKey } from './chat-private-device-signing.js?v=e2ee-default-v13';
import { friendlyAutoBackupStorageError } from './chat-private-auto-backup.js?v=e2ee-default-v13';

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
function abortQuietly(tx) { try { tx.abort(); } catch { /* already finished */ } }
function openDb(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable');
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBImpl.open(DB_NAME, DB_VERSION); }
    catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open E2EE key storage')); return; }
    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME))
          db.createObjectStore(STORE_NAME, { keyPath: 'deviceId' });
      } catch (error) {
        abortQuietly(request.transaction);
        reject(friendlyAutoBackupStorageError(error, 'Unable to open E2EE key storage'));
      }
    };
    request.onsuccess = () => {
      try { resolve(request.result); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open E2EE key storage')); }
    };
    request.onerror = () => reject(friendlyAutoBackupStorageError(request.error, 'Unable to open E2EE key storage'));
    request.onblocked = () => reject(new Error('E2EE key storage upgrade is blocked'));
  });
}
// Read several records in one guarded transaction; nothing is awaited
// inside it and synchronous handler throws become friendly rejections.
function readDeviceRecords(db, keys) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(STORE_NAME, 'readonly'); }
    catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to read E2EE key storage')); return; }
    const results = new Array(keys.length).fill(null);
    let failure;
    try {
      const store = tx.objectStore(STORE_NAME);
      keys.forEach((key, index) => {
        const request = store.get(key);
        request.onsuccess = () => {
          try { results[index] = request.result || null; }
          catch (error) { failure = friendlyAutoBackupStorageError(error, 'Unable to read E2EE key storage'); abortQuietly(tx); }
        };
        request.onerror = () => {
          failure = friendlyAutoBackupStorageError(request.error, 'Unable to read E2EE key storage');
          abortQuietly(tx);
        };
      });
    } catch (error) {
      failure = friendlyAutoBackupStorageError(error, 'Unable to read E2EE key storage');
      abortQuietly(tx);
    }
    tx.oncomplete = () => { try { resolve(results); } catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to read E2EE key storage')); } };
    tx.onerror = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to read E2EE key storage'));
    tx.onabort = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to read E2EE key storage'));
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
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recoverable device identity')); return; }
      let failure;
      try {
        const store = tx.objectStore(STORE_NAME);
        const get = store.get(record.deviceId);
        get.onsuccess = () => {
          try {
            if (get.result) {
              failure = new Error('Device identity already exists; refusing replacement');
              abortQuietly(tx);
              return;
            }
            store.add(record);
          } catch (error) {
            failure = friendlyAutoBackupStorageError(error, 'Unable to persist recoverable device identity');
            abortQuietly(tx);
          }
        };
        get.onerror = () => {
          failure = friendlyAutoBackupStorageError(get.error, 'Unable to persist recoverable device identity');
          abortQuietly(tx);
        };
      } catch (error) {
        failure = friendlyAutoBackupStorageError(error, 'Unable to persist recoverable device identity');
        abortQuietly(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recoverable device identity')); } };
      tx.onerror = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to persist recoverable device identity'));
      tx.onabort = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to persist recoverable device identity'));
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
  // The authority lives in its own record, never merged into the identity
  // record: re-putting a retrieved identity record re-clones its
  // CryptoKeys, which Safari throws on synchronously inside the IDB event
  // handler, aborting the transaction (live iOS "Create encrypted backup"
  // failure). The separate record holds only freshly generated values.
  const authorityRecordId = deviceId + ':recovery-authority';
  const db = await openDb(indexedDBImpl);
  try {
    // Signing identity and a promoted ECDH key may live in separate records
    // (never merged into the retrieved identity record — Safari re-clone
    // abort); accept inline legacy fields or the separate records.
    const [existing, storedAuthority, storedSigning, ecdhPointer] =
      await readDeviceRecords(db, [deviceId, authorityRecordId,
        deviceId + ':signing-identity', deviceId + ':ecdh-identity']);
    const hasEcdh = !!(existing?.privateKey || ecdhPointer?.ecdhRecordId);
    const hasSigning = !!((existing?.signingPrivateKey && existing?.signingPublicKeyJwk) ||
      (storedSigning?.forDeviceId === deviceId && storedSigning.signingPublicKeyJwk &&
        (storedSigning.signingPrivateKey || storedSigning.signingRecordId)));
    if (!existing || !hasEcdh || !hasSigning)
      throw new Error('A fully registered local device identity is required');
    const separateAuthority = storedAuthority?.forDeviceId === deviceId &&
      storedAuthority.privateKey && storedAuthority.wrapKey && storedAuthority.iv &&
      storedAuthority.ciphertext && storedAuthority.publicKeyJwk && storedAuthority.fingerprint
      ? storedAuthority : null;
    // Legacy fallback: authorities written before this fix are inline
    // fields on the identity record, read-only here; the next mint/rotate
    // writes the separate record, which then takes precedence.
    const legacyAuthority = !separateAuthority && existing.recoveryAuthorityPrivateKey &&
      existing.recoveryAuthorityBackupCiphertext && existing.recoveryAuthorityBackupIv &&
      existing.recoveryAuthorityWrapKey && existing.recoveryAuthorityPublicKeyJwk &&
      existing.recoveryAuthorityFingerprint
      ? { privateKey: existing.recoveryAuthorityPrivateKey,
          wrapKey: existing.recoveryAuthorityWrapKey,
          iv: existing.recoveryAuthorityBackupIv,
          ciphertext: existing.recoveryAuthorityBackupCiphertext,
          publicKeyJwk: existing.recoveryAuthorityPublicKeyJwk,
          fingerprint: existing.recoveryAuthorityFingerprint }
      : null;
    const currentAuthority = separateAuthority || legacyAuthority;
    // rotate:true mints a fresh authority for a new backup generation, so a
    // previously saved envelope + old recovery code can no longer authorize
    // recovery against the new backup.
    if (!rotate && currentAuthority) {
      const plaintext = await crypto.subtle.decrypt({
        name:'AES-GCM', iv:currentAuthority.iv,
        additionalData:encoder.encode('freeupper-e2ee-recovery-authority-local-v1|' + deviceId)
      }, currentAuthority.wrapKey, currentAuthority.ciphertext);
      return { privateKey:currentAuthority.privateKey,
        backupRecord:JSON.parse(new TextDecoder().decode(plaintext)),
        publicKeyJwk:currentAuthority.publicKeyJwk,
        fingerprint:currentAuthority.fingerprint };
    }
    const authority = await generateRecoverableIdentityKeyPair('device-signing');
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', authority.publicKey);
    const fingerprint = await fingerprintSigningPublicKey(publicKeyJwk);
    const wrapKey = await crypto.subtle.generateKey(
      {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({
      name:'AES-GCM',iv,
      additionalData:encoder.encode('freeupper-e2ee-recovery-authority-local-v1|' + deviceId)
    }, wrapKey, encoder.encode(JSON.stringify(authority.backupRecord)));
    const expectedFingerprint = currentAuthority?.fingerprint || undefined;
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority')); return; }
      let failure;
      const current = { identity: undefined, authority: undefined };
      let pending = 2;
      const decide = () => {
        try {
          const currentFingerprint = current.authority?.fingerprint ||
            current.identity?.recoveryAuthorityFingerprint || undefined;
          if (!current.identity ||
              (currentFingerprint && currentFingerprint !== expectedFingerprint)) {
            failure = new Error('Recovery authority changed concurrently; reload device state');
            abortQuietly(tx); return;
          }
          tx.objectStore(STORE_NAME).put({
            deviceId: authorityRecordId, forDeviceId: deviceId,
            privateKey: authority.privateKey, wrapKey, iv, ciphertext,
            publicKeyJwk, fingerprint, createdAt: Date.now()
          });
        } catch (error) {
          failure = friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority');
          abortQuietly(tx);
        }
      };
      try {
        const store = tx.objectStore(STORE_NAME);
        [['identity', deviceId], ['authority', authorityRecordId]].forEach(([slot, key]) => {
          const get = store.get(key);
          get.onsuccess = () => {
            try {
              current[slot] = get.result || null;
              if (--pending === 0) decide();
            } catch (error) {
              failure = friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority');
              abortQuietly(tx);
            }
          };
          get.onerror = () => {
            failure = friendlyAutoBackupStorageError(get.error, 'Unable to persist recovery authority');
            abortQuietly(tx);
          };
        });
      } catch (error) {
        failure = friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority');
        abortQuietly(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority')); } };
      tx.onerror = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to persist recovery authority'));
      tx.onabort = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to persist recovery authority'));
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
    const [existing] = await readDeviceRecords(db, [deviceId]);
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
 * Mint a fresh device identity authorized by a recovery authority record
 * that the caller already decrypted locally with the user's recovery
 * code/kit. The old device's identity keys are never imported or revived
 * (a revoked device stays revoked); this fresh identity is pending until
 * the server verifies the authority signature over its challenge, which
 * is the explicit recovery-code approval factor. Account sign-in alone
 * never reaches this function with a usable authority record.
 */
export async function restoreRecoverableDeviceIdentityFromAuthority({
  deviceId, accountId, backupId, keyVersion, recoveryAuthorityPrivateKey,
  label = 'Recovered device', indexedDBImpl
} = {}) {
  assertInputs({ deviceId, accountId, backupId, keyVersion });
  if (!recoveryAuthorityPrivateKey ||
      recoveryAuthorityPrivateKey.type !== 'ec-identity-private-jwk' ||
      recoveryAuthorityPrivateKey.purpose !== 'device-signing' ||
      !recoveryAuthorityPrivateKey.privateJwk?.d)
    throw new TypeError('A decrypted recovery authority record is required');
  const fresh = await generateFreshDeviceIdentity();
  const authorityPrivateKey = await importRecoverableIdentityPrivateKey(recoveryAuthorityPrivateKey);
  const authorityPublicKeyJwk = {
    kty: recoveryAuthorityPrivateKey.privateJwk.kty,
    crv: recoveryAuthorityPrivateKey.privateJwk.crv,
    x: recoveryAuthorityPrivateKey.privateJwk.x,
    y: recoveryAuthorityPrivateKey.privateJwk.y
  };
  const record = {
    deviceId, privateKey: fresh.privateKey, publicKeyJwk: fresh.publicKeyJwk,
    fingerprint: fresh.fingerprint,
    signingPrivateKey: fresh.signingPrivateKey,
    signingPublicKeyJwk: fresh.signingPublicKeyJwk,
    signingFingerprint: fresh.signingFingerprint,
    recoveryAuthorityPrivateKey: authorityPrivateKey,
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
    recoveryAuthorityPrivateKey: authorityPrivateKey,
    recoveryAuthorityPublicKeyJwk: authorityPublicKeyJwk,
    recoveryAuthorityFingerprint: await fingerprintSigningPublicKey(authorityPublicKeyJwk),
    status: 'fresh_identity_pending_approval', identityRotated: true,
    historyRestored: false, requiresConversationKeyRestore: true
  };
}

/**
 * Decrypt and validate a device-recovery authorization locally. This does not
 * restore conversation keys or history. Never import the old
 * device's identity keys: create fresh ECDH/ECDSA keys for this device.
 * Registration and trust still require the recovery-authority proof flow.
 */
export async function restoreRecoverableDeviceIdentity({
  deviceId, accountId, backupId, keyVersion, recoveryKit, encryptedBackup,
  label = 'Recovered device', indexedDBImpl
} = {}) {
  assertInputs({ deviceId, accountId, backupId, keyVersion });
  const secret = (await import('./chat-private-recovery-crypto.js?v=e2ee-default-v13')).parseE2EERecoveryKit(recoveryKit);
  try {
    const plaintext = await decryptE2EERecoveryBundle({
      secret, envelope: encryptedBackup,
      expectedContext: { accountId, backupId, keyVersion }
    });
    const decoded = decodeE2EERecoveryBundle(plaintext);
    if (!decoded || decoded.schema !== 2 || decoded.accountId !== accountId ||
        decoded.backupId !== backupId || decoded.keyVersion !== keyVersion ||
        !['device-recovery-authorization-v1', 'private-text-history-and-device-recovery-v1'].includes(decoded.purpose) ||
        !decoded.recoveryAuthorityPrivateKey)
      throw new Error('Recovery bundle does not match the expected recovery format');
    return restoreRecoverableDeviceIdentityFromAuthority({
      deviceId, accountId, backupId, keyVersion,
      recoveryAuthorityPrivateKey: decoded.recoveryAuthorityPrivateKey,
      label, indexedDBImpl
    });
  } finally {
    secret.fill(0);
  }
}

/**
 * Persist a decrypted recovery authority record for this device (after
 * enabling automatic backup with the code, or restoring), so future
 * automatic snapshots carry the same registered authority instead of
 * minting an unregistered one. Stored in the separate authority record
 * with a fresh local wrap key; no retrieved record is re-put.
 */
export async function saveE2EERecoveryAuthorityRecord({ deviceId, backupRecord, indexedDBImpl } = {}) {
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) throw new TypeError('Valid device ID required');
  if (!backupRecord || backupRecord.type !== 'ec-identity-private-jwk' ||
      backupRecord.purpose !== 'device-signing' || !backupRecord.privateJwk?.d)
    throw new TypeError('A valid recovery authority record is required');
  const privateKey = await importRecoverableIdentityPrivateKey(backupRecord);
  const publicKeyJwk = {
    kty: backupRecord.privateJwk.kty, crv: backupRecord.privateJwk.crv,
    x: backupRecord.privateJwk.x, y: backupRecord.privateJwk.y
  };
  const fingerprint = await fingerprintSigningPublicKey(publicKeyJwk);
  const wrapKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv,
    additionalData: encoder.encode('freeupper-e2ee-recovery-authority-local-v1|' + deviceId)
  }, wrapKey, encoder.encode(JSON.stringify(backupRecord)));
  const db = await openDb(indexedDBImpl);
  try {
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority')); return; }
      try {
        tx.objectStore(STORE_NAME).put({
          deviceId: deviceId + ':recovery-authority', forDeviceId: deviceId,
          privateKey, wrapKey, iv, ciphertext, publicKeyJwk, fingerprint,
          createdAt: Date.now()
        });
      } catch (error) {
        reject(friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority'));
        abortQuietly(tx);
        return;
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to persist recovery authority')); } };
      tx.onerror = () => reject(friendlyAutoBackupStorageError(tx.error, 'Unable to persist recovery authority'));
      tx.onabort = () => reject(friendlyAutoBackupStorageError(tx.error, 'Unable to persist recovery authority'));
    });
  } finally { db.close(); }
  return { fingerprint, publicKeyJwk };
}
