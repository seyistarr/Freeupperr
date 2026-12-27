/*
 * FreeUpper E2EE device identity persistence and resumable registration.
 *
 * Private keys are non-extractable WebCrypto CryptoKeys stored by structured
 * clone in IndexedDB. Public metadata is stored beside the key so a retry can
 * prove possession of exactly the same identity. Never overwrite an identity.
 *
 * Safari IDB rule (live iOS backup failure): a CryptoKey retrieved from
 * IndexedDB must NEVER be re-put — Safari throws DataCloneError synchronously
 * re-cloning it, aborting the transaction. Freshly generated keys clone fine.
 * Therefore the identity record is never re-put after retrieval:
 *  - mutable registration state lives in `<id>:identity-state` (plain),
 *  - the signing identity lives in `<id>:signing-identity` (fresh key, or a
 *    plain pointer to the temporary slot when a retrieved key is promoted),
 *  - a promoted retrieved ECDH key is referenced by the plain pointer record
 *    `<id>:ecdh-identity`; loaders resolve the pointer read-only,
 *  - the recovery authority already lives in `<id>:recovery-authority`.
 * Legacy inline signing/authority fields on the identity record are read as
 * fallback only and are never rewritten.
 */
const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 2;
const STORE_NAME = 'device-keys';
const encoder = new TextEncoder();

const signingRecordId = deviceId => deviceId + ':signing-identity';
const stateRecordId = deviceId => deviceId + ':identity-state';
const ecdhPointerId = deviceId => deviceId + ':ecdh-identity';
const authorityRecordId = deviceId => deviceId + ':recovery-authority';
// Plain-data deep copy: retrieved nested objects (e.g. JWKs) are never put
// back as-is; only fresh plain values are written.
const plainCopy = value => value === undefined ? undefined
  : JSON.parse(JSON.stringify(value));

function assertDeviceKey(privateKey) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDH' || privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('deriveBits')) {
    throw new TypeError('A non-extractable P-256 ECDH private CryptoKey is required');
  }
}
function assertSigningKey(privateKey) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDSA' || privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('sign')) {
    throw new Error('Stored signing identity is invalid; refusing replacement');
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
// Multi-record transaction with guarded handlers. `handler(store, api)` runs
// synchronously issuing requests; api.setValue(v) sets the resolved value and
// api.fail(error) aborts with that (friendly) error. getAll issues parallel
// gets and calls back inside the transaction, so check-then-write sequences
// stay atomic without ever re-putting a retrieved record.
async function transact(indexedDBImpl, fallback, handler) {
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, fallback)); return; }
      let value;
      let failure = null;
      const api = {
        setValue(next) { value = next; },
        fail(error) {
          if (!failure) failure = friendlyStorageError(error, fallback);
          abortQuietly(tx);
        },
        getAll(store, keys, callback) {
          const results = new Array(keys.length).fill(null);
          let pending = keys.length;
          if (!pending) { try { callback(results); } catch (error) { api.fail(error); } return; }
          keys.forEach((key, index) => {
            let request;
            try { request = store.get(key); }
            catch (error) { api.fail(error); return; }
            request.onsuccess = () => {
              try {
                results[index] = request.result || null;
                if (--pending === 0 && !failure) callback(results);
              } catch (error) { api.fail(error); }
            };
            request.onerror = () => api.fail(request.error);
          });
        }
      };
      try { handler(tx.objectStore(STORE_NAME), api); }
      catch (error) { api.fail(error); }
      tx.oncomplete = () => {
        if (failure) reject(failure);
        else {
          try { resolve(value); }
          catch (error) { reject(friendlyStorageError(error, fallback)); }
        }
      };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, fallback));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, fallback));
    });
  } finally { db.close(); }
}
async function readRecords(indexedDBImpl, keys) {
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(STORE_NAME, 'readonly'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to read device-key storage')); return; }
      const results = new Array(keys.length).fill(null);
      let failure = null;
      try {
        const store = tx.objectStore(STORE_NAME);
        keys.forEach((key, index) => {
          const request = store.get(key);
          request.onsuccess = () => {
            try { results[index] = request.result || null; }
            catch (error) {
              failure = friendlyStorageError(error, 'Unable to read device-key storage');
              abortQuietly(tx);
            }
          };
          request.onerror = () => {
            failure = friendlyStorageError(request.error, 'Unable to read device-key storage');
            abortQuietly(tx);
          };
        });
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to read device-key storage');
        abortQuietly(tx);
      }
      tx.oncomplete = () => {
        if (failure) reject(failure);
        else {
          try { resolve(results); }
          catch (error) { reject(friendlyStorageError(error, 'Unable to read device-key storage')); }
        }
      };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read device-key storage'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read device-key storage'));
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

