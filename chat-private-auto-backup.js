/*
 * FreeUpper automatic encrypted backup: scheduling, bounded snapshot
 * selection, group epoch-key records and this device's local backup state.
 *
 * Local state lives in IndexedDB as two separate records per account:
 *  - the key record (backupId/keyVersion/salt + the non-extractable
 *    derived backup CryptoKey), written once at setup/enable/restore and
 *    never re-put from a retrieved object;
 *  - a plain-data status record (snapshot version, last success, counts)
 *    that automatic snapshots update freely.
 * Re-putting a retrieved record that contains CryptoKeys makes Safari
 * throw synchronously inside the IDB event handler (DataCloneError),
 * aborting the transaction; keeping mutable status out of the key record
 * and guarding every handler avoids that whole class of failure. The
 * recovery code itself is never stored anywhere.
 */
const DB_NAME = 'freeupper-e2ee-device-keys';
const DB_VERSION = 2;
const STORE_NAME = 'device-keys';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;

export const AUTO_BACKUP_DEBOUNCE_MS = 60_000;
export const AUTO_BACKUP_MIN_INTERVAL_MS = 15 * 60_000;
export const AUTO_BACKUP_PERIODIC_MS = 6 * 60 * 60_000;
export const AUTO_BACKUP_MAX_RECORDS = 4000;
export const AUTO_BACKUP_MAX_BUNDLE_BYTES = 3_500_000;
export const AUTO_BACKUP_MAX_GROUPS = 100;

const RAW_IDB_ERROR_NAMES = new Set(['AbortError', 'ConstraintError', 'DataCloneError',
  'DataError', 'InvalidStateError', 'NotFoundError', 'QuotaExceededError',
  'ReadOnlyError', 'TransactionInactiveError', 'VersionError']);
export function friendlyAutoBackupStorageError(error, fallback) {
  const message = String(error?.message || error || '');
  if (error instanceof Error && !RAW_IDB_ERROR_NAMES.has(error.name) &&
      !/IDBTransaction|DataCloneError/i.test(message)) return error;
  const friendly = new Error(fallback);
  if (error) friendly.cause = error;
  return friendly;
}
function abortQuietly(tx) { try { tx.abort(); } catch { /* already finished */ } }

function openDb(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable for encrypted backup');
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBImpl.open(DB_NAME, DB_VERSION); }
    catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open encrypted-backup storage')); return; }
    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME))
          db.createObjectStore(STORE_NAME, { keyPath: 'deviceId' });
      } catch (error) {
        abortQuietly(request.transaction);
        reject(friendlyAutoBackupStorageError(error, 'Unable to open encrypted-backup storage'));
      }
    };
    request.onsuccess = () => {
      try { resolve(request.result); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open encrypted-backup storage')); }
    };
    request.onerror = () =>
      reject(friendlyAutoBackupStorageError(request.error, 'Unable to open encrypted-backup storage'));
    request.onblocked = () => reject(new Error('Encrypted-backup storage upgrade is blocked'));
  });
}
// One guarded transaction. `operation(store)` runs synchronously and may
// return a request; nothing is awaited inside the transaction, and a
// synchronous throw in any handler is converted to a friendly rejection
// instead of aborting with raw IDBTransaction text (Safari).
function transact(mode, operation, fallback, indexedDBImpl) {
  return openDb(indexedDBImpl).then(db => new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(STORE_NAME, mode); }
    catch (error) { db.close(); reject(friendlyAutoBackupStorageError(error, fallback)); return; }
    let result;
    let failure;
    try {
      const request = operation(tx.objectStore(STORE_NAME));
      if (request) {
        request.onsuccess = () => {
          try { result = request.result; }
          catch (error) { failure = friendlyAutoBackupStorageError(error, fallback); abortQuietly(tx); }
        };
        request.onerror = () => {
          failure = friendlyAutoBackupStorageError(request.error, fallback);
          abortQuietly(tx);
        };
      }
    } catch (error) {
      failure = friendlyAutoBackupStorageError(error, fallback);
      abortQuietly(tx);
    }
    tx.oncomplete = () => { try { db.close(); resolve(result); } catch (error) { reject(friendlyAutoBackupStorageError(error, fallback)); } };
    tx.onerror = () => { db.close(); reject(failure || friendlyAutoBackupStorageError(tx.error, fallback)); };
    tx.onabort = () => { db.close(); reject(failure || friendlyAutoBackupStorageError(tx.error, fallback)); };
  }));
}

