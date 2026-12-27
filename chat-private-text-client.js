/*
 * FreeUpper private-text integration boundary.
 * Encryption is on by default for 1:1 and group text. No plaintext fallback:
 * callers must use this module for every text message in such a conversation.
 * Device identity and session are account-bound and provisioned silently.
 *
 * 1:1 text uses payload version 1 (per-message key wrapped per device).
 * Group text uses payload version 2: one epoch key per membership epoch,
 * wrapped per member device and distributed by whichever members are
 * online, so groups scale to thousands of members and a new member or
 * device receives every epoch key and can read the full history. Raw epoch
 * keys live in an in-memory cache only (never localStorage); the server-side
 * device wraps are the durable source of truth and are re-unwrapped after
 * a reload.
 */
import { encryptPrivateText, decryptPrivateText } from './chat-private-text-crypto.js';
import { generateGroupEpochKey, encryptGroupText, decryptGroupText,
  wrapGroupEpochKey, unwrapGroupEpochKey } from './chat-private-group-crypto.js';
import { signPrivateTextPayload, verifyPrivateTextPayload,
  signGroupTextPayload, verifyGroupTextPayload } from './chat-private-text-signatures.js';
import { registerE2EEDevice, bindE2EEDeviceSigningKey, listConversationE2EEDevices, consentToPrivateConversationE2EE, listE2EEDevices, approveE2EEDevice, resetE2EEDeviceTrust,
  getGroupKeyState, getGroupDirectoryPage, createGroupEpochKey, putGroupKeyWraps,
  getGroupSignerKeys } from './chat-private-media-device-client.js';