/** Legacy low-level API retained for existing callers. It never overwrites a key silently.
 * The key must be freshly generated: a key retrieved from IndexedDB cannot be
 * re-cloned by Safari and the write will fail with a friendly storage error. */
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
  const [record, pointer] = await readRecords(indexedDBImpl, [deviceId, ecdhPointerId(deviceId)]);
  let effective = record;
  if (pointer?.forDeviceId === deviceId && pointer.ecdhRecordId) {
    // Promoted retrieved key: resolve the plain pointer read-only; the key
    // itself is never copied into another record.
    [effective] = await readRecords(indexedDBImpl, [pointer.ecdhRecordId]);
    if (!effective) throw new Error('Promoted device key record is unavailable');
  }
  if (!effective) return null;
  assertDeviceKey(effective.privateKey);
  if (effective.keyAlgorithm !== 'ECDH-P256' || ![1, 2].includes(effective.schemaVersion)) throw new Error('Unsupported device-key record');
  return effective.privateKey;
}
export async function deleteDevicePrivateKey(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  // Refuse to delete a temporary record that a pointer now promotes to the
  // active identity; deleting it would destroy the live key.
  const ownerChecks = [];
  if (deviceId.endsWith('_next')) ownerChecks.push(ecdhPointerId(deviceId.slice(0, -'_next'.length)));
  if (deviceId.endsWith('_sign_next')) ownerChecks.push(signingRecordId(deviceId.slice(0, -'_sign_next'.length)));
  return transact(indexedDBImpl, 'Unable to delete device identity', (store, api) => {
    const keys = [deviceId, signingRecordId(deviceId), ecdhPointerId(deviceId),
      stateRecordId(deviceId), authorityRecordId(deviceId), ...ownerChecks];
    api.getAll(store, keys, records => {
      const [, signing, pointer, , , ...owners] = records;
      for (const owner of owners) {
        if (owner?.ecdhRecordId === deviceId || owner?.signingRecordId === deviceId)
          throw new Error('Temporary key record is now the active device identity; refusing to delete it');
      }
      // Delete cascade: identity plus every separate record bound to it, and
      // any promoted temporary records the pointers reference, so no key
      // material can bind to a later identity reusing this device ID.
      store.delete(deviceId);
      store.delete(signingRecordId(deviceId));
      store.delete(ecdhPointerId(deviceId));
      store.delete(stateRecordId(deviceId));
      store.delete(authorityRecordId(deviceId));
      if (pointer?.ecdhRecordId) store.delete(pointer.ecdhRecordId);
      if (signing?.signingRecordId) store.delete(signing.signingRecordId);
      api.setValue({ deviceId, deleted: true });
    });
  });
}

const LEGACY_SIGNING_BLOCKER =
  'Device signing identity is stored inline on the identity record; rotate the signing identity first so it moves to its own record';
const LEGACY_AUTHORITY_BLOCKER =
  'Recovery authority is stored inline on the identity record; create a new encrypted backup first so it moves to its own record';

/** Preflight for key rotation: fail before any server commit if replacing
 * the ECDH record would have to drop legacy inline key material that has no
 * separate record yet. Signing is not a blocker because rotation replaces
 * (and thereby separates) the signing identity first. */
export async function checkDeviceKeyRotationStorage(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const [existing, authority] = await readRecords(indexedDBImpl,
    [deviceId, authorityRecordId(deviceId)]);
  if (!existing) throw new Error('Cannot rotate a device key that is not stored');
  if (existing.recoveryAuthorityPrivateKey && !authority) throw new Error(LEGACY_AUTHORITY_BLOCKER);
  return { deviceId, ok: true };
}