function keyRecordId(accountId) { return 'auto-backup-key:' + accountId; }
function statusRecordId(accountId) { return 'auto-backup-status:' + accountId; }
function assertAccount(accountId) {
  if (!UUID.test(accountId || '')) throw new TypeError('Valid account is required for encrypted backup');
}

/**
 * Persist this device's backup key + generation metadata. The record is
 * built only from freshly derived/plain values; a retrieved record is
 * never spread back into a put (Safari re-clone failure).
 */
export async function saveAutoBackupLocalState({
  accountId, backupId, keyVersion, salt, kdfIterations, backupKey, writerDeviceId, indexedDBImpl
} = {}) {
  assertAccount(accountId);
  if (!UUID.test(backupId || '') || !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      typeof salt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(salt) ||
      !Number.isSafeInteger(kdfIterations) || kdfIterations < 100000 ||
      !DEVICE_ID.test(writerDeviceId || '') ||
      !backupKey || backupKey.type !== 'secret' || backupKey.extractable !== false ||
      backupKey.algorithm?.name !== 'AES-GCM')
    throw new TypeError('Invalid automatic backup local state');
  const record = {
    deviceId: keyRecordId(accountId),
    kind: 'auto-backup-key', accountId, backupId, keyVersion, salt,
    kdfIterations, backupKey, writerDeviceId, savedAt: Date.now()
  };
  await transact('readwrite', store => store.put(record),
    'Unable to save encrypted-backup state on this device', indexedDBImpl);
  return { saved: true };
}

export async function loadAutoBackupLocalState({ accountId, indexedDBImpl } = {}) {
  assertAccount(accountId);
  const record = await transact('readonly', store => store.get(keyRecordId(accountId)),
    'Unable to read encrypted-backup state on this device', indexedDBImpl);
  if (!record) return null;
  if (record.kind !== 'auto-backup-key' || record.accountId !== accountId ||
      !UUID.test(record.backupId || '') ||
      !Number.isSafeInteger(record.keyVersion) || record.keyVersion < 1 ||
      typeof record.salt !== 'string' ||
      !record.backupKey || record.backupKey.type !== 'secret' ||
      record.backupKey.extractable !== false ||
      record.backupKey.algorithm?.name !== 'AES-GCM')
    throw new Error('Encrypted-backup state on this device is invalid; enter your recovery code again');
  const status = await loadAutoBackupLocalStatus({ accountId, indexedDBImpl }).catch(() => null);
  return { ...record, status: status || {} };
}

/** Plain-data status only: safe to update after every snapshot. */
export async function saveAutoBackupLocalStatus({ accountId, status, indexedDBImpl } = {}) {
  assertAccount(accountId);
  const record = {
    deviceId: statusRecordId(accountId),
    kind: 'auto-backup-status', accountId,
    snapshotVersion: Number.isSafeInteger(status?.snapshotVersion) ? status.snapshotVersion : 0,
    lastBackupAt: Number.isSafeInteger(status?.lastBackupAt) ? status.lastBackupAt : null,
    lastAttemptAt: Number.isSafeInteger(status?.lastAttemptAt) ? status.lastAttemptAt : null,
    lastError: typeof status?.lastError === 'string' ? status.lastError.slice(0, 200) : null,
    messageCount: Number.isSafeInteger(status?.messageCount) ? status.messageCount : null,
    groupEpochCount: Number.isSafeInteger(status?.groupEpochCount) ? status.groupEpochCount : null,
    truncated: status?.truncated === true,
    skippedCount: Number.isSafeInteger(status?.skippedCount) ? status.skippedCount : 0,
    baselineBackupId: typeof status?.baselineBackupId === 'string' ? status.baselineBackupId : null,
    baselineSnapshotVersion: Number.isSafeInteger(status?.baselineSnapshotVersion)
      ? status.baselineSnapshotVersion : null,
    baselineMessageCount: Number.isSafeInteger(status?.baselineMessageCount)
      ? status.baselineMessageCount : null,
    baselineGroupEpochCount: Number.isSafeInteger(status?.baselineGroupEpochCount)
      ? status.baselineGroupEpochCount : null,
    updatedAt: Date.now()
  };
  await transact('readwrite', store => store.put(record),
    'Unable to save encrypted-backup status on this device', indexedDBImpl);
  return record;
}
export async function loadAutoBackupLocalStatus({ accountId, indexedDBImpl } = {}) {
  assertAccount(accountId);
  const record = await transact('readonly', store => store.get(statusRecordId(accountId)),
    'Unable to read encrypted-backup status on this device', indexedDBImpl);
  return record?.kind === 'auto-backup-status' && record.accountId === accountId ? record : null;
}
export async function clearAutoBackupLocalState({ accountId, indexedDBImpl } = {}) {
  assertAccount(accountId);
  await transact('readwrite', store => {
    store.delete(keyRecordId(accountId));
    return store.delete(statusRecordId(accountId));
  }, 'Unable to clear encrypted-backup state on this device', indexedDBImpl);
  return { cleared: true };
}

