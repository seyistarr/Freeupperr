/*
 * FreeUpper 1:1 private-text integration boundary.
 * No plaintext fallback: callers must use this module for every message in an
 * e2ee_enabled conversation. Device identity and session are account-bound.
 */
import { encryptPrivateText, decryptPrivateText } from './chat-private-text-crypto.js';
import { signPrivateTextPayload, verifyPrivateTextPayload } from './chat-private-text-signatures.js';
import { registerE2EEDevice, bindE2EEDeviceSigningKey, listConversationE2EEDevices, consentToPrivateConversationE2EE, listE2EEDevices, approveE2EEDevice, resetE2EEDeviceTrust } from './chat-private-media-device-client.js';
import { loadDevicePrivateKey, loadDeviceSigningIdentity } from './chat-private-media-device-store.js';
import { loadRestoredPrivateTextHistoryKey, decryptWithRestoredPrivateTextHistoryKey, createPrivateTextHistoryBackup, restorePrivateTextHistoryBackup, persistRestoredPrivateTextHistoryKeys } from './chat-private-text-history-backup.js';
import { generateE2EERecoveryKit, parseE2EERecoveryKit } from './chat-private-recovery-crypto.js';
import { storeE2EERecoveryBackup, fetchE2EERecoveryBackup, listE2EERecoveryBackups, registerE2EERecoveryAuthority, createE2EERecoveryChallenge, finalizeE2EERecovery } from './chat-private-media-device-client.js';
import { ensureE2EERecoveryAuthority, restoreRecoverableDeviceIdentity } from './chat-private-device-recovery-lifecycle.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_KEY = 'freeupper.e2ee.device-id.v1:';
const directories = new Map();
const identityPromises = new Map();

