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
import { encryptPrivateText, decryptPrivateText } from './chat-private-text-crypto.js?v=e2ee-default-v13';
import { generateGroupEpochKey, encryptGroupText, decryptGroupText,
  wrapGroupEpochKey, unwrapGroupEpochKey } from './chat-private-group-crypto.js?v=e2ee-default-v13';
import { signPrivateTextPayload, verifyPrivateTextPayload,
  signGroupTextPayload, verifyGroupTextPayload } from './chat-private-text-signatures.js?v=e2ee-default-v13';
import { registerE2EEDevice, bindE2EEDeviceSigningKey, listConversationE2EEDevices, consentToPrivateConversationE2EE, listE2EEDevices, approveE2EEDevice, resetE2EEDeviceTrust,
  getGroupKeyState, getGroupDirectoryPage, createGroupEpochKey, putGroupKeyWraps,
  getGroupSignerKeys, getHistoryKeyWraps, putHistoryKeyWraps } from './chat-private-media-device-client.js?v=e2ee-default-v13';
import { createPrivateTextHistoryWrap } from './chat-private-text-recovery.js?v=e2ee-default-v13';
import { loadDevicePrivateKey, loadDeviceSigningIdentity } from './chat-private-media-device-store.js?v=e2ee-default-v13';
import { loadRestoredPrivateTextHistoryKey, decryptWithRestoredPrivateTextHistoryKey, createPrivateTextHistoryBackup, restorePrivateTextHistoryBackup, persistRestoredPrivateTextHistoryKeys, createAutoEncryptedBackupSnapshot, restoreAutoEncryptedBackup, persistRestoredGroupEpochKeys, loadRestoredGroupEpochKey } from './chat-private-text-history-backup.js?v=e2ee-default-v13';
import { generateE2EERecoveryKit, parseE2EERecoveryKit, generateRecoveryCode,
  parseRecoveryCode, isRecoveryCode, deriveRecoveryCodeKey, generateAutoBackupSalt,
  autoBackupCiphertextChecksum, AUTO_BACKUP_KDF_ITERATIONS } from './chat-private-recovery-crypto.js?v=e2ee-default-v13';
import { createAutoBackupScheduler, selectBoundedSnapshotRows,
  loadAutoBackupLocalState, saveAutoBackupLocalState, saveAutoBackupLocalStatus,
  autoBackupSnapshotDecision, mergeRestoredAutoBackupCandidates,
  AUTO_BACKUP_MAX_GROUPS } from './chat-private-auto-backup.js?v=e2ee-default-v13';
import { storeE2EERecoveryBackup, fetchE2EERecoveryBackup, listE2EERecoveryBackups, registerE2EERecoveryAuthority, createE2EERecoveryChallenge, finalizeE2EERecovery, storeAutoE2EEBackup, fetchAutoE2EEBackup, fetchAutoE2EEBackupStatus, flipAutoE2EEBackupPointer, retireOldAutoE2EEBackups, recordE2EERestoreAttempt } from './chat-private-media-device-client.js?v=e2ee-default-v13';
import { ensureE2EERecoveryAuthority, restoreRecoverableDeviceIdentity, restoreRecoverableDeviceIdentityFromAuthority, saveE2EERecoveryAuthorityRecord } from './chat-private-device-recovery-lifecycle.js?v=e2ee-default-v13';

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
  scheduleAutoEncryptedBackup({ sb, userId, reason: 'open' });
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
// Typed content (inner plaintext version fu:2, Phase 3)
//
// Media, voice, document and poll messages carry their whole payload inside
// the encrypted plaintext, so the server only ever sees the outer
// message_type plus ciphertext: captions, reply linkage, encrypted-file
// descriptors (asset id, URL and the per-file key), poll text and poll
// votes never reach the server in plaintext. The shape is
//   { fu: 2, kind, caption, replyTo, items?, poll?, pollVote?,
//     viewOnce?, voiceDuration? }
// with kind one of text|media|image|video|voice|document|poll|poll_vote,
// and validation is strict: exact keys per kind, capped strings and
// descriptors checked field by field. Anything else fails closed, on send
// (throw) and on receipt (decryption_error placeholder), never rendering
// partially trusted content.
// ---------------------------------------------------------------------------
const PRIVATE_CONTENT_KINDS = new Set(
  ['text', 'media', 'image', 'video', 'voice', 'document', 'poll', 'poll_vote']);
const PRIVATE_ITEM_TYPES = new Set(['image', 'video', 'audio', 'document']);
const B64URL = /^[A-Za-z0-9_-]+$/;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function contentError(label) {
  return new TypeError('Invalid private content: ' + label);
}
function assertExactKeys(value, required, optional, label) {
  if (!isPlainObject(value)) throw contentError(label + ' must be an object');
  const allowed = new Set([...required, ...optional]);
  for (const key of required)
    if (!Object.hasOwn(value, key)) throw contentError(label + ' is missing ' + key);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw contentError(label + ' has unexpected key ' + key);
}
function assertCappedString(value, maxLength, label, { minLength = 0 } = {}) {
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength)
    throw contentError(label + ' must be a string of at most ' + maxLength + ' characters');
}
function assertHttpsUrl(value, label) {
  assertCappedString(value, 4096, label, { minLength: 1 });
  let url;
  try { url = new URL(value); } catch { throw contentError(label + ' must be an https URL'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password)
    throw contentError(label + ' must be an https URL without credentials');
}
function assertB64Url(value, label, { minLength = 1, maxLength = 256 } = {}) {
  if (typeof value !== 'string' || value.length < minLength ||
      value.length > maxLength || !B64URL.test(value))
    throw contentError(label + ' must be base64url');
}
// Canonical unpadded base64url of an exact byte length, matching the
// descriptors chat-private-file-crypto.js produces: a 32-byte key is 43
// characters and an 8-byte nonce prefix 11, with the unused trailing
// bits of the final character zero.
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function assertCanonicalB64Url(value, label, exactLength) {
  assertB64Url(value, label, { minLength: exactLength, maxLength: exactLength });
  if (B64URL_ALPHABET.indexOf(value[value.length - 1]) % 4 !== 0)
    throw contentError(label + ' must be canonical base64url');
}
function assertDescriptorCore(descriptor, label) {
  if (typeof descriptor.assetId !== 'string' || !UUID.test(descriptor.assetId))
    throw contentError(label + '.assetId must be a UUID');
  assertHttpsUrl(descriptor.url, label + '.url');
  // Per-file content key and nonce prefix, exactly as the file-crypto
  // descriptor carries them; anything else cannot decrypt the asset.
  assertCanonicalB64Url(descriptor.key, label + '.key', 43);
  assertCanonicalB64Url(descriptor.noncePrefix, label + '.noncePrefix', 11);
  if (!Number.isSafeInteger(descriptor.chunkSize) ||
      descriptor.chunkSize < 16 * 1024 || descriptor.chunkSize > 4 * 1024 * 1024)
    throw contentError(label + '.chunkSize is out of range');
  if (!Number.isSafeInteger(descriptor.size) || descriptor.size < 1)
    throw contentError(label + '.size is out of range');
  assertCappedString(descriptor.mime, 255, label + '.mime', { minLength: 3 });
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(descriptor.mime))
    throw contentError(label + '.mime must be a canonical media type');
}
function validatePrivateItem(item, label) {
  assertExactKeys(item,
    ['assetId', 'url', 'key', 'noncePrefix', 'chunkSize', 'size', 'mime', 'name', 'type'],
    ['width', 'height', 'duration', 'thumb'], label);
  assertDescriptorCore(item, label);
  assertCappedString(item.name, 255, label + '.name');
  if (!PRIVATE_ITEM_TYPES.has(item.type))
    throw contentError(label + '.type is not a supported item type');
  for (const dimension of ['width', 'height']) {
    if (item[dimension] !== undefined &&
        (!Number.isFinite(item[dimension]) || item[dimension] <= 0 || item[dimension] > 1_000_000))
      throw contentError(label + '.' + dimension + ' is out of range');
  }
  if (item.duration !== undefined &&
      (!Number.isFinite(item.duration) || item.duration < 0 || item.duration > 604_800))
    throw contentError(label + '.duration is out of range');
  if (item.thumb !== undefined) {
    assertExactKeys(item.thumb,
      ['assetId', 'url', 'key', 'noncePrefix', 'chunkSize', 'size', 'mime'],
      [], label + '.thumb');
    assertDescriptorCore(item.thumb, label + '.thumb');
  }
}
function validatePrivatePoll(poll) {
  assertExactKeys(poll, ['question', 'options', 'expiresAt'], [], 'poll');
  assertCappedString(poll.question, 300, 'poll.question', { minLength: 1 });
  if (!poll.question.trim()) throw contentError('poll.question must not be blank');
  if (!Array.isArray(poll.options) || poll.options.length < 2 || poll.options.length > 6)
    throw contentError('poll.options must hold 2 to 6 options');
  poll.options.forEach((option, index) => {
    assertCappedString(option, 60, 'poll.options[' + index + ']', { minLength: 1 });
    if (!option.trim()) throw contentError('poll.options[' + index + '] must not be blank');
  });
  if (poll.expiresAt !== null &&
      (typeof poll.expiresAt !== 'string' || !ISO_TIMESTAMP.test(poll.expiresAt) ||
       Number.isNaN(Date.parse(poll.expiresAt))))
    throw contentError('poll.expiresAt must be an ISO timestamp or null');
}
function validatePrivatePollVote(pollVote) {
  assertExactKeys(pollVote, ['pollId', 'optionIndex'], [], 'pollVote');
  if (typeof pollVote.pollId !== 'string' || !UUID.test(pollVote.pollId))
    throw contentError('pollVote.pollId must be a UUID');
  if (pollVote.optionIndex !== null &&
      (!Number.isSafeInteger(pollVote.optionIndex) ||
       pollVote.optionIndex < 0 || pollVote.optionIndex > 5))
    throw contentError('pollVote.optionIndex must be an integer from 0 to 5 or null');
}
// Item types each media-bearing kind may carry, and whether the kind is a
// single-item message (an album is kind 'media', never kind 'image' x N).
const PRIVATE_KIND_ITEMS = {
  media: { types: ['image', 'video'], single: false },
  image: { types: ['image'], single: false },
  video: { types: ['video'], single: true },
  voice: { types: ['audio'], single: true },
  document: { types: ['document'], single: false }
};
/**
 * Strictly validate one fu:2 typed-content object. Exact keys per kind:
 * every kind carries fu/kind/caption/replyTo; media-bearing kinds add
 * items (and may add viewOnce; voice may add voiceDuration), poll adds
 * poll, poll_vote adds pollVote, and text may add viewOnce. Throws a
 * TypeError on the first violation and returns the content unchanged.
 */
