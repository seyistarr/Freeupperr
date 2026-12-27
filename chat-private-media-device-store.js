/*
 * FreeUpper E2EE device identity persistence and resumable registration.
 *
 * Private keys are non-extractable WebCrypto CryptoKeys stored by structured
 * clone in IndexedDB. Public metadata is stored beside the key so a retry can
 * prove possession of exactly the same identity. Never overwrite an identity.
 */
const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 2;
const STORE_NAME = 'device-keys';
const encoder = new TextEncoder();

function assertDeviceKey(privateKey) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDH' || privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('deriveBits')) {
    throw new TypeError('A non-extractable P-256 ECDH private CryptoKey is required');
  }
}
function assertDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(deviceId)) {
    throw new TypeError('Invalid device ID');
  }
}
function assertPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || 'd' in jwk) {
    throw new TypeError('A public P-256 JWK without private material is required');
  }
}

// Safari can throw synchronously (e.g. DataCloneError re-cloning a CryptoKey
// retrieved from IndexedDB) inside an event handler; uncaught, that aborts
// the transaction with raw "IDBTransaction will abort..." text. Every handler
// below is guarded and raw storage errors are replaced with friendly copy,
// keeping the original on `cause` for console diagnostics.
const RAW_IDB_ERROR_NAMES = new Set(['AbortError', 'ConstraintError', 'DataCloneError',
  'DataError', 'InvalidStateError', 'NotFoundError', 'QuotaExceededError',
  'ReadOnlyError', 'TransactionInactiveError', 'VersionError']);
function friendlyStorageError(error, fallback) {
  const message = String(error?.message || error || '');
  if (error instanceof Error && !RAW_IDB_ERROR_NAMES.has(error.name) &&
      !/IDBTransaction|DataCloneError/i.test(message)) return error;
  const friendly = new Error(fallback);
  if (error) friendly.cause = error;
  return friendly;
}
function abortQuietly(tx) { try { tx.abort(); } catch { /* already finished */ } }
function openDatabase(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable on this device');
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBImpl.open(DB_NAME, DB_VERSION); }
    catch (error) { reject(friendlyStorageError(error, 'Unable to open device-key storage')); return; }
    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'deviceId' });
      } catch (error) {
        abortQuietly(request.transaction);
        reject(friendlyStorageError(error, 'Unable to open device-key storage'));
      }
    };
    request.onsuccess = () => {
      try { resolve(request.result); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to open device-key storage')); }
    };
    request.onerror = () => reject(friendlyStorageError(request.error, 'Unable to open device-key storage'));
    request.onblocked = () => reject(new Error('Device-key storage upgrade is blocked'));
  });
}
async function withStore(mode, operation, indexedDBImpl) {
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, mode); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to access device-key storage')); return; }
      let result;
      let operationError = null;
      try {
        const request = operation(tx.objectStore(STORE_NAME));
        if (!request || typeof request !== 'object') throw new Error('Invalid IndexedDB request');
        request.onsuccess = () => {
          try { result = request.result; }
          catch (error) {
            operationError = friendlyStorageError(error, 'Unable to access device-key storage');
            abortQuietly(tx);
          }
        };
        request.onerror = () => {
          operationError = friendlyStorageError(request.error, 'Unable to access device-key storage');
        };
      } catch (error) {
        operationError = friendlyStorageError(error, 'Unable to access device-key storage');
        abortQuietly(tx);
      }
      tx.oncomplete = () => {
        try { resolve(result); }
        catch (error) { reject(friendlyStorageError(error, 'Unable to access device-key storage')); }
      };
      tx.onerror = () => reject(operationError || friendlyStorageError(tx.error, 'Unable to access device-key storage'));
      tx.onabort = () => reject(operationError || friendlyStorageError(tx.error, 'Unable to access device-key storage'));
    });
  } finally { db.close(); }
}
async function fingerprintDevicePublicKey(publicKeyJwk) {
  assertPublicJwk(publicKeyJwk);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty, x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
function base64url(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
async function createProof(privateKey, challenge) {
  assertDeviceKey(privateKey);
  if (!challenge || !challenge.challengeId || !challenge.accountId || !challenge.deviceId ||
      !challenge.nonce || !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now()) {
    throw new Error('Invalid or expired device verification challenge');
  }
  assertPublicJwk(challenge.serverPublicKeyJwk);
  const serverPublic = await crypto.subtle.importKey('jwk', challenge.serverPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: serverPublic }, privateKey, 256);
  const salt = await crypto.subtle.digest('SHA-256', encoder.encode(challenge.nonce));
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: encoder.encode('freeupper-device-possession-v1|' + challenge.accountId + '|' +
      challenge.deviceId + '|' + challenge.challengeId)
  }, material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  const payload = encoder.encode(['freeupper-device-proof-v1', challenge.challengeId,
    challenge.accountId, challenge.deviceId, challenge.nonce, String(challenge.expiresAt)].join('|'));
  return { challengeId: challenge.challengeId, proof: base64url(await crypto.subtle.sign('HMAC', key, payload)) };
}