/** Explicit key replacement for the two-proof rotation protocol only.
 * Fresh key: the identity record is rebuilt from explicit plain fields only
 * (deep-copied metadata, no retrieved CryptoKeys or nested objects).
 * Retrieved key (options.sourceRecordId, rotation recovery): the key cannot
 * be re-cloned on Safari, so only a plain pointer record is written and
 * loaders resolve it to the existing temporary record. */
export async function replaceDevicePrivateKey(deviceId, privateKey, indexedDBImpl, options = {}) {
  assertDeviceId(deviceId);
  assertDeviceKey(privateKey);
  const { sourceRecordId, publicKeyJwk, fingerprint } = options || {};
  if (publicKeyJwk) assertPublicJwk(publicKeyJwk);
  if (fingerprint !== undefined && !/^[a-f0-9]{64}$/.test(fingerprint))
    throw new TypeError('Invalid replacement-key fingerprint');
  const [existing, separateSigning, separateAuthority, pointer] = await readRecords(
    indexedDBImpl, [deviceId, signingRecordId(deviceId), authorityRecordId(deviceId),
      ecdhPointerId(deviceId)]);
  if (!existing && !pointer) throw new Error('Cannot rotate a device key that is not stored');

  if (sourceRecordId) {
    assertDeviceId(sourceRecordId);
    return transact(indexedDBImpl, 'Unable to replace device key', (store, api) => {
      api.getAll(store, [deviceId, ecdhPointerId(deviceId), sourceRecordId],
        ([current, currentPointer, source]) => {
          if (!current && !currentPointer)
            throw new Error('Cannot rotate a device key that is not stored');
          if (!source?.privateKey) throw new Error('Temporary replacement key is unavailable');
          assertDeviceKey(source.privateKey);
          if (currentPointer?.ecdhRecordId !== sourceRecordId) {
            store.put({
              deviceId: ecdhPointerId(deviceId), forDeviceId: deviceId,
              ecdhRecordId: sourceRecordId,
              ...(publicKeyJwk ? { publicKeyJwk: plainCopy(publicKeyJwk) } : {}),
              ...(fingerprint ? { fingerprint } : {}),
              rotatedAt: Date.now()
            });
          }
          api.setValue({ deviceId, replaced: true, promotedSourceRecordId: sourceRecordId });
        });
    });
  }

  if (existing?.signingPrivateKey && !separateSigning) throw new Error(LEGACY_SIGNING_BLOCKER);
  if (existing?.recoveryAuthorityPrivateKey && !separateAuthority)
    throw new Error(LEGACY_AUTHORITY_BLOCKER);
  const effectivePublicKeyJwk = publicKeyJwk || pointer?.publicKeyJwk || existing?.publicKeyJwk;
  const effectiveFingerprint = fingerprint || pointer?.fingerprint || existing?.fingerprint;
  const replacement = {
    deviceId, privateKey, keyAlgorithm: 'ECDH-P256',
    schemaVersion: effectivePublicKeyJwk && effectiveFingerprint ? 2
      : existing?.schemaVersion === 2 ? 2 : 1,
    ...(effectivePublicKeyJwk ? { publicKeyJwk: plainCopy(effectivePublicKeyJwk) } : {}),
    ...(effectiveFingerprint ? { fingerprint: effectiveFingerprint } : {}),
    ...(existing?.label ? { label: String(existing.label) } : {}),
    registrationState: existing?.registrationState || 'pending',
    ...(existing?.savedAt ? { savedAt: existing.savedAt } : {}),
    ...(existing?.recoveryBackupId ? { recoveryBackupId: existing.recoveryBackupId } : {}),
    ...(existing?.recoveryKeyVersion ? { recoveryKeyVersion: existing.recoveryKeyVersion } : {}),
    ...(existing?.recoveryState ? { recoveryState: existing.recoveryState } : {}),
    ...(existing?.recoveryAuthorityFingerprint
      ? { recoveryAuthorityFingerprint: existing.recoveryAuthorityFingerprint } : {}),
    ...(existing?.recoveryAuthorityPublicKeyJwk
      ? { recoveryAuthorityPublicKeyJwk: plainCopy(existing.recoveryAuthorityPublicKeyJwk) } : {}),
    rotatedAt: Date.now()
  };
  return transact(indexedDBImpl, 'Unable to replace device key', (store, api) => {
    api.getAll(store, [deviceId, ecdhPointerId(deviceId)], ([current, currentPointer]) => {
      if ((current?.fingerprint || undefined) !== (existing?.fingerprint || undefined) ||
          (currentPointer?.ecdhRecordId || undefined) !== (pointer?.ecdhRecordId || undefined))
        throw new Error('Device identity changed concurrently; reload device state');
      store.put(replacement);
      // The fresh key now lives on the identity record; drop any promotion
      // pointer so loaders cannot resolve the superseded temporary key.
      if (currentPointer) store.delete(ecdhPointerId(deviceId));
      api.setValue({ deviceId, replaced: true });
    });
  });
}