export function validatePrivateContent(content) {
  if (!isPlainObject(content)) throw contentError('content must be an object');
  if (content.fu !== 2) throw contentError('fu must be 2');
  if (!PRIVATE_CONTENT_KINDS.has(content.kind))
    throw contentError('kind is not a supported content kind');
  const required = ['fu', 'kind', 'caption', 'replyTo'];
  const optional = [];
  if (content.kind === 'text') optional.push('viewOnce');
  else if (content.kind === 'poll') required.push('poll');
  else if (content.kind === 'poll_vote') required.push('pollVote');
  else {
    required.push('items');
    optional.push('viewOnce');
    if (content.kind === 'voice') optional.push('voiceDuration');
  }
  assertExactKeys(content, required, optional, 'content');
  assertCappedString(content.caption, 8000, 'caption',
    { minLength: content.kind === 'text' ? 1 : 0 });
  if (content.replyTo !== null &&
      (typeof content.replyTo !== 'string' || !UUID.test(content.replyTo)))
    throw contentError('replyTo must be a UUID or null');
  if (content.viewOnce !== undefined && typeof content.viewOnce !== 'boolean')
    throw contentError('viewOnce must be a boolean');
  if (content.voiceDuration !== undefined &&
      (!Number.isFinite(content.voiceDuration) ||
       content.voiceDuration < 0 || content.voiceDuration > 604_800))
    throw contentError('voiceDuration is out of range');
  if (content.items !== undefined) {
    if (!Array.isArray(content.items) ||
        content.items.length < 1 || content.items.length > 20)
      throw contentError('items must hold 1 to 20 descriptors');
    const rule = PRIVATE_KIND_ITEMS[content.kind];
    if (rule.single && content.items.length !== 1)
      throw contentError(content.kind + ' content carries exactly one item');
    content.items.forEach((item, index) => {
      validatePrivateItem(item, 'items[' + index + ']');
      if (!rule.types.includes(item.type))
        throw contentError('items[' + index + '].type does not match kind ' + content.kind);
    });
  }
  if (content.poll !== undefined) validatePrivatePoll(content.poll);
  if (content.pollVote !== undefined) validatePrivatePollVote(content.pollVote);
  return content;
}
/**
 * Decode a decrypted fu:2 plaintext into the row shape the renderer
 * already understands, with every server-visible content field replaced
 * by the decrypted values (outer metadata/media/poll fields are never
 * merged in: the server must not be able to inject view-once state,
 * media items or poll data into an encrypted row). Returns null when the
 * plaintext is not fu:2 content (raw text or a fu:1 reply), and throws
 * when it claims to be fu:2 but is invalid or its kind does not match
 * the row's outer message_type, so the caller placeholders the row.
 */