import { reissuePrivateTextDeviceEnvelope } from './chat-private-text-recovery.js';
import { loadDevicePrivateKey, loadDeviceSigningIdentity } from './chat-private-media-device-store.js';
import { loadRestoredPrivateTextHistoryKey, decryptWithRestoredPrivateTextHistoryKey, createPrivateTextHistoryBackup, restorePrivateTextHistoryBackup, persistRestoredPrivateTextHistoryKeys } from './chat-private-text-history-backup.js';
import { generateE2EERecoveryKit, parseE2EERecoveryKit } from './chat-private-recovery-crypto.js';
import { storeE2EERecoveryBackup, fetchE2EERecoveryBackup, listE2EERecoveryBackups, registerE2EERecoveryAuthority, createE2EERecoveryChallenge, finalizeE2EERecovery } from './chat-private-media-device-client.js';
import { ensureE2EERecoveryAuthority, restoreRecoverableDeviceIdentity } from './chat-private-device-recovery-lifecycle.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_KEY = 'freeupper.e2ee.device-id.v1:';
const directories = new Map();
const identityPromises = new Map();
// Raw group epoch keys, in memory only: `${userId}:${conversationId}:${epoch}`.
const groupEpochKeys = new Map();
// One in-flight key distribution per conversation; concurrent senders and
// conversation opens share it instead of paging the directory repeatedly.
const groupDistributions = new Map();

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
async function directoryFor(sb, userId, conversationId, { force = false } = {}) {
  const session = await sessionFor(sb, userId);
  const cached = directories.get(conversationId);
  if (!force && cached && cached.expiresAt > Date.now() && cached.userId === userId) return cached.devices;
  const result = await listConversationE2EEDevices({
    accessToken: session.access_token, conversationId
  });
  // Other members may have no device yet; that must not block sending. The
  // sender wraps for the devices that exist and re-wraps when more appear.
  // The sender's own account must have at least one trusted device.
  if (!Array.isArray(result.devices) ||
      !result.devices.some(item => item.account_id === userId && item.status === 'trusted'))
    throw new Error('This device is not ready for encrypted messaging yet');
  // Directory metadata rides non-enumerably on the device list so existing
  // consumers iterating devices never see it: historical signing keys for
  // verification, whether this is a group (whose directory lists only the
  // caller's own devices; member devices come from the paged group
  // directory), the member count, and whether any other member has a
  // device yet.
  if (Array.isArray(result.historicalSigningKeys)) {
    Object.defineProperty(result.devices, 'historicalSigningKeys', {
      value: result.historicalSigningKeys, enumerable: false, configurable: false
    });
  }
  if (Array.isArray(result.participants)) {
    Object.defineProperty(result.devices, 'participants', {
      value: result.participants, enumerable: false, configurable: false
    });
  }
  if (typeof result.peerHasDevice === 'boolean') {
    Object.defineProperty(result.devices, 'peerHasDevice', {
      value: result.peerHasDevice, enumerable: false, configurable: false
    });
  }
  if (typeof result.isGroup === 'boolean') {
    Object.defineProperty(result.devices, 'isGroup', {
      value: result.isGroup, enumerable: false, configurable: false
    });
  }
  if (Number.isSafeInteger(result.memberCount)) {
    Object.defineProperty(result.devices, 'memberCount', {
      value: result.memberCount, enumerable: false, configurable: false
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
  directories.clear();
  return { status: 'trusted' };
}
export function invalidatePrivateTextDirectory(conversationId) {
  if (conversationId) directories.delete(conversationId);
  else directories.clear();
}
export async function consentPrivateChat({ sb, userId, conversationId }) {
  await localIdentity(sb, userId);
  const session = await sessionFor(sb, userId);
  return consentToPrivateConversationE2EE({
    accessToken: session.access_token, conversationId
  });
}
// Reply linkage rides inside the encrypted plaintext so the server never
// learns which message a reply answers. Non-reply messages stay raw strings
// for compatibility with already-deployed clients.
function encodePrivatePlaintext(plaintext, replyTo) {
  if (!replyTo) return plaintext;
  return JSON.stringify({ fu: 1, text: plaintext, replyTo });
}
function decodePrivatePlaintext(plaintext) {
  if (typeof plaintext === 'string' && plaintext.startsWith('{')) {
    try {
      const parsed = JSON.parse(plaintext);
      if (parsed && parsed.fu === 1 && typeof parsed.text === 'string' &&
          (parsed.replyTo === null || UUID.test(parsed.replyTo || '')))
        return { text: parsed.text, replyTo: parsed.replyTo || null };
    } catch { /* raw user text that happens to look like JSON */ }
  }
  return { text: plaintext, replyTo: null };
}
// ---------------------------------------------------------------------------
// Group epoch keys (payload version 2)
// ---------------------------------------------------------------------------

/**
 * The current epoch exists but this device holds no wrap for it. Another
 * member who holds the epoch key must come online and distribute it; the
 * send fails closed with this code so the caller keeps a retry bubble
 * instead of ever falling back to plaintext or to an older epoch (which a
 * removed member might still hold).
 */
export function groupKeyWaitingError() {
  const error = new Error(
    'Waiting for a group member to share the group encryption key with this device. ' +
    'Your message was not sent; try again once another member has opened the group.');
  error.code = 'group_key_waiting';
  return error;
}
function isGroupEpochConflict(error) {
  return error?.status === 409 || error?.code === 'group_epoch_conflict' ||
    (Number.isSafeInteger(error?.epoch) && /conflict|exists/i.test(error?.message || ''));
}
/** All epoch numbers a state reports, tolerating bare ints or {epoch} rows. */
export function groupStateEpochs(state) {
  const epochs = new Set();
  for (const item of Array.isArray(state?.epochs) ? state.epochs : []) {
    const epoch = Number.isSafeInteger(item) ? item : item?.epoch;
    if (Number.isSafeInteger(epoch) && epoch >= 1) epochs.add(epoch);
  }
  if (Number.isSafeInteger(state?.epoch) && state.epoch >= 1) epochs.add(state.epoch);
  return [...epochs].sort((a, b) => a - b);
}
function nextGroupEpoch(state) {
  const epochs = groupStateEpochs(state);
  return epochs.length ? epochs[epochs.length - 1] + 1 : 1;
}
// Server wrap rows carry the opaque envelope in wrapped_key; writes send it
// back as wrappedKey. The envelope fields stay nested so the row shape is
// exactly {accountId, deviceId, keyVersion, fingerprint, wrappedKey}.
function serverWrapFromEnvelope(envelope) {
  return { accountId: envelope.accountId, deviceId: envelope.deviceId,
    keyVersion: envelope.keyVersion, fingerprint: envelope.fingerprint,
    wrappedKey: { ephemeralPublicKey: envelope.ephemeralPublicKey,
      salt: envelope.salt, nonce: envelope.nonce, wrappedKey: envelope.wrappedKey } };
}
function envelopeFromMyWrap(wrap) {
  const stored = wrap?.wrapped_key ?? wrap?.wrappedKey;
  if (!stored || typeof stored !== 'object') return null;
  return { accountId: wrap.account_id ?? stored.accountId,
    deviceId: wrap.device_id ?? stored.deviceId,
    keyVersion: wrap.key_version ?? stored.keyVersion,
    fingerprint: wrap.fingerprint ?? stored.fingerprint,
    ephemeralPublicKey: stored.ephemeralPublicKey,
    salt: stored.salt, nonce: stored.nonce, wrappedKey: stored.wrappedKey };
}
async function fetchGroupState(sb, userId, conversationId) {
  const session = await sessionFor(sb, userId);
  return getGroupKeyState({ accessToken: session.access_token, conversationId });
}
function epochKeyCacheKey(userId, conversationId, epoch) {
  return userId + ':' + conversationId + ':' + epoch;
}
/**
 * Raw epoch key for one epoch from this device's own wrap in the state, or
 * null when this device has no wrap for it. Cached in memory after the
 * first unwrap; the returned key is cache-owned and must not be zeroed.
 */
async function loadGroupEpochKey({ state, identity, userId, conversationId, epoch }) {
  const cacheKey = epochKeyCacheKey(userId, conversationId, epoch);
  const cached = groupEpochKeys.get(cacheKey);
  if (cached) return cached;
  const wrap = (Array.isArray(state?.myWraps) ? state.myWraps : []).find(item =>
    item?.epoch === epoch && item?.device_id === identity.id &&
    (item?.account_id === undefined || item?.account_id === userId));
  const envelope = wrap && envelopeFromMyWrap(wrap);
  if (!envelope) return null;
  const rawKey = await unwrapGroupEpochKey(envelope, { conversationId, epoch }, {
    accountId: userId, deviceId: identity.id,
    keyVersion: envelope.keyVersion, privateKey: identity.privateKey
  });
  groupEpochKeys.set(cacheKey, rawKey);
  return rawKey;
}
async function wrapEpochKeyForDevices(rawKey, conversationId, epoch, devices) {
  const seen = new Set();
  const targets = [];
  for (const device of devices) {
    if (!device || device.status !== 'trusted') continue;
    const key = device.account_id + ':' + device.device_id;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(device);
  }
  const wraps = [];
  // Bounded parallelism: wrapping for a full 500-device page one ECDH at a
  // time is needlessly slow, and unbounded fan-out stalls the composer.
  for (let index = 0; index < targets.length; index += 32) {
    const batch = await Promise.all(targets.slice(index, index + 32).map(device =>
      wrapGroupEpochKey(rawKey, { conversationId, epoch }, device)));
    for (const envelope of batch) wraps.push(serverWrapFromEnvelope(envelope));
  }
  return wraps;
}
/**
 * Create a new epoch: generate the key, wrap it for the caller's own
 * devices plus the first directory page (at most 500 wraps, own device
 * always included), and register it. Distribution fills in the remaining
 * member devices afterwards. Throws the handler's 409 (with the winning
 * epoch) when a concurrent creator won the race.
 */
async function createGroupEpoch({ sb, userId, conversationId, identity, ownDevices, epoch }) {
  const session = await sessionFor(sb, userId);
  const page = await getGroupDirectoryPage({
    accessToken: session.access_token, conversationId, offset: 0, limit: 500
  });
  const firstPage = Array.isArray(page?.devices) ? page.devices : [];
  // Own devices first so the 500-wrap cap can never squeeze out the actor.
  const targets = [];
  const seen = new Set();
  for (const device of [...ownDevices, ...firstPage]) {
    if (!device || device.status !== 'trusted') continue;
    const key = device.account_id + ':' + device.device_id;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(device);
    if (targets.length >= 500) break;
  }
  if (!targets.some(device => device.account_id === userId && device.device_id === identity.id))
    throw new Error('This device is not ready for encrypted messaging yet');
  const rawKey = generateGroupEpochKey();
  try {
    const wraps = await wrapEpochKeyForDevices(rawKey, conversationId, epoch, targets);
    await createGroupEpochKey({ accessToken: session.access_token, conversationId,
      epoch, actorDeviceId: identity.id, wraps });
  } catch (error) {
    rawKey.fill(0);
    throw error;
  }
  groupEpochKeys.set(epochKeyCacheKey(userId, conversationId, epoch), rawKey);
  return { epoch, rawKey };
}
/**
 * Resolve the epoch key a send must use. A missing epoch or a pending
 * rotation makes this client the creator; losing the create race adopts
 * the winner's epoch (refetching state, since the winner's wraps decide
 * whether this device can send yet). An existing epoch with no wrap for
 * this device is a waiting state, never a reason to create a rival epoch
 * or reuse an older one. Exported for tests with fake state transitions.
 */
export async function ensureCurrentGroupEpochKey({ state, createEpoch, loadEpochKey,
    refetchState, maxAttempts = 3 }) {
  let current = state;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (current?.epoch == null || current?.needsRotation) {
      try {
        return await createEpoch(current);
      } catch (error) {
        if (!isGroupEpochConflict(error) || attempt === maxAttempts - 1) throw error;
        current = await refetchState();
        continue;
      }
    }
    const loaded = await loadEpochKey(current);
    if (!loaded?.rawKey) throw groupKeyWaitingError();
    return loaded;
  }
  throw groupKeyWaitingError();
}
async function obtainCurrentGroupEpochKey({ sb, userId, conversationId, identity, ownDevices, state }) {
  return ensureCurrentGroupEpochKey({
    state,
    createEpoch: current => createGroupEpoch({ sb, userId, conversationId, identity,
      ownDevices, epoch: nextGroupEpoch(current) }),
    loadEpochKey: async current => {
      const rawKey = await loadGroupEpochKey({ state: current, identity, userId,
        conversationId, epoch: current.epoch });
      return rawKey ? { epoch: current.epoch, rawKey } : null;
    },
    refetchState: () => fetchGroupState(sb, userId, conversationId)
  });
}
/** Trusted devices on one directory page that hold no wrap for an epoch. */
export function missingGroupEpochDevices(devices, epoch) {
  if (!Array.isArray(devices)) return [];
  const seen = new Set();
  return devices.filter(device => {
    if (!device || device.status !== 'trusted' ||
        !UUID.test(device.account_id || '') || typeof device.device_id !== 'string')
      return false;
    if (Array.isArray(device.wrapEpochs) && device.wrapEpochs.includes(epoch)) return false;
    const key = device.account_id + ':' + device.device_id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
/**
 * Distribution core: page the member directory and wrap every epoch key
 * the caller holds for devices missing that epoch, including old epochs,
 * which is what gives new members and new devices the full history.
 * Bounded pages per call so a huge group cannot monopolize the client;
 * the next open or send continues where this call stopped (devices that
 * already hold a wrap are skipped via wrapEpochs). Exported for tests.
 */
export async function distributeGroupEpochKeys({ epochKeys, fetchPage, wrapDevice,
    putWraps, maxPages = 20, pageLimit = 500 }) {
  let distributed = 0;
  let offset = 0;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await fetchPage(offset, pageLimit);
    const devices = Array.isArray(page?.devices) ? page.devices : [];
    if (!devices.length) break;
    for (const [epoch, rawKey] of epochKeys) {
      const missing = missingGroupEpochDevices(devices, epoch);
      for (let index = 0; index < missing.length; index += 500) {
        const batch = missing.slice(index, index + 500);
        const wraps = [];
        for (let inner = 0; inner < batch.length; inner += 32) {
          wraps.push(...await Promise.all(batch.slice(inner, inner + 32)
            .map(device => wrapDevice(rawKey, epoch, device))));
        }
        const result = await putWraps(epoch, wraps);
        distributed += Number.isSafeInteger(result?.inserted) ? result.inserted : wraps.length;
      }
    }
    const nextOffset = page?.nextOffset;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) break;
    offset = nextOffset;
  }
  return distributed;
}

export async function encryptPrivateChatText({ sb, userId, conversationId, messageId, plaintext, replyTo = null }) {
  if (replyTo !== null && !UUID.test(replyTo || ''))
    throw new TypeError('Invalid encrypted-message reply target');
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
  if (devices.isGroup) {
    const state = await fetchGroupState(sb, userId, conversationId);
    if (state?.isGroup === false)
      throw new Error('Group encryption state does not match this conversation');
    const { epoch, rawKey } = await obtainCurrentGroupEpochKey({
      sb, userId, conversationId, identity, ownDevices: devices, state
    });
    const payload = await encryptGroupText(
      encodePrivatePlaintext(plaintext, replyTo), context, epoch, rawKey);
    const signature = await signGroupTextPayload(payload, context, identity.signing.privateKey);
    // Fill in wraps for member devices beyond the first page (and any old
    // epochs new devices still miss) without blocking the send.
    void distributeGroupKeys({ sb, userId, conversationId }).catch(() => {});
    return {
      encryption_version: 2,
      encrypted_payload: { ...payload, senderDeviceId: identity.id, signature },
      peerHasDevice: typeof state?.peerHasDevice === 'boolean' ? state.peerHasDevice
        : typeof devices.peerHasDevice === 'boolean' ? devices.peerHasDevice : true
    };
  }
  const payload = await encryptPrivateText(encodePrivatePlaintext(plaintext, replyTo), context, devices);
  const signature = await signPrivateTextPayload(payload, context, identity.signing.privateKey);
  return {
    encryption_version: 1,
    encrypted_payload: { ...payload, senderDeviceId: identity.id, signature },
    peerHasDevice: typeof devices.peerHasDevice === 'boolean'
      ? devices.peerHasDevice
      : devices.some(item => item.account_id !== userId)
  };
}
export async function decryptPrivateChatMessages({ sb, userId, conversationId, rows }) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  // Mixed history is normal under default encryption: rows sent before the
  // phase-1 rollout (and media/voice/poll/document rows, which are a later
  // phase) are legacy plaintext and render as-is. V1 rows (1:1, and group
  // rows from before epoch keys) and v2 group rows decrypt; anything else
  // passes through untouched.
  const isEncryptedRow = row =>
    row?.encryption_version === 1 || row?.encryption_version === 2;
  if (!rows.some(isEncryptedRow))
    return rows.map(row => ({ ...row, decryption_error: false }));
  let identity = null;
  try { identity = await localIdentity(sb, userId); } catch { /* Encrypted rows fail closed below; legacy rows still render. */ }
  let devices = [];
  try { devices = await directoryFor(sb, userId, conversationId); } catch { devices = []; }
  if (!identity || !devices.length) {
    // A recovery kit may restore opaque history keys locally, but possession of
    // the kit must never authorize an unapproved device to read encrypted
    // content. Legacy plaintext rows are unaffected either way.
    return rows.map(row => isEncryptedRow(row)
      ? { ...row, text: '', decryption_error: true }
      : { ...row, decryption_error: false });
  }
  // Group material, fetched once for the whole batch. The group directory
  // lists only the caller's own devices, so sender verification keys come
  // from group-signer-keys (they also cover pre-epoch v1 group rows), and
  // epoch keys from this device's wraps in the group state. Failures here
  // placeholder only the rows that need the missing material.
  let groupSignerKeys = [];
  const groupEpochKeyByEpoch = new Map();
  if (devices.isGroup) {
    const senderIds = [...new Set(rows.filter(isEncryptedRow)
      .map(row => row.sender_id).filter(id => UUID.test(id || '')))];
    try {
      const session = await sessionFor(sb, userId);
      for (let index = 0; index < senderIds.length; index += 100) {
        const result = await getGroupSignerKeys({ accessToken: session.access_token,
          conversationId, accountIds: senderIds.slice(index, index + 100) });
        if (Array.isArray(result?.historicalSigningKeys))
          groupSignerKeys.push(...result.historicalSigningKeys);
      }
    } catch { groupSignerKeys = []; }
    if (rows.some(row => row?.encryption_version === 2)) {
      try {
        const state = await fetchGroupState(sb, userId, conversationId);
        if (state?.isGroup !== false) {
          const neededEpochs = [...new Set(rows
            .filter(row => row?.encryption_version === 2)
            .map(row => row.encrypted_payload?.epoch)
            .filter(epoch => Number.isSafeInteger(epoch) && epoch >= 1))];
          for (const epoch of neededEpochs) {
            try {
              const rawKey = await loadGroupEpochKey(
                { state, identity, userId, conversationId, epoch });
              if (rawKey) groupEpochKeyByEpoch.set(epoch, rawKey);
            } catch { /* rows in this epoch placeholder below */ }
          }
        }
      } catch { /* v2 rows placeholder below; v1 and legacy rows still render */ }
    }
  }
  const output = [];
  for (const row of rows) {
    if (!isEncryptedRow(row)) {
      output.push({ ...row, decryption_error: false });
      continue;
    }
    if (row.encryption_version === 2) {
      try {
        if (!devices.isGroup) throw new Error('Group payload outside a group conversation');
        const payload = row.encrypted_payload;
        const context = contextFor(row);
        const signedPayload = {
          version: payload?.version, algorithm: payload?.algorithm, epoch: payload?.epoch,
          nonce: payload?.nonce, ciphertext: payload?.ciphertext
        };
        const signerCandidates = [
          ...devices.filter(item => item.account_id === row.sender_id &&
            item.device_id === payload?.senderDeviceId && item.signing_public_key_jwk &&
            item.signing_fingerprint && ['trusted','revoked','pending'].includes(item.status)),
          ...groupSignerKeys.filter(item =>
            item.account_id === row.sender_id && item.device_id === payload?.senderDeviceId &&
            item.public_key_jwk && item.fingerprint)
        ];
        let valid = false;
        for (const signer of signerCandidates) {
          const publicKey = signer.signing_public_key_jwk || signer.public_key_jwk;
          try {
            if (await verifyGroupTextPayload(signedPayload, context, payload.signature, publicKey)) {
              valid = true; break;
            }
          } catch { /* try the next authenticated historical signing key */ }
        }
        if (!valid) throw new Error('Encrypted message signature verification failed');
        const rawKey = groupEpochKeyByEpoch.get(payload.epoch);
        if (!rawKey) throw groupKeyWaitingError();
        const text = await decryptGroupText(payload, context, rawKey);
        const decoded = decodePrivatePlaintext(text);
        output.push({ ...row, text: decoded.text,
          reply_to: decoded.replyTo || row.reply_to || null, decryption_error: false });
      } catch {
        output.push({ ...row, text: '', decryption_error: true });
      }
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
          item.public_key_jwk && item.fingerprint),
        // Pre-epoch v1 group rows: the group directory no longer lists
        // other members' devices, so their signer keys come from here.
        ...groupSignerKeys.filter(item =>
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
      const decoded = decodePrivatePlaintext(text);
      output.push({ ...row, text: decoded.text,
        reply_to: decoded.replyTo || row.reply_to || null, decryption_error: false });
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
      // Page the complete conversation timeline and keep only v1 rows.
      // Legacy plaintext history predates default encryption and is not
      // silently represented as backed up; it is simply not included.
      // V2 group rows are excluded too: group history is recovered by
      // epoch-key distribution to the new device, not by the recovery-kit
      // backup, so enumerating a group conversation never breaks backup.
      const { data, error } = await sb.from('messages').select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const page = data || [];
      for (const row of page) {
        // Legacy plaintext, later-phase media rows and v2 group rows are
        // not part of the encrypted text backup; skip them instead of
        // failing the backup.
        if (row?.encryption_version !== 1) continue;
        if (row?.text != null || row?.encrypted_payload == null) {
          throw new Error('Complete recovery is unavailable: an encrypted message is not stored as encrypted-only ciphertext');
        }
        if (seen.has(row.id)) throw new Error('Encrypted history paging returned a duplicate message');
        seen.add(row.id);
        rows.push(row);
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
  }
  if (!rows.length) throw new Error('No encrypted messages to back up yet. Send an encrypted message first.');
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
    // Kit + recent sign-in trusts the recovered device.
    // Tolerate the legacy pending_approval result during rollout skew.
    if (finalized.status !== 'trusted' && finalized.status !== 'pending_approval')
      throw new Error('Recovered device was not trusted');
    localStorage.setItem(DEVICE_KEY + userId, recoveredDeviceId);
    identityPromises.delete(userId);
    directories.clear();
    groupEpochKeys.clear();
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
  groupEpochKeys.clear();
  return { status: 'trusted', deviceId: id };
}

/**
 * Re-wrap recent own encrypted messages for peer devices that appeared after
 * the messages were sent sender-only (peer had no device yet). Bounded to the
 * latest 100 own v1 rows in the conversation, best-effort per message: a row
 * this device cannot unwrap (sent from another own device) is skipped. The
 * sender-owned row update replaces encrypted_payload with the re-signed
 * envelope set; plaintext never leaves the device.
 */
export async function rewrapMissingPeerEnvelopes({ sb, userId, conversationId, peerId, limit = 100 }) {
  if (![userId, conversationId, peerId].every(value => typeof value === 'string' && UUID.test(value)) ||
      userId === peerId || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new TypeError('Valid rewrap identity is required');
  const identity = await localIdentity(sb, userId);
  const devices = await directoryFor(sb, userId, conversationId, { force: true });
  const peerDevices = devices.filter(item => item.account_id === peerId && item.status === 'trusted');
  if (!peerDevices.length) return { rewrapped: 0, peerHasDevice: false };
  const sourceDevice = devices.find(item => item.account_id === userId &&
    item.device_id === identity.id && item.status === 'trusted');
  if (!sourceDevice) return { rewrapped: 0, peerHasDevice: true };
  const { data, error } = await sb.from('messages')
    .select('id,conversation_id,sender_id,encryption_version,encrypted_payload,created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_id', userId)
    .eq('encryption_version', 1)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  let rewrapped = 0;
  for (const row of data || []) {
    try {
      let payload = row.encrypted_payload;
      if (!payload || !Array.isArray(payload.keyEnvelopes)) continue;
      const missing = peerDevices.filter(device => !payload.keyEnvelopes.some(item =>
        item.accountId === device.account_id && item.deviceId === device.device_id));
      if (!missing.length) continue;
      if (!payload.keyEnvelopes.some(item =>
        item.accountId === userId && item.deviceId === identity.id)) continue;
      let signature = payload.signature;
      for (const targetDevice of missing) {
        const result = await reissuePrivateTextDeviceEnvelope({
          payload, context: contextFor(row), sourceDevice,
          sourcePrivateKey: identity.privateKey, targetDevice,
          senderSigningPrivateKey: identity.signing.privateKey,
          participantAccountIds: [userId, peerId]
        });
        payload = result.payload;
        signature = result.signature;
      }
      const { error: updateError } = await sb.from('messages')
        .update({ encrypted_payload: { ...payload, senderDeviceId: identity.id, signature } })
        .eq('id', row.id)
        .eq('sender_id', userId);
      if (!updateError) rewrapped++;
    } catch { /* best-effort: a later conversation open retries */ }
  }
  return { rewrapped, peerHasDevice: true };
}

/**
 * Distribute group epoch keys to member devices that are missing them.
 * Any member who holds an epoch key can distribute it, so opening or
 * sending in the group heals new members and new devices: they receive
 * every epoch, old ones included, and can read the full history. There is
 * deliberately no join cutoff. A pending rotation is also performed here
 * (by the first member who holds the latest key), so a removed member is
 * cut off from new messages even before anyone sends again.
 *
 * Bounded to 20 directory pages (10,000 devices) per call and deduplicated
 * while in flight; later opens and sends continue the remainder.
 */
export async function distributeGroupKeys({ sb, userId, conversationId }) {
  if (![userId, conversationId].every(value => typeof value === 'string' && UUID.test(value)))
    throw new TypeError('Valid group key distribution identity is required');
  const inFlightKey = userId + ':' + conversationId;
  if (groupDistributions.has(inFlightKey)) return groupDistributions.get(inFlightKey);
  const run = (async () => {
    const identity = await localIdentity(sb, userId);
    const devices = await directoryFor(sb, userId, conversationId);
    if (!devices.isGroup) {
      return { distributed: 0, peerHasDevice: typeof devices.peerHasDevice === 'boolean'
        ? devices.peerHasDevice : devices.some(item => item.account_id !== userId) };
    }
    let state = await fetchGroupState(sb, userId, conversationId);
    const peerHasDevice = typeof state?.peerHasDevice === 'boolean' ? state.peerHasDevice
      : typeof devices.peerHasDevice === 'boolean' ? devices.peerHasDevice : true;
    if (state?.isGroup === false) return { distributed: 0, peerHasDevice };

    // Rotate first when membership changed (or initialize the first epoch
    // on open, before anyone sends). Only a holder of the latest key can
    // rotate; without it this device can still distribute older epochs it
    // holds, and a holder will rotate when they next appear.
    if (state?.epoch == null || state?.needsRotation) {
      const canRotate = state?.epoch == null || await loadGroupEpochKey({
        state, identity, userId, conversationId, epoch: state.epoch
      }).catch(() => null);
      if (canRotate) {
        try {
          await createGroupEpoch({ sb, userId, conversationId, identity,
            ownDevices: devices, epoch: nextGroupEpoch(state) });
          state = await fetchGroupState(sb, userId, conversationId);
        } catch (error) {
          if (!isGroupEpochConflict(error)) throw error;
          // Another member rotated first; adopt their epoch and distribute.
          state = await fetchGroupState(sb, userId, conversationId);
        }
      }
    }

    const epochKeys = new Map();
    for (const epoch of groupStateEpochs(state)) {
      try {
        const rawKey = await loadGroupEpochKey(
          { state, identity, userId, conversationId, epoch });
        if (rawKey) epochKeys.set(epoch, rawKey);
      } catch { /* a corrupt own wrap skips this epoch; others still distribute */ }
    }
    if (!epochKeys.size) return { distributed: 0, peerHasDevice };

    const session = await sessionFor(sb, userId);
    const distributed = await distributeGroupEpochKeys({
      epochKeys,
      fetchPage: (offset, limit) => getGroupDirectoryPage({
        accessToken: session.access_token, conversationId, offset, limit
      }),
      wrapDevice: async (rawKey, epoch, device) => serverWrapFromEnvelope(
        await wrapGroupEpochKey(rawKey, { conversationId, epoch }, device)),
      putWraps: (epoch, wraps) => putGroupKeyWraps({
        accessToken: session.access_token, conversationId, epoch,
        actorDeviceId: identity.id, wraps
      })
    });
    return { distributed, peerHasDevice };
  })();
  groupDistributions.set(inFlightKey, run);
  try {
    return await run;
  } finally {
    if (groupDistributions.get(inFlightKey) === run) groupDistributions.delete(inFlightKey);
  }
}

/**
 * Compatibility alias for the bridge and chat.js, which called the old
 * per-message group rewrap on conversation open. Distribution replaces it:
 * epoch keys, not message envelopes, are what new devices are missing.
 */
export const rewrapMissingGroupEnvelopes = distributeGroupKeys;