/**
 * Get the existing device identity or create it exactly once. The read/add
 * occurs in one readwrite transaction, so concurrent tabs converge on the
 * same stored identity. Legacy key-only records are deliberately not replaced.
 * The returned identity merges the separate state record and any promoted-key
 * pointer in memory only; the stored identity record is never re-put.
 */
export async function ensureDeviceIdentity(deviceId, { label = 'This device', indexedDBImpl } = {}) {
  assertDeviceId(deviceId);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  assertDeviceKey(pair.privateKey);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const fingerprint = await fingerprintDevicePublicKey(publicKeyJwk);
  return transact(indexedDBImpl, 'Unable to create device identity', (store, api) => {
    api.getAll(store, [deviceId, stateRecordId(deviceId), ecdhPointerId(deviceId)],
      ([existing, state, pointer]) => {
        if (!existing) {
          const identity = {
            deviceId, privateKey: pair.privateKey, publicKeyJwk, fingerprint,
            label: String(label).trim().slice(0, 80) || 'This device',
            keyAlgorithm: 'ECDH-P256', schemaVersion: 2,
            registrationState: 'pending', savedAt: Date.now()
          };
          store.add(identity);
          api.setValue(identity);
          return;
        }
        const finish = promoted => {
          const effective = { ...existing };
          if (state?.forDeviceId === deviceId && state.registrationState)
            effective.registrationState = state.registrationState;
          if (pointer?.forDeviceId === deviceId && pointer.ecdhRecordId) {
            if (!promoted?.privateKey)
              throw new Error('Promoted device key record is unavailable');
            effective.privateKey = promoted.privateKey;
            if (pointer.publicKeyJwk) effective.publicKeyJwk = pointer.publicKeyJwk;
            if (pointer.fingerprint) effective.fingerprint = pointer.fingerprint;
          }
          assertDeviceKey(effective.privateKey);
          if (!effective.publicKeyJwk || !effective.fingerprint) {
            throw new Error('Legacy device key has no public identity metadata; refusing to replace it');
          }
          assertPublicJwk(effective.publicKeyJwk);
          api.setValue(effective);
        };
        if (pointer?.forDeviceId === deviceId && pointer.ecdhRecordId)
          api.getAll(store, [pointer.ecdhRecordId], ([promoted]) => finish(promoted));
        else finish(null);
      });
  });
}
async function saveIdentityState(identity, registrationState, indexedDBImpl) {
  // Mutable metadata goes to its own plain record; re-putting the retrieved
  // identity (with its CryptoKeys) aborts on Safari.
  const updatedAt = Date.now();
  await withStore('readwrite', store => store.put({
    deviceId: stateRecordId(identity.deviceId), forDeviceId: identity.deviceId,
    registrationState, updatedAt
  }), indexedDBImpl);
  return { ...identity, registrationState, updatedAt };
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

async function validatedSigningIdentity({ privateKey, publicKeyJwk, fingerprint, keyVersion }) {
  assertSigningKey(privateKey);
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v13');
  if (await fingerprintSigningPublicKey(publicKeyJwk) !== fingerprint)
    throw new Error('Stored signing-key fingerprint mismatch');
  return { privateKey, publicKeyJwk, fingerprint, keyVersion: keyVersion || 1 };
}
// Resolve the effective signing identity: separate record first (fresh key or
// plain pointer to a promoted temporary record), legacy inline fields as
// read-only fallback. Never writes anything.
async function resolveSigningIdentity(deviceId, indexedDBImpl) {
  const [identity, separate, pointer] = await readRecords(indexedDBImpl,
    [deviceId, signingRecordId(deviceId), ecdhPointerId(deviceId)]);
  const effectiveFingerprint = pointer?.fingerprint || identity?.fingerprint;
  if (separate) {
    if (separate.forDeviceId !== deviceId || !separate.signingPublicKeyJwk ||
        !separate.signingFingerprint ||
        (!separate.signingPrivateKey && !separate.signingRecordId))
      throw new Error('Stored signing identity is invalid; refusing replacement');
    let privateKey = separate.signingPrivateKey;
    if (!privateKey) {
      const [promoted] = await readRecords(indexedDBImpl, [separate.signingRecordId]);
      if (!promoted?.privateKey || promoted.fingerprint !== separate.signingFingerprint)
        throw new Error('Promoted signing identity record is unavailable or mismatched');
      privateKey = promoted.privateKey;
    }
    return { identity, separate, pointer, effectiveFingerprint, partialLegacy: false,
      signing: await validatedSigningIdentity({
        privateKey, publicKeyJwk: separate.signingPublicKeyJwk,
        fingerprint: separate.signingFingerprint, keyVersion: separate.signingKeyVersion
      }) };
  }
  const legacyFields = [identity?.signingPrivateKey, identity?.signingPublicKeyJwk,
    identity?.signingFingerprint].filter(Boolean).length;
  if (legacyFields === 3) {
    return { identity, separate, pointer, effectiveFingerprint, partialLegacy: false,
      signing: await validatedSigningIdentity({
        privateKey: identity.signingPrivateKey, publicKeyJwk: identity.signingPublicKeyJwk,
        fingerprint: identity.signingFingerprint, keyVersion: identity.signingKeyVersion
      }) };
  }
  return { identity, separate, pointer, effectiveFingerprint,
    partialLegacy: legacyFields > 0, signing: null };
}

/** Ensure an independent non-extractable ECDSA signing identity exists beside
 * the existing ECDH identity. Never regenerate or overwrite an existing key.
 * A newly minted signing key is stored in its own record; the retrieved
 * identity record is never re-put (Safari DataCloneError). */
export async function ensureDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const resolved = await resolveSigningIdentity(deviceId, indexedDBImpl);
  if (!resolved.identity && !resolved.pointer)
    throw new Error('ECDH device identity must exist before signing-key binding');
  if (resolved.signing) {
    const { privateKey, publicKeyJwk, fingerprint } = resolved.signing;
    return { privateKey, publicKeyJwk, fingerprint };
  }
  if (resolved.partialLegacy)
    throw new Error('Stored signing identity is invalid; refusing replacement');
  const { generateDeviceSigningKeyPair } = await import('./chat-private-device-signing.js?v=e2ee-default-v13');
  const pair = await generateDeviceSigningKeyPair();
  return transact(indexedDBImpl, 'Unable to save signing identity', (store, api) => {
    api.getAll(store, [deviceId, signingRecordId(deviceId), ecdhPointerId(deviceId)],
      ([current, currentSeparate, currentPointer]) => {
        const currentFingerprint = currentPointer?.fingerprint || current?.fingerprint;
        if (!current || currentFingerprint !== resolved.effectiveFingerprint)
          throw new Error('ECDH identity changed while binding signing key');
        if (currentSeparate || current.signingPrivateKey ||
            current.signingPublicKeyJwk || current.signingFingerprint)
          throw new Error('Signing identity changed concurrently; reload device state');
        store.put({
          deviceId: signingRecordId(deviceId), forDeviceId: deviceId,
          signingPrivateKey: pair.privateKey,
          signingPublicKeyJwk: plainCopy(pair.publicKeyJwk),
          signingFingerprint: pair.fingerprint,
          signingKeyVersion: 1, signingCreatedAt: Date.now()
        });
        api.setValue({ privateKey: pair.privateKey,
          publicKeyJwk: pair.publicKeyJwk, fingerprint: pair.fingerprint });
      });
  });
}
export async function loadDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const resolved = await resolveSigningIdentity(deviceId, indexedDBImpl);
  return resolved.signing;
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
  // Fresh key only; the JWK is deep-copied so no retrieved nested object is put.
  await withStore('readwrite', store => store.add({ deviceId: key, privateKey: identity.privateKey,
    publicKeyJwk: plainCopy(identity.publicKeyJwk), fingerprint: identity.fingerprint,
    keyAlgorithm: 'ECDSA-P256', schemaVersion: 2, savedAt: Date.now() }), indexedDBImpl);
  return { deviceId: key, stored: true };
}
/** Replace the signing identity in its separate record only. A retrieved
 * temporary key (options.sourceRecordId) is promoted by plain pointer, never
 * re-cloned; a fresh key is stored directly. The identity record, with its
 * retrieved ECDH CryptoKey, is never re-put. */