export function decodePrivateContentRow(row, plaintext) {
  if (typeof plaintext !== 'string' || !plaintext.startsWith('{')) return null;
  let parsed;
  try { parsed = JSON.parse(plaintext); } catch { return null; }
  if (!isPlainObject(parsed) || parsed.fu !== 2) return null;
  validatePrivateContent(parsed);
  if (row?.message_type !== parsed.kind)
    throw contentError('kind does not match the message type');
  return {
    ...row,
    text: parsed.caption || '',
    reply_to: parsed.replyTo,
    decryption_error: false,
    _encryptedContent: parsed,
    metadata: {
      ...(parsed.viewOnce ? { view_once: true } : {}),
      ...(parsed.items ? { media_items: parsed.items.map(item => ({
        type: item.type, url: null, name: item.name, size: item.size,
        encrypted: item
      })) } : {})
    },
    media_url: null,
    media_urls: null,
    poll_data: parsed.poll ? {
      question: parsed.poll.question,
      options: parsed.poll.options.map(text => ({ text, votes: 0 })),
      totalVotes: 0,
      expiresAt: parsed.poll.expiresAt,
      _encrypted: true
    } : null,
    voice_duration: parsed.voiceDuration || null,
    _pollVote: parsed.pollVote || null
  };
}
// One decrypted plaintext to its renderable row: fu:2 typed content when
// present (throwing on invalid content or a kind/message_type mismatch),
// otherwise the legacy raw-text / fu:1-reply decoding.
function decryptedPrivateRow(row, plaintext) {
  const contentRow = decodePrivateContentRow(row, plaintext);
  if (contentRow) return contentRow;
  const decoded = decodePrivatePlaintext(plaintext);
  return { ...row, text: decoded.text,
    reply_to: decoded.replyTo || row.reply_to || null, decryption_error: false };
}
// The stored encrypted_payload must carry exactly the fields the sender
// signed: extra keys are how plaintext (or a second, unsigned meaning)
// would otherwise ride along inside the payload column. Checked at
// decrypt entry for both payload versions, before signature verification
// or any use of the payload. Envelope JWKs may carry the usual extra
// members browsers export (use, key_ops, ext, alg) but never a private
// component.
const PRIVATE_DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
export function assertExactPrivatePayloadKeys(payload, encryptionVersion) {
  const label = 'encrypted payload';
  if (encryptionVersion !== 1 && encryptionVersion !== 2)
    throw contentError(label + ' version is unsupported');
  assertExactKeys(payload, encryptionVersion === 1
    ? ['version', 'algorithm', 'nonce', 'ciphertext', 'keyEnvelopes',
       'senderDeviceId', 'signature']
    : ['version', 'algorithm', 'epoch', 'nonce', 'ciphertext',
       'senderDeviceId', 'signature'], [], label);
  if (payload.version !== encryptionVersion || payload.algorithm !== 'A256GCM' ||
      typeof payload.nonce !== 'string' || !payload.nonce ||
      typeof payload.ciphertext !== 'string' || !payload.ciphertext ||
      typeof payload.senderDeviceId !== 'string' ||
      !PRIVATE_DEVICE_ID.test(payload.senderDeviceId))
    throw contentError(label + ' fields are invalid');
  assertExactKeys(payload.signature, ['algorithm', 'signature'], [], label + ' signature');
  if (payload.signature.algorithm !== 'ES256' ||
      typeof payload.signature.signature !== 'string' || !payload.signature.signature)
    throw contentError(label + ' signature is invalid');
  if (encryptionVersion === 2) {
    if (!Number.isSafeInteger(payload.epoch) || payload.epoch < 1)
      throw contentError(label + ' epoch is invalid');
    return true;
  }
  if (!Array.isArray(payload.keyEnvelopes) ||
      payload.keyEnvelopes.length < 1 || payload.keyEnvelopes.length > 100)
    throw contentError(label + ' key envelopes are invalid');
  for (const envelope of payload.keyEnvelopes) {
    assertExactKeys(envelope,
      ['accountId', 'deviceId', 'keyVersion', 'fingerprint',
       'ephemeralPublicKey', 'salt', 'nonce', 'wrappedKey'], [],
      label + ' key envelope');
    const jwk = envelope.ephemeralPublicKey;
    if (!isPlainObject(jwk) || 'd' in jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
        typeof jwk.x !== 'string' || !jwk.x || typeof jwk.y !== 'string' || !jwk.y)
      throw contentError(label + ' key envelope public key is invalid');
  }
  return true;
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

function assertEncryptIdentity({ userId, conversationId, messageId }) {
  if (![userId, conversationId, messageId].every(value => typeof value === 'string' && UUID.test(value)))
    throw new TypeError('Invalid encrypted-message identity');
}
/**
 * Encrypt one already-encoded inner plaintext (raw text, a fu:1 reply
 * envelope or a fu:2 typed-content document) for the conversation: 1:1
 * wraps a per-message key per device (payload v1), groups encrypt under
 * the current epoch key (payload v2). The encoded form is the only thing
 * that differs between text and typed content.
 */
async function encryptEncodedPrivatePlaintext({ sb, userId, conversationId, messageId, encodedPlaintext }) {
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
    const payload = await encryptGroupText(encodedPlaintext, context, epoch, rawKey);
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
  const payload = await encryptPrivateText(encodedPlaintext, context, devices);
  const signature = await signPrivateTextPayload(payload, context, identity.signing.privateKey);
  return {
    encryption_version: 1,
    encrypted_payload: { ...payload, senderDeviceId: identity.id, signature },
    peerHasDevice: typeof devices.peerHasDevice === 'boolean'
      ? devices.peerHasDevice
      : devices.some(item => item.account_id !== userId)
  };
}
/**
 * Encrypt a plain text message. Wire-compatible with already-deployed
 * clients: a non-reply message stays the raw string, a reply rides in
 * the fu:1 envelope so the server never learns the reply target.
 */
export async function encryptPrivateChatText({ sb, userId, conversationId, messageId, plaintext, replyTo = null }) {
  if (replyTo !== null && !UUID.test(replyTo || ''))
    throw new TypeError('Invalid encrypted-message reply target');
  if (typeof plaintext !== 'string' || !plaintext.length)
    throw new TypeError('Message text is required');
  assertEncryptIdentity({ userId, conversationId, messageId });
  const result = await encryptEncodedPrivatePlaintext({ sb, userId, conversationId, messageId,
    encodedPlaintext: encodePrivatePlaintext(plaintext, replyTo) });
  scheduleAutoEncryptedBackup({ sb, userId, reason: 'send' });
  return result;
}
/**
 * Encrypt one fu:2 typed-content message (media, voice, document, poll,
 * poll vote, or view-once text). The content is strictly validated
 * before any device or directory work, then JSON-encoded as the inner
 * plaintext; the caller stores it under message_type === content.kind
 * with every plaintext content column null.
 */
export async function encryptPrivateChatContent({ sb, userId, conversationId, messageId, content }) {
  assertEncryptIdentity({ userId, conversationId, messageId });
  validatePrivateContent(content);
  const result = await encryptEncodedPrivatePlaintext({ sb, userId, conversationId, messageId,
    encodedPlaintext: JSON.stringify(content) });
  scheduleAutoEncryptedBackup({ sb, userId, reason: 'send' });
  return result;
}
// History-sync wrap row -> payload-style envelope. Wraps live outside the
// signed payload (e2ee_message_key_wraps); decrypt merges them into a
// copy for unwrapping only, signature verification always uses the
// original payload exactly as stored.
function historyEnvelopeFromWrap(wrap) {
  const stored = wrap?.wrapped_key ?? wrap?.wrappedKey;
  if (!stored || typeof stored !== 'object') return null;
  const envelope = {
    accountId: wrap.account_id ?? wrap.accountId,
    deviceId: wrap.device_id ?? wrap.deviceId,
    keyVersion: wrap.key_version ?? wrap.keyVersion,
    fingerprint: wrap.fingerprint,
    ephemeralPublicKey: stored.ephemeralPublicKey,
    salt: stored.salt, nonce: stored.nonce, wrappedKey: stored.wrappedKey
  };
  if (!UUID.test(envelope.accountId || '') ||
      !PRIVATE_DEVICE_ID.test(envelope.deviceId || '') ||
      !Number.isSafeInteger(envelope.keyVersion) || envelope.keyVersion < 1 ||
      typeof envelope.fingerprint !== 'string' ||
      !envelope.ephemeralPublicKey || typeof envelope.salt !== 'string' ||
      typeof envelope.nonce !== 'string' || typeof envelope.wrappedKey !== 'string')
    return null;
  return envelope;
}
async function fetchHistoryWraps(sb, userId, conversationId, messageIds) {
  const byMessage = new Map();
  if (!messageIds.length) return byMessage;
  const session = await sessionFor(sb, userId);
  for (let index = 0; index < messageIds.length; index += 500) {
    const result = await getHistoryKeyWraps({
      accessToken: session.access_token, conversationId,
      messageIds: messageIds.slice(index, index + 500)
    });
    for (const wrap of Array.isArray(result?.wraps) ? result.wraps : []) {
      const envelope = historyEnvelopeFromWrap(wrap);
      if (!envelope || !UUID.test(wrap.message_id || '')) continue;
      if (!byMessage.has(wrap.message_id)) byMessage.set(wrap.message_id, []);
      byMessage.get(wrap.message_id).push(envelope);
    }
  }
  return byMessage;
}
export async function decryptPrivateChatMessages({ sb, userId, conversationId, rows }) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  // Mixed history is normal under default encryption: rows sent before the
  // phase-1 rollout (and media/voice/poll/document rows sent before the
  // typed-content phase) are legacy plaintext and render as-is. V1 rows
  // (1:1, and group rows from before epoch keys) and v2 group rows
  // decrypt; anything else passes through untouched.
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
            } catch { /* restored-backup fallback below */ }
            if (!groupEpochKeyByEpoch.has(epoch)) {
              // Epoch keys restored from the encrypted backup let this
              // device read group history before any member device
              // distributes a wrap for it.
              try {
                const restoredKey = await loadRestoredGroupEpochKey(
                  { accountId: userId, conversationId, epoch });
                if (restoredKey) {
                  groupEpochKeys.set(epochKeyCacheKey(userId, conversationId, epoch), restoredKey);
                  groupEpochKeyByEpoch.set(epoch, restoredKey);
                }
              } catch { /* rows in this epoch placeholder below */ }
            }
          }
        }
      } catch { /* v2 rows placeholder below; v1 and legacy rows still render */ }
    }
  }
  // 1:1 history sync: rows this device has no payload envelope for may
  // have a sync wrap another participant device made for it (reinstall /
  // new device). Fetch those wraps once for the batch; failure just
  // placeholders as waiting, never as plaintext.
  let historyWraps = new Map();
  if (!devices.isGroup) {
    const missingIds = rows
      .filter(row => row?.encryption_version === 1 &&
        Array.isArray(row.encrypted_payload?.keyEnvelopes) &&
        !row.encrypted_payload.keyEnvelopes.some(item =>
          item.accountId === userId && item.deviceId === identity.id))
      .map(row => row.id).filter(id => UUID.test(id || ''));
    if (missingIds.length) {
      try {
        historyWraps = await fetchHistoryWraps(sb, userId, conversationId, missingIds);
      } catch { historyWraps = new Map(); }
    }
  }
  const output = [];
  for (const row of rows) {
    if (!isEncryptedRow(row)) {
      output.push({ ...row, decryption_error: false });
      continue;
    }
    // Exact-key payload shape first: a payload carrying fields beyond
    // the signed set never reaches signature verification or decryption.
    try {
      assertExactPrivatePayloadKeys(row.encrypted_payload, row.encryption_version);
    } catch {
      output.push({ ...row, text: '', decryption_error: true });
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
        output.push(decryptedPrivateRow(row, text));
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
          // Merge history-sync wraps into a copy for unwrapping only;
          // the signed payload above was verified exactly as stored.
          const syncEnvelopes = (historyWraps.get(row.id) || []).filter(item =>
            !payload.keyEnvelopes.some(existing =>
              existing.accountId === item.accountId && existing.deviceId === item.deviceId));
          const decryptPayload = syncEnvelopes.length
            ? { ...payload, keyEnvelopes: [...payload.keyEnvelopes, ...syncEnvelopes] }
            : payload;
          text = await decryptPrivateText(decryptPayload, context, {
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
      output.push(decryptedPrivateRow(row, text));
    } catch {
      // Missing envelope for this device (reinstall/new device, sync not
      // done yet) is a waiting state, not corruption: another
      // participant device can still wrap the content key for this one.
      const payload = row.encrypted_payload;
      const hasOwnEnvelope = Array.isArray(payload?.keyEnvelopes) &&
        (payload.keyEnvelopes.some(item =>
          item.accountId === userId && item.deviceId === identity.id) ||
         (historyWraps.get(row.id) || []).some(item =>
          item.accountId === userId && item.deviceId === identity.id));
      output.push({ ...row, text: '', decryption_error: true,
        sync_waiting: !devices.isGroup && !hasOwnEnvelope });
    }
  }
  scheduleAutoEncryptedBackup({ sb, userId, reason: 'open' });
  return output;
}


/**
 * Fetch every encrypted row for the supplied conversations in bounded pages.
 * This avoids silently backing up only the currently rendered chat window.
 */
export async function fetchCompleteEncryptedPrivateTextHistory({ sb, userId, conversationIds, pageSize = 500, allowEmpty = false }) {
  await sessionFor(sb, userId);
  if (!Array.isArray(conversationIds) || (!allowEmpty && !conversationIds.length) ||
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
  if (!rows.length && !allowEmpty) throw new Error('No encrypted messages to back up yet. Send an encrypted message first.');
  return rows;
}

// Stage-coded backup diagnostics (BK-n), from the BK-4 fix: Settings can
// show e.g. "Backup could not be created (BK-3: signing-identity)."
// without surfacing raw storage text; original stays on `cause`.
async function backupStage(code, stage, operation) {
  try { return await operation(); }
  catch (error) {
    if (error && typeof error === 'object' && /^BK-\d+[a-z]?$/.test(error.code || '')) throw error;
    const coded = new Error(error?.message || 'Encrypted backup failed');
    coded.code = code; coded.stage = stage; coded.cause = error;
    throw coded;
  }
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
  const session = await backupStage('BK-1', 'identity', () => sessionFor(sb, userId));
  const identity = await backupStage('BK-1', 'identity', () => localIdentity(sb, userId));
  const conversationIds = [...new Set(rows.map(row => row.conversation_id))];
  if (conversationIds.some(id => !UUID.test(id || '')))
    throw new Error('Encrypted history contains an invalid conversation ID');
  const { trustedDevicesByConversation, keyVersion, historyWrapsByMessageId } =
    await backupStage('BK-2', 'history', async () => {
      const trustedDevicesByConversation = await Promise.all(conversationIds.map(async conversationId => ({
        conversationId, devices: await directoryFor(sb, userId, conversationId)
      })));
      const existingBackups = await listE2EERecoveryBackups({ accessToken:session.access_token });
      const versions = (existingBackups.backups || []).map(item => item.key_version);
      const keyVersion = versions.length ? Math.max(...versions) + 1 : 1;
      if (!Number.isSafeInteger(keyVersion) || keyVersion < 1)
        throw new Error('Recovery backup version space is exhausted');
      // History-sync wraps export synced rows; best-effort (BK-4).
      const historyWrapsByMessageId = new Map();
      for (const conversationId of conversationIds) {
        try {
          const ids = rows.filter(row => row.conversation_id === conversationId).map(row => row.id);
          for (const [messageId, envelopes] of await fetchHistoryWraps(sb, userId, conversationId, ids))
            historyWrapsByMessageId.set(messageId, envelopes);
        } catch { /* payload envelopes still export */ }
      }
      return { trustedDevicesByConversation, keyVersion, historyWrapsByMessageId };
    });
  const { kit, secret } = generateE2EERecoveryKit();
  const backupId = crypto.randomUUID();
  try {
    const authority = await backupStage('BK-3', 'signing-identity',
      () => ensureE2EERecoveryAuthority({ deviceId: identity.id, rotate: true }));
    const envelope = await backupStage('BK-4', 'envelope', () => createPrivateTextHistoryBackup({
      accountId: userId, backupId, keyVersion, recoverySecret: secret,
      rows, trustedDevicesByConversation, localDeviceId: identity.id,
      localPrivateKey: identity.privateKey,
      recoveryAuthorityPrivateKey: authority.backupRecord, historyWrapsByMessageId
    }));
    await backupStage('BK-5', 'upload', () => storeE2EERecoveryBackup({
      accessToken: session.access_token, backupId, keyVersion, envelope
    }));
    await backupStage('BK-6', 'authority-register', () => registerE2EERecoveryAuthority({ accessToken:session.access_token,
      deviceId:identity.id, backupId, keyVersion,
      publicKeyJwk:authority.publicKeyJwk, fingerprint:authority.fingerprint }));
    return Object.freeze({
      backupId, keyVersion, recoveryKit: kit,
      encryptedMessageCount: envelope.backedUpCount ?? rows.length,
      skippedMessageCount: envelope.skippedCount ?? 0,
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
 * Build history-sync wraps for rows this device can already decrypt.
 * Pure orchestration over injected rows/wraps/targets so tests can
 * simulate a reinstall without the device store: the source device
 * unwraps each content key (payload envelope or earlier sync wrap) and
 * re-wraps it for every target still missing one. The signed payload is
 * never modified. Rows that fail verification or unwrap are skipped.
 */
export async function buildHistorySyncWraps({
  rows, existingWrapsByMessage = new Map(), targets, sourceDevice,
  sourcePrivateKey, participantAccountIds, verifyRow = null, maxWraps = 1000,
  stats = null
}) {
  const wraps = [];
  const bump = key => { if (stats) stats[key] = (stats[key] || 0) + 1; };
  for (const row of rows || []) {
    if (wraps.length >= maxWraps) break;
    try {
      const payload = row?.encrypted_payload;
      if (!payload || !Array.isArray(payload.keyEnvelopes)) continue;
      assertExactPrivatePayloadKeys(payload, 1);
      const existing = existingWrapsByMessage.get(row.id) || [];
      const covered = new Set([
        ...payload.keyEnvelopes.map(item => item.accountId + ':' + item.deviceId),
        ...existing.map(item => item.accountId + ':' + item.deviceId)
      ]);
      const missing = (targets || []).filter(device =>
        device?.status === 'trusted' &&
        !covered.has(device.account_id + ':' + device.device_id));
      if (!missing.length) { bump('noMissing'); continue; }
      const sourceEnvelope = payload.keyEnvelopes.find(item =>
        item.accountId === sourceDevice.account_id &&
        item.deviceId === sourceDevice.device_id) ||
        existing.find(item => item.accountId === sourceDevice.account_id &&
          item.deviceId === sourceDevice.device_id) || null;
      if (!sourceEnvelope) { bump('noSourceEnvelope'); continue; }
      if (verifyRow && !await verifyRow(row)) { bump('verifyFailed'); continue; }
      for (const targetDevice of missing) {
        if (wraps.length >= maxWraps) break;
        const envelope = await createPrivateTextHistoryWrap({
          payload, context: contextFor(row), sourceDevice, sourcePrivateKey,
          sourceEnvelope, targetDevice, participantAccountIds
        });
        wraps.push({ messageId: row.id, ...serverWrapFromEnvelope(envelope) });
      }
    } catch { bump('unwrapFailed'); /* best-effort per message: a later open retries */ }
  }
  return wraps;
}

const HISTORY_SYNC_CURSOR_KEY = 'freeupper.e2ee.history-sync.v1:';
function historySyncCursor(userId, conversationId, deviceSet) {
  try {
    const raw = localStorage.getItem(
      HISTORY_SYNC_CURSOR_KEY + userId + ':' + conversationId);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed?.devices === deviceSet &&
        Number.isSafeInteger(parsed.offset) && parsed.offset >= 0)
      return parsed.offset;
  } catch { /* cursor is an optimization; rescanning recent rows is safe */ }
  return 0;
}
function saveHistorySyncCursor(userId, conversationId, deviceSet, offset) {
  try {
    localStorage.setItem(HISTORY_SYNC_CURSOR_KEY + userId + ':' + conversationId,
      JSON.stringify({ devices: deviceSet, offset }));
  } catch { /* see above */ }
}

/**
 * History sync for one 1:1 conversation: wrap content keys for every
 * current trusted device of both participants that is missing one, for
 * every v1 message this device can decrypt (own or peer-sent, text and
 * media alike — file keys ride inside the content). This is what makes
 * a reinstall or new device read old history once any decrypting device
 * opens or sends in the conversation; the new device itself also runs
 * this, covering messages it can already read.
 *
 * Bounded per call: the latest 200 rows plus one 800-row cursor page
 * (1,000 rows scanned, at most 1,000 wraps written in 500-wrap
 * batches), recent first. The cursor advances through older history on
 * subsequent opens/sends and resets when the trusted-device set changes
 * or the end is reached, so arbitrarily long history eventually syncs
 * without one call doing unbounded work.
 */
export async function syncPrivateTextHistory({ sb, userId, conversationId, peerId }) {
  if (![userId, conversationId, peerId].every(value => typeof value === 'string' && UUID.test(value)) ||
      userId === peerId)
    throw new TypeError('Valid history sync identity is required');
  const identity = await localIdentity(sb, userId);
  const devices = await directoryFor(sb, userId, conversationId, { force: true });
  if (devices.isGroup) return { synced: 0, rewrapped: 0, scanned: 0, peerHasDevice: true };
  const targets = devices.filter(item => item.status === 'trusted' &&
    (item.account_id === userId || item.account_id === peerId));
  const peerHasDevice = targets.some(item => item.account_id === peerId);
  const sourceDevice = targets.find(item => item.account_id === userId &&
    item.device_id === identity.id);
  if (!sourceDevice) return { synced: 0, rewrapped: 0, scanned: 0, peerHasDevice };
  const deviceSet = targets.map(item => item.account_id + ':' + item.device_id)
    .sort().join(',');
  const offset = historySyncCursor(userId, conversationId, deviceSet);
  const fetchPage = async (from, count) => {
    const { data, error } = await sb.from('messages')
      .select('id,conversation_id,sender_id,encryption_version,encrypted_payload,created_at')
      .eq('conversation_id', conversationId)
      .eq('encryption_version', 1)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + count - 1);
    if (error) throw error;
    return data || [];
  };
  const [recent, page] = await Promise.all([
    fetchPage(0, 200),
    offset > 0 ? fetchPage(offset, 800) : fetchPage(200, 800)
  ]);
  const rowsById = new Map();
  for (const row of [...recent, ...page]) rowsById.set(row.id, row);
  const rows = [...rowsById.values()];
  const existingWrapsByMessage = await fetchHistoryWraps(
    sb, userId, conversationId, rows.map(row => row.id));
  const verifyRow = async row => {
    const payload = row.encrypted_payload;
    const signedPayload = {
      version: payload.version, algorithm: payload.algorithm, nonce: payload.nonce,
      ciphertext: payload.ciphertext, keyEnvelopes: payload.keyEnvelopes
    };
    const candidates = [
      ...devices.filter(item => item.account_id === row.sender_id &&
        item.device_id === payload.senderDeviceId && item.signing_public_key_jwk &&
        item.signing_fingerprint && ['trusted','revoked','pending'].includes(item.status))
        .map(item => item.signing_public_key_jwk),
      ...(devices.historicalSigningKeys || []).filter(item =>
        item.account_id === row.sender_id &&
        item.device_id === payload.senderDeviceId && item.public_key_jwk)
        .map(item => item.public_key_jwk)
    ];
    for (const publicKey of candidates) {
      try {
        if (await verifyPrivateTextPayload(
          signedPayload, contextFor(row), payload.signature, publicKey)) return true;
      } catch { /* try the next authenticated historical signing key */ }
    }
    return false;
  };
  const stats = {};
  const wraps = await buildHistorySyncWraps({
    rows, existingWrapsByMessage, targets, sourceDevice,
    sourcePrivateKey: identity.privateKey,
    participantAccountIds: [userId, peerId], verifyRow, stats
  });
  let synced = 0;
  if (wraps.length) {
    const session = await sessionFor(sb, userId);
    // The RPC validates a batch all-or-nothing; bisect a rejected batch so
    // one stale wrap (revoked target, deleted message) cannot poison 500.
    const putBatch = async batch => {
      try {
        const result = await putHistoryKeyWraps({
          accessToken: session.access_token, conversationId,
          actorDeviceId: identity.id, wraps: batch
        });
        synced += Number.isSafeInteger(result?.inserted) ? result.inserted : 0;
      } catch (error) {
        if (batch.length <= 1) {
          stats.putFailed = (stats.putFailed || 0) + 1;
          console.warn('History sync wrap rejected:', error);
          return;
        }
        const mid = Math.ceil(batch.length / 2);
        await putBatch(batch.slice(0, mid));
        await putBatch(batch.slice(mid));
      }
    };
    for (let index = 0; index < wraps.length; index += 500)
      await putBatch(wraps.slice(index, index + 500));
  }
  if (!synced && rows.length)
    console.info('History sync produced no wraps:', stats);
  const nextOffset = page.length >= 800 ? (offset > 0 ? offset : 200) + 800 : 0;
  saveHistorySyncCursor(userId, conversationId, deviceSet, nextOffset);
  return { synced, rewrapped: synced, scanned: rows.length,
    peerHasDevice, remaining: nextOffset > 0, stats };
}

/**
 * Compatibility name for the bridge/chat.js conversation-open hook. The
 * old implementation only re-wrapped own recent messages for a peer
 * device that appeared later; history sync covers both directions, all
 * current devices and media payloads, in the separate wrap table.
 */
export async function rewrapMissingPeerEnvelopes({ sb, userId, conversationId, peerId }) {
  return syncPrivateTextHistory({ sb, userId, conversationId, peerId });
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

/*
 * Automatic encrypted backup + recovery code.
 *
 * Trust state machine (no silent trust):
 *  - Sign-in auto-trusts a registering device for FUTURE messages only;
 *    it grants no history keys and no backup access.
 *  - A backup snapshot is ciphertext under a key derived from the user's
 *    recovery code. The server stores envelope + checksum + metadata and
 *    can neither read it nor test code guesses.
 *  - Restore/enable requires the user to explicitly enter the code on
 *    this device (plus the handler's recent-auth gate for trust changes).
 *    Decrypting the bundle locally is the approval factor: only then can
 *    the client sign the server challenge with the recovery authority
 *    inside the bundle, and only a valid signature trusts the FRESH
 *    device identity minted for the restore. A wrong code changes no
 *    trust, storage or device state. A revoked device identity is never
 *    revived; restore always mints a new device ID.
 *  - Automatic snapshots only run from a trusted device that holds the
 *    derived backup key locally (setup, enable-with-code, or restore).
 */
const autoBackupSchedulers = new Map();

async function enumerateBackupConversations(sb, userId) {
  const directIds = [];
  let directTruncated = false;
  for (let offset = 0; offset < 200; offset += 100) {
    const { data, error } = await sb.from('conversations')
      .select('id')
      .eq('is_group', false).eq('is_note', false)
      .or('user1_id.eq.' + userId + ',user2_id.eq.' + userId)
      .order('updated_at', { ascending: false })
      .range(offset, offset + 99);
    if (error) throw error;
    directIds.push(...(data || []).map(item => item.id).filter(id => UUID.test(id || '')));
    if (!data || data.length < 100) break;
    if (offset + 100 >= 200) directTruncated = true;
  }
  const memberIds = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await sb.from('conversation_members')
      .select('conversation_id')
      .eq('user_id', userId)
      .order('conversation_id', { ascending: true })
      .range(offset, offset + 499);
    if (error) throw error;
    memberIds.push(...(data || []).map(item => item.conversation_id).filter(id => UUID.test(id || '')));
    if (!data || data.length < 500) break;
  }
  const groupIds = [];
  for (let index = 0; index < memberIds.length; index += 100) {
    const { data, error } = await sb.from('conversations')
      .select('id,is_group,is_note')
      .in('id', memberIds.slice(index, index + 100));
    if (error) throw error;
    for (const row of data || [])
      if (row.is_group === true && row.is_note !== true && UUID.test(row.id || ''))
        groupIds.push(row.id);
  }
  return {
    directIds: [...new Set(directIds)],
    groupIds: [...new Set(groupIds)],
    groupsTruncated: groupIds.length > AUTO_BACKUP_MAX_GROUPS || directTruncated
  };
}

async function authenticatedSenderKeysFor(sb, userId, conversationIds) {
  const directoriesForConversations = await Promise.all(
    [...new Set(conversationIds)].map(async conversationId => {
      try {
        return { conversationId, devices: await directoryFor(sb, userId, conversationId) };
      } catch { return { conversationId, devices: [] }; }
    }));
  const unique = new Map();
  for (const { devices } of directoriesForConversations) {
    for (const device of devices.filter(item => item.signing_public_key_jwk && item.signing_fingerprint))
      unique.set(device.account_id + ':' + device.signing_fingerprint, {
        accountId: device.account_id, fingerprint: device.signing_fingerprint,
        publicKeyJwk: device.signing_public_key_jwk, status: device.status
      });
    for (const device of devices.historicalSigningKeys || [])
      unique.set(device.account_id + ':' + device.fingerprint, {
        accountId: device.account_id, fingerprint: device.fingerprint,
        publicKeyJwk: device.public_key_jwk, status: 'historical'
      });
  }
  return { directoriesForConversations, authenticatedSenderKeys: [...unique.values()] };
}

async function collectAutoBackupInputs(sb, userId, identity) {
  const { directIds, groupIds, groupsTruncated } =
    await enumerateBackupConversations(sb, userId);
  const allIds = [...directIds, ...groupIds.slice(0, AUTO_BACKUP_MAX_GROUPS)];
  // Bounded fetch: newest 1,000 encrypted rows per conversation, so a
  // huge history cannot make an automatic snapshot unbounded work. The
  // snapshot selection below then keeps the newest rows that fit.
  const rows = [];
  let rowsTruncated = false;
  for (let index = 0; index < allIds.length; index += 8) {
    const pages = await Promise.all(allIds.slice(index, index + 8).map(async conversationId => {
      const { data, error } = await sb.from('messages')
        .select('id,conversation_id,sender_id,encryption_version,encrypted_payload,text,created_at')
        .eq('conversation_id', conversationId)
        .eq('encryption_version', 1)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(0, 999);
      if (error) throw error;
      return data || [];
    }));
    for (const page of pages) {
      if (page.length >= 1000) rowsTruncated = true;
      for (const row of page) {
        if (row.text != null || row.encrypted_payload == null) continue;
        rows.push(row);
      }
    }
  }
  const bounded = selectBoundedSnapshotRows(rows);
  const selectedConversationIds = [...new Set(bounded.rows.map(row => row.conversation_id))];
  // BK-4: history-sync wraps let auto snapshots export synced rows;
  // unreadable rows are skipped+counted downstream, never aborting.
  const historyWrapsByMessageId = new Map();
  for (const conversationId of selectedConversationIds) {
    try {
      const ids = bounded.rows.filter(row => row.conversation_id === conversationId).map(row => row.id);
      for (const [messageId, envelopes] of await fetchHistoryWraps(sb, userId, conversationId, ids))
        historyWrapsByMessageId.set(messageId, envelopes);
    } catch { /* payload envelopes still export */ }
  }
  const { directoriesForConversations, authenticatedSenderKeys } =
    await authenticatedSenderKeysFor(sb, userId, selectedConversationIds);
  // Restored message keys merge into collection so a restored device's
  // snapshot reproduces its baseline instead of emptying the backup.
  const restoredHistoryKeysByMessageId = new Map();
  for (let index = 0; index < bounded.rows.length; index += 32) {
    await Promise.all(bounded.rows.slice(index, index + 32).map(async row => {
      const record = await loadRestoredPrivateTextHistoryKey({
        accountId: userId,
        context: { conversationId: row.conversation_id, messageId: row.id,
          senderId: row.sender_id }
      }).catch(() => null);
      if (record) restoredHistoryKeysByMessageId.set(row.id, record);
    }));
  }
  const groupEpochKeys = [];
  let groupSkippedCount = 0;
  for (const conversationId of groupIds.slice(0, AUTO_BACKUP_MAX_GROUPS)) {
    try {
      const state = await fetchGroupState(sb, userId, conversationId);
      if (state?.isGroup === false) continue;
      for (const epoch of groupStateEpochs(state)) {
        let rawKey = await loadGroupEpochKey(
          { state, identity, userId, conversationId, epoch }).catch(() => null);
        if (!rawKey) {
          rawKey = await loadRestoredGroupEpochKey(
            { accountId: userId, conversationId, epoch }).catch(() => null);
        }
        if (rawKey) groupEpochKeys.push({ conversationId, epoch, rawKey });
        else groupSkippedCount++;
      }
    } catch { groupSkippedCount++; }
  }
  return {
    rows: bounded.rows,
    truncated: bounded.truncated || groupsTruncated || rowsTruncated,
    omittedCount: bounded.omittedCount,
    trustedDevicesByConversation: directoriesForConversations,
    authenticatedSenderKeys, groupEpochKeys, groupSkippedCount, historyWrapsByMessageId,
    restoredHistoryKeysByMessageId,
    conversationIds: allIds
  };
}

async function buildAndVerifySnapshot(sb, userId, identity, inputs, {
  backupId, keyVersion, snapshotVersion, backupKey, salt, kdfIterations, authority
}) {
  const snapshot = await createAutoEncryptedBackupSnapshot({
    accountId: userId, backupId, keyVersion, snapshotVersion,
    writerDeviceId: identity.id, backupKey, salt, kdfIterations,
    rows: inputs.rows,
    trustedDevicesByConversation: inputs.trustedDevicesByConversation,
    localDeviceId: identity.id, localPrivateKey: identity.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord,
    groupEpochKeys: inputs.groupEpochKeys,
    identity: {
      sourceDeviceId: identity.id,
      signingFingerprint: identity.signing.fingerprint
    },
    truncated: inputs.truncated, omittedCount: inputs.omittedCount,
    historyWrapsByMessageId: inputs.historyWrapsByMessageId || null,
    restoredHistoryKeysByMessageId: inputs.restoredHistoryKeysByMessageId || null
  });
  // Self-verify decryptability locally before upload: a snapshot this
  // device cannot decrypt must never replace the last valid recovery
  // point. The server additionally verifies the ciphertext checksum
  // before flipping the current pointer, in the same transaction.
  const verified = await restoreAutoEncryptedBackup({
    accountId: userId, backupKey, encryptedBackup: snapshot.envelope,
    authenticatedSenderKeys: inputs.authenticatedSenderKeys,
    allowUnauthenticatedRecords: true
  });
  if (verified.records.length !== snapshot.messageCount ||
      verified.groupEpochKeys.length !== snapshot.groupEpochCount)
    throw new Error('Encrypted backup self-verification failed; keeping the previous backup');
  const checksum = await autoBackupCiphertextChecksum(snapshot.envelope);
  return { ...snapshot, checksum };
}

/**
 * Set up automatic encrypted backup (or regenerate the recovery code).
 * Regenerating rotates the recovery authority and backup generation, so
 * the old code stops working once the new generation is registered and
 * the pointer flips; an interrupted setup leaves the previous recovery
 * point current and usable.
 */
export async function setupAutoEncryptedBackup({ sb, userId, regenerate = false }) {
  const session = await sessionFor(sb, userId);
  const identity = await localIdentity(sb, userId);
  const status = await fetchAutoE2EEBackupStatus({ accessToken: session.access_token });
  if (status?.hasBackup && regenerate) {
    // A device that has not restored the existing backup must not
    // regenerate over it: its snapshot would be empty and retiring the
    // old generation would destroy the only recovery point.
    const local = await loadAutoBackupLocalState({ accountId: userId }).catch(() => null);
    const restoredHere = local?.backupId === status.backupId &&
      local?.writerDeviceId === identity.id &&
      local?.status?.baselineBackupId === status.backupId;
    if (!restoredHere)
      throw new Error('Restore your existing encrypted backup on this device before regenerating the recovery code.');
  }
  if (status?.hasBackup && !regenerate)
    throw new Error('Encrypted backup is already on. Regenerate the recovery code to replace it; the old code will stop working.');
  const existingBackups = await listE2EERecoveryBackups({ accessToken: session.access_token });
  const versions = [
    ...(existingBackups.backups || []).map(item => item.key_version),
    status?.keyVersion || 0, status?.authority?.keyVersion || 0
  ].filter(value => Number.isSafeInteger(value));
  const keyVersion = (versions.length ? Math.max(...versions) : 0) + 1;
  const backupId = crypto.randomUUID();
  const { code, secret } = generateRecoveryCode();
  const salt = generateAutoBackupSalt();
  try {
    const backupKey = await deriveRecoveryCodeKey({
      secret, salt, iterations: AUTO_BACKUP_KDF_ITERATIONS
    });
    const authority = await ensureE2EERecoveryAuthority({ deviceId: identity.id, rotate: true });
    const inputs = await collectAutoBackupInputs(sb, userId, identity);
    const snapshot = await buildAndVerifySnapshot(sb, userId, identity, inputs, {
      backupId, keyVersion, snapshotVersion: 1,
      backupKey, salt, kdfIterations: AUTO_BACKUP_KDF_ITERATIONS, authority
    });
    // Store the new generation without flipping the pointer, register the
    // authority, then flip. Any interruption before the flip keeps the
    // previous pointer + authority pair as the recovery point.
    await storeAutoE2EEBackup({
      accessToken: session.access_token, backupId, keyVersion,
      envelope: snapshot.envelope, checksum: snapshot.checksum, flipPointer: false,
      messageKeyCount: snapshot.messageCount, groupKeyCount: snapshot.groupEpochCount
    });
    await registerE2EERecoveryAuthority({
      accessToken: session.access_token, deviceId: identity.id, backupId, keyVersion,
      publicKeyJwk: authority.publicKeyJwk, fingerprint: authority.fingerprint
    });
    await flipAutoE2EEBackupPointer({
      accessToken: session.access_token, backupId, snapshotVersion: 1
    });
    await retireOldAutoE2EEBackups({ accessToken: session.access_token }).catch(() => {});
    let enabledOnThisDevice = true;
    try {
      await saveAutoBackupLocalState({
        accountId: userId, backupId, keyVersion, salt,
        kdfIterations: AUTO_BACKUP_KDF_ITERATIONS, backupKey,
        writerDeviceId: identity.id
      });
      await saveAutoBackupLocalStatus({
        accountId: userId,
        status: {
          snapshotVersion: 1, lastBackupAt: Date.now(), lastAttemptAt: Date.now(),
          messageCount: snapshot.messageCount, groupEpochCount: snapshot.groupEpochCount,
          truncated: snapshot.truncated, skippedCount: snapshot.skippedCount,
          baselineBackupId: backupId, baselineSnapshotVersion: 1,
          baselineMessageCount: snapshot.messageCount,
          baselineGroupEpochCount: snapshot.groupEpochCount
        }
      });
    } catch { enabledOnThisDevice = false; }
    return Object.freeze({
      recoveryCode: code, backupId, keyVersion, snapshotVersion: 1,
      messageCount: snapshot.messageCount, groupEpochCount: snapshot.groupEpochCount,
      truncated: snapshot.truncated, skippedCount: snapshot.skippedCount,
      enabledOnThisDevice,
      warning: 'Save this recovery code somewhere safe. It is shown once and FreeUpper cannot retrieve it. If you lose the code and all your devices, your encrypted history cannot be recovered.'
    });
  } finally {
    secret.fill(0);
  }
}

async function fetchAutoBackupCandidates(session) {
  const result = await fetchAutoE2EEBackup({ accessToken: session.access_token });
  const candidates = [result?.current, ...(result?.versions || []),
    result?.previous, result?.pending].filter(item => item?.envelope);
  const seen = new Set();
  return candidates.filter(item => {
    const id = item.envelope.backupId + ':' + item.envelope.snapshotVersion;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function recordRestoreAttemptOrThrow(session) {
  const attempt = await recordE2EERestoreAttempt({ accessToken: session.access_token });
  if (attempt?.allowed === false) {
    const minutes = Math.max(1, Math.ceil((attempt.retryAfterSeconds || 3600) / 60));
    throw new Error('Too many recovery attempts. Try again in about ' + minutes + ' minutes.');
  }
}

async function decryptAutoBackupWithCode(sb, userId, recoveryCode) {
  const session = await sessionFor(sb, userId);
  if (!isRecoveryCode(recoveryCode || ''))
    throw new Error('Enter a valid recovery code (it starts with FU2-).');
  await recordRestoreAttemptOrThrow(session);
  const candidates = await fetchAutoBackupCandidates(session);
  if (!candidates.length)
    throw new Error('No encrypted backup was found for this account.');
  const { directIds, groupIds } = await enumerateBackupConversations(sb, userId);
  const { authenticatedSenderKeys } =
    await authenticatedSenderKeysFor(sb, userId, [...directIds, ...groupIds]);
  let lastError = null;
  const decrypted = [];
  for (const candidate of candidates) {
    try {
      const restored = await restoreAutoEncryptedBackup({
        accountId: userId, recoveryCode, encryptedBackup: candidate.envelope,
        authenticatedSenderKeys, allowUnauthenticatedRecords: true
      });
      decrypted.push({ candidate, restored });
    } catch (error) { lastError = error; }
  }
  if (decrypted.length) {
    const { candidate, restored } = mergeRestoredAutoBackupCandidates(decrypted);
    return { session, candidate, restored, authenticatedSenderKeys };
  }
  // Same clear error for wrong code and tampered/substituted backup; no
  // trust or storage state has changed.
  throw new Error('Recovery code is incorrect or the encrypted backup was modified. Check the code and try again.');
}

/**
 * Enable automatic backup on an already trusted device by entering the
 * recovery code. Proves the code by decrypting the current snapshot
 * locally, stores only the derived non-extractable key, then refreshes
 * the snapshot from this device.
 */
export async function enableAutoEncryptedBackupOnDevice({ sb, userId, recoveryCode }) {
  const identity = await localIdentity(sb, userId);
  const { session, candidate, restored } =
    await decryptAutoBackupWithCode(sb, userId, recoveryCode);
  const status = await fetchAutoE2EEBackupStatus({ accessToken: session.access_token });
  if (status?.authority?.backupId && status.authority.backupId !== candidate.envelope.backupId)
    throw new Error('This backup generation is not the registered one. Finish or regenerate setup on the device that created it.');
  const backupKey = await deriveRecoveryCodeKey({
    code: recoveryCode, salt: candidate.envelope.salt,
    iterations: candidate.envelope.kdfIterations
  });
  await saveE2EERecoveryAuthorityRecord({
    deviceId: identity.id, backupRecord: restored.recoveryAuthorityPrivateKey
  });
  await saveAutoBackupLocalState({
    accountId: userId, backupId: candidate.envelope.backupId,
    keyVersion: candidate.envelope.keyVersion, salt: candidate.envelope.salt,
    kdfIterations: candidate.envelope.kdfIterations, backupKey,
    writerDeviceId: identity.id
  });
  await saveAutoBackupLocalStatus({
    accountId: userId,
    status: {
      snapshotVersion: candidate.envelope.snapshotVersion,
      messageCount: restored.records.length,
      groupEpochCount: restored.groupEpochKeys.length,
      baselineBackupId: candidate.envelope.backupId,
      baselineSnapshotVersion: candidate.envelope.snapshotVersion,
      baselineMessageCount: restored.records.length,
      baselineGroupEpochCount: restored.groupEpochKeys.length
    }
  });
  // Enabling on a new (auto-trusted-for-future) device also restores the
  // backed-up history/group keys locally; the code entry above is the
  // explicit factor that releases them.
  const storedHistory = await persistRestoredPrivateTextHistoryKeys({
    accountId: userId, records: restored.records
  });
  const storedGroups = await persistRestoredGroupEpochKeys({
    accountId: userId, groupEpochKeys: restored.groupEpochKeys
  });
  directories.clear();
  const refreshed = await runAutoEncryptedBackup({ sb, userId, reason: 'enable' })
    .catch(error => ({ refreshed: false, error: error?.message || 'snapshot refresh failed' }));
  return Object.freeze({
    enabled: true, backupId: candidate.envelope.backupId,
    restoredMessageCount: storedHistory.stored,
    groupEpochCount: storedGroups.stored,
    refreshed: refreshed?.stored === true
  });
}

/**
 * Run one automatic snapshot from this device. No-op when this device
 * does not hold the backup key. Last-writer-wins by monotonic snapshot
 * version: a stale writer is rejected by the server and retries once
 * above the current version; a different backup generation (code
 * regenerated elsewhere) stops this device until the new code is
 * entered here.
 */
export async function runAutoEncryptedBackup({ sb, userId, reason = 'activity' }) {
  const local = await loadAutoBackupLocalState({ accountId: userId }).catch(() => null);
  if (!local) return { enabled: false, stored: false };
  const session = await sessionFor(sb, userId);
  const identity = await localIdentity(sb, userId);
  const status = await fetchAutoE2EEBackupStatus({ accessToken: session.access_token });
  if (status?.hasBackup && status.backupId !== local.backupId) {
    await saveAutoBackupLocalStatus({
      accountId: userId,
      status: {
        snapshotVersion: local.status?.snapshotVersion || 0,
        lastAttemptAt: Date.now(),
        lastError: 'Recovery code was regenerated on another device. Enter the new code here to resume automatic backup.'
      }
    }).catch(() => {});
    return { enabled: true, stored: false, conflict: true };
  }
  if (local.writerDeviceId !== identity.id) {
    // Backup key state from a different device identity (partial wipe /
    // surviving storage): this device has not restored, so it must not
    // snapshot over the existing recovery point.
    return { enabled: true, stored: false, needsRestore: true };
  }
  const baselineMessageCount = local.status?.baselineBackupId === local.backupId
    ? local.status.baselineMessageCount
    : (Number.isSafeInteger(local.status?.messageCount)
        ? local.status.messageCount : null);
  const baselineGroupEpochCount = local.status?.baselineBackupId === local.backupId
    ? local.status.baselineGroupEpochCount
    : (Number.isSafeInteger(local.status?.groupEpochCount)
        ? local.status.groupEpochCount : null);
  if (status?.hasBackup && status.backupId === local.backupId &&
      baselineMessageCount === null && baselineGroupEpochCount === null)
    return { enabled: true, stored: false, needsRestore: true };
  const authority = await ensureE2EERecoveryAuthority({ deviceId: identity.id });
  if (status?.authority?.fingerprint && authority.fingerprint !== status.authority.fingerprint)
    throw new Error('Recovery authority on this device does not match the registered backup. Enter your recovery code in Settings to resume automatic backup.');
  const inputs = await collectAutoBackupInputs(sb, userId, identity);
  let snapshotVersion = Math.max(
    local.status?.snapshotVersion || 0, status?.snapshotVersion || 0) + 1;
  for (let attempt = 0; attempt < 2; attempt++) {
    const snapshot = await buildAndVerifySnapshot(sb, userId, identity, inputs, {
      backupId: local.backupId, keyVersion: local.keyVersion, snapshotVersion,
      backupKey: local.backupKey, salt: local.salt,
      kdfIterations: local.kdfIterations, authority
    });
    const decision = autoBackupSnapshotDecision({
      messageCount: snapshot.messageCount,
      groupEpochCount: snapshot.groupEpochCount,
      skippedCount: snapshot.skippedCount + inputs.groupSkippedCount,
      hasExistingBackup: status?.hasBackup === true,
      baselineMessageCount, baselineGroupEpochCount
    });
    if (!decision.store) {
      await saveAutoBackupLocalStatus({
        accountId: userId,
        status: {
          snapshotVersion: local.status?.snapshotVersion || 0,
          lastAttemptAt: Date.now(),
          messageCount: local.status?.messageCount ?? null,
          groupEpochCount: local.status?.groupEpochCount ?? null,
          baselineBackupId: local.status?.baselineBackupId || null,
          baselineSnapshotVersion: local.status?.baselineSnapshotVersion || null,
          baselineMessageCount, baselineGroupEpochCount,
          lastError: 'Snapshot skipped (' + decision.reason +
            '); keeping the previous encrypted backup.'
        }
      }).catch(() => {});
      return { enabled: true, stored: false, skipped: decision.reason,
        messageCount: snapshot.messageCount,
        groupEpochCount: snapshot.groupEpochCount };
    }
    try {
      await storeAutoE2EEBackup({
        accessToken: session.access_token, backupId: local.backupId,
        keyVersion: local.keyVersion, envelope: snapshot.envelope,
        checksum: snapshot.checksum, flipPointer: true,
        messageKeyCount: snapshot.messageCount,
        groupKeyCount: snapshot.groupEpochCount
      });
    } catch (error) {
      if (error?.code === 'auto_backup_stale' && attempt === 0) {
        const fresh = await fetchAutoE2EEBackupStatus({ accessToken: session.access_token });
        if (fresh?.backupId && fresh.backupId !== local.backupId)
          return { enabled: true, stored: false, conflict: true };
        snapshotVersion = Math.max(snapshotVersion, fresh?.snapshotVersion || 0) + 1;
        continue;
      }
      throw error;
    }
    await saveAutoBackupLocalStatus({
      accountId: userId,
      status: {
        snapshotVersion, lastBackupAt: Date.now(), lastAttemptAt: Date.now(),
        messageCount: snapshot.messageCount, groupEpochCount: snapshot.groupEpochCount,
        truncated: snapshot.truncated,
        skippedCount: snapshot.skippedCount + inputs.groupSkippedCount,
        baselineBackupId: local.backupId, baselineSnapshotVersion: snapshotVersion,
        baselineMessageCount: snapshot.messageCount,
        baselineGroupEpochCount: snapshot.groupEpochCount
      }
    }).catch(() => {});
    return {
      enabled: true, stored: true, snapshotVersion, reason,
      messageCount: snapshot.messageCount, groupEpochCount: snapshot.groupEpochCount,
      truncated: snapshot.truncated, skippedCount: snapshot.skippedCount
    };
  }
  return { enabled: true, stored: false, conflict: true };
}

/** Non-blocking trigger used on send/open/periodic; never throws. */
export function scheduleAutoEncryptedBackup({ sb, userId, reason = 'activity' } = {}) {
  try {
    if (!sb || !UUID.test(userId || '')) return;
    let entry = autoBackupSchedulers.get(userId);
    if (!entry) {
      entry = { sb, userId, scheduler: null };
      entry.scheduler = createAutoBackupScheduler({
        run: runReason => runAutoEncryptedBackup({ sb: entry.sb, userId, reason: runReason }),
        onError: error => {
          console.warn('Automatic encrypted backup deferred:', error?.message || error);
          saveAutoBackupLocalStatus({
            accountId: userId,
            status: { lastAttemptAt: Date.now(), lastError: String(error?.message || error).slice(0, 200) }
          }).catch(() => {});
        }
      });
      autoBackupSchedulers.set(userId, entry);
      entry.scheduler.startPeriodic();
    }
    entry.sb = sb;
    entry.scheduler.trigger(reason);
  } catch { /* backup scheduling must never break messaging */ }
}

export async function getAutoEncryptedBackupStatus({ sb, userId }) {
  const session = await sessionFor(sb, userId);
  const [server, local] = await Promise.all([
    fetchAutoE2EEBackupStatus({ accessToken: session.access_token }).catch(() => null),
    loadAutoBackupLocalState({ accountId: userId }).catch(() => null)
  ]);
  const hasBackup = server?.hasBackup === true;
  const enabledOnThisDevice = !!local && (!hasBackup || local.backupId === server.backupId);
  return Object.freeze({
    hasBackup,
    enabledOnThisDevice,
    needsRecoveryCode: hasBackup && !enabledOnThisDevice,
    backupId: server?.backupId || local?.backupId || null,
    keyVersion: server?.keyVersion || local?.keyVersion || null,
    snapshotVersion: server?.snapshotVersion || local?.status?.snapshotVersion || null,
    writerDeviceId: server?.writerDeviceId || null,
    lastBackedUpAt: server?.updatedAt || null,
    lastLocalBackupAt: local?.status?.lastBackupAt || null,
    messageCount: local?.status?.messageCount ?? null,
    groupEpochCount: local?.status?.groupEpochCount ?? null,
    truncated: local?.status?.truncated === true,
    lastError: local?.status?.lastError || null
  });
}

/**
 * Restore on a new/reinstalled device with the recovery code. The code
 * is the explicit approval factor: it decrypts the bundle locally, the
 * authority inside signs the server challenge for a FRESH device
 * identity, and only that verified signature trusts the device. Wrong
 * code, tampering or another account's backup fail before any change.
 */
export async function restoreAutoEncryptedBackupWithCode({ sb, userId, recoveryCode }) {
  const { session, candidate, restored } =
    await decryptAutoBackupWithCode(sb, userId, recoveryCode);
  const envelope = candidate.envelope;
  const serverStatus = await fetchAutoE2EEBackupStatus({ accessToken: session.access_token })
    .catch(() => null);
  if (serverStatus?.authority?.backupId &&
      serverStatus.authority.backupId !== envelope.backupId)
    throw new Error('This backup generation was not finished on the device that created it. Complete setup there, or restore with the previous recovery code.');
  const currentDeviceId = (() => {
    try { return localStorage.getItem(DEVICE_KEY + userId); } catch { return null; }
  })();
  let recoveredDeviceId = crypto.randomUUID().replaceAll('-', '');
  if (recoveredDeviceId === currentDeviceId)
    recoveredDeviceId = crypto.randomUUID().replaceAll('-', '');
  const recovered = await restoreRecoverableDeviceIdentityFromAuthority({
    deviceId: recoveredDeviceId, accountId: userId,
    backupId: envelope.backupId, keyVersion: envelope.keyVersion,
    recoveryAuthorityPrivateKey: restored.recoveryAuthorityPrivateKey,
    label: 'Recovered device'
  });
  const challenge = await createE2EERecoveryChallenge({
    accessToken: session.access_token, backupId: envelope.backupId,
    deviceId: recoveredDeviceId,
    ecdhPublicKeyJwk: recovered.publicKeyJwk,
    ecdhFingerprint: recovered.fingerprint,
    signingPublicKeyJwk: recovered.signingPublicKeyJwk,
    signingFingerprint: recovered.signingFingerprint
  });
  if (challenge.accountId !== userId || challenge.backupId !== envelope.backupId ||
      challenge.deviceId !== recoveredDeviceId ||
      challenge.recoveryFingerprint !== recovered.recoveryAuthorityFingerprint ||
      challenge.keyVersion !== envelope.keyVersion)
    throw new Error('Recovery authority does not match the server-registered backup');
  const finalized = await finalizeE2EERecovery({
    accessToken: session.access_token, challenge,
    recoveryAuthorityPrivateKey: recovered.recoveryAuthorityPrivateKey,
    label: 'Recovered device'
  });
  if (finalized.status !== 'trusted' && finalized.status !== 'pending_approval')
    throw new Error('Recovered device was not trusted');
  localStorage.setItem(DEVICE_KEY + userId, recoveredDeviceId);
  identityPromises.delete(userId);
  directories.clear();
  groupEpochKeys.clear();
  const storedHistory = await persistRestoredPrivateTextHistoryKeys({
    accountId: userId, records: restored.records
  });
  const storedGroups = await persistRestoredGroupEpochKeys({
    accountId: userId, groupEpochKeys: restored.groupEpochKeys
  });
  // Automatic backup continues on the restored device: store only the
  // derived non-extractable key and the authority record, never the code.
  let enabledOnThisDevice = true;
  try {
    const backupKey = await deriveRecoveryCodeKey({
      code: recoveryCode, salt: envelope.salt, iterations: envelope.kdfIterations
    });
    await saveE2EERecoveryAuthorityRecord({
      deviceId: recoveredDeviceId, backupRecord: restored.recoveryAuthorityPrivateKey
    });
    await saveAutoBackupLocalState({
      accountId: userId, backupId: envelope.backupId,
      keyVersion: envelope.keyVersion, salt: envelope.salt,
      kdfIterations: envelope.kdfIterations, backupKey,
      writerDeviceId: recoveredDeviceId
    });
    await saveAutoBackupLocalStatus({
      accountId: userId,
      status: {
        snapshotVersion: envelope.snapshotVersion,
        messageCount: restored.records.length,
        groupEpochCount: restored.groupEpochKeys.length,
        truncated: restored.truncated,
        baselineBackupId: envelope.backupId,
        baselineSnapshotVersion: envelope.snapshotVersion,
        baselineMessageCount: restored.records.length,
        baselineGroupEpochCount: restored.groupEpochKeys.length
      }
    });
  } catch { enabledOnThisDevice = false; }
  scheduleAutoEncryptedBackup({ sb, userId, reason: 'restore' });
  return Object.freeze({
    status: finalized.status, deviceId: recoveredDeviceId,
    restoredMessageCount: storedHistory.stored,
    restoredGroupEpochCount: storedGroups.stored,
    droppedCount: restored.droppedCount || 0,
    truncated: restored.truncated,
    deviceApprovalStillRequired: finalized.status !== 'trusted',
    enabledOnThisDevice,
    recoveryFinalized: true
  });
}
