/*
 * FreeUpper E2EE device-key persistence.
 *
 * Stores only non-extractable WebCrypto private CryptoKeys in IndexedDB.
 * Never serializes keys to JSON, localStorage, sessionStorage, or the network.
 * Registration/trust and server authorization are deliberately separate.
 */
const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 1;
const STORE_NAME = 'device-keys';

function assertDeviceKey(privateKey) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.extractable !== false ||
      privateKey.algorithm?.name !== 'ECDH' ||
      privateKey.algorithm?.namedCurve !== 'P-256' ||
      !privateKey.usages?.includes('deriveBits')) {
    throw new TypeError('A non-extractable P-256 ECDH private CryptoKey is required');
  }
}

function assertDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(deviceId)) {
    throw new TypeError('Invalid device ID');
  }
}

function openDatabase(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable on this device');
  return new Promise((resolve, reject) => {
    const request = indexedDBImpl.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'deviceId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open device-key storage'));
    request.onblocked = () => reject(new Error('Device-key storage upgrade is blocked'));
  });
}

async function withStore(mode, operation, indexedDBImpl) {
  const db = await openDatabase(indexedDBImpl);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      let request;
      let requestResult;
      let operationError = null;
      try {
        request = operation(tx.objectStore(STORE_NAME));
        if (!request || typeof request !== 'object') {
          throw new Error('Invalid IndexedDB request');
        }
        request.onsuccess = () => { requestResult = request.result; };
        request.onerror = () => { operationError = request.error; };
      } catch (error) {
        operationError = error;
        tx.abort();
      }
      tx.oncomplete = () => resolve(requestResult);
      tx.onerror = () => reject(operationError || tx.error || new Error('Device-key transaction failed'));
      tx.onabort = () => reject(operationError || tx.error || new Error('Device-key transaction aborted'));
    });
  } finally {
    db.close();
  }
}

/**
 * Persist the browser-generated private CryptoKey as a structured-clone value.
 * CryptoKey must be non-extractable. Public JWK registration is a separate,
 * authenticated operation and is intentionally not performed by this module.
 */
export async function saveDevicePrivateKey(deviceId, privateKey, indexedDBImpl) {
  assertDeviceId(deviceId);
  assertDeviceKey(privateKey);
  await withStore('readwrite', store => store.put({
    deviceId,
    privateKey,
    keyAlgorithm: 'ECDH-P256',
    schemaVersion: 1,
    savedAt: Date.now()
  }), indexedDBImpl);
  return { deviceId, stored: true };
}

export async function loadDevicePrivateKey(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  const record = await withStore('readonly', store => store.get(deviceId), indexedDBImpl);
  if (!record) return null;
  assertDeviceKey(record.privateKey);
  if (record.keyAlgorithm !== 'ECDH-P256' || record.schemaVersion !== 1) {
    throw new Error('Unsupported device-key record');
  }
  return record.privateKey;
}

export async function deleteDevicePrivateKey(deviceId, indexedDBImpl) {
  assertDeviceId(deviceId);
  await withStore('readwrite', store => store.delete(deviceId), indexedDBImpl);
  return { deviceId, deleted: true };
}
