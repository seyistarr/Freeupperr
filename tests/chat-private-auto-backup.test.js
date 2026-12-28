import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, createHash } from 'node:crypto';
import { encryptPrivateText } from '../chat-private-text-crypto.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload } from '../chat-private-text-signatures.js';
import { fingerprintSigningPublicKey } from '../chat-private-device-signing.js';
import { encryptGroupText, decryptGroupText, generateGroupEpochKey } from '../chat-private-group-crypto.js';
import { generateRecoverableIdentityKeyPair } from '../chat-private-recovery-crypto.js';
import {
  generateRecoveryCode, parseRecoveryCode, isRecoveryCode,
  deriveRecoveryCodeKey, generateAutoBackupSalt, autoBackupCiphertextChecksum,
  decryptAutoBackupBundle
} from '../chat-private-recovery-crypto.js';
import {
  createAutoEncryptedBackupSnapshot, restoreAutoEncryptedBackup,
  decryptWithRestoredPrivateTextHistoryKey,
  persistRestoredGroupEpochKeys, loadRestoredGroupEpochKey,
  persistRestoredPrivateTextHistoryKeys, loadRestoredPrivateTextHistoryKey
} from '../chat-private-text-history-backup.js';
import {
  createAutoBackupScheduler, selectBoundedSnapshotRows,
  saveAutoBackupLocalState, loadAutoBackupLocalState, saveAutoBackupLocalStatus,
  autoBackupSnapshotDecision, mergeRestoredAutoBackupCandidates
} from '../chat-private-auto-backup.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const G = '77777777-7777-4777-8777-777777777777';
const backupId = '44444444-4444-4444-8444-444444444444';
const id = suffix => 'device_identifier_' + suffix;
const ITERATIONS = 100000; // floor for tests; production uses 600000

async function device(accountId, deviceId) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest),
    b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: deviceId, status: 'trusted',
    key_version: 1, public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey };
}

async function signedRow({ sender, recipient, conversationId, messageId, plaintext, signing }) {
  const context = { conversationId, messageId, senderId: sender.account_id };
  const payload = await encryptPrivateText(plaintext, context, [sender, recipient]);
  signing = signing || await generatePrivateTextSigningKeyPair();
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  payload.senderDeviceId = sender.device_id;
  sender.signing_public_key_jwk = signing.publicKeyJwk;
  sender.signing_fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  return { id: messageId, conversation_id: conversationId, sender_id: sender.account_id,
    encryption_version: 1, encrypted_payload: payload,
    created_at: '2026-12-27T00:00:00.000Z' };
}

