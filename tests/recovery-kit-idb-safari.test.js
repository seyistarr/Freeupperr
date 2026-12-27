import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ensureE2EERecoveryAuthority } from '../chat-private-device-recovery-lifecycle.js';

// Regression: Settings "Create encrypted backup" on Safari iOS failed with
// "IDBTransaction will abort due to uncaught exception in an event handler".
// ensureE2EERecoveryAuthority spread the retrieved identity record (with its
// CryptoKeys) into store.put inside get.onsuccess; Safari throws
// synchronously re-cloning CryptoKeys retrieved from IndexedDB, aborting the
// transaction. This fake IndexedDB simulates that Safari behaviour:
//  (a) put/add throws DataCloneError synchronously if the record contains a
//      key object that was retrieved from IDB (or seeded as retrieved), and
//  (b) an uncaught throw inside onsuccess aborts the transaction, rejecting
//      with Safari's abort text.
const SAFARI_ABORT_TEXT =
  'IDBTransaction will abort due to uncaught exception in an event handler';

function isKeyObject(value) {
  return (typeof CryptoKey !== 'undefined' && value instanceof CryptoKey) ||
    value?.__retrievedFromIdb === true;
}

class FakeSafariIndexedDB {
  constructor() {
    this.stores = new Map(); // storeName -> Map(key -> record)
    this.keyPaths = new Map();
    this.retrievedKeys = new WeakSet();
    this.failNextPutWithCloneError = false;
  }

  seed(storeName, record) {
    if (!this.stores.has(storeName)) this.stores.set(storeName, new Map());
    this.stores.get(storeName).set(record.deviceId, record);
  }

  stored(storeName, key) {
    return this.stores.get(storeName)?.get(key) || null;
  }

  assertCloneable(record) {
    if (this.failNextPutWithCloneError) {
      this.failNextPutWithCloneError = false;
      throw new DOMException('The object can not be cloned.', 'DataCloneError');
    }
    const visit = value => {
      if (!value || typeof value !== 'object') return;
      if (isKeyObject(value) && (value.__retrievedFromIdb === true || this.retrievedKeys.has(value)))
        throw new DOMException('The object can not be cloned.', 'DataCloneError');
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return;
      for (const nested of Object.values(value)) visit(nested);
    };
    visit(record);
  }

  markRetrieved(record) {
    if (!record || typeof record !== 'object') return record;
    for (const value of Object.values(record))
      if (isKeyObject(value)) this.retrievedKeys.add(value);
    return { ...record };
  }