/** Legacy low-level API retained for existing callers. It never overwrites a key silently. */
export async function saveDevicePrivateKey(deviceId, privateKey, indexedDBImpl) {
  assertDeviceId(deviceId);
  assertDeviceKey(privateKey);
  const existing = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (existing) throw new Error('Device identity already exists; refusing to replace its private key');
  await withStore('readwrite', store => store.add({
    deviceId, privateKey, keyAlgorithm: 'ECDH-P256', schemaVersion: 1, savedAt: Date.now()
  }), indexedDBImpl);
  return { deviceId, stored: true };
}
export async function loadDevicePrivateKey(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const record = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!record) return null;
  assertDeviceKey(record.privateKey);
  if (record.keyAlgorithm !== 'ECDH-P256' || ![1, 2].includes(record.schemaVersion)) throw new Error('Unsupported device-key record');
  return record.privateKey;
}
export async function deleteDevicePrivateKey(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const db = await openDatabase(indexedDBImpl);
  try {
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to delete device identity')); return; }
      let failure;
      try {
        const store = tx.objectStore(STORE_NAME);
        store.delete(deviceId);
        // The recovery authority is a separate record keyed off the device;
        // remove it with the identity so it can never bind to a later one.
        store.delete(deviceId + ':recovery-authority');
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to delete device identity');
        abortQuietly(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyStorageError(error, 'Unable to delete device identity')); } };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to delete device identity'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to delete device identity'));
    });
  } finally { db.close(); }
  return { deviceId, deleted: true };
}

/** Explicit key replacement for the two-proof rotation protocol only. */
export async function replaceDevicePrivateKey(deviceId, privateKey, indexedDBImpl) {
  assertDeviceId(deviceId);
  assertDeviceKey(privateKey);
  const existing = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!existing) throw new Error('Cannot rotate a device key that is not stored');
  const replacement = {
    ...existing, privateKey, keyAlgorithm: 'ECDH-P256',
    schemaVersion: existing.schemaVersion === 2 ? 2 : 1,
    rotatedAt: Date.now()
  };
  await withStore('readwrite', store => store.put(replacement), indexedDBImpl);
  return { deviceId, replaced: true };
}

/**
 * Get the existing device identity or create it exactly once. The read/add
 * occurs in one readwrite transaction, so concurrent tabs converge on the
 * same stored identity. Legacy key-only records are deliberately not replaced.
 */
