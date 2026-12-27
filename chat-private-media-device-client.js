import { generateDeviceKeyPair } from './chat-private-media-crypto.js?v=e2ee-default-v13';
import { ensureDeviceIdentity, saveDevicePrivateKey, replaceDevicePrivateKey, loadDevicePrivateKey, deleteDevicePrivateKey, checkDeviceKeyRotationStorage } from './chat-private-media-device-store.js?v=e2ee-default-v13';
import { createDeviceProofOfPossession, fingerprintDevicePublicKey } from './chat-private-media-device-proof.js?v=e2ee-default-v13';
import { ensureDeviceSigningIdentity, loadDeviceSigningIdentity, saveTemporaryDeviceSigningIdentity,
  loadTemporaryDeviceSigningIdentity, replaceDeviceSigningIdentity, deleteTemporaryDeviceSigningIdentity } from './chat-private-media-device-store.js?v=e2ee-default-v13';
import { createDeviceSigningProof, generateDeviceSigningKeyPair, fingerprintSigningPublicKey } from './chat-private-device-signing.js?v=e2ee-default-v13';
import { signE2EERecoveryChallenge } from './chat-private-device-recovery-lifecycle.js?v=e2ee-default-v13';

const ENDPOINT = 'https://api.freeupper.com/functions/v1/e2ee-devices';
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;

function assertSession(accessToken) {
  if (typeof accessToken !== 'string' || accessToken.length < 20 || /\s/.test(accessToken))
    throw new TypeError('A current authenticated access token is required');
}
function assertDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId))
    throw new TypeError('Invalid device ID');
}
async function request(accessToken, body) {
  assertSession(accessToken);
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    cache: 'no-store',
    // A stalled connection must reject, never hang decrypt/sync forever.
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(15000) : undefined,
    body: JSON.stringify(body)
  });
  let result;
  try { result = await response.json(); } catch { throw new Error('Device service returned an invalid response'); }
  if (!response.ok) {
    // Keep the HTTP status (and any epoch the handler reports, e.g. the
    // winning epoch on a group-key-create conflict) on the error so callers
    // can adopt server state instead of treating it as a generic failure.
    const error = new Error(result?.error || 'Device operation unavailable');
    error.status = response.status;
    if (Number.isSafeInteger(result?.epoch)) error.epoch = result.epoch;
    if (typeof result?.code === 'string') error.code = result.code;
    throw error;
  }
  return result;
}
async function prove(accessToken, challenge, privateKey) {
  const proof = await createDeviceProofOfPossession({ privateKey, challenge });
  return request(accessToken, { action: 'verify', proofs: [proof] });
}
async function trustedPrivateKey(deviceId) {
  const key = await loadDevicePrivateKey(deviceId);
  if (!key) throw new Error('This device private key is unavailable; re-register this device');
  return key;
}

/** Register this browser. Under default encryption a device is trusted
 * automatically on registration; approval is only a legacy path. */
async function reconcileRegisteredDevice({ accessToken, deviceId, fingerprint }) {
  const { devices } = await listE2EEDevices({ accessToken });
  const existing = devices?.find(item => item.device_id === deviceId);
  if (!existing) return null;
  if (existing.fingerprint !== fingerprint)
    throw new Error('This device ID is already registered with a different key. Refusing to replace its identity.');
  if (!['pending', 'trusted'].includes(existing.status))
    throw new Error('This device identity is revoked or unavailable. It cannot be reactivated by registration retry.');
  return existing;
}

