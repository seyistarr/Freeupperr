/**
 * Client-side export and restore of encrypted private-text history keys.
 * This module accepts only encrypted message rows and authenticated device
 * directory entries. The returned envelope is opaque and safe for server storage.
 */
import {
  encodeE2EERecoveryBundle, encryptE2EERecoveryBundle,
  decryptE2EERecoveryBundle, decodeE2EERecoveryBundle
} from './chat-private-recovery-crypto.js?v=e2ee-default-v11';
import {
  exportPrivateTextHistoryKey, decryptPrivateTextWithRecoveredHistoryKey
} from './chat-private-text-recovery.js?v=e2ee-default-v11';
import { fingerprintSigningPublicKey } from './chat-private-device-signing.js?v=e2ee-default-v11';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertBackupContext({ accountId, backupId, keyVersion }) {
  if (!UUID.test(accountId || '') || !UUID.test(backupId || '') ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new TypeError('Invalid private-text history backup context');
  }
}
// JWK member order differs between exportKey, jsonb storage, and backup
// bundles; compare key material, not serialization.
function samePublicKeyJwk(a, b) {
  return !!a && !!b && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y;
}
function messageContext(row) {
  return { conversationId: row.conversation_id, messageId: row.id, senderId: row.sender_id };
}
function signedPayload(payload) {
  if (!payload || payload.version !== 1 || payload.algorithm !== 'A256GCM' ||
      typeof payload.nonce !== 'string' || typeof payload.ciphertext !== 'string' ||
      !Array.isArray(payload.keyEnvelopes)) throw new Error('Invalid encrypted message row');
  return {
    version: payload.version, algorithm: payload.algorithm, nonce: payload.nonce,
    ciphertext: payload.ciphertext, keyEnvelopes: payload.keyEnvelopes
  };
}
function resolveLocalDevice(devices, accountId, deviceId) {
  const matches = devices.filter(device => device.account_id === accountId &&
    device.device_id === deviceId && device.status === 'trusted');
  if (matches.length !== 1) throw new Error('A unique trusted local device is required for history backup');
  return matches[0];
}
function resolveSenderSigningKey(devices, row, payload) {
  const current = devices.filter(device => device.account_id === row.sender_id &&
    device.device_id === payload.senderDeviceId &&
    ['trusted','revoked','pending'].includes(device.status) &&
    device.signing_public_key_jwk && /^[a-f0-9]{64}$/.test(device.signing_fingerprint || ''))
    .map(device => ({ publicKeyJwk: device.signing_public_key_jwk,
      fingerprint: device.signing_fingerprint }));
  const historical = (devices.historicalSigningKeys || [])
    .filter(device => device.account_id === row.sender_id &&
      device.device_id === payload.senderDeviceId && device.public_key_jwk &&
      /^[a-f0-9]{64}$/.test(device.fingerprint || ''))
    .map(device => ({ publicKeyJwk: device.public_key_jwk, fingerprint: device.fingerprint }));
  const unique = new Map([...current, ...historical].map(item => [item.fingerprint, item]));
  if (unique.size !== 1) throw new Error('Authenticated historical sender signing key is unavailable or ambiguous');
  return unique.values().next().value;
}

/**
 * Build a recovery-kit-encrypted backup from encrypted messages. The local
 * trusted device unwraps each existing content key; sender keys are sourced
 * from the authenticated trusted-device directory. Plaintext is never created.
 */
