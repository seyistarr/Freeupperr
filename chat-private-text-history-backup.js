/**
 * Client-side export and restore of encrypted private-text history keys.
 * This module accepts only encrypted message rows and authenticated device
 * directory entries. The returned envelope is opaque and safe for server storage.
 */
import {
  encodeE2EERecoveryBundle, encryptE2EERecoveryBundle,
  decryptE2EERecoveryBundle, decodeE2EERecoveryBundle,
  encryptAutoBackupBundle, decryptAutoBackupBundle
} from './chat-private-recovery-crypto.js?v=e2ee-default-v13';
import {
  encodeGroupEpochKeyRecords, decodeGroupEpochKeyRecords,
  friendlyAutoBackupStorageError
} from './chat-private-auto-backup.js?v=e2ee-default-v13';
import {
  exportPrivateTextHistoryKey, decryptPrivateTextWithRecoveredHistoryKey
} from './chat-private-text-recovery.js?v=e2ee-default-v13';
import { fingerprintSigningPublicKey } from './chat-private-device-signing.js?v=e2ee-default-v13';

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
 * Collect per-message history content keys from encrypted rows. Strict mode
 * (manual kit backup) fails on any row this device cannot verify/unwrap;
 * automatic snapshots skip such rows and report the count, so one
 * pre-device or unverifiable message cannot block the whole backup.
 * Plaintext is never created either way.
 */
export async function collectPrivateTextHistoryRecords({
  accountId, rows, trustedDevicesByConversation, localDeviceId, localPrivateKey,
  skipUndecryptable = false, historyWrapsByMessageId = null,
  restoredHistoryKeysByMessageId = null
}) {
  if (!Array.isArray(rows) || !Array.isArray(trustedDevicesByConversation) ||
      typeof localDeviceId !== 'string' || !localPrivateKey) {
    throw new TypeError('Encrypted history rows and trusted device context are required');
  }
  const seen = new Set();
  const candidates = [];
  let skippedCount = 0;
  for (const row of rows) {
    if (row?.encryption_version !== 1) continue;
    const payload = row.encrypted_payload;
    const context = messageContext(row);
    if (![context.conversationId, context.messageId, context.senderId].every(value => UUID.test(value || ''))) {
      if (!skipUndecryptable) throw new Error('Encrypted history row has invalid message context');
      skippedCount++; continue;
    }
    const key = context.conversationId + ':' + context.messageId;
    if (seen.has(key)) {
      if (!skipUndecryptable) throw new Error('Duplicate encrypted history message');
      skippedCount++; continue;
    }
    seen.add(key);
    candidates.push({ row, payload, context });
  }
  const records = [];
  // Bounded parallelism: exporting thousands of content keys one ECDH at a
  // time would stall an automatic snapshot for minutes.
  for (let index = 0; index < candidates.length; index += 16) {
    const batch = candidates.slice(index, index + 16);
    const settled = await Promise.all(batch.map(async ({ row, payload, context }) => {
      try {
        const devices = trustedDevicesByConversation.find(item => item.conversationId === context.conversationId)?.devices;
        if (!Array.isArray(devices)) throw new Error('Authenticated device directory is missing for a conversation');
        const sourceDevice = resolveLocalDevice(devices, accountId, localDeviceId);
        const sender = resolveSenderSigningKey(devices, row, payload);
        const signingFingerprint = await fingerprintSigningPublicKey(sender.publicKeyJwk);
        if (signingFingerprint !== sender.fingerprint)
          throw new Error('Historical sender signing key does not match its authenticated registry fingerprint');
        // History-sync wraps let this device export keys for rows it was
        // synced into after a reinstall (BK-4 integration).
        const syncEnvelope = (historyWrapsByMessageId?.get?.(context.messageId) || [])
          .find(item => item.accountId === accountId && item.deviceId === localDeviceId);
        const historyKey = await exportPrivateTextHistoryKey({
          payload: signedPayload(payload), signature: payload.signature, context,
          sourceDevice, sourcePrivateKey: localPrivateKey, sourceEnvelope: syncEnvelope,
          senderSigningPublicKeyJwk: sender.publicKeyJwk,
          senderSigningFingerprint: sender.fingerprint
        });
        return { context, historyKey };
      } catch (error) {
        // A restored device cannot unwrap envelopes addressed to the old
        // device, but it holds the restored content keys locally. Merge
        // them so its next snapshot reproduces the restored baseline
        // instead of shrinking/emptying the backup.
        const restoredKey = restoredHistoryKeysByMessageId?.get?.(context.messageId);
        if (restoredKey?.purpose === 'private-text-history-content-key' &&
            restoredKey.conversationId === context.conversationId &&
            restoredKey.messageId === context.messageId &&
            restoredKey.senderId === context.senderId &&
            typeof restoredKey.contentKey === 'string')
          return { context, historyKey: restoredKey };
        if (!skipUndecryptable) throw error;
        return null;
      }
    }));
    for (const item of settled) {
      if (item) records.push(item); else skippedCount++;
    }
  }
  return { records, skippedCount };
}