export async function ensureDeviceIdentity(deviceId, { label = 'This device', indexedDBImpl } = {}) {
  assertDeviceId(deviceId);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  assertDeviceKey(pair.privateKey);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const fingerprint = await fingerprintDevicePublicKey(publicKeyJwk);
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to create device identity')); return; }
      let identity;
      let operationError;
      try {
        const store = tx.objectStore(STORE_NAME);
        const get = store.get(deviceId);
        get.onsuccess = () => {
          try {
            const existing = get.result;
            if (existing) {
              assertDeviceKey(existing.privateKey);
              if (!existing.publicKeyJwk || !existing.fingerprint) {
                throw new Error('Legacy device key has no public identity metadata; refusing to replace it');
              }
              assertPublicJwk(existing.publicKeyJwk);
              identity = existing;
              return;
            }
            identity = {
              deviceId, privateKey: pair.privateKey, publicKeyJwk, fingerprint,
              label: String(label).trim().slice(0, 80) || 'This device',
              keyAlgorithm: 'ECDH-P256', schemaVersion: 2,
              registrationState: 'pending', savedAt: Date.now()
            };
            store.add(identity);
          } catch (error) {
            operationError = friendlyStorageError(error, 'Unable to create device identity');
            abortQuietly(tx);
          }
        };
        get.onerror = () => {
          operationError = friendlyStorageError(get.error, 'Unable to create device identity');
          abortQuietly(tx);
        };
      } catch (error) {
        operationError = friendlyStorageError(error, 'Unable to create device identity');
        abortQuietly(tx);
      }
      tx.oncomplete = () => {
        try { resolve(identity); }
        catch (error) { reject(friendlyStorageError(error, 'Unable to create device identity')); }
      };
      tx.onerror = () => reject(operationError || friendlyStorageError(tx.error, 'Unable to create device identity'));
      tx.onabort = () => reject(operationError || friendlyStorageError(tx.error, 'Unable to create device identity'));
    });
  } finally { db.close(); }
}
async function saveIdentityState(identity, registrationState, indexedDBImpl) {
  const updated = { ...identity, registrationState, updatedAt: Date.now() };
  await withStore('readwrite', store => store.put(updated), indexedDBImpl);
  return updated;
}

/**
 * Register or resume the exact locally persisted identity with e2ee-devices.
 * If the server already has the device, its public-key fingerprint must match.
 * Transport failures never delete or replace the local private key.
 */
export async function registerDeviceIdentity({
  deviceId, accessToken, supabaseUrl, label = 'This device',
  fetchImpl = globalThis.fetch, indexedDBImpl
} = {}) {
  assertDeviceId(deviceId);
  if (!accessToken || !supabaseUrl || typeof fetchImpl !== 'function') throw new TypeError('Authenticated registration configuration is required');
  const identity = await ensureDeviceIdentity(deviceId, { label, indexedDBImpl });
  const endpoint = supabaseUrl.replace(/\/$/, '') + '/functions/v1/e2ee-devices';
  const request = async body => {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), cache: 'no-store'
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    return { response, payload };
  };
  const existing = async () => {
    const { response, payload } = await request({ action: 'list' });
    if (!response.ok) throw new Error(payload.error || 'Unable to confirm device registration');
    const match = (payload.devices || []).find(device => device.device_id === deviceId);
    if (!match) return null;
    if (match.fingerprint !== identity.fingerprint) {
      throw new Error('Device identity conflict: server key does not match this browser key; refusing replacement');
    }
    return match;
  };

  let challengeResult;
  try {
    challengeResult = await request({
      action: 'challenge', operation: 'register', deviceId,
      publicKeyJwk: identity.publicKeyJwk, fingerprint: identity.fingerprint
    });
  } catch (error) {
    await saveIdentityState(identity, 'pending', indexedDBImpl);
    throw error;
  }
  if (challengeResult.response.status === 409) {
    const match = await existing();
    if (match) {
      await saveIdentityState(identity, 'registered', indexedDBImpl);
      return { deviceId, fingerprint: identity.fingerprint, status: 'already_registered' };
    }
  }
  if (!challengeResult.response.ok || !challengeResult.payload.challenge) {
    throw new Error(challengeResult.payload.error || 'Unable to start device registration');
  }
  const challenge = challengeResult.payload.challenge;
  const proof = await createProof(identity.privateKey, challenge);
  let verification;
  try {
    verification = await request({ action: 'verify', proofs: [proof], label: identity.label });
  } catch (error) {
    await saveIdentityState(identity, 'pending', indexedDBImpl);
    throw error;
  }
  if (!verification.response.ok) {
    // A response can be lost after the server commits registration. Reconcile
    // with the authoritative directory before reporting failure or retrying.
    const match = await existing();
    if (match) {
      await saveIdentityState(identity, 'registered', indexedDBImpl);
      return { deviceId, fingerprint: identity.fingerprint, status: 'already_registered' };
    }
    throw new Error(verification.payload.error || 'Device registration was not confirmed');
  }
  await saveIdentityState(identity, 'registered', indexedDBImpl);
  return { deviceId, fingerprint: identity.fingerprint, status: verification.payload.status || 'trusted' };
}