export async function createPrivateTextHistoryBackup({
  accountId, backupId, keyVersion, recoverySecret, rows,
  trustedDevicesByConversation, localDeviceId, localPrivateKey,
  recoveryAuthorityPrivateKey, historyWrapsByMessageId
}) {
  assertBackupContext({ accountId, backupId, keyVersion });
  if (!Array.isArray(rows) || !Array.isArray(trustedDevicesByConversation) ||
      typeof localDeviceId !== 'string' || !localPrivateKey) {
    throw new TypeError('Encrypted history rows and trusted device context are required');
  }
  // Rows this device cannot read (reinstall before history sync, sender
  // signing key no longer in the directory, signature/unwrap failure) must
  // not abort the whole backup: they are skipped and counted, and every
  // readable row plus the recovery authority still backs up. Skipped rows
  // stay recoverable later via history sync + a fresh backup.
  const seen = new Set();
  const records = [];
  const skipped = [];
  for (const row of rows) {
    if (row?.encryption_version !== 1) continue;
    const payload = row.encrypted_payload;
    const context = messageContext(row);
    if (![context.conversationId, context.messageId, context.senderId].every(value => UUID.test(value || ''))) {
      skipped.push({ messageId: row?.id || null, reason: 'invalid-context' });
      continue;
    }
    const key = context.conversationId + ':' + context.messageId;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const devices = trustedDevicesByConversation.find(item => item.conversationId === context.conversationId)?.devices;
      if (!Array.isArray(devices)) throw new Error('Authenticated device directory is missing for a conversation');
      const sourceDevice = resolveLocalDevice(devices, accountId, localDeviceId);
      const sender = resolveSenderSigningKey(devices, row, payload);
      const signingFingerprint = await fingerprintSigningPublicKey(sender.publicKeyJwk);
      if (signingFingerprint !== sender.fingerprint)
        throw new Error('Historical sender signing key does not match its authenticated registry fingerprint');
      const syncEnvelope = (historyWrapsByMessageId?.get?.(context.messageId) || [])
        .find(item => item.accountId === accountId && item.deviceId === localDeviceId);
      const historyKey = await exportPrivateTextHistoryKey({
        payload: signedPayload(payload), signature: payload.signature, context,
        sourceDevice, sourcePrivateKey: localPrivateKey, sourceEnvelope: syncEnvelope,
        senderSigningPublicKeyJwk: sender.publicKeyJwk,
        senderSigningFingerprint: sender.fingerprint
      });
      records.push({ context, historyKey });
    } catch (error) {
      skipped.push({ messageId: context.messageId, reason: String(error?.message || error).slice(0, 120) });
    }
  }
  if (recoveryAuthorityPrivateKey && (recoveryAuthorityPrivateKey.type !== 'ec-identity-private-jwk' ||
      recoveryAuthorityPrivateKey.purpose !== 'device-signing' ||
      recoveryAuthorityPrivateKey.algorithm !== 'ECDSA' ||
      recoveryAuthorityPrivateKey.namedCurve !== 'P-256' ||
      typeof recoveryAuthorityPrivateKey.privateJwk?.d !== 'string'))
    throw new TypeError('A valid recoverable ECDSA authority key record is required');
  if (!records.length && !recoveryAuthorityPrivateKey) {
    const error = new Error('No encrypted messages are readable on this device yet to back up');
    error.code = 'BK-4a'; error.stage = 'envelope-no-readable-messages';
    error.skippedCount = skipped.length;
    throw error;
  }
  let bundle;
  try {
    bundle = encodeE2EERecoveryBundle({
      schema: recoveryAuthorityPrivateKey ? 2 : 1,
      purpose: recoveryAuthorityPrivateKey ? 'private-text-history-and-device-recovery-v1' : 'private-text-history-backup',
      accountId, backupId, keyVersion, records,
      ...(recoveryAuthorityPrivateKey ? { recoveryAuthorityPrivateKey } : {})
    });
  } catch (cause) {
    const error = new Error('Recovery bundle could not be encoded');
    error.code = 'BK-4b'; error.stage = 'envelope-encode'; error.cause = cause;
    throw error;
  }
  let envelope;
  try {
    envelope = await encryptE2EERecoveryBundle({
      secret: recoverySecret, bundle, context: { accountId, backupId, keyVersion }
    });
  } catch (cause) {
    const error = new Error('Recovery bundle could not be encrypted');
    error.code = 'BK-4c'; error.stage = 'envelope-encrypt'; error.cause = cause;
    throw error;
  }
  // Non-enumerable: counts for UI/reporting, never uploaded with the envelope.
  envelope = { ...envelope };
  Object.defineProperties(envelope, {
    backedUpCount: { value: records.length },
    skippedCount: { value: skipped.length },
    skipped: { value: Object.freeze(skipped) }
  });
  return Object.freeze(envelope);
}

/**
 * Restore only content keys from an authenticated encrypted backup. The
 * caller must keep the returned key records locally and must not upload them.
 * Sender signing keys are checked against the current authenticated directory.
 */