function assertAuthorityRecord(record) {
  if (!record || record.type !== 'ec-identity-private-jwk' ||
      record.purpose !== 'device-signing' || record.algorithm !== 'ECDSA' ||
      record.namedCurve !== 'P-256' || typeof record.privateJwk?.d !== 'string')
    throw new TypeError('A valid recoverable ECDSA authority key record is required');
}

/**
 * Build a recovery-kit-encrypted backup from encrypted messages. The local
 * trusted device unwraps each existing content key; sender keys are sourced
 * from the authenticated trusted-device directory. Plaintext is never created.
 */
export async function createPrivateTextHistoryBackup({
  accountId, backupId, keyVersion, recoverySecret, rows,
  trustedDevicesByConversation, localDeviceId, localPrivateKey,
  recoveryAuthorityPrivateKey, historyWrapsByMessageId = null
}) {
  assertBackupContext({ accountId, backupId, keyVersion });
  // BK-4: unreadable rows (reinstall before history sync, sender signing
  // key gone, signature/unwrap failure) are skipped and counted, never
  // aborting the whole backup; readable rows + authority still back up.
  const { records, skippedCount } = await collectPrivateTextHistoryRecords({
    accountId, rows, trustedDevicesByConversation, localDeviceId, localPrivateKey,
    skipUndecryptable: true, historyWrapsByMessageId
  });
  if (recoveryAuthorityPrivateKey) assertAuthorityRecord(recoveryAuthorityPrivateKey);
  if (!records.length && !recoveryAuthorityPrivateKey) {
    const error = new Error('No encrypted messages are readable on this device yet to back up');
    error.code = 'BK-4a'; error.stage = 'envelope-no-readable-messages';
    error.skippedCount = skippedCount;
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
  // Non-enumerable: counts for UI/reporting, never uploaded with envelope.
  envelope = { ...envelope };
  Object.defineProperties(envelope, {
    backedUpCount: { value: records.length },
    skippedCount: { value: skippedCount }
  });
  return Object.freeze(envelope);
}

/**
 * Build one automatic-backup snapshot (bundle schema 3), encrypted under
 * the recovery-code-derived backup key held on this device. The bundle
 * carries 1:1/media history content keys, held group epoch keys, the
 * recovery authority record and public identity metadata. Device private
 * keys are non-extractable by design and are never cloned into a backup;
 * restore mints a fresh device identity and trusts it only through the
 * authority proof that decrypting this bundle makes possible.
 */
export async function createAutoEncryptedBackupSnapshot({
  accountId, backupId, keyVersion, snapshotVersion, writerDeviceId,
  backupKey, salt, kdfIterations, rows, trustedDevicesByConversation,
  localDeviceId, localPrivateKey, recoveryAuthorityPrivateKey,
  groupEpochKeys = [], identity = null, truncated = false, omittedCount = 0,
  historyWrapsByMessageId = null, restoredHistoryKeysByMessageId = null
}) {
  assertBackupContext({ accountId, backupId, keyVersion });
  assertAuthorityRecord(recoveryAuthorityPrivateKey);
  const { records, skippedCount } = await collectPrivateTextHistoryRecords({
    accountId, rows: rows || [], trustedDevicesByConversation,
    localDeviceId, localPrivateKey, skipUndecryptable: true, historyWrapsByMessageId,
    restoredHistoryKeysByMessageId
  });
  const groupRecords = encodeGroupEpochKeyRecords(groupEpochKeys);
  const bundle = encodeE2EERecoveryBundle({
    schema: 3,
    purpose: 'auto-encrypted-backup-v1',
    accountId, backupId, keyVersion, snapshotVersion, writerDeviceId,
    createdAt: new Date().toISOString(),
    truncated: truncated === true,
    omittedCount: Number.isSafeInteger(omittedCount) ? omittedCount : 0,
    skippedCount,
    identity: identity ? {
      sourceDeviceId: identity.sourceDeviceId || writerDeviceId,
      ecdhFingerprint: identity.ecdhFingerprint || null,
      signingFingerprint: identity.signingFingerprint || null
    } : null,
    records, groupEpochKeys: groupRecords, recoveryAuthorityPrivateKey
  });
  const envelope = await encryptAutoBackupBundle({
    key: backupKey, bundle, salt, iterations: kdfIterations,
    context: { accountId, backupId, keyVersion, snapshotVersion, writerDeviceId,
      messageKeyCount: records.length, groupKeyCount: groupRecords.length }
  });
  return Object.freeze({
    envelope, messageCount: records.length,
    groupEpochCount: groupRecords.length, skippedCount,
    truncated: truncated === true
  });
}

/**
 * Decrypt and validate an automatic-backup snapshot locally. Accepts the
 * recovery code (restore/enable on a new device) or the locally held
 * backup key (self-verify before upload). Wrong code, tampering and
 * another account's backup all fail before any trust or storage change.
 */
export async function restoreAutoEncryptedBackup({
  accountId, recoveryCode, backupKey, encryptedBackup, authenticatedSenderKeys,
  allowUnauthenticatedRecords = false
}) {
  if (!UUID.test(accountId || '') || !Array.isArray(authenticatedSenderKeys))
    throw new TypeError('Account and authenticated sender signing-key directory are required');
  const plaintext = await decryptAutoBackupBundle({
    code: recoveryCode, key: backupKey, envelope: encryptedBackup,
    expectedAccountId: accountId
  });
  const bundle = decodeE2EERecoveryBundle(plaintext);
  if (!bundle || bundle.schema !== 3 || bundle.purpose !== 'auto-encrypted-backup-v1' ||
      bundle.accountId !== accountId ||
      bundle.backupId !== encryptedBackup.backupId ||
      bundle.keyVersion !== encryptedBackup.keyVersion ||
      bundle.snapshotVersion !== encryptedBackup.snapshotVersion ||
      bundle.writerDeviceId !== encryptedBackup.writerDeviceId ||
      !Array.isArray(bundle.records) || bundle.records.length > 100000 ||
      !Array.isArray(bundle.groupEpochKeys))
    throw new Error('Encrypted backup has an invalid schema or account binding');
  assertAuthorityRecord(bundle.recoveryAuthorityPrivateKey);
  const groupEpochKeys = decodeGroupEpochKeyRecords(bundle.groupEpochKeys);
  if ((encryptedBackup.messageKeyCount !== undefined &&
       encryptedBackup.messageKeyCount !== bundle.records.length) ||
      (encryptedBackup.groupKeyCount !== undefined &&
       encryptedBackup.groupKeyCount !== groupEpochKeys.length))
    throw new Error('Encrypted backup key counts do not match its contents');
  const restored = [];
  const seen = new Set();
  let droppedCount = 0;
  for (const item of bundle.records) {
    const context = item?.context;
    const record = item?.historyKey;
    if (![context?.conversationId, context?.messageId, context?.senderId].every(value => UUID.test(value || '')))
      throw new Error('Encrypted backup contains an invalid message context');
    const id = context.conversationId + ':' + context.messageId;
    if (seen.has(id)) throw new Error('Encrypted backup contains duplicate messages');
    seen.add(id);
    const trusted = authenticatedSenderKeys.find(entry => entry.accountId === context.senderId &&
      entry.fingerprint === record?.senderSigningFingerprint &&
      entry.publicKeyJwk && ['trusted','revoked','pending','historical'].includes(entry.status));
    if (!trusted) {
      // The sender directory may be unavailable (deleted conversation, or
      // restore before any trusted device exists). The AEAD-authenticated
      // bundle is still valid and read-time decryption revalidates the
      // sender signing key against the directory before releasing
      // plaintext, so callers may keep such records instead of failing
      // or silently dropping the whole history.
      if (!allowUnauthenticatedRecords)
        throw new Error('Historical sender signing key is not authenticated by the trusted-device directory');
      droppedCount++;
      restored.push(Object.freeze({ context, historyKey: record }));
      continue;
    }
    const expectedFingerprint = await fingerprintSigningPublicKey(trusted.publicKeyJwk);
    if (expectedFingerprint !== trusted.fingerprint ||
        !samePublicKeyJwk(trusted.publicKeyJwk, record.senderSigningPublicKeyJwk)) {
      throw new Error('Historical sender signing key does not match the authenticated directory');
    }
    restored.push(Object.freeze({ context, historyKey: record }));
  }
  return Object.freeze({
    records: Object.freeze(restored),
    groupEpochKeys,
    recoveryAuthorityPrivateKey: bundle.recoveryAuthorityPrivateKey,
    backupId: bundle.backupId, keyVersion: bundle.keyVersion,
    snapshotVersion: bundle.snapshotVersion,
    writerDeviceId: bundle.writerDeviceId,
    createdAt: bundle.createdAt || null,
    truncated: bundle.truncated === true,
    droppedCount,
    identity: bundle.identity || null
  });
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
  let droppedCount = 0;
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
    if (!trusted) {
      // The sender directory may be unavailable (deleted conversation, or
      // restore before any trusted device exists). The AEAD-authenticated
      // bundle is still valid and read-time decryption revalidates the
      // sender signing key against the directory before releasing
      // plaintext, so callers may keep such records instead of failing
      // or silently dropping the whole history.
      if (!allowUnauthenticatedRecords)
        throw new Error('Historical sender signing key is not authenticated by the trusted-device directory');
      droppedCount++;
      restored.push(Object.freeze({ context, historyKey: record }));
      continue;
    }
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
const HISTORY_DB_VERSION = 3;
const HISTORY_STORE = 'history-keys';
const HISTORY_WRAPPING_STORE = 'history-key-wrapping-keys';
const GROUP_EPOCH_STORE = 'group-epoch-keys';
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
function abortHistoryTx(tx) { try { tx.abort(); } catch { /* already finished */ } }
function openHistoryDb(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl?.open) throw new Error('IndexedDB is unavailable for recovered message keys');
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBImpl.open(HISTORY_DB, HISTORY_DB_VERSION); }
    catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open recovered history-key storage')); return; }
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
        if (!db.objectStoreNames.contains(GROUP_EPOCH_STORE))
          db.createObjectStore(GROUP_EPOCH_STORE, { keyPath: 'id' });
      } catch (error) {
        abortHistoryTx(request.transaction);
        reject(friendlyAutoBackupStorageError(error, 'Unable to open recovered history-key storage'));
      }
    };
    request.onsuccess = () => {
      try { resolve(request.result); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to open recovered history-key storage')); }
    };
    request.onerror = () => reject(friendlyAutoBackupStorageError(request.error, 'Unable to open recovered history-key storage'));
    request.onblocked = () => reject(new Error('Recovered history-key storage upgrade is blocked'));
  });
}
// Guarded transaction helper: nothing is awaited inside the transaction
// and synchronous handler throws (Safari DataCloneError re-cloning a
// retrieved CryptoKey) become friendly rejections, never raw
// "IDBTransaction will abort..." text. Callers only put freshly built
// records, never a spread of a retrieved one.
function historyTransact(db, stores, mode, operation, fallback) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(stores, mode); }
    catch (error) { reject(friendlyAutoBackupStorageError(error, fallback)); return; }
    let result;
    let failure;
    try {
      const request = operation(tx);
      if (request) {
        request.onsuccess = () => {
          try { result = request.result; }
          catch (error) { failure = friendlyAutoBackupStorageError(error, fallback); abortHistoryTx(tx); }
        };
        request.onerror = () => {
          failure = friendlyAutoBackupStorageError(request.error, fallback);
          abortHistoryTx(tx);
        };
      }
    } catch (error) {
      failure = friendlyAutoBackupStorageError(error, fallback);
      abortHistoryTx(tx);
    }
    tx.oncomplete = () => { try { resolve(result); } catch (error) { reject(friendlyAutoBackupStorageError(error, fallback)); } };
    tx.onerror = () => reject(failure || friendlyAutoBackupStorageError(tx.error, fallback));
    tx.onabort = () => reject(failure || friendlyAutoBackupStorageError(tx.error, fallback));
  });
}
async function localHistoryWrappingKey(db, accountId) {
  const existing = await historyTransact(db, HISTORY_WRAPPING_STORE, 'readonly',
    tx => tx.objectStore(HISTORY_WRAPPING_STORE).get(accountId),
    'Unable to read local history-key wrapper');
  if (existing?.key) return existing.key;
  const generated = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  // Add-only with a freshly generated key: a concurrent tab that won the
  // race keeps its wrapper, and no retrieved CryptoKey is ever re-put.
  try {
    await historyTransact(db, HISTORY_WRAPPING_STORE, 'readwrite',
      tx => tx.objectStore(HISTORY_WRAPPING_STORE).add(
        { accountId, key: generated, createdAt: Date.now() }),
      'Unable to create local history-key wrapper');
    return generated;
  } catch (error) {
    const winner = await historyTransact(db, HISTORY_WRAPPING_STORE, 'readonly',
      tx => tx.objectStore(HISTORY_WRAPPING_STORE).get(accountId),
      'Unable to read local history-key wrapper').catch(() => null);
    if (winner?.key) return winner.key;
    throw error;
  }
}
async function readHistoryWrappingKey(db, accountId) {
  const stored = await historyTransact(db, HISTORY_WRAPPING_STORE, 'readonly',
    tx => tx.objectStore(HISTORY_WRAPPING_STORE).get(accountId),
    'Unable to read local history-key wrapper');
  const wrappingKey = stored?.key || null;
  if (!wrappingKey || wrappingKey.type !== 'secret' || wrappingKey.extractable !== false ||
      wrappingKey.algorithm?.name !== 'AES-GCM')
    throw new Error('Local history-key wrapper is unavailable');
  return wrappingKey;
}
export async function persistRestoredPrivateTextHistoryKeys({ accountId, records, indexedDBImpl } = {}) {
  if (!UUID.test(accountId || '') || !Array.isArray(records))
    throw new TypeError('Account and restored history-key records are required');
  if (!records.length) return { stored: 0 };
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
    await historyTransact(db, HISTORY_STORE, 'readwrite', tx => {
      const store = tx.objectStore(HISTORY_STORE);
      let last;
      for (const record of prepared) last = store.put(record);
      return last;
    }, 'Unable to persist recovered history keys');
    return { stored: prepared.length };
  } finally { db.close(); }
}
export async function loadRestoredPrivateTextHistoryKey({ accountId, context, indexedDBImpl } = {}) {
  const id = historyKeyId(accountId, context);
  const db = await openHistoryDb(indexedDBImpl);
  try {
    const stored = await historyTransact(db, HISTORY_STORE, 'readonly',
      tx => tx.objectStore(HISTORY_STORE).get(id),
      'Unable to read recovered history key') || null;
    if (!stored) return null;
    if (stored.accountId !== accountId || stored.id !== id || stored.schemaVersion !== 1)
      throw new Error('Stored local history key has invalid account binding');
    const wrappingKey = await readHistoryWrappingKey(db, accountId);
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
    // Explicit guarded transaction (not historyTransact): cursor handlers
    // must capture failures instead of throwing inside onsuccess, which
    // aborts with raw IDBTransaction text on Safari.
    await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([HISTORY_STORE, GROUP_EPOCH_STORE, HISTORY_WRAPPING_STORE], 'readwrite'); }
      catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to clear recovered history keys')); return; }
      let failure;
      try {
        for (const storeName of [HISTORY_STORE, GROUP_EPOCH_STORE]) {
          const request = tx.objectStore(storeName).openCursor();
          request.onsuccess = () => {
            try {
              const cursor = request.result;
              if (!cursor) return;
              if (cursor.value?.accountId === accountId) cursor.delete();
              cursor.continue();
            } catch (error) {
              failure = friendlyAutoBackupStorageError(error, 'Unable to clear recovered history keys');
              abortHistoryTx(tx);
            }
          };
          request.onerror = () => {
            failure = friendlyAutoBackupStorageError(request.error, 'Unable to clear recovered history keys');
            abortHistoryTx(tx);
          };
        }
        tx.objectStore(HISTORY_WRAPPING_STORE).delete(accountId);
      } catch (error) {
        failure = friendlyAutoBackupStorageError(error, 'Unable to clear recovered history keys');
        abortHistoryTx(tx);
      }
      tx.oncomplete = () => { try { resolve(); } catch (error) { reject(friendlyAutoBackupStorageError(error, 'Unable to clear recovered history keys')); } };
      tx.onerror = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to clear recovered history keys'));
      tx.onabort = () => reject(failure || friendlyAutoBackupStorageError(tx.error, 'Unable to clear recovered history keys'));
    });
  } finally { db.close(); }
}