  open(name, version) {
    const request = { result: null, error: null, transaction: null,
      onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    const db = new FakeDb(this);
    request.result = db;
    queueMicrotask(() => {
      try {
        request.transaction = { abort() {}, objectStore: storeName => db.transaction(storeName).objectStore(storeName) };
        request.onupgradeneeded?.({ oldVersion: 0, newVersion: version });
        request.onsuccess?.();
      } catch (error) {
        request.error = error;
        request.onerror?.();
      }
    });
    return request;
  }
}

class FakeDb {
  constructor(fake) {
    this.fake = fake;
    this.objectStoreNames = { contains: name => fake.stores.has(name) };
  }
  createObjectStore(name, { keyPath }) {
    if (!this.fake.stores.has(name)) this.fake.stores.set(name, new Map());
    this.fake.keyPaths.set(name, keyPath);
    return {};
  }
  transaction(storeNames) { return new FakeTx(this.fake, storeNames); }
  close() {}
}

class FakeTx {
  constructor(fake, storeNames) {
    this.fake = fake;
    this.storeNames = Array.isArray(storeNames) ? storeNames : [storeNames];
    this.pending = 0;
    this.finished = false;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
  }
  objectStore(name) {
    if (!this.storeNames.includes(name)) throw new DOMException('Store not in transaction', 'NotFoundError');
    return new FakeStore(this.fake, this, name);
  }
  abort() {
    if (this.finished) return;
    this.finished = true;
    if (!this.error) this.error = new DOMException('The transaction was aborted', 'AbortError');
    queueMicrotask(() => this.onabort?.());
  }
  requestDone() {
    if (--this.pending === 0 && !this.finished) {
      queueMicrotask(() => {
        if (this.pending === 0 && !this.finished) {
          this.finished = true;
          this.oncomplete?.();
        }
      });
    }
  }
  dispatch(request, produce) {
    this.pending++;
    queueMicrotask(() => {
      if (this.finished) { this.requestDone(); return; }
      try {
        request.result = produce();
      } catch (error) {
        request.error = error;
        try { request.onerror?.(); } catch { /* handler throw still aborts below */ }
        this.error = error;
        this.requestDone();
        this.abort();
        return;
      }
      try {
        request.onsuccess?.();
      } catch {
        // Safari: uncaught exception in an event handler aborts the tx.
        this.error = new Error(SAFARI_ABORT_TEXT);
        this.requestDone();
        this.abort();
        return;
      }
      this.requestDone();
    });
    return request;
  }
}

class FakeStore {
  constructor(fake, tx, name) {
    this.fake = fake;
    this.tx = tx;
    this.name = name;
    if (!fake.stores.has(name)) fake.stores.set(name, new Map());
  }
  get(key) {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    return this.tx.dispatch(request, () => {
      const record = this.fake.stores.get(this.name).get(key);
      return record ? this.fake.markRetrieved(record) : undefined;
    });
  }
  put(record) {
    this.fake.assertCloneable(record); // synchronous, like Safari
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    return this.tx.dispatch(request, () => {
      this.fake.stores.get(this.name).set(record[this.fake.keyPaths.get(this.name) || 'deviceId'], record);
      return record.deviceId;
    });
  }
  add(record) {
    this.fake.assertCloneable(record); // synchronous, like Safari
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    return this.tx.dispatch(request, () => {
      const key = record[this.fake.keyPaths.get(this.name) || 'deviceId'];
      if (this.fake.stores.get(this.name).has(key))
        throw new DOMException('Key already exists', 'ConstraintError');
      this.fake.stores.get(this.name).set(key, record);
      return key;
    });
  }
  delete(key) {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    return this.tx.dispatch(request, () => { this.fake.stores.get(this.name).delete(key); });
  }
}

const DEVICE_ID = 'device_identifier_123456';
const STORE = 'device-keys';
const AUTHORITY_ID = DEVICE_ID + ':recovery-authority';

function seedIdentity(fake, extra = {}) {
  const identity = {
    deviceId: DEVICE_ID,
    privateKey: { type: 'private', __retrievedFromIdb: true },
    signingPrivateKey: { type: 'private', __retrievedFromIdb: true },
    signingPublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
    fingerprint: 'identity-fingerprint',
    ...extra
  };
  fake.seed(STORE, identity);
  return identity;
}

test('fake IDB reproduces the Safari abort for the old spread-put pattern', async () => {
  const fake = new FakeSafariIndexedDB();
  seedIdentity(fake);
  const db = await new Promise((resolve, reject) => {
    const request = fake.open('freeupper-e2ee-device-keys', 2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const abortError = await new Promise(resolve => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(DEVICE_ID);
    get.onsuccess = () => { store.put({ ...get.result, extra: true }); }; // uncaught DataCloneError
    tx.onabort = () => resolve(tx.error);
    tx.oncomplete = () => resolve(null);
  });
  assert.equal(abortError?.message, SAFARI_ABORT_TEXT);
});

test('rotate succeeds under Safari clone rules and stores a separate fresh-only record', async () => {
  const fake = new FakeSafariIndexedDB();
  const identity = seedIdentity(fake);
  const first = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true
  });
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.backupRecord.type, 'ec-identity-private-jwk');
  // Identity record untouched: never spread/re-put, no inline authority fields.
  assert.equal(fake.stored(STORE, DEVICE_ID), identity);
  assert.equal(identity.recoveryAuthorityPrivateKey, undefined);
  const stored = fake.stored(STORE, AUTHORITY_ID);
  assert.ok(stored, 'separate authority record stored');
  assert.equal(stored.forDeviceId, DEVICE_ID);
  assert.equal(stored.fingerprint, first.fingerprint);
  assert.deepEqual(Object.keys(stored).sort(), [
    'ciphertext', 'createdAt', 'deviceId', 'fingerprint', 'forDeviceId',
    'iv', 'privateKey', 'publicKeyJwk', 'wrapKey'
  ]);

  // Second call loads the separate record (its keys are now retrieved-from-IDB).
  const loaded = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: false
  });
  assert.equal(loaded.fingerprint, first.fingerprint);
  assert.deepEqual(loaded.backupRecord, first.backupRecord);

  // Rotate replaces it with a fresh authority despite retrieved keys.
  const rotated = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true
  });
  assert.notEqual(rotated.fingerprint, first.fingerprint);
  assert.equal(fake.stored(STORE, AUTHORITY_ID).fingerprint, rotated.fingerprint);
  assert.equal(fake.stored(STORE, DEVICE_ID), identity);
});