export async function restorePrivateTextHistoryBackup({
  accountId, backupId, keyVersion, recoverySecret, encryptedBackup,
  authenticatedSenderKeys
}) {
  assertBackupContext({ accountId, backupId, keyVersion });
  if (!Array.isArray(authenticatedSenderKeys))
    throw new TypeError('Authenticated sender signing-key directory is required');
  const plaintext = await decryptE2EERecoveryBundle({
    secret: recoverySecret, envelope: encryptedBackup,
    expectedContext: { accountId, backupId, keyVersion }
  });
  const bundle = decodeE2EERecoveryBundle(plaintext);
  if (!bundle || ![1, 2].includes(bundle.schema) ||
      (bundle.schema === 1 && bundle.purpose !== 'private-text-history-backup') ||
      (bundle.schema === 2 && (bundle.purpose !== 'private-text-history-and-device-recovery-v1' ||
        !bundle.recoveryAuthorityPrivateKey ||
        bundle.recoveryAuthorityPrivateKey.type !== 'ec-identity-private-jwk' ||
        bundle.recoveryAuthorityPrivateKey.purpose !== 'device-signing' ||
        bundle.recoveryAuthorityPrivateKey.algorithm !== 'ECDSA' ||
        bundle.recoveryAuthorityPrivateKey.namedCurve !== 'P-256' ||
        typeof bundle.recoveryAuthorityPrivateKey.privateJwk?.d !== 'string')) ||
      bundle.accountId !== accountId || bundle.backupId !== backupId ||
      bundle.keyVersion !== keyVersion || !Array.isArray(bundle.records) ||
      (bundle.schema === 1 && bundle.records.length < 1) || bundle.records.length > 100000) {
    throw new Error('Encrypted history backup has an invalid schema or account binding');
  }
  const restored = [];
  const seen = new Set();
  for (const item of bundle.records) {
    const context = item?.context;
    const record = item?.historyKey;
    if (![context?.conversationId, context?.messageId, context?.senderId].every(value => UUID.test(value || '')))
      throw new Error('Encrypted history backup contains an invalid message context');
    const id = context.conversationId + ':' + context.messageId;
    if (seen.has(id)) throw new Error('Encrypted history backup contains duplicate messages');
    seen.add(id);
    const trusted = authenticatedSenderKeys.find(entry => entry.accountId === context.senderId &&
      entry.fingerprint === record?.senderSigningFingerprint &&
      entry.publicKeyJwk && ['trusted','revoked','pending','historical'].includes(entry.status));
    if (!trusted) throw new Error('Historical sender signing key is not authenticated by the trusted-device directory');
    const expectedFingerprint = await fingerprintSigningPublicKey(trusted.publicKeyJwk);
    if (expectedFingerprint !== trusted.fingerprint ||
        !samePublicKeyJwk(trusted.publicKeyJwk, record.senderSigningPublicKeyJwk)) {
      throw new Error('Historical sender signing key does not match the authenticated directory');
    }
    restored.push(Object.freeze({ context, historyKey: record }));
  }
  if (bundle.schema === 2) Object.defineProperty(restored, 'recoveryAuthorityPrivateKey', {
    value: bundle.recoveryAuthorityPrivateKey, enumerable: false
  });
  return Object.freeze(restored);
}

/** Decrypt a historical row using a restored key only after sender-key revalidation. */
export async function decryptWithRestoredPrivateTextHistoryKey({
  row, restoredRecord, authenticatedSenderKeys
}) {
  const context = messageContext(row);
  if (!restoredRecord || restoredRecord.context.conversationId !== context.conversationId ||
      restoredRecord.context.messageId !== context.messageId ||
      restoredRecord.context.senderId !== context.senderId) {
    throw new Error('Restored history key does not match this message');
  }
  const record = restoredRecord.historyKey;
  const trusted = authenticatedSenderKeys.find(entry => entry.accountId === context.senderId &&
    entry.fingerprint === record.senderSigningFingerprint &&
    ['trusted','revoked','pending','historical'].includes(entry.status));
  if (!trusted || !samePublicKeyJwk(trusted.publicKeyJwk, record.senderSigningPublicKeyJwk) ||
      await fingerprintSigningPublicKey(trusted.publicKeyJwk) !== trusted.fingerprint) {
    throw new Error('Historical sender signing key is no longer authenticated');
  }
  return decryptPrivateTextWithRecoveredHistoryKey({
    payload: signedPayload(row.encrypted_payload), context, record
  });
}


/*
 * Restored content keys are persisted only in this browser's IndexedDB.
 * They are never sent to the device service and are scoped by account,
 * conversation and message. The encrypted server backup remains the only
 * portable copy.
 */