/** Register or resume this browser using its one persisted device identity. */
export async function registerE2EEDevice({ accessToken, deviceId, label = 'This device' }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  const identity = await ensureDeviceIdentity(deviceId, { label });
  const signing = await ensureDeviceSigningIdentity(deviceId);
  let challenge;
  try {
    ({ challenge } = await request(accessToken, { action: 'challenge', operation: 'register',
      deviceId, publicKeyJwk: identity.publicKeyJwk, fingerprint: identity.fingerprint,
      signingPublicKeyJwk: signing.publicKeyJwk }));
  } catch (error) {
    // A 409 means the server may already have committed a previous attempt.
    // A transport error may also mean the response was lost after commit.
    const existing = await reconcileRegisteredDevice({
      accessToken, deviceId, fingerprint: identity.fingerprint
    });
    if (existing) {
      if (existing.status === 'trusted' && !existing.signing_fingerprint)
        await bindE2EEDeviceSigningKey({ accessToken, deviceId });
      return { deviceId, fingerprint: identity.fingerprint,
        status: existing.status, alreadyRegistered: true };
    }
    throw error;
  }
  const proof = await createDeviceProofOfPossession({ privateKey: identity.privateKey, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey: signing.privateKey,
    publicKeyJwk: signing.publicKeyJwk, challenge });
  try {
    const result = await request(accessToken, { action: 'verify', proofs: [proof], label: identity.label });
    return { ...result, deviceId, fingerprint: identity.fingerprint };
  } catch (error) {
    // Verify may have committed server-side even when the browser lost its response.
    const existing = await reconcileRegisteredDevice({
      accessToken, deviceId, fingerprint: identity.fingerprint
    });
    if (existing) {
      if (existing.status === 'trusted' && !existing.signing_fingerprint)
        await bindE2EEDeviceSigningKey({ accessToken, deviceId });
      return { deviceId, fingerprint: identity.fingerprint,
        status: existing.status, alreadyRegistered: true };
    }
    throw error;
  }
}

/** Bind a legacy trusted ECDH identity once, using its persisted ECDH key
 * and a newly persisted non-extractable ECDSA signing key. */
export async function bindE2EEDeviceSigningKey({ accessToken, deviceId }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  const ecdhPrivateKey = await trustedPrivateKey(deviceId);
  const signing = await ensureDeviceSigningIdentity(deviceId);
  const { devices } = await listE2EEDevices({ accessToken });
  const current = devices?.find(item => item.device_id === deviceId && item.status === 'trusted');
  if (!current) throw new Error('A trusted device is required for one-time signing binding');
  if (current.signing_fingerprint) {
    if (current.signing_fingerprint !== signing.fingerprint)
      throw new Error('Server and browser signing identities differ; refusing key replacement');
    return { deviceId, status: 'already_bound' };
  }
  const { challenge } = await request(accessToken, { action: 'challenge', operation: 'bind-signing',
    deviceId, signingPublicKeyJwk: signing.publicKeyJwk });
  const proof = await createDeviceProofOfPossession({ privateKey: ecdhPrivateKey, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey: signing.privateKey,
    publicKeyJwk: signing.publicKeyJwk, challenge });
  return request(accessToken, { action: 'verify', proofs: [proof] });
}

export async function listE2EEDevices({ accessToken }) {
  return request(accessToken, { action: 'list' });
}
/** Resolve every trusted sender and recipient device from the server-authorized
 * private 1:1 conversation. The server derives the peer from the conversation
 * row; callers cannot select an arbitrary account ID. */
/** Compatibility stub: 1:1 encryption is on by default, so this only
 * confirms the conversation is a private 1:1 for the signed-in participant. */
export async function consentToPrivateConversationE2EE({ accessToken, conversationId }) {
  assertSession(accessToken);
  if (typeof conversationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(conversationId))
    throw new TypeError('A valid private conversation ID is required');
  return request(accessToken, { action: 'consent-conversation', conversationId });
}

export async function listConversationE2EEDevices({ accessToken, conversationId }) {
  assertSession(accessToken);
  assertConversationId(conversationId);
  return request(accessToken, { action: 'conversation-devices', conversationId });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function assertConversationId(conversationId) {
  if (typeof conversationId !== 'string' || !UUID.test(conversationId))
    throw new TypeError('A valid private conversation ID is required');
}
function assertGroupWraps(wraps) {
  if (!Array.isArray(wraps) || wraps.length < 1 || wraps.length > 500)
    throw new TypeError('Between 1 and 500 group epoch-key wraps are required');
  for (const wrap of wraps) {
    if (!wrap || typeof wrap.accountId !== 'string' || !UUID.test(wrap.accountId) ||
        typeof wrap.deviceId !== 'string' || !DEVICE_ID.test(wrap.deviceId) ||
        !Number.isSafeInteger(wrap.keyVersion) || wrap.keyVersion < 1 ||
        typeof wrap.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(wrap.fingerprint) ||
        !wrap.wrappedKey || typeof wrap.wrappedKey !== 'object')
      throw new TypeError('Invalid group epoch-key wrap');
  }
}
function assertEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 1)
    throw new TypeError('A valid group key epoch is required');
}

/**
 * Group epoch-key state for the signed-in participant: current epoch, all
 * epochs, whether membership changes require rotation before the next send,
 * and this account's own device wraps (wrapped_key is the opaque wrap
 * envelope produced by chat-private-group-crypto.js).
 */