export async function replaceDeviceSigningIdentity(deviceId, identity, indexedDBImpl, options = {}) {
  assertDeviceId(deviceId);
  if (!identity?.privateKey || identity.privateKey.type !== 'private' ||
      identity.privateKey.extractable !== false || identity.privateKey.algorithm?.name !== 'ECDSA' ||
      identity.privateKey.algorithm?.namedCurve !== 'P-256' ||
      !identity.privateKey.usages?.includes('sign') || !identity.publicKeyJwk ||
      !/^[a-f0-9]{64}$/.test(identity.fingerprint || ''))
    throw new TypeError('Invalid replacement signing key');
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v13');
  if (await fingerprintSigningPublicKey(identity.publicKeyJwk) !== identity.fingerprint)
    throw new Error('Replacement signing-key fingerprint mismatch');
  const { sourceRecordId } = options || {};
  if (sourceRecordId) assertDeviceId(sourceRecordId);
  const [existing, separate] = await readRecords(indexedDBImpl,
    [deviceId, signingRecordId(deviceId)]);
  if (!existing) throw new Error('Cannot rotate a signing identity without its device record');
  const previousVersion = separate?.signingKeyVersion || existing.signingKeyVersion || 1;
  const record = {
    deviceId: signingRecordId(deviceId), forDeviceId: deviceId,
    ...(sourceRecordId
      ? { signingRecordId: sourceRecordId }
      : { signingPrivateKey: identity.privateKey }),
    signingPublicKeyJwk: plainCopy(identity.publicKeyJwk),
    signingFingerprint: identity.fingerprint,
    signingKeyVersion: previousVersion + 1, signingRotatedAt: Date.now()
  };
  const keys = sourceRecordId
    ? [deviceId, signingRecordId(deviceId), sourceRecordId]
    : [deviceId, signingRecordId(deviceId)];
  return transact(indexedDBImpl, 'Unable to replace signing identity', (store, api) => {
    api.getAll(store, keys, ([current, currentSeparate, source]) => {
      if (!current || (current.fingerprint || undefined) !== (existing.fingerprint || undefined) ||
          (currentSeparate?.signingKeyVersion || undefined) !== (separate?.signingKeyVersion || undefined))
        throw new Error('Signing identity changed concurrently; reload device state');
      if (sourceRecordId) {
        if (!source?.privateKey || source.fingerprint !== identity.fingerprint)
          throw new Error('Temporary replacement signing key is unavailable or mismatched');
        assertSigningKey(source.privateKey);
      }
      store.put(record);
      api.setValue({ deviceId, replaced: true,
        ...(sourceRecordId ? { promotedSourceRecordId: sourceRecordId } : {}) });
    });
  });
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
  const { fingerprintSigningPublicKey } = await import('./chat-private-device-signing.js?v=e2ee-default-v13');
  if (await fingerprintSigningPublicKey(record.publicKeyJwk) !== record.fingerprint)
    throw new Error('Temporary signing-key fingerprint mismatch');
  return { privateKey: record.privateKey, publicKeyJwk: record.publicKeyJwk,
    fingerprint: record.fingerprint };
}
export async function deleteTemporaryDeviceSigningIdentity(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const key = deviceId + '_sign_next';
  const [separate] = await readRecords(indexedDBImpl, [signingRecordId(deviceId)]);
  if (separate?.signingRecordId === key)
    throw new Error('Temporary signing identity is now the active signing identity; refusing to delete it');
  await withStore('readwrite', store => store.delete(key), indexedDBImpl);
  return { deviceId, deleted: true };
}