const HISTORY_DB = 'freeupper-e2ee-history-keys';
const HISTORY_DB_VERSION = 2;
const HISTORY_STORE = 'history-keys';
const HISTORY_WRAPPING_STORE = 'history-key-wrapping-keys';
const historyEncoder = new TextEncoder();
const historyDecoder = new TextDecoder('utf-8', { fatal: true });
function historyKeyId(accountId, context) {
  if (!UUID.test(accountId || '') ||
      ![context?.conversationId, context?.messageId, context?.senderId].every(value => UUID.test(value || '')))
    throw new TypeError('Invalid account or message context for recovered history key');
  return accountId + ':' + context.conversationId + ':' + context.messageId;
}
function encodeHistoryBytes(value) {
  let binary = '';
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function decodeHistoryBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new TypeError('Invalid encrypted local history-key encoding');
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') +
    '='.repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}
function historyKeyAad(accountId, id) {
  return historyEncoder.encode(['freeupper-e2ee-local-history-key-v1', accountId, id].join('|'));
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
function openHistoryDb(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable for recovered message keys');
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBImpl.open(HISTORY_DB, HISTORY_DB_VERSION); }
    catch (error) { reject(friendlyStorageError(error, 'Unable to open recovered history-key storage')); return; }
    request.onupgradeneeded = event => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(HISTORY_STORE)) {
          db.createObjectStore(HISTORY_STORE, { keyPath: 'id' });
        } else if (event.oldVersion < 2) {
          // Version 1 stored raw content-key records. They were never production
          // released; discard them rather than silently retaining plaintext keys.
          request.transaction.objectStore(HISTORY_STORE).clear();
        }
        if (!db.objectStoreNames.contains(HISTORY_WRAPPING_STORE))
          db.createObjectStore(HISTORY_WRAPPING_STORE, { keyPath: 'accountId' });
      } catch (error) {
        abortQuietly(request.transaction);
        reject(friendlyStorageError(error, 'Unable to open recovered history-key storage'));
      }
    };
    request.onsuccess = () => {
      try { resolve(request.result); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to open recovered history-key storage')); }
    };
    request.onerror = () => reject(friendlyStorageError(request.error, 'Unable to open recovered history-key storage'));
    request.onblocked = () => reject(new Error('Recovered history-key storage upgrade is blocked'));
  });
}
async function localHistoryWrappingKey(db, accountId) {
  const generated = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(HISTORY_WRAPPING_STORE, 'readwrite'); }
    catch (error) { reject(friendlyStorageError(error, 'Unable to access local history-key wrapper')); return; }
    let selected = null;
    let failure;
    try {
      const store = tx.objectStore(HISTORY_WRAPPING_STORE);
      const get = store.get(accountId);
      get.onsuccess = () => {
        try {
          if (get.result?.key) selected = get.result.key;
          else {
            selected = generated;
            store.add({ accountId, key: generated, createdAt: Date.now() });
          }
        } catch (error) {
          failure = friendlyStorageError(error, 'Unable to access local history-key wrapper');
          abortQuietly(tx);
        }
      };
      get.onerror = () => {
        failure = friendlyStorageError(get.error, 'Unable to access local history-key wrapper');
        abortQuietly(tx);
      };
    } catch (error) {
      failure = friendlyStorageError(error, 'Unable to access local history-key wrapper');
      abortQuietly(tx);
    }
    tx.oncomplete = () => {
      try { selected ? resolve(selected) : reject(new Error('Local history-key wrapper unavailable')); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to access local history-key wrapper')); }
    };
    tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to access local history-key wrapper'));
    tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to access local history-key wrapper'));
  });
}
export async function persistRestoredPrivateTextHistoryKeys({ accountId, records, indexedDBImpl } = {}) {
  if (!UUID.test(accountId || '') || !Array.isArray(records) || !records.length)
    throw new TypeError('Account and restored history-key records are required');
  const validated = records.map(item => {
    const id = historyKeyId(accountId, item?.context);
    const key = item?.historyKey;
    if (key?.purpose !== 'private-text-history-content-key' ||
        key.conversationId !== item.context.conversationId ||
        key.messageId !== item.context.messageId || key.senderId !== item.context.senderId)
      throw new Error('Recovered history key does not match its message context');
    return { id, accountId, historyKey: key };
  });
  const db = await openHistoryDb(indexedDBImpl);
  try {
    const wrappingKey = await localHistoryWrappingKey(db, accountId);
    const prepared = await Promise.all(validated.map(async item => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv, additionalData: historyKeyAad(accountId, item.id), tagLength: 128
      }, wrappingKey, historyEncoder.encode(JSON.stringify(item.historyKey)));
      return {
        id: item.id, accountId, schemaVersion: 1,
        iv: encodeHistoryBytes(iv), ciphertext: encodeHistoryBytes(ciphertext),
        savedAt: Date.now()
      };
    }));
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(HISTORY_STORE, 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to persist recovered history keys')); return; }
      let failure;
      try {
        const store = tx.objectStore(HISTORY_STORE);
        for (const record of prepared) store.put(record);
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to persist recovered history keys');
        abortQuietly(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyStorageError(error, 'Unable to persist recovered history keys')); } };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to persist recovered history keys'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to persist recovered history keys'));
    });
    return { stored: prepared.length };
  } finally { db.close(); }
}
export async function loadRestoredPrivateTextHistoryKey({ accountId, context, indexedDBImpl } = {}) {
  const id = historyKeyId(accountId, context);
  const db = await openHistoryDb(indexedDBImpl);
  try {
    const stored = await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(HISTORY_STORE, 'readonly'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to read recovered history key')); return; }
      let failure;
      try {
        const request = tx.objectStore(HISTORY_STORE).get(id);
        request.onsuccess = () => {
          try { resolve(request.result || null); }
          catch (error) { failure = friendlyStorageError(error, 'Unable to read recovered history key'); abortQuietly(tx); }
        };
        request.onerror = () => {
          failure = friendlyStorageError(request.error, 'Unable to read recovered history key');
          abortQuietly(tx);
        };
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to read recovered history key');
        abortQuietly(tx);
      }
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read recovered history key'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read recovered history key'));
    });
    if (!stored) return null;
    if (stored.accountId !== accountId || stored.id !== id || stored.schemaVersion !== 1)
      throw new Error('Stored local history key has invalid account binding');
    const wrappingKey = await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(HISTORY_WRAPPING_STORE, 'readonly'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to read local history-key wrapper')); return; }
      let failure;
      try {
        const request = tx.objectStore(HISTORY_WRAPPING_STORE).get(accountId);
        request.onsuccess = () => {
          try { resolve(request.result?.key || null); }
          catch (error) { failure = friendlyStorageError(error, 'Unable to read local history-key wrapper'); abortQuietly(tx); }
        };
        request.onerror = () => {
          failure = friendlyStorageError(request.error, 'Unable to read local history-key wrapper');
          abortQuietly(tx);
        };
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to read local history-key wrapper');
        abortQuietly(tx);
      }
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read local history-key wrapper'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to read local history-key wrapper'));
    });
    if (!wrappingKey || wrappingKey.type !== 'secret' || wrappingKey.extractable !== false ||
        wrappingKey.algorithm?.name !== 'AES-GCM')
      throw new Error('Local history-key wrapper is unavailable');
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: decodeHistoryBytes(stored.iv),
      additionalData: historyKeyAad(accountId, id), tagLength: 128
    }, wrappingKey, decodeHistoryBytes(stored.ciphertext));
    const record = JSON.parse(historyDecoder.decode(plaintext));
    if (record?.purpose !== 'private-text-history-content-key' ||
        record.conversationId !== context.conversationId ||
        record.messageId !== context.messageId || record.senderId !== context.senderId)
      throw new Error('Decrypted local history key does not match its message context');
    return record;
  } finally { db.close(); }
}
export async function clearRestoredPrivateTextHistoryKeys({ accountId, indexedDBImpl } = {}) {
  if (!UUID.test(accountId || '')) throw new TypeError('Valid account is required');
  const db = await openHistoryDb(indexedDBImpl);
  try {
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([HISTORY_STORE, HISTORY_WRAPPING_STORE], 'readwrite'); }
      catch (error) { reject(friendlyStorageError(error, 'Unable to clear recovered history keys')); return; }
      let failure;
      try {
        const store = tx.objectStore(HISTORY_STORE);
        const request = store.openCursor();
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor) return;
            if (cursor.value?.accountId === accountId) cursor.delete();
            cursor.continue();
          } catch (error) {
            failure = friendlyStorageError(error, 'Unable to clear recovered history keys');
            abortQuietly(tx);
          }
        };
        request.onerror = () => {
          failure = friendlyStorageError(request.error, 'Unable to clear recovered history keys');
          abortQuietly(tx);
        };
        tx.objectStore(HISTORY_WRAPPING_STORE).delete(accountId);
      } catch (error) {
        failure = friendlyStorageError(error, 'Unable to clear recovered history keys');
        abortQuietly(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyStorageError(error, 'Unable to clear recovered history keys')); } };
      tx.onerror = () => reject(failure || friendlyStorageError(tx.error, 'Unable to clear recovered history keys'));
      tx.onabort = () => reject(failure || friendlyStorageError(tx.error, 'Unable to clear recovered history keys'));
    });
  } finally { db.close(); }
}