/*
 * Restored group epoch keys, encrypted under the same local wrapping key
 * as history content keys and scoped by account + conversation + epoch.
 * They let a restored device read group history even before a member
 * device distributes fresh wraps; server wraps remain authoritative for
 * new epochs.
 */
function groupEpochId(accountId, conversationId, epoch) {
  if (!UUID.test(accountId || '') || !UUID.test(conversationId || '') ||
      !Number.isSafeInteger(epoch) || epoch < 1)
    throw new TypeError('Invalid account, conversation or epoch for restored group key');
  return accountId + ':' + conversationId + ':' + epoch;
}
function groupEpochAad(accountId, id) {
  return historyEncoder.encode(['freeupper-e2ee-local-group-epoch-key-v1', accountId, id].join('|'));
}
export async function persistRestoredGroupEpochKeys({ accountId, groupEpochKeys, indexedDBImpl } = {}) {
  if (!UUID.test(accountId || '') || !Array.isArray(groupEpochKeys))
    throw new TypeError('Account and restored group epoch keys are required');
  if (!groupEpochKeys.length) return { stored: 0 };
  const validated = groupEpochKeys.map(entry => ({
    id: groupEpochId(accountId, entry?.conversationId, entry?.epoch),
    conversationId: entry.conversationId, epoch: entry.epoch, rawKey: entry.rawKey
  }));
  for (const entry of validated) {
    if (!(entry.rawKey instanceof Uint8Array) || entry.rawKey.byteLength !== 32)
      throw new TypeError('Invalid restored group epoch key');
  }
  const db = await openHistoryDb(indexedDBImpl);
  try {
    const wrappingKey = await localHistoryWrappingKey(db, accountId);
    const prepared = await Promise.all(validated.map(async entry => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv, additionalData: groupEpochAad(accountId, entry.id), tagLength: 128
      }, wrappingKey, entry.rawKey);
      return {
        id: entry.id, accountId, conversationId: entry.conversationId,
        epoch: entry.epoch, schemaVersion: 1,
        iv: encodeHistoryBytes(iv), ciphertext: encodeHistoryBytes(ciphertext),
        savedAt: Date.now()
      };
    }));
    await historyTransact(db, GROUP_EPOCH_STORE, 'readwrite', tx => {
      const store = tx.objectStore(GROUP_EPOCH_STORE);
      let last;
      for (const record of prepared) last = store.put(record);
      return last;
    }, 'Unable to persist restored group epoch keys');
    return { stored: prepared.length };
  } finally { db.close(); }
}
export async function loadRestoredGroupEpochKey({ accountId, conversationId, epoch, indexedDBImpl } = {}) {
  const id = groupEpochId(accountId, conversationId, epoch);
  const db = await openHistoryDb(indexedDBImpl);
  try {
    const stored = await historyTransact(db, GROUP_EPOCH_STORE, 'readonly',
      tx => tx.objectStore(GROUP_EPOCH_STORE).get(id),
      'Unable to read restored group epoch key') || null;
    if (!stored) return null;
    if (stored.accountId !== accountId || stored.id !== id || stored.schemaVersion !== 1 ||
        stored.conversationId !== conversationId || stored.epoch !== epoch)
      throw new Error('Stored local group epoch key has invalid account binding');
    const wrappingKey = await readHistoryWrappingKey(db, accountId);
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: decodeHistoryBytes(stored.iv),
      additionalData: groupEpochAad(accountId, id), tagLength: 128
    }, wrappingKey, decodeHistoryBytes(stored.ciphertext));
    const rawKey = new Uint8Array(plaintext);
    if (rawKey.byteLength !== 32) throw new Error('Restored group epoch key is invalid');
    return rawKey;
  } finally { db.close(); }
}