export async function getGroupKeyState({ accessToken, conversationId }) {
  assertSession(accessToken); assertConversationId(conversationId);
  return request(accessToken, { action: 'group-key-state', conversationId });
}

/** One page of current group member devices, with the epochs each device
 * already holds a wrap for, so distribution only wraps what is missing. */
export async function getGroupDirectoryPage({ accessToken, conversationId, offset = 0, limit = 500 }) {
  assertSession(accessToken); assertConversationId(conversationId);
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new TypeError('A valid group directory page is required');
  return request(accessToken, { action: 'group-directory-page', conversationId, offset, limit });
}

/**
 * Create a new epoch with its first batch of device wraps (the actor's own
 * device must be included). A concurrent creator wins: the loser receives
 * HTTP 409 with the winning epoch on the thrown error and adopts it.
 */
export async function createGroupEpochKey({ accessToken, conversationId, epoch, actorDeviceId, wraps }) {
  assertSession(accessToken); assertConversationId(conversationId);
  assertEpoch(epoch); assertDeviceId(actorDeviceId); assertGroupWraps(wraps);
  return request(accessToken, { action: 'group-key-create', conversationId, epoch, actorDeviceId, wraps });
}

/** Add missing device wraps for an existing epoch (distribution). */
export async function putGroupKeyWraps({ accessToken, conversationId, epoch, actorDeviceId, wraps }) {
  assertSession(accessToken); assertConversationId(conversationId);
  assertEpoch(epoch); assertDeviceId(actorDeviceId); assertGroupWraps(wraps);
  return request(accessToken, { action: 'group-key-wraps-put', conversationId, epoch, actorDeviceId, wraps });
}

/** Historical signing keys for up to 100 sender accounts, for verifying
 * group messages whose sender device has since rotated or been revoked. */
export async function getGroupSignerKeys({ accessToken, conversationId, accountIds }) {
  assertSession(accessToken); assertConversationId(conversationId);
  if (!Array.isArray(accountIds) || accountIds.length > 100 ||
      accountIds.some(id => typeof id !== 'string' || !UUID.test(id)))
    throw new TypeError('Up to 100 valid sender account IDs are required');
  if (!accountIds.length) return { historicalSigningKeys: [] };
  return request(accessToken, { action: 'group-signer-keys', conversationId, accountIds });
}


function assertHistoryWraps(wraps) {
  if (!Array.isArray(wraps) || wraps.length < 1 || wraps.length > 500)
    throw new TypeError('Between 1 and 500 history key wraps are required');
  for (const wrap of wraps) {
    if (!wrap || typeof wrap.messageId !== 'string' || !UUID.test(wrap.messageId) ||
        typeof wrap.accountId !== 'string' || !UUID.test(wrap.accountId) ||
        typeof wrap.deviceId !== 'string' || !DEVICE_ID.test(wrap.deviceId) ||
        !Number.isSafeInteger(wrap.keyVersion) || wrap.keyVersion < 1 ||
        typeof wrap.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(wrap.fingerprint) ||
        !wrap.wrappedKey || typeof wrap.wrappedKey !== 'object')
      throw new TypeError('Invalid history key wrap');
  }
}

/**
 * History-sync wraps for up to 500 messages in one 1:1 conversation.
 * Rows are {message_id, account_id, device_id, key_version, fingerprint,
 * wrapped_key:{ephemeralPublicKey, salt, nonce, wrappedKey}} — opaque
 * envelopes a decrypting participant device made for current trusted
 * devices (reinstall/new-device recovery). Participant-only server-side.
 */
export async function getHistoryKeyWraps({ accessToken, conversationId, messageIds }) {
  assertSession(accessToken); assertConversationId(conversationId);
  if (!Array.isArray(messageIds) || messageIds.length > 500 ||
      messageIds.some(id => typeof id !== 'string' || !UUID.test(id)))
    throw new TypeError('Up to 500 valid message IDs are required');
  if (!messageIds.length) return { wraps: [] };
  return request(accessToken, { action: 'history-wraps-get', conversationId, messageIds });
}

/** Store missing history wraps; existing device wraps are never overwritten. */
export async function putHistoryKeyWraps({ accessToken, conversationId, actorDeviceId, wraps }) {
  assertSession(accessToken); assertConversationId(conversationId);
  assertDeviceId(actorDeviceId); assertHistoryWraps(wraps);
  return request(accessToken, { action: 'history-wraps-put', conversationId, actorDeviceId, wraps });
}