function deviceId(userId) {
  const key = DEVICE_KEY + userId;
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID().replaceAll('-', '');
    localStorage.setItem(key, id);
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throw new Error('Invalid local E2EE device identity');
  return id;
}
async function sessionFor(sb, expectedUserId) {
  if (!sb?.auth?.getSession) throw new Error('Authenticated E2EE session unavailable');
  const { data, error } = await sb.auth.getSession();
  if (error || !data?.session?.access_token || data.session.user?.id !== expectedUserId)
    throw new Error('Sign in again before using encrypted messaging');
  return data.session;
}
async function localIdentity(sb, userId) {
  if (!identityPromises.has(userId)) identityPromises.set(userId, (async () => {
    const session = await sessionFor(sb, userId);
    const id = deviceId(userId);
    const registration = await registerE2EEDevice({
      accessToken: session.access_token, deviceId: id, label: 'This device'
    });
    if (registration.status !== 'trusted') {
      const pending = new Error('This device is awaiting approval by an existing trusted device');
      pending.code = 'device_pending_approval';
      throw pending;
    }
    const [privateKey, signing] = await Promise.all([
      loadDevicePrivateKey(id), loadDeviceSigningIdentity(id)
    ]);
    if (!privateKey || !signing?.privateKey || !signing?.publicKeyJwk)
      throw new Error('Trusted device private keys are unavailable');
    const signingBound = await bindE2EEDeviceSigningKey({
      accessToken: session.access_token, deviceId: id
    });
    if (signingBound.status !== 'already_bound' && signingBound.status !== 'bound' && signingBound.status !== 'signing_bound')
      throw new Error('Device signing key is not bound to the trusted ECDH identity');
    return { id, privateKey, signing, userId };
  })().catch(error => { identityPromises.delete(userId); throw error; }));
  const result = await identityPromises.get(userId);
  if (result.userId !== userId) throw new Error('Local E2EE identity belongs to another account');
  return result;
}
async function directoryFor(sb, userId, conversationId) {
  const session = await sessionFor(sb, userId);
  const cached = directories.get(conversationId);
  if (cached && cached.expiresAt > Date.now() && cached.userId === userId) return cached.devices;
  const result = await listConversationE2EEDevices({
    accessToken: session.access_token, conversationId
  });
  if (!Array.isArray(result.devices) || result.devices.length < 2)
    throw new Error('Both participants need trusted devices');
  if (Array.isArray(result.historicalSigningKeys)) {
    Object.defineProperty(result.devices, 'historicalSigningKeys', {
      value: result.historicalSigningKeys, enumerable: false, configurable: false
    });
  }
  directories.set(conversationId, {
    userId, devices: result.devices, expiresAt: Date.now() + 30_000
  });
  return result.devices;
}
function contextFor(message) {
  return {
    conversationId: message.conversation_id,
    messageId: message.id,
    senderId: message.sender_id
  };
}
export async function preparePrivateTextDevice({ sb, userId }) {
  await localIdentity(sb, userId);
  return { status: 'trusted' };
}
export async function consentPrivateChat({ sb, userId, conversationId }) {
  await localIdentity(sb, userId);
  const session = await sessionFor(sb, userId);
  return consentToPrivateConversationE2EE({
    accessToken: session.access_token, conversationId
  });
}
export async function encryptPrivateChatText({ sb, userId, conversationId, messageId, plaintext }) {
  if (![userId, conversationId, messageId].every(value => typeof value === 'string' && UUID.test(value)))
    throw new TypeError('Invalid encrypted-message identity');
  const [identity, devices] = await Promise.all([
    localIdentity(sb, userId), directoryFor(sb, userId, conversationId)
  ]);
  const ownDevice = devices.find(item => item.account_id === userId &&
    item.device_id === identity.id && item.status === 'trusted');
  if (!ownDevice || ownDevice.signing_fingerprint !== identity.signing.fingerprint ||
      ownDevice.signing_key_version !== identity.signing.keyVersion) {
    throw new Error('This device signing identity is not trusted by the server; refresh device approval');
  }
  const context = { conversationId, messageId, senderId: userId };
  const payload = await encryptPrivateText(plaintext, context, devices);
  const signature = await signPrivateTextPayload(payload, context, identity.signing.privateKey);
  return {
    encryption_version: 1,
    encrypted_payload: { ...payload, senderDeviceId: identity.id, signature }
  };
}
export async function decryptPrivateChatMessages({ sb, userId, conversationId, rows }) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  if (!rows.some(row => row?.encryption_version === 1)) {
    // Pre-activation history may contain plaintext. Once the conversation is
    // encrypted, never reveal those legacy rows in its encrypted view.
    return rows.map(row => ({ ...row, text: '', decryption_error: true }));
  }
  let identity = null;
  try { identity = await localIdentity(sb, userId); } catch { /* Device approval is mandatory before any message content can be decrypted. */ }
  const devices = await directoryFor(sb, userId, conversationId);
  if (!identity) {
    // A recovery kit may restore opaque history keys locally, but possession of
    // the kit must never authorize an unapproved device to read conversation
    // content. The existing device-approval flow must succeed first.
    return rows.map(row => ({ ...row, text: '', decryption_error: true }));
  }
  const output = [];
  for (const row of rows) {
    if (row.encryption_version !== 1) {
      // A mixed plaintext/encrypted history is a security violation.
      output.push({ ...row, text: '', decryption_error: true });
      continue;
    }
    try {
      const payload = row.encrypted_payload;
      const context = contextFor(row);
      const signedPayload = {
        version: payload.version, algorithm: payload.algorithm, nonce: payload.nonce,
        ciphertext: payload.ciphertext, keyEnvelopes: payload.keyEnvelopes
      };
      // A sender may have rotated or revoked the original device. Preserve
      // signature verification with its authenticated historical public key;
      // historical keys are verification-only and never recipient devices.
      const signerCandidates = [
        ...devices.filter(item => item.account_id === row.sender_id &&
          item.device_id === payload?.senderDeviceId && item.signing_public_key_jwk &&
          item.signing_fingerprint && ['trusted','revoked','pending'].includes(item.status)),
        ...(devices.historicalSigningKeys || []).filter(item =>
          item.account_id === row.sender_id && item.device_id === payload?.senderDeviceId &&
          item.public_key_jwk && item.fingerprint)
      ];
      let valid = false;
      for (const signer of signerCandidates) {
        const publicKey = signer.signing_public_key_jwk || signer.public_key_jwk;
        try {
          if (await verifyPrivateTextPayload(signedPayload, context, payload.signature, publicKey)) {
            valid = true; break;
          }
        } catch { /* try the next authenticated historical signing key */ }
      }
      if (!valid) throw new Error('Encrypted message signature verification failed');
      let text;
      let ordinaryError = null;
      if (identity) {
        try {
          text = await decryptPrivateText(payload, context, {
            accountId: userId, deviceId: identity.id,
            keyVersion: devices.find(item => item.account_id === userId &&
              item.device_id === identity.id)?.key_version,
            privateKey: identity.privateKey
          });
        } catch (error) { ordinaryError = error; }
      }
      if (text === undefined) {
        const historyKey = await loadRestoredPrivateTextHistoryKey({ accountId: userId, context });
        if (!historyKey) throw ordinaryError || new Error('No local device key or restored history key is available');
        const authenticatedSenderKeys = [
          ...devices.filter(item => item.account_id === row.sender_id &&
            item.signing_public_key_jwk && item.signing_fingerprint)
            .map(item => ({ accountId: item.account_id, fingerprint: item.signing_fingerprint,
              publicKeyJwk: item.signing_public_key_jwk, status: item.status })),
          ...(devices.historicalSigningKeys || []).filter(item => item.account_id === row.sender_id)
            .map(item => ({ accountId: item.account_id, fingerprint: item.fingerprint,
              publicKeyJwk: item.public_key_jwk, status: 'historical' }))
        ];
        text = await decryptWithRestoredPrivateTextHistoryKey({
          row, restoredRecord: { context, historyKey }, authenticatedSenderKeys
        });
      }
      output.push({ ...row, text, decryption_error: false });
    } catch {
      output.push({ ...row, text: '', decryption_error: true });
    }
  }
  return output;
}


