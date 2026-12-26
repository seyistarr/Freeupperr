/*
 * FreeUpper device signing identity primitives.
 * ECDSA keys are independent from ECDH key-agreement keys. The private
 * CryptoKey must remain non-extractable and is never sent to the server.
 */
const encoder = new TextEncoder();
const cryptoApi = () => {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is required');
  return globalThis.crypto;
};
export function assertSigningPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) ||
      !/^[A-Za-z0-9_-]{43}$/.test(jwk.y) || Object.hasOwn(jwk, 'd')) {
    throw new TypeError('A public P-256 ECDSA JWK without private material is required');
  }
}
export function assertSigningPrivateKey(key) {
  if (!key || key.type !== 'private' || key.extractable !== false ||
      key.algorithm?.name !== 'ECDSA' || key.algorithm?.namedCurve !== 'P-256' ||
      !key.usages?.includes('sign')) {
    throw new TypeError('A non-extractable P-256 ECDSA signing key is required');
  }
}
export async function fingerprintSigningPublicKey(jwk) {
  assertSigningPublicJwk(jwk);
  const canonical = JSON.stringify({ crv:jwk.crv, kty:jwk.kty, x:jwk.x, y:jwk.y });
  const digest = await cryptoApi().subtle.digest('SHA-256', encoder.encode(canonical));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export function canonicalDeviceSigningTranscript(challenge, signingFingerprint) {
  if (!challenge || typeof challenge.challengeId !== 'string' ||
      typeof challenge.accountId !== 'string' || typeof challenge.deviceId !== 'string' ||
      typeof challenge.operation !== 'string' || typeof challenge.nonce !== 'string' ||
      !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now() ||
      typeof challenge.ecdhFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(challenge.ecdhFingerprint) ||
      typeof signingFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(signingFingerprint)) {
    throw new Error('Invalid or expired signing-binding challenge');
  }
  const transcript = [
    'freeupper-device-signing-binding-v1',
    challenge.challengeId,
    challenge.accountId,
    challenge.deviceId,
    challenge.operation,
    challenge.targetDeviceId || '',
    challenge.nonce,
    String(challenge.expiresAt),
    challenge.ecdhFingerprint,
    signingFingerprint
  ];
  // Recovery-authority registration must bind the exact authority payload the
  // trusted device is authorizing, not just the challenge. A captured proof
  // pair can therefore never register a substituted backup or authority key.
  if (challenge.operation === 'recovery-authority-register') {
    const authority = challenge.recoveryAuthority;
    if (!authority || typeof authority.backupId !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(authority.backupId) ||
        !Number.isSafeInteger(authority.keyVersion) || authority.keyVersion < 1 ||
        typeof authority.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(authority.fingerprint)) {
      throw new Error('Recovery authority payload must be bound to the signing proof');
    }
    transcript.push(authority.backupId, String(authority.keyVersion), authority.fingerprint);
  }
  return JSON.stringify(transcript);
}
function base64url(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
export async function createDeviceSigningProof({ privateKey, publicKeyJwk, challenge }) {
  assertSigningPrivateKey(privateKey);
  const signingFingerprint = await fingerprintSigningPublicKey(publicKeyJwk);
  const transcript = canonicalDeviceSigningTranscript(challenge, signingFingerprint);
  const signature = await cryptoApi().subtle.sign(
    { name:'ECDSA', hash:'SHA-256' }, privateKey, encoder.encode(transcript));
  return { challengeId:challenge.challengeId, signingFingerprint, signature:base64url(signature) };
}
export async function verifyDeviceSigningProof({ publicKeyJwk, challenge, proof }) {
  try {
    assertSigningPublicJwk(publicKeyJwk);
    if (!proof || proof.challengeId !== challenge?.challengeId ||
        typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) return false;
    const fingerprint = await fingerprintSigningPublicKey(publicKeyJwk);
    if (proof.signingFingerprint !== fingerprint) return false;
    const transcript = canonicalDeviceSigningTranscript(challenge, fingerprint);
    const raw = proof.signature.replaceAll('-','+').replaceAll('_','/') + '==';
    const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
    const key = await cryptoApi().subtle.importKey('jwk', publicKeyJwk,
      { name:'ECDSA', namedCurve:'P-256' }, false, ['verify']);
    return await cryptoApi().subtle.verify(
      { name:'ECDSA', hash:'SHA-256' }, key, bytes, encoder.encode(transcript));
  } catch { return false; }
}
export async function generateDeviceSigningKeyPair() {
  const pair = await cryptoApi().subtle.generateKey(
    { name:'ECDSA', namedCurve:'P-256' }, false, ['sign','verify']);
  assertSigningPrivateKey(pair.privateKey);
  const publicKeyJwk = await cryptoApi().subtle.exportKey('jwk', pair.publicKey);
  assertSigningPublicJwk(publicKeyJwk);
  return { privateKey:pair.privateKey, publicKeyJwk,
    fingerprint:await fingerprintSigningPublicKey(publicKeyJwk) };
}
