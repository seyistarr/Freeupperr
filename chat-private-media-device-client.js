import { generateDeviceKeyPair } from './chat-private-media-crypto.js';
import { ensureDeviceIdentity, saveDevicePrivateKey, replaceDevicePrivateKey, loadDevicePrivateKey, deleteDevicePrivateKey } from './chat-private-media-device-store.js';
import { createDeviceProofOfPossession, fingerprintDevicePublicKey } from './chat-private-media-device-proof.js';
import { ensureDeviceSigningIdentity, loadDeviceSigningIdentity, saveTemporaryDeviceSigningIdentity,
  loadTemporaryDeviceSigningIdentity, replaceDeviceSigningIdentity, deleteTemporaryDeviceSigningIdentity } from './chat-private-media-device-store.js';
import { createDeviceSigningProof, generateDeviceSigningKeyPair, fingerprintSigningPublicKey } from './chat-private-device-signing.js';
import { signE2EERecoveryChallenge } from './chat-private-device-recovery-lifecycle.js';
/** Register the recovery authority only after the encrypted backup is durable.
 * The trusted device's ECDH possession and bound ECDSA signature authorize it. */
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
    operation:'bind-signing', deviceId, recoveryAuthorityRegistration:true });
  const proof = await createDeviceProofOfPossession({ privateKey:ecdh, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey:signing.privateKey,
    publicKeyJwk:signing.publicKeyJwk, challenge });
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