/*
 * Debounced, rate-limited snapshot scheduler. Sends/opens mark the backup
 * dirty; one snapshot runs after the debounce, never more often than the
 * minimum interval, and a periodic timer re-checks while the app is open.
 * A trigger during a run schedules exactly one follow-up. Failures are
 * reported to onError and never thrown into the messaging path.
 */
export function createAutoBackupScheduler({
  run, onError = () => {},
  debounceMs = AUTO_BACKUP_DEBOUNCE_MS,
  minIntervalMs = AUTO_BACKUP_MIN_INTERVAL_MS,
  periodicMs = AUTO_BACKUP_PERIODIC_MS,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval
} = {}) {
  if (typeof run !== 'function') throw new TypeError('Automatic backup runner is required');
  let timer = null;
  let periodic = null;
  let running = false;
  let dirty = false;
  let lastRunAt = 0;
  let lastReason = null;
  let disposed = false;

  function schedule(delay) {
    if (disposed || timer) return;
    timer = setTimeoutImpl(() => { timer = null; void execute(); }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  async function execute() {
    if (disposed || running || !dirty) return;
    const wait = lastRunAt + minIntervalMs - now();
    if (lastRunAt && wait > 0) { schedule(wait); return; }
    running = true;
    dirty = false;
    lastRunAt = now();
    try {
      await run(lastReason);
    } catch (error) {
      dirty = true; // retry on the next trigger/periodic tick
      try { onError(error); } catch { /* status reporting must not throw */ }
    } finally {
      running = false;
      if (dirty && !disposed) schedule(Math.max(debounceMs, lastRunAt + minIntervalMs - now()));
    }
  }
  return Object.freeze({
    trigger(reason = 'activity') {
      if (disposed) return;
      dirty = true;
      lastReason = reason;
      if (!running) schedule(debounceMs);
    },
    startPeriodic() {
      if (disposed || periodic) return;
      periodic = setIntervalImpl(() => {
        // Periodic freshness: back up even without a send/open this session
        // segment, so a long-lived tab cannot drift indefinitely.
        dirty = true;
        lastReason = 'periodic';
        if (!running) schedule(0);
      }, periodicMs);
      if (periodic && typeof periodic.unref === 'function') periodic.unref();
    },
    async flush() {
      if (timer) { clearTimeoutImpl(timer); timer = null; }
      lastRunAt = 0;
      await execute();
    },
    state() { return { dirty, running, lastRunAt, lastReason }; },
    dispose() {
      disposed = true;
      if (timer) clearTimeoutImpl(timer);
      if (periodic) clearIntervalImpl(periodic);
      timer = null; periodic = null;
    }
  });
}

/**
 * Bound a snapshot to the newest rows that fit the record/byte caps.
 * Older history beyond the bound is reported via `truncated`, never
 * silently claimed as backed up; history sync and other devices still
 * cover it.
 */
export function selectBoundedSnapshotRows(rows, {
  maxRecords = AUTO_BACKUP_MAX_RECORDS,
  maxBytes = AUTO_BACKUP_MAX_BUNDLE_BYTES,
  estimateRecordBytes = 760
} = {}) {
  const sorted = [...(rows || [])].sort((a, b) => {
    const byTime = String(b?.created_at || '').localeCompare(String(a?.created_at || ''));
    return byTime || String(b?.id || '').localeCompare(String(a?.id || ''));
  });
  const byteCap = Math.max(1, Math.floor(maxBytes / estimateRecordBytes));
  const limit = Math.min(maxRecords, byteCap);
  const selected = sorted.slice(0, limit);
  return {
    rows: selected,
    truncated: sorted.length > selected.length,
    omittedCount: sorted.length - selected.length
  };
}

function encodeRawKey(rawKey) {
  let binary = '';
  for (const byte of rawKey) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function decodeRawKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new TypeError('Invalid group epoch key record');
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') +
    '='.repeat((4 - value.length % 4) % 4);
  const raw = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
  if (raw.byteLength !== 32) throw new TypeError('Invalid group epoch key record');
  return raw;
}

/** Serialize held group epoch keys for inside the encrypted bundle only. */
export function encodeGroupEpochKeyRecords(entries) {
  const records = [];
  const seen = new Set();
  for (const entry of entries || []) {
    if (!UUID.test(entry?.conversationId || '') ||
        !Number.isSafeInteger(entry?.epoch) || entry.epoch < 1 ||
        !(entry.rawKey instanceof Uint8Array) || entry.rawKey.byteLength !== 32)
      throw new TypeError('Invalid group epoch key entry');
    const id = entry.conversationId + ':' + entry.epoch;
    if (seen.has(id)) continue;
    seen.add(id);
    records.push({
      conversationId: entry.conversationId, epoch: entry.epoch,
      rawKey: encodeRawKey(entry.rawKey)
    });
  }
  if (records.length > 10000) throw new RangeError('Too many group epoch keys to back up');
  return records;
}
export function decodeGroupEpochKeyRecords(records) {
  if (!Array.isArray(records) || records.length > 10000)
    throw new TypeError('Invalid group epoch key records');
  const seen = new Set();
  return records.map(record => {
    if (!UUID.test(record?.conversationId || '') ||
        !Number.isSafeInteger(record?.epoch) || record.epoch < 1)
      throw new TypeError('Invalid group epoch key record');
    const id = record.conversationId + ':' + record.epoch;
    if (seen.has(id)) throw new TypeError('Duplicate group epoch key record');
    seen.add(id);
    return {
      conversationId: record.conversationId, epoch: record.epoch,
      rawKey: decodeRawKey(record.rawKey)
    };
  });
}

/**
 * Decide whether a freshly built snapshot may replace the current
 * recovery point. An empty snapshot must never replace an existing
 * backup, and a snapshot that shrinks below the restored baseline
 * (rows exist here but are unreadable) must not flip either: both are
 * the reinstall signature that destroyed history in production proof.
 */
export function autoBackupSnapshotDecision({
  messageCount, groupEpochCount, skippedCount = 0,
  hasExistingBackup = false, baselineMessageCount = null,
  baselineGroupEpochCount = null
} = {}) {
  const total = (messageCount || 0) + (groupEpochCount || 0);
  const baselineTotal = (baselineMessageCount || 0) + (baselineGroupEpochCount || 0);
  if (total === 0 && (hasExistingBackup || baselineTotal > 0 || skippedCount > 0))
    return { store: false, reason: 'empty-snapshot' };
  if (baselineMessageCount !== null && messageCount < baselineMessageCount &&
      skippedCount > 0)
    return { store: false, reason: 'shrinks-below-baseline' };
  return { store: true, reason: null };
}

/**
 * Merge every decryptable retained candidate: an empty newer snapshot
 * must never shadow keys in an older retained version.
 */
export function mergeRestoredAutoBackupCandidates(decrypted) {
  if (!Array.isArray(decrypted) || !decrypted.length) return null;
  const chosen = decrypted.find(item =>
    item.restored.records.length + item.restored.groupEpochKeys.length > 0) ||
    decrypted[0];
  const recordById = new Map();
  const groupById = new Map();
  for (const item of decrypted) {
    for (const record of item.restored.records)
      recordById.set(record.context.conversationId + ':' + record.context.messageId, record);
    for (const entry of item.restored.groupEpochKeys)
      groupById.set(entry.conversationId + ':' + entry.epoch, entry);
  }
  return {
    candidate: chosen.candidate,
    restored: Object.freeze({
      ...chosen.restored,
      records: Object.freeze([...recordById.values()]),
      groupEpochKeys: [...groupById.values()]
    })
  };
}