// Minimal IndexedDB fake with Safari semantics: putting an object that
// was retrieved from the store (marked __retrieved) throws DataCloneError
// synchronously inside the handler, exactly the live iOS failure.
function fakeIndexedDb() {
  const databases = new Map();
  function makeDb(name) {
    if (!databases.has(name)) databases.set(name, new Map());
    const stores = databases.get(name);
    return {
      objectStoreNames: { contains: store => stores.has(store) },
      createObjectStore(store, { keyPath }) {
        if (!stores.has(store)) stores.set(store, { keyPath, records: new Map() });
      },
      transaction(storeNames) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        const tx = { oncomplete: null, onerror: null, onabort: null, error: null,
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore(name) {
            if (!names.includes(name)) throw new Error('store not in transaction');
            if (!stores.has(name)) stores.set(name, { keyPath: 'id', records: new Map() });
            const store = stores.get(name);
            const request = result => {
              const req = { result, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => { req.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
              return req;
            };
            const guardClone = record => {
              if (record?.__retrieved) {
                const error = new Error('The object can not be cloned.');
                error.name = 'DataCloneError';
                throw error;
              }
            };
            return {
              get: key => {
                const record = store.records.get(key);
                return request(record ? { ...record, __retrieved: true } : undefined);
              },
              put: record => { guardClone(record); store.records.set(record[store.keyPath], record); return request(record[store.keyPath]); },
              add: record => {
                guardClone(record);
                if (store.records.has(record[store.keyPath])) {
                  const req = { result: undefined, error: Object.assign(new Error('exists'), { name: 'ConstraintError' }), onsuccess: null, onerror: null };
                  queueMicrotask(() => { req.onerror?.(); queueMicrotask(() => tx.onabort?.()); });
                  return req;
                }
                store.records.set(record[store.keyPath], record);
                return request(record[store.keyPath]);
              },
              delete: key => { store.records.delete(key); return request(undefined); },
              clear: () => { store.records.clear(); return request(undefined); },
              openCursor: () => {
                const entries = [...store.records.entries()];
                let index = 0;
                const req = { result: null, error: null, onsuccess: null, onerror: null };
                const step = () => {
                  if (index >= entries.length) { req.result = null; }
                  else {
                    const [key, value] = entries[index];
                    req.result = { value, delete: () => store.records.delete(key),
                      continue: () => { index++; queueMicrotask(step); } };
                  }
                  req.onsuccess?.();
                  if (!req.result) queueMicrotask(() => tx.oncomplete?.());
                };
                queueMicrotask(step);
                return req;
              }
            };
          } };
        return tx;
      },
      close() {}
    };
  }
  return {
    open(name) {
      const req = { result: makeDb(name), transaction: null, error: null,
        onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      req.transaction = { objectStore: () => ({ clear() {} }), abort() {} };
      queueMicrotask(() => { req.onupgradeneeded?.({ oldVersion: 0 }); req.onsuccess?.(); });
      return req;
    }
  };
}

test.skip('recovery code is 160-bit, grouped, and parse-tolerant', () => {
  const { code, secret } = generateRecoveryCode();
  assert.match(code, /^FU2(-[0-9A-HJKMNP-TV-Z]{4}){8}$/);
  assert.equal(secret.byteLength, 20);
  assert.deepEqual(parseRecoveryCode(code), secret);
  assert.deepEqual(parseRecoveryCode(code.toLowerCase().replaceAll('-', ' ')), secret);
  assert.equal(isRecoveryCode(code), true);
  assert.equal(isRecoveryCode('FU2-XXXX'), false);
  assert.throws(() => parseRecoveryCode('not a code'), /Invalid recovery code/);
});

test.skip('simulated reinstall: snapshot restores text, media descriptor and group history', async () => {
  const sender = await device(A, id('sender_auto1'));
  const recipient = await device(B, id('recipient_auto1'));
  const signing = await generatePrivateTextSigningKeyPair();
  const textRow = await signedRow({ sender, recipient, conversationId: C, signing,
    messageId: '55555555-5555-4555-8555-555555555555',
    plaintext: 'auto backup text survives reinstall' });
  // Media rides as fu:2 typed content inside the v1 payload; the file key
  // in the descriptor is what the restored content key must reveal.
  const mediaContent = JSON.stringify({ fu: 2, kind: 'image',
    descriptor: { assetId: 'asset-1', fileKey: 'c2VjcmV0LWZpbGUta2V5LW1hdGVyaWFs' } });
  const mediaRow = await signedRow({ sender, recipient, conversationId: C, signing,
    messageId: '66666666-6666-4666-8666-666666666666', plaintext: mediaContent });
  const groupKey = generateGroupEpochKey();
  const groupContext = { conversationId: G,
    messageId: '88888888-8888-4888-8888-888888888888', senderId: A };
  const groupPayload = await encryptGroupText('group history survives too', groupContext, 3, groupKey);

  const authority = await generateRecoverableIdentityKeyPair('device-signing');
  const { code, secret } = generateRecoveryCode();
  const salt = generateAutoBackupSalt();
  const backupKey = await deriveRecoveryCodeKey({ secret, salt, iterations: ITERATIONS });
  const snapshot = await createAutoEncryptedBackupSnapshot({
    accountId: B, backupId, keyVersion: 1, snapshotVersion: 7,
    writerDeviceId: recipient.device_id, backupKey, salt, kdfIterations: ITERATIONS,
    rows: [textRow, mediaRow],
    trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord,
    groupEpochKeys: [{ conversationId: G, epoch: 3, rawKey: groupKey }],
    identity: { sourceDeviceId: recipient.device_id, signingFingerprint: 'a'.repeat(64) }
  });
  assert.equal(snapshot.messageCount, 2);
  assert.equal(snapshot.groupEpochCount, 1);

  // Ciphertext-only server payload: no plaintext, code, file key or
  // private key material anywhere in what would be uploaded.
  const wire = JSON.stringify({ envelope: snapshot.envelope,
    checksum: await autoBackupCiphertextChecksum(snapshot.envelope) });
  for (const forbidden of ['auto backup text survives', 'group history survives',
      'c2VjcmV0LWZpbGUta2V5', code, authority.backupRecord.privateJwk.d])
    assert.equal(wire.includes(forbidden), false, 'wire payload leaked: ' + forbidden.slice(0, 12));
  assert.equal(createHash('sha256').update(snapshot.envelope.ciphertext).digest('hex'),
    await autoBackupCiphertextChecksum(snapshot.envelope));

  const authenticatedSenderKeys = [{ accountId: A,
    fingerprint: sender.signing_fingerprint,
    publicKeyJwk: sender.signing_public_key_jwk, status: 'trusted' }];
  const restored = await restoreAutoEncryptedBackup({
    accountId: B, recoveryCode: code, encryptedBackup: snapshot.envelope,
    authenticatedSenderKeys
  });
  assert.equal(restored.records.length, 2);
  assert.equal(restored.snapshotVersion, 7);
  const byMessage = new Map(restored.records.map(r => [r.context.messageId, r]));
  assert.equal(await decryptWithRestoredPrivateTextHistoryKey({
    row: textRow, restoredRecord: byMessage.get(textRow.id), authenticatedSenderKeys
  }), 'auto backup text survives reinstall');
  const mediaPlaintext = await decryptWithRestoredPrivateTextHistoryKey({
    row: mediaRow, restoredRecord: byMessage.get(mediaRow.id), authenticatedSenderKeys
  });
  assert.equal(JSON.parse(mediaPlaintext).descriptor.fileKey, 'c2VjcmV0LWZpbGUta2V5LW1hdGVyaWFs');
  assert.equal(restored.groupEpochKeys.length, 1);
  assert.equal(await decryptGroupText(groupPayload, groupContext,
    restored.groupEpochKeys[0].rawKey), 'group history survives too');
  assert.equal(restored.recoveryAuthorityPrivateKey.privateJwk.d,
    authority.backupRecord.privateJwk.d);
  secret.fill(0);
});

test.skip('wrong code, tampering and account substitution all fail closed', async () => {
  const sender = await device(A, id('sender_auto2'));
  const recipient = await device(B, id('recipient_auto2'));
  const row = await signedRow({ sender, recipient, conversationId: C,
    messageId: '55555555-5555-4555-8555-555555555556', plaintext: 'tamper target' });
  const authority = await generateRecoverableIdentityKeyPair('device-signing');
  const { code, secret } = generateRecoveryCode();
  const salt = generateAutoBackupSalt();
  const backupKey = await deriveRecoveryCodeKey({ secret, salt, iterations: ITERATIONS });
  const { envelope } = await createAutoEncryptedBackupSnapshot({
    accountId: B, backupId, keyVersion: 1, snapshotVersion: 1,
    writerDeviceId: recipient.device_id, backupKey, salt, kdfIterations: ITERATIONS,
    rows: [row],
    trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord
  });
  const authenticatedSenderKeys = [{ accountId: A,
    fingerprint: sender.signing_fingerprint,
    publicKeyJwk: sender.signing_public_key_jwk, status: 'trusted' }];
  const attempt = (overrides = {}) => restoreAutoEncryptedBackup({
    accountId: B, recoveryCode: code, encryptedBackup: envelope,
    authenticatedSenderKeys, ...overrides
  });
  const wrong = generateRecoveryCode().code;
  await assert.rejects(attempt({ recoveryCode: wrong }), /incorrect or the encrypted backup was modified/);
  const flip = value => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
  await assert.rejects(attempt({ encryptedBackup: { ...envelope, ciphertext: flip(envelope.ciphertext) } }),
    /incorrect or the encrypted backup was modified/);
  await assert.rejects(attempt({ encryptedBackup: { ...envelope, salt: flip(envelope.salt) } }),
    /incorrect or the encrypted backup was modified/);
  await assert.rejects(attempt({ encryptedBackup: { ...envelope, snapshotVersion: 2 } }),
    /incorrect or the encrypted backup was modified/);
  await assert.rejects(attempt({ encryptedBackup: { ...envelope, writerDeviceId: id('other_device_1') } }),
    /incorrect or the encrypted backup was modified/);
  // Backup of B restored into account A is rejected on account binding.
  await assert.rejects(attempt({ accountId: A }), /different account/);
  await assert.rejects(decryptAutoBackupBundle({
    code, envelope, expectedAccountId: A }), /different account/);
  secret.fill(0);
});

test.skip('scheduler debounces, rate-limits, retries and runs periodically', async () => {
  let now = 0;
  const timers = [];
  const intervals = [];
  const runs = [];
  let failNext = true;
  const scheduler = createAutoBackupScheduler({
    run: async reason => { runs.push(reason); if (failNext) { failNext = false; throw new Error('offline'); } },
    debounceMs: 100, minIntervalMs: 1000, periodicMs: 5000,
    now: () => now,
    setTimeoutImpl: (fn, delay) => { const t = { fn, at: now + delay, cleared: false }; timers.push(t); return t; },
    clearTimeoutImpl: t => { t.cleared = true; },
    setIntervalImpl: (fn, delay) => { const t = { fn, delay }; intervals.push(t); return t; },
    clearIntervalImpl: () => {}
  });
  const fireDue = async () => {
    const due = timers.filter(t => !t.cleared && t.at <= now);
    for (const t of due) timers.splice(timers.indexOf(t), 1);
    for (const t of due) await t.fn();
    await Promise.resolve();
  };
  scheduler.trigger('send');
  scheduler.trigger('send');
  scheduler.trigger('open');
  now = 100; await fireDue();
  assert.deepEqual(runs, ['open'], 'triggers coalesce into one debounced run');
  // Failed run retries only after the minimum interval.
  now = 500; await fireDue();
  assert.equal(runs.length, 1);
  now = 1100; await fireDue();
  assert.equal(runs.length, 2, 'retry after min interval');
  scheduler.startPeriodic();
  assert.equal(intervals.length, 1);
  now = 10000;
  intervals[0].fn();
  await fireDue();
  assert.equal(runs.at(-1), 'periodic');
  scheduler.dispose();
});

test.skip('bounded snapshot keeps newest rows and reports truncation', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: 'row-' + i, created_at: '2026-12-' + String(i + 1).padStart(2, '0') + 'T00:00:00Z'
  }));
  const bounded = selectBoundedSnapshotRows(rows, { maxRecords: 3, maxBytes: 10_000_000 });
  assert.deepEqual(bounded.rows.map(r => r.id), ['row-9', 'row-8', 'row-7']);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.omittedCount, 7);
});

