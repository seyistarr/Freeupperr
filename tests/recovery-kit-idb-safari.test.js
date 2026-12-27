import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ensureE2EERecoveryAuthority } from '../chat-private-device-recovery-lifecycle.js';
import {
  ensureDeviceIdentity, ensureDeviceSigningIdentity, loadDeviceSigningIdentity,
  loadDevicePrivateKey, saveDevicePrivateKey, replaceDevicePrivateKey,
  replaceDeviceSigningIdentity, saveTemporaryDeviceSigningIdentity,
  loadTemporaryDeviceSigningIdentity, deleteTemporaryDeviceSigningIdentity,
  deleteDevicePrivateKey, registerDeviceIdentity, checkDeviceKeyRotationStorage
} from '../chat-private-media-device-store.js';
import { generateDeviceSigningKeyPair } from '../chat-private-device-signing.js';
import { fingerprintDevicePublicKey } from '../chat-private-media-device-proof.js';
import { encryptPrivateText } from '../chat-private-text-crypto.js';
import { signPrivateTextPayload } from '../chat-private-text-signatures.js';
import { persistRestoredPrivateTextHistoryKeys, loadRestoredPrivateTextHistoryKey }
  from '../chat-private-text-history-backup.js';
import { createAndStorePrivateTextHistoryBackup } from '../chat-private-text-client.js';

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
    this.dbVersions = new Map();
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
        // Like real IndexedDB, upgrade fires only on first open / version bump.
        const oldVersion = this.dbVersions.get(name) || 0;
        if (version > oldVersion) {
          this.dbVersions.set(name, version);
          request.onupgradeneeded?.({ oldVersion, newVersion: version });
        }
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

// ---- Fix-all: every remaining retrieved-record re-put site ----
// Each test below runs against the fake Safari IDB above, where putting a
// record containing a retrieved CryptoKey throws DataCloneError synchronously.

async function seedRealIdentity(fake, deviceId = DEVICE_ID) {
  const identity = await ensureDeviceIdentity(deviceId, { indexedDBImpl: fake });
  return { identity, stored: fake.stored(STORE, deviceId) };
}

test('ensureDeviceSigningIdentity stores a separate fresh record, identity untouched', async () => {
  const fake = new FakeSafariIndexedDB();
  const { stored } = await seedRealIdentity(fake);
  const signing = await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  assert.match(signing.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fake.stored(STORE, DEVICE_ID), stored);
  assert.equal(stored.signingPrivateKey, undefined);
  const separate = fake.stored(STORE, DEVICE_ID + ':signing-identity');
  assert.ok(separate?.signingPrivateKey);
  assert.equal(separate.forDeviceId, DEVICE_ID);
  // Reload + re-ensure resolve the separate record without any rewrite.
  const loaded = await loadDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(loaded.fingerprint, signing.fingerprint);
  assert.equal(loaded.keyVersion, 1);
  const again = await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(again.fingerprint, signing.fingerprint);
  assert.equal(fake.stored(STORE, DEVICE_ID + ':signing-identity'), separate);
});

test('legacy inline signing identity is read as fallback and never rewritten', async () => {
  const fake = new FakeSafariIndexedDB();
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const signing = await generateDeviceSigningKeyPair();
  const record = {
    deviceId: DEVICE_ID, privateKey: pair.privateKey, publicKeyJwk,
    fingerprint: await fingerprintDevicePublicKey(publicKeyJwk),
    signingPrivateKey: signing.privateKey, signingPublicKeyJwk: signing.publicKeyJwk,
    signingFingerprint: signing.fingerprint, signingKeyVersion: 3,
    keyAlgorithm: 'ECDH-P256', schemaVersion: 2, registrationState: 'registered'
  };
  fake.seed(STORE, record);
  const ensured = await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(ensured.fingerprint, signing.fingerprint);
  const loaded = await loadDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(loaded.fingerprint, signing.fingerprint);
  assert.equal(loaded.keyVersion, 3);
  assert.equal(fake.stored(STORE, DEVICE_ID), record);
  assert.equal(fake.stored(STORE, DEVICE_ID + ':signing-identity'), null);
});