/**
 * Fetch every encrypted row for the supplied conversations in bounded pages.
 * This avoids silently backing up only the currently rendered chat window.
 */
export async function fetchCompleteEncryptedPrivateTextHistory({ sb, userId, conversationIds, pageSize = 500 }) {
  await sessionFor(sb, userId);
  if (!Array.isArray(conversationIds) || !conversationIds.length ||
      conversationIds.some(id => !UUID.test(id || '')) ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
    throw new TypeError('Valid conversation IDs and page size are required');
  }
  const rows = [];
  const seen = new Set();
  for (const conversationId of [...new Set(conversationIds)]) {
    let offset = 0;
    for (;;) {
      // Page the complete conversation timeline, not only rows already marked
      // encrypted. If any legacy/plaintext row remains in an E2EE conversation,
      // fail closed instead of silently producing a backup that looks complete.
      const { data, error } = await sb.from('messages').select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const page = data || [];
      for (const row of page) {
        if (row?.encryption_version !== 1 || row?.text != null ||
            row?.encrypted_payload == null) {
          throw new Error('Complete recovery is unavailable: this conversation contains a message that is not stored as encrypted-only ciphertext');
        }
        if (seen.has(row.id)) throw new Error('Encrypted history paging returned a duplicate message');
        seen.add(row.id);
        rows.push(row);
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
  }
  if (!rows.length) throw new Error('No encrypted private-text history was found for backup');
  return rows;
}

/**
 * Create and upload a recovery-kit-encrypted history backup from the complete
 * encrypted rows supplied by the caller. The recovery kit is returned once and
 * is never sent to the server. Callers must page all encrypted history before
 * invoking this function; a partial row set is not represented as complete.
 */
export async function createAndStorePrivateTextHistoryBackup({ sb, userId, rows }) {
  if (!Array.isArray(rows) || rows.length === 0)
    throw new TypeError('Complete encrypted message history is required');
  if (rows.some(row => row?.encryption_version !== 1))
    throw new Error('History backup requires encrypted-only message rows');
  const session = await sessionFor(sb, userId);
  const identity = await localIdentity(sb, userId);
  const conversationIds = [...new Set(rows.map(row => row.conversation_id))];
  if (conversationIds.some(id => !UUID.test(id || '')))
    throw new Error('Encrypted history contains an invalid conversation ID');
  const trustedDevicesByConversation = await Promise.all(conversationIds.map(async conversationId => ({
    conversationId, devices: await directoryFor(sb, userId, conversationId)
  })));
  const existingBackups = await listE2EERecoveryBackups({ accessToken:session.access_token });
  const versions = (existingBackups.backups || []).map(item => item.key_version);
  const keyVersion = versions.length ? Math.max(...versions) + 1 : 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1)
    throw new Error('Recovery backup version space is exhausted');
  const { kit, secret } = generateE2EERecoveryKit();
  const backupId = crypto.randomUUID();
  try {
    const authority = await ensureE2EERecoveryAuthority({ deviceId: identity.id, rotate: true });
    const envelope = await createPrivateTextHistoryBackup({
      accountId: userId, backupId, keyVersion, recoverySecret: secret,
      rows, trustedDevicesByConversation, localDeviceId: identity.id,
      localPrivateKey: identity.privateKey,
      recoveryAuthorityPrivateKey: authority.backupRecord
    });
    await storeE2EERecoveryBackup({
      accessToken: session.access_token, backupId, keyVersion, envelope
    });
    await registerE2EERecoveryAuthority({ accessToken:session.access_token,
      deviceId:identity.id, backupId, keyVersion,
      publicKeyJwk:authority.publicKeyJwk, fingerprint:authority.fingerprint });
    return Object.freeze({
      backupId, keyVersion, recoveryKit: kit,
      encryptedMessageCount: rows.length,
      uploaded: true,
      warning: 'Store this recovery kit securely. It cannot be retrieved from FreeUpper.'
    });
  } finally {
    secret.fill(0);
  }
}

/**
 * Restore a previously uploaded history backup. Conversation IDs must come
 * from the caller's authenticated conversation history so every sender key is
 * checked against the current trusted-device directory before local storage.
 */
export async function restoreStoredPrivateTextHistoryBackup({
  sb, userId, backupId, keyVersion, recoveryKit, conversationIds
}) {
  if (!UUID.test(backupId || '') || !Array.isArray(conversationIds) ||
      !conversationIds.length || conversationIds.some(id => !UUID.test(id || '')))
    throw new TypeError('Backup ID and authenticated conversation IDs are required');
  const session = await sessionFor(sb, userId);
  const result = await fetchE2EERecoveryBackup({
    accessToken: session.access_token, backupId
  });
  const envelope = result?.envelope || result?.backup?.envelope;
  if (!envelope) throw new Error('Encrypted recovery backup was not found');
  const resolvedKeyVersion = keyVersion ?? result.keyVersion ?? envelope.keyVersion;
  if (!Number.isSafeInteger(resolvedKeyVersion) || resolvedKeyVersion < 1 ||
      envelope.keyVersion !== resolvedKeyVersion)
    throw new Error('Recovery backup key version is invalid');
  const secret = parseE2EERecoveryKit(recoveryKit);
  try {
    const directoriesForConversations = await Promise.all([...new Set(conversationIds)].map(async conversationId => ({
      conversationId, devices: await directoryFor(sb, userId, conversationId)
    })));
    const authenticatedSenderKeys = directoriesForConversations.flatMap(({ devices }) => [
      ...devices.filter(device => device.signing_public_key_jwk && device.signing_fingerprint)
        .map(device => ({
          accountId: device.account_id, fingerprint: device.signing_fingerprint,
          publicKeyJwk: device.signing_public_key_jwk, status: device.status
        })),
      ...(devices.historicalSigningKeys || []).map(device => ({
        accountId: device.account_id, fingerprint: device.fingerprint,
        publicKeyJwk: device.public_key_jwk, status: 'historical'
      }))
    ]);
    const unique = new Map();
    for (const item of authenticatedSenderKeys)
      unique.set(item.accountId + ':' + item.fingerprint, item);
    const records = await restorePrivateTextHistoryBackup({
      accountId: userId, backupId, keyVersion:resolvedKeyVersion, recoverySecret: secret,
      encryptedBackup: envelope, authenticatedSenderKeys: [...unique.values()]
    });
    const authorityRecord = records.recoveryAuthorityPrivateKey;
    if (!authorityRecord)
      throw new Error('This backup does not contain a registered device-recovery authority');
    const recoveredDeviceId = crypto.randomUUID().replaceAll('-', '');
    // Do not swap the local device pointer yet: if any step below fails, the
    // previous (possibly trusted) identity must remain the active one.
    const recovered = await restoreRecoverableDeviceIdentity({
      deviceId: recoveredDeviceId, accountId: userId, backupId, keyVersion:resolvedKeyVersion,
      recoveryKit, encryptedBackup: envelope, label: 'Recovered device'
    });
    const challenge = await createE2EERecoveryChallenge({
      accessToken: session.access_token, backupId, deviceId: recoveredDeviceId,
      ecdhPublicKeyJwk: recovered.publicKeyJwk,
      ecdhFingerprint: recovered.fingerprint,
      signingPublicKeyJwk: recovered.signingPublicKeyJwk,
      signingFingerprint: recovered.signingFingerprint
    });
    if (challenge.accountId !== userId || challenge.backupId !== backupId ||
        challenge.deviceId !== recoveredDeviceId ||
        challenge.recoveryFingerprint !== recovered.recoveryAuthorityFingerprint ||
        challenge.keyVersion !== resolvedKeyVersion)
      throw new Error('Recovery authority does not match the server-registered backup');
    const finalized = await finalizeE2EERecovery({
      accessToken: session.access_token, challenge,
      recoveryAuthorityPrivateKey: recovered.recoveryAuthorityPrivateKey,
      label: 'Recovered device'
    });
    // Kit + recent sign-in trusts the recovered device (WhatsApp-style).
    // Tolerate the legacy pending_approval result during rollout skew.
    if (finalized.status !== 'trusted' && finalized.status !== 'pending_approval')
      throw new Error('Recovered device was not trusted');
    localStorage.setItem(DEVICE_KEY + userId, recoveredDeviceId);
    identityPromises.delete(userId);
    directories.clear();
    const stored = await persistRestoredPrivateTextHistoryKeys({ accountId: userId, records });
    return Object.freeze({
      status: finalized.status, deviceId: recoveredDeviceId,
      restoredMessageCount: stored.stored,
      deviceApprovalStillRequired: finalized.status !== 'trusted',
      recoveryFinalized: true
    });
  } finally {
    secret.fill(0);
  }
}

export async function listStoredPrivateTextHistoryBackups({ sb, userId }) {
  const session = await sessionFor(sb, userId);
  return listE2EERecoveryBackups({ accessToken: session.access_token });
}

export async function listPrivateTextDevices({ sb, userId }) {
  const session = await sessionFor(sb, userId);
  const result = await listE2EEDevices({ accessToken: session.access_token });
  return { devices: result.devices || [], ownDeviceId: deviceId(userId) };
}
export async function approvePrivateTextDevice({ sb, userId, targetDeviceId }) {
  const identity = await localIdentity(sb, userId);
  const session = await sessionFor(sb, userId);
  const result = await approveE2EEDevice({
    accessToken: session.access_token, deviceId: identity.id, targetDeviceId
  });
  directories.clear();
  return result;
}

/**
 * Reset encryption trust to this device when neither a recovery kit nor a
 * trusted device is available. The server revokes every other device and
 * destroys the old recovery backup/kit; old encrypted history stays
 * unreadable here and a new backup must be created afterwards.
 */
export async function resetPrivateTextDeviceTrust({ sb, userId }) {
  const session = await sessionFor(sb, userId);
  let id = deviceId(userId);
  let registration;
  try {
    registration = await registerE2EEDevice({
      accessToken: session.access_token, deviceId: id, label: 'This device'
    });
  } catch (error) {
    // A device revoked by a reset elsewhere can never be reactivated;
    // rotate to a fresh local identity and reset trust to that instead.
    if (!/revoked/i.test(error?.message || '')) throw error;
    id = crypto.randomUUID().replaceAll('-', '');
    localStorage.setItem(DEVICE_KEY + userId, id);
    identityPromises.delete(userId);
    registration = await registerE2EEDevice({
      accessToken: session.access_token, deviceId: id, label: 'This device'
    });
  }
  if (registration.status === 'trusted') return { status: 'trusted', deviceId: id };
  const result = await resetE2EEDeviceTrust({
    accessToken: session.access_token, deviceId: id
  });
  if (result.status !== 'trusted') throw new Error('Device trust reset was rejected');
  identityPromises.delete(userId);
  directories.clear();
  return { status: 'trusted', deviceId: id };
}