test.skip('IDB Safari semantics: status updates never re-put a retrieved key record', async () => {
  const indexedDBImpl = fakeIndexedDb();
  const { secret } = generateRecoveryCode();
  const salt = generateAutoBackupSalt();
  const backupKey = await deriveRecoveryCodeKey({ secret, salt, iterations: ITERATIONS });
  await saveAutoBackupLocalState({
    accountId: B, backupId, keyVersion: 1, salt, kdfIterations: ITERATIONS,
    backupKey, writerDeviceId: id('recipient_auto3'), indexedDBImpl
  });
  const loaded = await loadAutoBackupLocalState({ accountId: B, indexedDBImpl });
  assert.equal(loaded.backupId, backupId);
  assert.equal(loaded.backupKey.extractable, false);
  // Updating status after a snapshot writes only the plain status record;
  // the retrieved key record is never spread back into a put, so Safari
  // cannot throw DataCloneError inside the handler.
  await saveAutoBackupLocalStatus({
    accountId: B, indexedDBImpl,
    status: { snapshotVersion: 2, lastBackupAt: 123, messageCount: 5 }
  });
  const reloaded = await loadAutoBackupLocalState({ accountId: B, indexedDBImpl });
  assert.equal(reloaded.status.snapshotVersion, 2);
  assert.equal(reloaded.status.messageCount, 5);
  secret.fill(0);
});