test('saveIdentityState writes a separate plain record (register success and failure)', async () => {
  const serverPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const serverPublicKeyJwk = await crypto.subtle.exportKey('jwk', serverPair.publicKey);
  const challenge = {
    challengeId: 'challenge-1', accountId: 'account-1', deviceId: DEVICE_ID,
    nonce: 'nonce-1', expiresAt: Date.now() + 60_000, serverPublicKeyJwk
  };
  const okFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const payload = body.action === 'challenge' ? { challenge } : { status: 'trusted' };
    return { ok: true, status: 200, json: async () => payload };
  };
  const fake = new FakeSafariIndexedDB();
  const { stored } = await seedRealIdentity(fake);
  const result = await registerDeviceIdentity({
    deviceId: DEVICE_ID, accessToken: 'token', supabaseUrl: 'https://example.supabase.co',
    fetchImpl: okFetch, indexedDBImpl: fake
  });
  assert.equal(result.status, 'trusted');
  assert.equal(fake.stored(STORE, DEVICE_ID), stored);
  assert.equal(fake.stored(STORE, DEVICE_ID + ':identity-state').registrationState, 'registered');
  const merged = await ensureDeviceIdentity(DEVICE_ID, { indexedDBImpl: fake });
  assert.equal(merged.registrationState, 'registered');

  const failing = new FakeSafariIndexedDB();
  const seeded = await seedRealIdentity(failing);
  await assert.rejects(registerDeviceIdentity({
    deviceId: DEVICE_ID, accessToken: 'token', supabaseUrl: 'https://example.supabase.co',
    fetchImpl: async () => { throw new Error('network down'); }, indexedDBImpl: failing
  }), /network down/);
  assert.equal(failing.stored(STORE, DEVICE_ID), seeded.stored);
  assert.equal(failing.stored(STORE, DEVICE_ID + ':identity-state').registrationState, 'pending');
});