/** Store and retrieve only recovery-kit-encrypted opaque envelopes. */
export async function storeE2EERecoveryBackup({ accessToken, backupId, keyVersion, envelope }) {
  assertSession(accessToken);
  if (typeof backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(backupId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      !envelope || envelope.format !== 'freeupper-e2ee-backup' ||
      envelope.accountId == null || envelope.backupId !== backupId || envelope.keyVersion !== keyVersion)
    throw new TypeError('Invalid encrypted recovery backup');
  return request(accessToken, { action:'recovery-backup-put', backupId, keyVersion, envelope });
}
export async function fetchE2EERecoveryBackup({ accessToken, backupId }) {
  assertSession(accessToken);
  return request(accessToken, { action:'recovery-backup-get', backupId });
}
export async function listE2EERecoveryBackups({ accessToken }) {
  assertSession(accessToken);
  return request(accessToken, { action:'recovery-backup-list' });
}
/*
 * Automatic encrypted backup transport. Only the opaque v2 envelope, its
 * ciphertext checksum and snapshot metadata cross the wire; the recovery
 * code and derived backup key never do.
 */
function assertAutoBackupEnvelope(envelope, backupId, keyVersion) {
  if (!envelope || envelope.format !== 'freeupper-e2ee-backup' || envelope.version !== 2 ||
      envelope.backupId !== backupId || envelope.keyVersion !== keyVersion ||
      envelope.kdf !== 'PBKDF2-HMAC-SHA-256' || envelope.cipher !== 'AES-256-GCM' ||
      !Number.isSafeInteger(envelope.snapshotVersion) || envelope.snapshotVersion < 1 ||
      typeof envelope.writerDeviceId !== 'string' ||
      typeof envelope.ciphertext !== 'string' || !/^[A-Za-z0-9_-]+$/.test(envelope.ciphertext))
    throw new TypeError('Invalid automatic encrypted backup');
}
export async function storeAutoE2EEBackup({ accessToken, backupId, keyVersion, envelope, checksum, flipPointer = true, messageKeyCount, groupKeyCount }) {
  assertSession(accessToken);
  if (typeof backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(backupId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum) ||
      !Number.isSafeInteger(messageKeyCount) || messageKeyCount < 0 ||
      !Number.isSafeInteger(groupKeyCount) || groupKeyCount < 0 ||
      envelope?.messageKeyCount !== messageKeyCount ||
      envelope?.groupKeyCount !== groupKeyCount)
    throw new TypeError('Invalid automatic encrypted backup');
  assertAutoBackupEnvelope(envelope, backupId, keyVersion);
  assertDeviceId(envelope.writerDeviceId);
  return request(accessToken, { action:'auto-backup-put', backupId, keyVersion, envelope, checksum, flipPointer, messageKeyCount, groupKeyCount });
}
export async function fetchAutoE2EEBackup({ accessToken }) {
  assertSession(accessToken);
  return request(accessToken, { action:'auto-backup-get' });
}
export async function fetchAutoE2EEBackupStatus({ accessToken }) {
  assertSession(accessToken);
  return request(accessToken, { action:'auto-backup-status' });
}
export async function flipAutoE2EEBackupPointer({ accessToken, backupId, snapshotVersion }) {
  assertSession(accessToken);
  if (typeof backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(backupId) ||
      !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 1)
    throw new TypeError('Invalid automatic backup pointer');
  return request(accessToken, { action:'auto-backup-flip', backupId, snapshotVersion });
}
export async function retireOldAutoE2EEBackups({ accessToken }) {
  assertSession(accessToken);
  return request(accessToken, { action:'auto-backup-retire-old' });
}
/** Server-side restore-attempt counter; the code itself is never sent. */
export async function recordE2EERestoreAttempt({ accessToken }) {
  assertSession(accessToken);
  return request(accessToken, { action:'recovery-restore-attempt' });
}
export async function deleteE2EERecoveryBackup({ accessToken, backupId }) {
  assertSession(accessToken);
  return request(accessToken, { action:'recovery-backup-delete', backupId });
}
export async function createE2EERecoveryChallenge({ accessToken, backupId, deviceId,
  ecdhPublicKeyJwk, ecdhFingerprint, signingPublicKeyJwk, signingFingerprint }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  if (typeof backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(backupId) ||
      !/^[a-f0-9]{64}$/.test(ecdhFingerprint || '') ||
      !/^[a-f0-9]{64}$/.test(signingFingerprint || ''))
    throw new TypeError('Invalid recovery challenge context');
  return request(accessToken, { action:'recovery-challenge', backupId, deviceId,
    ecdhPublicKeyJwk, ecdhFingerprint, signingPublicKeyJwk, signingFingerprint });
}
export async function finalizeE2EERecovery({ accessToken, challenge,
  recoveryAuthorityPrivateKey, label = 'Recovered device' }) {
  assertSession(accessToken);
  const signature = await signE2EERecoveryChallenge(recoveryAuthorityPrivateKey, challenge);
  return request(accessToken, { action:'recovery-finalize',
    challengeId:challenge.challengeId, nonce:challenge.nonce, signature,
    label:String(label).trim().slice(0,80) || 'Recovered device' });
}
/** Reset device trust to this pending device (no kit, no trusted device).
 * The server revokes every other device and destroys the old recovery
 * material; a fresh backup/kit must be created afterwards. */
export async function resetE2EEDeviceTrust({ accessToken, deviceId }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  return request(accessToken, { action:'device-trust-reset', deviceId });
}
/** Register recovery authority with a trusted-device ECDH + ECDSA proof. */
export async function registerE2EERecoveryAuthority({ accessToken, deviceId, backupId,
  keyVersion, publicKeyJwk, fingerprint:recoveryFingerprint }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  if (typeof backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(backupId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      !publicKeyJwk || publicKeyJwk.kty !== 'EC' || publicKeyJwk.crv !== 'P-256' ||
      typeof publicKeyJwk.x !== 'string' || typeof publicKeyJwk.y !== 'string' ||
      Object.hasOwn(publicKeyJwk, 'd') ||
      await fingerprintSigningPublicKey(publicKeyJwk) !== recoveryFingerprint)
    throw new TypeError('Invalid recovery authority registration');
  const signing = await loadDeviceSigningIdentity(deviceId);
  const ecdh = await trustedPrivateKey(deviceId);
  if (!signing) throw new Error('Trusted device signing identity is unavailable');
  const { challenge } = await request(accessToken, { action:'challenge',
    operation:'recovery-authority-register', deviceId });
  const proof = await createDeviceProofOfPossession({ privateKey:ecdh, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey:signing.privateKey,
    publicKeyJwk:signing.publicKeyJwk,
    challenge:{ ...challenge, recoveryAuthority:{ backupId, keyVersion,
      fingerprint:recoveryFingerprint } } });
  return request(accessToken, { action:'verify', proofs:[proof],
    recoveryAuthorityRegistration:true, backupId, keyVersion, publicKeyJwk,
    fingerprint:recoveryFingerprint });
}

export async function listE2EEDeviceAudit({ accessToken }) {
  return request(accessToken, { action: 'audit' });
}

async function trustedAction({ accessToken, deviceId, targetDeviceId, operation }) {
  assertSession(accessToken); assertDeviceId(deviceId); assertDeviceId(targetDeviceId);
  const privateKey = await trustedPrivateKey(deviceId);
  const signing = await loadDeviceSigningIdentity(deviceId);
  if (!signing) throw new Error('This device has not completed its E2EE signing-key binding');
  const { challenge } = await request(accessToken, { action: 'challenge', operation,
    deviceId, targetDeviceId });
  const proof = await createDeviceProofOfPossession({ privateKey, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey: signing.privateKey,
    publicKeyJwk: signing.publicKeyJwk, challenge });
  return request(accessToken, { action: 'verify', proofs: [proof] });
}
export async function approveE2EEDevice(args) {
  return trustedAction({ ...args, operation: 'approve' });
}
export async function revokeE2EEDevice(args) {
  return trustedAction({ ...args, operation: 'revoke' });
}

/** Two proofs authorize rotation: old key proves continuity; replacement key
 * proves possession. A temporary IndexedDB slot protects against losing the
 * new key if the server commits rotation but local persistence then fails. */
export async function rotateE2EEDeviceKey({ accessToken, deviceId }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  const oldPrivateKey = await trustedPrivateKey(deviceId);
  const oldSigning = await loadDeviceSigningIdentity(deviceId);
  if (!oldSigning) throw new Error('This device has not completed its E2EE signing-key binding');
  const temporaryId = deviceId + '_next';
  if (temporaryId.length > 128 || (deviceId + '_sign_next').length > 128)
    throw new Error('Device ID is too long for safe dual-key rotation');
  const replacement = await generateDeviceKeyPair();
  const replacementSigning = await generateDeviceSigningKeyPair();
  const newFingerprint = await fingerprintDevicePublicKey(replacement.publicKeyJwk);
  try {
    await saveDevicePrivateKey(temporaryId, replacement.privateKey);
    await saveTemporaryDeviceSigningIdentity(deviceId, replacementSigning);
  } catch (error) {
    await deleteDevicePrivateKey(temporaryId).catch(() => {});
    await deleteTemporaryDeviceSigningIdentity(deviceId).catch(() => {});
    throw error;
  }
  let verificationAttempted = false;
  try {
    const { challenges } = await request(accessToken, { action: 'challenge', operation: 'rotate',
      deviceId, newPublicKeyJwk: replacement.publicKeyJwk, newFingerprint,
      newSigningPublicKeyJwk: replacementSigning.publicKeyJwk });
    if (!Array.isArray(challenges) || challenges.length !== 2)
      throw new Error('Device rotation challenge is incomplete');
    const oldProof = await createDeviceProofOfPossession({ privateKey: oldPrivateKey, challenge: challenges[0] });
    const newProof = await createDeviceProofOfPossession({ privateKey: replacement.privateKey, challenge: challenges[1] });
    oldProof.signingProof = await createDeviceSigningProof({ privateKey: oldSigning.privateKey,
      publicKeyJwk: oldSigning.publicKeyJwk, challenge: challenges[0] });
    newProof.signingProof = await createDeviceSigningProof({ privateKey: replacementSigning.privateKey,
      publicKeyJwk: replacementSigning.publicKeyJwk, challenge: challenges[1] });
    verificationAttempted = true;
    const result = await request(accessToken, { action: 'verify', proofs: [oldProof, newProof] });
    try {
      await replaceDevicePrivateKey(deviceId, replacement.privateKey);
      await replaceDeviceSigningIdentity(deviceId, replacementSigning);
      await deleteDevicePrivateKey(temporaryId);
      await deleteTemporaryDeviceSigningIdentity(deviceId);
    } catch {
      // The server has rotated the public key. Preserve the new private key in
      // its temporary slot so recovery is possible; never erase it on this path.
      throw new Error('Key rotation succeeded on the server, but local storage needs recovery. Keep this device open and recover its temporary key before clearing browser data.');
    }
    return { ...result, deviceId, fingerprint: newFingerprint };
  } catch (error) {
    if (!verificationAttempted) await deleteDevicePrivateKey(temporaryId).catch(() => {});
    throw error;
  }
}

/** Recover a rotation whose server response or local final write was interrupted.
 * Only copies the temporary CryptoKey after the authenticated directory confirms
 * that the server now publishes the expected replacement fingerprint. */
export async function recoverE2EEDeviceKeyRotation({ accessToken, deviceId, expectedFingerprint }) {
  assertSession(accessToken); assertDeviceId(deviceId);
  if (typeof expectedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(expectedFingerprint))
    throw new TypeError('A valid replacement-key fingerprint is required');
  const temporaryId = deviceId + '_next';
  if (temporaryId.length > 128) throw new Error('Device ID is too long for safe key recovery');
  const { devices } = await listE2EEDevices({ accessToken });
  const current = devices?.find(item => item.device_id === deviceId && item.status === 'trusted');
  if (!current || current.fingerprint !== expectedFingerprint)
    throw new Error('The server has not confirmed this replacement key');
  const replacement = await loadDevicePrivateKey(temporaryId);
  const replacementSigning = await loadTemporaryDeviceSigningIdentity(deviceId);
  if (!replacement || !replacementSigning) throw new Error('Temporary replacement key pair is unavailable');
  if (current.signing_fingerprint !== replacementSigning.fingerprint)
    throw new Error('The server signing-key fingerprint does not match the temporary replacement key; refusing recovery');
  await replaceDevicePrivateKey(deviceId, replacement);
  await replaceDeviceSigningIdentity(deviceId, replacementSigning);
  await deleteDevicePrivateKey(temporaryId);
  await deleteTemporaryDeviceSigningIdentity(deviceId);
  return { deviceId, fingerprint: expectedFingerprint, recovered: true };
}