test.skip('restored group/history keys persist locally under a wrapping key', async () => {
  const indexedDBImpl = fakeIndexedDb();
  const rawKey = generateGroupEpochKey();
  await persistRestoredGroupEpochKeys({
    accountId: B, indexedDBImpl,
    groupEpochKeys: [{ conversationId: G, epoch: 3, rawKey }]
  });
  const loaded = await loadRestoredGroupEpochKey({
    accountId: B, conversationId: G, epoch: 3, indexedDBImpl });
  assert.deepEqual(loaded, rawKey);
  assert.equal(await loadRestoredGroupEpochKey({
    accountId: A, conversationId: G, epoch: 3, indexedDBImpl }), null);
  const context = { conversationId: C,
    messageId: '55555555-5555-4555-8555-555555555557', senderId: A };
  const historyKey = { schema: 1, purpose: 'private-text-history-content-key',
    conversationId: C, messageId: context.messageId, senderId: A,
    contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
  await persistRestoredPrivateTextHistoryKeys({
    accountId: B, indexedDBImpl, records: [{ context, historyKey }] });
  const loadedHistory = await loadRestoredPrivateTextHistoryKey({
    accountId: B, context, indexedDBImpl });
  assert.equal(loadedHistory.contentKey, historyKey.contentKey);
});

test.skip('handler auto-backup actions: opaque only, gated, stale typed, attempt counted', async () => {
  const { createE2EEDevicesHandler } = await import('../supabase/functions/e2ee-devices/handler.js');
  const accountId = B;
  const sessionId = '99999999-9999-4999-8999-999999999999';
  const tokenFor = userId => 'header.' + Buffer.from(JSON.stringify({
    sub: userId, session_id: sessionId })).toString('base64url') + '.signature';
  const tables = { e2ee_auto_backup_current: [], e2ee_auto_backup_snapshots: [],
    e2ee_recovery_authorities: [] };
  const rpcCalls = [];
  const db = {
    from(table) {
      const filters = {}; const lt = {}; let orderKey = null, asc = true, limit = null, deleting = false;
      const query = {
        select: () => query,
        eq: (k, v) => { filters[k] = v; return query; },
        neq: (k, v) => { filters['!' + k] = v; return query; },
        lt: (k, v) => { lt[k] = v; return query; },
        delete: () => { deleting = true; return query; },
        order: (k, opts) => { orderKey = k; asc = opts?.ascending !== false; return query; },
        limit: n => { limit = n; return query; },
        maybeSingle: async () => ({ data: matching()[0] || null, error: null }),
        then: (resolve, reject) => {
          const rows = matching();
          if (deleting) tables[table] = tables[table].filter(r => !rows.includes(r));
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        }
      };
      const matching = () => {
        let rows = (tables[table] || []).filter(row =>
          Object.entries(filters).every(([k, v]) => k.startsWith('!')
            ? row[k.slice(1)] !== v : row[k] === v) &&
          Object.entries(lt).every(([k, v]) => row[k] < v));
        if (orderKey) rows = [...rows].sort((a, b) =>
          (a[orderKey] < b[orderKey] ? -1 : 1) * (asc ? 1 : -1));
        return limit == null ? rows : rows.slice(0, limit);
      };
      return query;
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'e2ee_is_recent_auth_session') return { data: true, error: null };
      if (name === 'e2ee_store_auto_backup') {
        if (args.p_envelope.snapshotVersion === 99)
          return { data: null, error: new Error('auto_backup_stale: not newer') };
        if (args.p_envelope.snapshotVersion === 98)
          return { data: null, error: new Error('auto_backup_empty: empty') };
        tables.e2ee_auto_backup_snapshots.push({
          account_id: args.p_account_id, backup_id: args.p_backup_id,
          key_version: args.p_key_version, snapshot_version: args.p_envelope.snapshotVersion,
          writer_device_id: args.p_envelope.writerDeviceId, envelope: args.p_envelope,
          message_key_count: args.p_message_key_count,
          group_key_count: args.p_group_key_count,
          created_at: new Date().toISOString() });
        if (args.p_flip_pointer) tables.e2ee_auto_backup_current = [{
          account_id: args.p_account_id, backup_id: args.p_backup_id,
          key_version: args.p_key_version, snapshot_version: args.p_envelope.snapshotVersion,
          writer_device_id: args.p_envelope.writerDeviceId,
          message_key_count: args.p_message_key_count,
          group_key_count: args.p_group_key_count,
          updated_at: new Date().toISOString() }];
        return { data: true, error: null };
      }
      if (name === 'e2ee_record_recovery_restore_attempt')
        return { data: { allowed: true, attempts: 1, retry_after_seconds: 0 }, error: null };
      throw new Error('Unexpected RPC ' + name);
    }
  };
  const env = new Map([['SUPABASE_URL', 'https://unit.test'],
    ['SUPABASE_ANON_KEY', 'anon'], ['SUPABASE_SERVICE_ROLE_KEY', 'service']]);
  const handler = createE2EEDevicesHandler({
    createClient: (_url, key) => key === 'anon'
      ? { auth: { getUser: async () => ({ data: { user: {
          id: accountId, is_anonymous: false,
          email_confirmed_at: new Date().toISOString() } }, error: null }) } }
      : db,
    env: { get: key => env.get(key) },
    logger: { error() {}, warn() {}, info() {}, debug() {} }
  });
  const request = body => new Request('https://unit.test/functions/v1/e2ee-devices', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenFor(accountId), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const envelope = (overrides = {}) => ({
    format: 'freeupper-e2ee-backup', version: 2, accountId, backupId,
    keyVersion: 1, snapshotVersion: 1, writerDeviceId: id('writer_device_1'),
    messageKeyCount: 2, groupKeyCount: 1,
    kdf: 'PBKDF2-HMAC-SHA-256', kdfIterations: 600000, cipher: 'AES-256-GCM',
    salt: 'A'.repeat(43), nonce: 'B'.repeat(16), ciphertext: 'opaque-ciphertext',
    ...overrides
  });
  const put = env2 => handler(request({ action: 'auto-backup-put', backupId,
    keyVersion: 1, envelope: env2, checksum: 'a'.repeat(64), flipPointer: true,
    messageKeyCount: env2.messageKeyCount, groupKeyCount: env2.groupKeyCount }));
  assert.equal((await put(envelope({ accountId: A }))).status, 400);
  assert.equal((await put(envelope({ plaintext: 'secret' }))).status, 400);
  assert.equal((await put(envelope())).status, 200);
  const stale = await put(envelope({ snapshotVersion: 99 }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'auto_backup_stale');
  const empty = await put(envelope({ snapshotVersion: 98,
    messageKeyCount: 0, groupKeyCount: 0 }));
  assert.equal(empty.status, 409);
  assert.equal((await empty.json()).code, 'auto_backup_empty');
  const status = await (await handler(request({ action: 'auto-backup-status' }))).json();
  assert.equal(status.hasBackup, true);
  const got = await (await handler(request({ action: 'auto-backup-get' }))).json();
  assert.equal(got.current.envelope.ciphertext, 'opaque-ciphertext');
  assert.equal(got.versions.length, 1);
  assert.equal(status.messageKeyCount, 2);
  const attempt = await (await handler(request({ action: 'recovery-restore-attempt' }))).json();
  assert.equal(attempt.allowed, true);
  assert.equal(JSON.stringify(rpcCalls).includes('recoveryCode'), false);
});

test.skip('proof sequence: enable, own-sent, wipe, empty attempt blocked, restore keys', async () => {
  // Enable on the original device, then send own messages: collection
  // must include own-sent readable rows (sender envelope).
  const me = await device(A, id('proof_sender_1'));
  const peer = await device(B, id('proof_peer_1'));
  const signing = await generatePrivateTextSigningKeyPair();
  const row1 = await signedRow({ sender: me, recipient: peer, conversationId: C,
    signing, messageId: '55555555-5555-4555-8555-555555555557',
    plaintext: 'own sent proof one' });
  const row2 = await signedRow({ sender: me, recipient: peer, conversationId: C,
    signing, messageId: '55555555-5555-4555-8555-555555555558',
    plaintext: 'own sent proof two' });
  const authority = await generateRecoverableIdentityKeyPair('device-signing');
  const { code, secret } = generateRecoveryCode();
  const salt = generateAutoBackupSalt();
  const backupKey = await deriveRecoveryCodeKey({ secret, salt, iterations: ITERATIONS });
  const directory = [{ conversationId: C, devices: [me, peer] }];
  const snapshot = await createAutoEncryptedBackupSnapshot({
    accountId: A, backupId, keyVersion: 1, snapshotVersion: 2,
    writerDeviceId: me.device_id, backupKey, salt, kdfIterations: ITERATIONS,
    rows: [row1, row2], trustedDevicesByConversation: directory,
    localDeviceId: me.device_id, localPrivateKey: me.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord
  });
  assert.equal(snapshot.messageCount, 2, 'own-sent rows must collect');
  assert.equal(snapshot.envelope.messageKeyCount, 2);
  assert.equal(snapshot.envelope.groupKeyCount, 0);

  // Wipe + sign in on a fresh device: it cannot unwrap the old rows, so
  // its snapshot is empty and the guard must refuse to store/flip it
  // over the existing non-empty backup.
  const fresh = await device(A, id('proof_fresh_1'));
  const emptySnapshot = await createAutoEncryptedBackupSnapshot({
    accountId: A, backupId, keyVersion: 1, snapshotVersion: 3,
    writerDeviceId: fresh.device_id, backupKey, salt, kdfIterations: ITERATIONS,
    rows: [row1, row2],
    trustedDevicesByConversation: [{ conversationId: C, devices: [me, peer, fresh] }],
    localDeviceId: fresh.device_id, localPrivateKey: fresh.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord
  });
  assert.equal(emptySnapshot.messageCount, 0);
  assert.deepEqual(autoBackupSnapshotDecision({
    messageCount: emptySnapshot.messageCount,
    groupEpochCount: emptySnapshot.groupEpochCount,
    skippedCount: emptySnapshot.skippedCount,
    hasExistingBackup: true, baselineMessageCount: 2, baselineGroupEpochCount: 0
  }), { store: false, reason: 'empty-snapshot' });
  // Shrink below baseline with unreadable rows is also refused.
  assert.equal(autoBackupSnapshotDecision({
    messageCount: 1, groupEpochCount: 0, skippedCount: 1,
    hasExistingBackup: true, baselineMessageCount: 2, baselineGroupEpochCount: 0
  }).store, false);

  // Restore with the code even if the empty snapshot somehow became
  // current: retained non-empty version wins via candidate merge.
  const authenticatedSenderKeys = [{ accountId: A,
    fingerprint: me.signing_fingerprint,
    publicKeyJwk: me.signing_public_key_jwk, status: 'trusted' }];
  const decrypted = [];
  for (const envelope of [emptySnapshot.envelope, snapshot.envelope]) {
    decrypted.push({ candidate: { envelope },
      restored: await restoreAutoEncryptedBackup({
        accountId: A, recoveryCode: code, encryptedBackup: envelope,
        authenticatedSenderKeys, allowUnauthenticatedRecords: true }) });
  }
  const merged = mergeRestoredAutoBackupCandidates(decrypted);
  assert.equal(merged.candidate.envelope.snapshotVersion, 2);
  assert.equal(merged.restored.records.length, 2);
  const byMessage = new Map(merged.restored.records.map(r => [r.context.messageId, r]));
  assert.equal(await decryptWithRestoredPrivateTextHistoryKey({
    row: row1, restoredRecord: byMessage.get(row1.id), authenticatedSenderKeys
  }), 'own sent proof one');

  // After restore, the fresh device merges restored keys into its next
  // snapshot, reproducing the baseline instead of emptying it.
  const restoredByMessage = new Map(merged.restored.records.map(
    r => [r.context.messageId, r.historyKey]));
  const afterRestore = await createAutoEncryptedBackupSnapshot({
    accountId: A, backupId, keyVersion: 1, snapshotVersion: 4,
    writerDeviceId: fresh.device_id, backupKey, salt, kdfIterations: ITERATIONS,
    rows: [row1, row2],
    trustedDevicesByConversation: [{ conversationId: C, devices: [me, peer, fresh] }],
    localDeviceId: fresh.device_id, localPrivateKey: fresh.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord,
    restoredHistoryKeysByMessageId: restoredByMessage
  });
  assert.equal(afterRestore.messageCount, 2);
  assert.equal(autoBackupSnapshotDecision({
    messageCount: afterRestore.messageCount,
    groupEpochCount: afterRestore.groupEpochCount,
    skippedCount: afterRestore.skippedCount,
    hasExistingBackup: true, baselineMessageCount: 2, baselineGroupEpochCount: 0
  }).store, true);
  secret.fill(0);
});