test('replaceDevicePrivateKey with a fresh key rebuilds plain fields only', async () => {
  const fake = new FakeSafariIndexedDB();
  await seedRealIdentity(fake);
  const signing = await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  await ensureE2EERecoveryAuthority({ deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true });
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const fingerprint = await fingerprintDevicePublicKey(publicKeyJwk);
  await replaceDevicePrivateKey(DEVICE_ID, pair.privateKey, fake, { publicKeyJwk, fingerprint });
  const stored = fake.stored(STORE, DEVICE_ID);
  assert.equal(stored.privateKey, pair.privateKey);
  assert.equal(stored.fingerprint, fingerprint);
  assert.equal(stored.signingPrivateKey, undefined);
  assert.equal(stored.recoveryAuthorityPrivateKey, undefined);
  assert.equal((await loadDeviceSigningIdentity(DEVICE_ID, fake)).fingerprint, signing.fingerprint);
  const authority = await ensureE2EERecoveryAuthority({ deviceId: DEVICE_ID, indexedDBImpl: fake });
  assert.match(authority.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(await loadDevicePrivateKey(DEVICE_ID, fake), pair.privateKey);
});

test('replaceDevicePrivateKey refuses to drop legacy inline key material', async () => {
  const freshPair = () => crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  // Legacy inline signing, no separate signing record.
  const fake = new FakeSafariIndexedDB();
  const pair = await freshPair();
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const signing = await generateDeviceSigningKeyPair();
  fake.seed(STORE, {
    deviceId: DEVICE_ID, privateKey: pair.privateKey, publicKeyJwk,
    fingerprint: await fingerprintDevicePublicKey(publicKeyJwk),
    signingPrivateKey: signing.privateKey, signingPublicKeyJwk: signing.publicKeyJwk,
    signingFingerprint: signing.fingerprint, keyAlgorithm: 'ECDH-P256', schemaVersion: 2
  });
  const replacement = await freshPair();
  await assert.rejects(
    replaceDevicePrivateKey(DEVICE_ID, replacement.privateKey, fake),
    /signing identity is stored inline/);
  // After signing rotation separates it, ECDH replacement succeeds.
  const nextSigning = await generateDeviceSigningKeyPair();
  await replaceDeviceSigningIdentity(DEVICE_ID, nextSigning, fake);
  await replaceDevicePrivateKey(DEVICE_ID, replacement.privateKey, fake);
  assert.equal(fake.stored(STORE, DEVICE_ID).privateKey, replacement.privateKey);
  assert.equal((await loadDeviceSigningIdentity(DEVICE_ID, fake)).fingerprint, nextSigning.fingerprint);

  // Legacy inline recovery authority, no separate authority record.
  const fake2 = new FakeSafariIndexedDB();
  await seedRealIdentity(fake2);
  await ensureDeviceSigningIdentity(DEVICE_ID, fake2);
  const identity2 = fake2.stored(STORE, DEVICE_ID);
  fake2.seed(STORE, { ...identity2, recoveryAuthorityPrivateKey: { type: 'private' } });
  await assert.rejects(checkDeviceKeyRotationStorage(DEVICE_ID, fake2),
    /Recovery authority is stored inline/);
  const replacement2 = await freshPair();
  await assert.rejects(
    replaceDevicePrivateKey(DEVICE_ID, replacement2.privateKey, fake2),
    /Recovery authority is stored inline/);
});

test('replaceDeviceSigningIdentity fresh key writes only the separate record', async () => {
  const fake = new FakeSafariIndexedDB();
  const { stored } = await seedRealIdentity(fake);
  const first = await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  const next = await generateDeviceSigningKeyPair();
  await replaceDeviceSigningIdentity(DEVICE_ID, next, fake);
  assert.equal(fake.stored(STORE, DEVICE_ID), stored);
  const loaded = await loadDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(loaded.fingerprint, next.fingerprint);
  assert.equal(loaded.keyVersion, 2);
  assert.notEqual(loaded.fingerprint, first.fingerprint);
});

test('promoted retrieved rotation keys resolve by pointer and survive temp-delete guards', async () => {
  const fake = new FakeSafariIndexedDB();
  await seedRealIdentity(fake);
  await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  await ensureE2EERecoveryAuthority({ deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true });
  fake.seed(STORE, { deviceId: DEVICE_ID + ':identity-state', forDeviceId: DEVICE_ID,
    registrationState: 'registered', updatedAt: 1 });

  // Temporary slot exactly as rotateE2EEDeviceKey persists it.
  const tempPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const tempPublicKeyJwk = await crypto.subtle.exportKey('jwk', tempPair.publicKey);
  const tempFingerprint = await fingerprintDevicePublicKey(tempPublicKeyJwk);
  await saveDevicePrivateKey(DEVICE_ID + '_next', tempPair.privateKey, fake);
  const tempSigning = await generateDeviceSigningKeyPair();
  await saveTemporaryDeviceSigningIdentity(DEVICE_ID, tempSigning, fake);

  // Rotation recovery retrieves both keys (now Safari-uncloneable) and promotes.
  const retrieved = await loadDevicePrivateKey(DEVICE_ID + '_next', fake);
  const retrievedSigning = await loadTemporaryDeviceSigningIdentity(DEVICE_ID, fake);
  await replaceDeviceSigningIdentity(DEVICE_ID, retrievedSigning, fake,
    { sourceRecordId: DEVICE_ID + '_sign_next' });
  await replaceDevicePrivateKey(DEVICE_ID, retrieved, fake,
    { sourceRecordId: DEVICE_ID + '_next', fingerprint: tempFingerprint,
      publicKeyJwk: tempPublicKeyJwk });

  assert.equal(await loadDevicePrivateKey(DEVICE_ID, fake), tempPair.privateKey);
  assert.equal((await loadDeviceSigningIdentity(DEVICE_ID, fake)).fingerprint,
    tempSigning.fingerprint);
  const effective = await ensureDeviceIdentity(DEVICE_ID, { indexedDBImpl: fake });
  assert.equal(effective.privateKey, tempPair.privateKey);
  assert.equal(effective.fingerprint, tempFingerprint);
  assert.equal(effective.registrationState, 'registered');
  // The pointer records are plain: no CryptoKey was re-put anywhere.
  assert.equal(fake.stored(STORE, DEVICE_ID + ':ecdh-identity').privateKey, undefined);
  assert.equal(fake.stored(STORE, DEVICE_ID + ':signing-identity').signingPrivateKey, undefined);

  // Temp records are now active: direct deletion is refused.
  await assert.rejects(deleteTemporaryDeviceSigningIdentity(DEVICE_ID, fake),
    /now the active signing identity/);
  await assert.rejects(deleteDevicePrivateKey(DEVICE_ID + '_next', fake),
    /now the active device identity/);

  // Deleting the device cascades to every separate and promoted record.
  await deleteDevicePrivateKey(DEVICE_ID, fake);
  for (const key of [DEVICE_ID, DEVICE_ID + ':signing-identity', DEVICE_ID + ':ecdh-identity',
    DEVICE_ID + ':identity-state', DEVICE_ID + ':recovery-authority',
    DEVICE_ID + '_next', DEVICE_ID + '_sign_next'])
    assert.equal(fake.stored(STORE, key), null, key);
});

test('ensureE2EERecoveryAuthority accepts separate signing record (no inline fields)', async () => {
  const fake = new FakeSafariIndexedDB();
  const { stored } = await seedRealIdentity(fake);
  await ensureDeviceSigningIdentity(DEVICE_ID, fake);
  assert.equal(stored.signingPrivateKey, undefined);
  const authority = await ensureE2EERecoveryAuthority({
    deviceId: DEVICE_ID, indexedDBImpl: fake, rotate: true
  });
  assert.match(authority.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fake.stored(STORE, DEVICE_ID), stored);
});

test('history-key persistence puts only fresh plain records under Safari rules', async () => {
  const fake = new FakeSafariIndexedDB();
  const accountId = '11111111-1111-4111-8111-111111111111';
  const context = {
    conversationId: '22222222-2222-4222-8222-222222222222',
    messageId: '33333333-3333-4333-8333-333333333333',
    senderId: '44444444-4444-4444-8444-444444444444'
  };
  const record = { context, historyKey: {
    purpose: 'private-text-history-content-key', ...context, key: 'opaque' } };
  await persistRestoredPrivateTextHistoryKeys({ accountId, records: [record], indexedDBImpl: fake });
  // Second persist reuses the retrieved wrapping key read-only.
  await persistRestoredPrivateTextHistoryKeys({ accountId, records: [record], indexedDBImpl: fake });
  const loaded = await loadRestoredPrivateTextHistoryKey({ accountId, context, indexedDBImpl: fake });
  assert.equal(loaded.key, 'opaque');
});

test('no IDB module puts or adds a spread of a retrieved record', async () => {
  for (const file of ['chat-private-media-device-store.js',
    'chat-private-device-recovery-lifecycle.js', 'chat-private-text-history-backup.js']) {
    const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    for (const line of source.split('\n'))
      if (/\.(put|add)\(/.test(line))
        assert.ok(!line.includes('...'), `${file}: ${line.trim()}`);
    assert.ok(!/\.put\(\{\s*\.\.\./.test(source), file);
    assert.ok(!/const (updated|replacement) = \{\s*\.\.\.(existing|current|record|identity)\b/
      .test(source), file);
  }
});

// Full create-backup flow simulation: settings handler stages -> bridge ->
// createAndStorePrivateTextHistoryBackup -> localIdentity (ensure identity +
// signing + bind) -> directory -> authority rotate -> envelope -> upload ->
// authority register, all against the fake Safari IDB.
async function runCreateBackupFlow({ userId, deviceId, failUpload = false }) {
  const fake = new FakeSafariIndexedDB();
  const identity = await ensureDeviceIdentity(deviceId, { indexedDBImpl: fake });
  const signing = await ensureDeviceSigningIdentity(deviceId, fake);
  const storedIdentity = fake.stored(STORE, deviceId);
  const conversationId = '55555555-5555-4555-8555-555555555555';
  const messageId = '66666666-6666-4666-8666-666666666666';
  const context = { conversationId, messageId, senderId: userId };
  const ownDevice = {
    account_id: userId, device_id: deviceId, status: 'trusted', key_version: 1,
    public_key_jwk: identity.publicKeyJwk, fingerprint: identity.fingerprint,
    signing_public_key_jwk: signing.publicKeyJwk, signing_fingerprint: signing.fingerprint
  };
  const payload = await encryptPrivateText('backup flow message', context, [ownDevice]);
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  payload.senderDeviceId = deviceId;
  const row = { id: messageId, conversation_id: conversationId, sender_id: userId,
    encryption_version: 1, encrypted_payload: payload };

  const serverPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const serverPublicKeyJwk = await crypto.subtle.exportKey('jwk', serverPair.publicKey);
  let uploadedEnvelope = null;
  const respond = (status, payloadBody) =>
    ({ ok: status < 300, status, json: async () => payloadBody });
  const fetchStub = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'challenge' && body.operation === 'register')
      return respond(409, { error: 'already registered' });
    if (body.action === 'list') return respond(200, { devices: [ownDevice] });
    if (body.action === 'conversation-devices')
      return respond(200, { devices: [ownDevice], historicalSigningKeys: [], peerHasDevice: false });
    if (body.action === 'recovery-backup-list') return respond(200, { backups: [] });
    if (body.action === 'recovery-backup-put') {
      if (failUpload) return respond(500, { error: 'upload unavailable' });
      uploadedEnvelope = body.envelope;
      return respond(200, { stored: true });
    }
    if (body.action === 'challenge' && body.operation === 'recovery-authority-register')
      return respond(200, { challenge: {
        challengeId: 'challenge-auth', accountId: userId, deviceId,
        operation: 'recovery-authority-register', nonce: 'nonce-auth',
        expiresAt: Date.now() + 60_000, ecdhFingerprint: identity.fingerprint,
        serverPublicKeyJwk } });
    if (body.action === 'verify') return respond(200, { status: 'registered' });
    return respond(400, { error: 'unexpected action ' + body.action });
  };
  const previous = {
    indexedDB: globalThis.indexedDB, fetch: globalThis.fetch,
    localStorage: globalThis.localStorage
  };
  const storage = new Map([['freeupper.e2ee.device-id.v1:' + userId, deviceId]]);
  globalThis.indexedDB = fake;
  globalThis.fetch = fetchStub;
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  };
  const sb = { auth: { getSession: async () => ({
    data: { session: { access_token: 'a'.repeat(32), user: { id: userId } } }, error: null
  }) } };
  try {
    const result = await createAndStorePrivateTextHistoryBackup({ sb, userId, rows: [row] });
    return { result, fake, storedIdentity, uploadedEnvelope: () => uploadedEnvelope };
  } finally {
    globalThis.indexedDB = previous.indexedDB;
    globalThis.fetch = previous.fetch;
    globalThis.localStorage = previous.localStorage;
  }
}

test('full create-backup flow succeeds under Safari clone rules', async () => {
  const { result, fake, storedIdentity, uploadedEnvelope } = await runCreateBackupFlow({
    userId: '77777777-7777-4777-8777-777777777777', deviceId: 'backup_flow_device_0001'
  });
  assert.equal(result.uploaded, true);
  assert.ok(result.recoveryKit);
  assert.equal(uploadedEnvelope().format, 'freeupper-e2ee-backup');
  // Identity record never re-put; authority + signing live in separate records.
  assert.equal(fake.stored(STORE, 'backup_flow_device_0001'), storedIdentity);
  assert.ok(fake.stored(STORE, 'backup_flow_device_0001:recovery-authority'));
  assert.ok(fake.stored(STORE, 'backup_flow_device_0001:signing-identity'));
});

test('create-backup stage failure carries a BK code and stage, original on cause', async () => {
  await assert.rejects(runCreateBackupFlow({
    userId: '88888888-8888-4888-8888-888888888888', deviceId: 'backup_flow_device_0002',
    failUpload: true
  }), error => {
    assert.equal(error.code, 'BK-5');
    assert.equal(error.stage, 'upload');
    assert.ok(error.cause instanceof Error);
    assert.doesNotMatch(error.message, /IDBTransaction|DataCloneError/);
    return true;
  });
});

test('settings shows the BK diagnostic code without raw error text', async () => {
  const settings = await readFile(new URL('../settings.js', import.meta.url), 'utf8');
  assert.ok(settings.includes("'Backup could not be created' + diagnostic"));
  assert.ok(settings.includes("error.code + ': ' + error.stage"));
  assert.ok(settings.includes("console.error('Encrypted backup ' + action + ' failed:', error)"));
  const client = await readFile(
    new URL('../chat-private-text-client.js', import.meta.url), 'utf8');
  for (const code of ['BK-1', 'BK-2', 'BK-3', 'BK-4', 'BK-5', 'BK-6'])
    assert.ok(client.includes(`'${code}'`), code);
  assert.ok(client.includes("'BK-3', 'signing-identity'"));
});