test('legacy inline authority is read as fallback, then rotate moves to separate record', async () => {
  const source = new FakeSafariIndexedDB();
  seedIdentity(source);
  const minted = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: source, rotate: true
  });
  const separate = source.stored(STORE, AUTHORITY_ID);

  const legacy = new FakeSafariIndexedDB();
  seedIdentity(legacy, {
    recoveryAuthorityPrivateKey: separate.privateKey,
    recoveryAuthorityWrapKey: separate.wrapKey,
    recoveryAuthorityBackupIv: separate.iv,
    recoveryAuthorityBackupCiphertext: separate.ciphertext,
    recoveryAuthorityPublicKeyJwk: separate.publicKeyJwk,
    recoveryAuthorityFingerprint: separate.fingerprint
  });
  const loaded = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: legacy, rotate: false
  });
  assert.equal(loaded.fingerprint, minted.fingerprint);
  assert.deepEqual(loaded.backupRecord, minted.backupRecord);

  const rotated = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: legacy, rotate: true
  });
  assert.notEqual(rotated.fingerprint, minted.fingerprint);
  assert.equal(legacy.stored(STORE, AUTHORITY_ID).fingerprint, rotated.fingerprint);
});

test('forced clone failure rejects friendly, without raw IDBTransaction text', async () => {
  const fake = new FakeSafariIndexedDB();
  seedIdentity(fake);
  fake.failNextPutWithCloneError = true;
  await assert.rejects(
    ensureE2EERecoveryAuthority({ deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true }),
    error => {
      assert.equal(error.message, 'Unable to persist recovery authority');
      assert.doesNotMatch(error.message, /IDBTransaction|DataCloneError/);
      assert.equal(error.cause?.name, 'DataCloneError');
      return true;
    }
  );
  assert.equal(fake.stored(STORE, AUTHORITY_ID), null);
});

test('settings backup/restore never surfaces raw error.message', async () => {
  const settings = await readFile(new URL('../settings.js', import.meta.url), 'utf8');
  assert.ok(!settings.includes("'Backup failed: ' + (error"));
  assert.ok(!settings.includes("'Restore failed: ' + (error"));
  assert.ok(settings.includes('friendlyBackupError(error, \'create\')'));
  assert.ok(settings.includes('friendlyBackupError(error, \'restore\')'));
  assert.ok(settings.includes('console.error(\'Encrypted backup \' + action + \' failed:\', error)'));
});

test('lifecycle never spreads a retrieved record into put', async () => {
  const source = await readFile(
    new URL('../chat-private-device-recovery-lifecycle.js', import.meta.url), 'utf8');
  assert.ok(!/store\.put\(\{\s*\.\.\./.test(source));
  assert.ok(source.includes("deviceId + ':recovery-authority'"));
});