/** Ensure an independent non-extractable ECDSA signing identity exists beside
 * the existing ECDH identity. Never regenerate or overwrite an existing key. */
export async function ensureDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const record = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!record) throw new Error('ECDH device identity must exist before signing-key binding');
  if (record.signingPrivateKey && record.signingPublicKeyJwk && record.signingFingerprint) {
    if (record.signingPrivateKey.type !== 'private' || record.signingPrivateKey.extractable !== false ||
        record.signingPrivateKey.algorithm?.name !== 'ECDSA' ||
        record.signingPrivateKey.algorithm?.namedCurve !== 'P-256' ||
        !record.signingPrivateKey.usages?.includes('sign'))
      throw new Error('Stored signing identity is invalid; refusing replacement');
    const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v9');
    if (await fingerprintSigningPublicKey(record.signingPublicKeyJwk) !== record.signingFingerprint)
      throw new Error('Stored signing-key fingerprint mismatch');
    return { privateKey: record.signingPrivateKey, publicKeyJwk: record.signingPublicKeyJwk,
      fingerprint: record.signingFingerprint };
  }
  const { generateDeviceSigningKeyPair } = await import('./chat-private-device-signing.js?v=e2ee-default-v9');
  const pair = await generateDeviceSigningKeyPair();
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to save signing identity')); return; }
      let identity;
      let failure;
      try {
        const store = tx.objectStore(STORE_NAME);
        const get = store.get(deviceId);
        get.onsuccess = () => {
          try {
            const current = get.result;
            if (!current || current.fingerprint !== record.fingerprint) {
              failure = new Error('ECDH identity changed while binding signing key');
              abortQuietly(tx); return;
            }
            if (current.signingPrivateKey || current.signingPublicKeyJwk || current.signingFingerprint) {
              failure = new Error('Signing identity changed concurrently; reload device state');
              abortQuietly(tx); return;
            }
            identity = { ...current, signingPrivateKey: pair.privateKey,
              signingPublicKeyJwk: pair.publicKeyJwk, signingFingerprint: pair.fingerprint,
              signingKeyVersion: 1, schemaVersion: 2, signingCreatedAt: Date.now() };
            store.put(identity);
          } catch (error) {
            failure = friendlyStorageError(error, 'Unable to save signing identity');
            abortQuietly(tx);
          }
        };
        get.onerror = () => {
          failure = friendlyStorageError(get.error, 'Unable to save signing identity');
          abortQuietly(tx);
        };
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to save signing identity');
        abortQuietly(tx);
      }
      tx.oncomplete = () => {
        try {
          resolve({ privateKey: identity.signingPrivateKey,
            publicKeyJwk: identity.signingPublicKeyJwk, fingerprint: identity.signingFingerprint });
        } catch (error) { reject(friendlyStorageError(error, 'Unable to save signing identity')); }
      };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to save signing identity'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to save signing identity'));
    });
  } finally { db.close(); }
}
export async function loadDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const record = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!record?.signingPrivateKey || !record?.signingPublicKeyJwk || !record?.signingFingerprint) return null;
  if (record.signingPrivateKey.type !== 'private' || record.signingPrivateKey.extractable !== false ||
      record.signingPrivateKey.algorithm?.name !== 'ECDSA' ||
      record.signingPrivateKey.algorithm?.namedCurve !== 'P-256' ||
      !record.signingPrivateKey.usages?.includes('sign'))
    throw new Error('Stored signing key is not a non-extractable P-256 ECDSA key');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v9');
  if (await fingerprintSigningPublicKey(record.signingPublicKeyJwk) !== record.signingFingerprint)
    throw new Error('Stored signing-key fingerprint mismatch');
  return { privateKey: record.signingPrivateKey, publicKeyJwk: record.signingPublicKeyJwk,
    fingerprint: record.signingFingerprint, keyVersion: record.signingKeyVersion || 1 };
}
export async function saveTemporaryDeviceSigningIdentity(deviceId, identity, indexedDBImpl) {
  assertDeviceId(deviceId);
  if (!identity?.privateKey || identity.privateKey.type !== 'private' ||
      identity.privateKey.extractable !== false || identity.privateKey.algorithm?.name !== 'ECDSA' ||
      identity.privateKey.algorithm?.namedCurve !== 'P-256' ||
      !identity.privateKey.usages?.includes('sign') || !identity.publicKeyJwk ||
      !/^[a-f0-9]{64}$/.test(identity.fingerprint || ''))
    throw new TypeError('Invalid temporary signing identity');
  const key = deviceId + '_sign_next';
  if (key.length > 128) throw new Error('Device ID is too long for signing-key rotation');
  const existing = await withStore('readonly', store => store.get(key), indexedDBImpl);
  if (existing) throw new Error('A signing rotation recovery key already exists');
  await withStore('readwrite', store => store.add({ deviceId: key, privateKey: identity.privateKey,
    publicKeyJwk: identity.publicKeyJwk, fingerprint: identity.fingerprint,
    keyAlgorithm: 'ECDSA-P256', schemaVersion: 2, savedAt: Date.now() }), indexedDBImpl);
  return { deviceId: key, stored: true };
}
export async function replaceDeviceSigningIdentity(deviceId, identity, indexedDBImpl) {
  assertDeviceId(deviceId);
  if (!identity?.privateKey || identity.privateKey.type !== 'private' ||
      identity.privateKey.extractable !== false || identity.privateKey.algorithm?.name !== 'ECDSA' ||
      identity.privateKey.algorithm?.namedCurve !== 'P-256' ||
      !identity.privateKey.usages?.includes('sign') || !identity.publicKeyJwk ||
      !/^[a-f0-9]{64}$/.test(identity.fingerprint || ''))
    throw new TypeError('Invalid replacement signing key');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v9');
  if (await fingerprintSigningPublicKey(identity.publicKeyJwk) !== identity.fingerprint)
    throw new Error('Replacement signing-key fingerprint mismatch');
  const existing = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!existing) throw new Error('Cannot rotate a signing identity without its device record');
  await withStore('readwrite', store => store.put({ ...existing,
    signingPrivateKey: identity.privateKey, signingPublicKeyJwk: identity.publicKeyJwk,
    signingFingerprint: identity.fingerprint,
    signingKeyVersion: (existing.signingKeyVersion || 1) + 1, signingRotatedAt: Date.now() }), indexedDBImpl);
  return { deviceId, replaced: true };
}
export async function loadTemporaryDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const key = deviceId + '_sign_next';
  const record = await withStore('readonly', store => store.get(key), indexedDBImpl);
  if (!record) return null;
  if (!record.privateKey || record.privateKey.type !== 'private' ||
      record.privateKey.extractable !== false || record.privateKey.algorithm?.name !== 'ECDSA' ||
      record.privateKey.algorithm?.namedCurve !== 'P-256' ||
      !record.privateKey.usages?.includes('sign') || !record.publicKeyJwk ||
      !/^[a-f0-9]{64}$/.test(record.fingerprint || ''))
    throw new Error('Temporary signing identity is invalid');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v9');
  if (await fingerprintSigningPublicKey(record.publicKeyJwk) !== record.fingerprint)
    throw new Error('Temporary signing-key fingerprint mismatch');
  return { privateKey: record.privateKey, publicKeyJwk: record.publicKeyJwk,
    fingerprint: record.fingerprint };
}
export async function deleteTemporaryDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  await withStore('readwrite', store => store.delete(deviceId + '_sign_next'), indexedDBImpl);
  return { deviceId, deleted: true };
}
