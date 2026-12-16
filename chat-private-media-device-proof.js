/*
 * Client-side proof-of-possession helpers for FreeUpper E2EE device keys.
 *
 * The server issues a one-use challenge containing an ephemeral P-256 public
 * key, random nonce, account/device binding and expiry. The client proves it
 * holds the registered private key without transmitting that key. The server
 * must independently derive and verify the same HMAC using its ephemeral
 * private key, consume the challenge atomically, and enforce expiry/bindings.
 */
const encoder = new TextEncoder();

function cryptoApi() {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is required');
  return globalThis.crypto;
}

function assertP256PublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' ||
      jwk.d !== undefined) {
    throw new TypeError('A public P-256 JWK without private material is required');
  }
}

function assertPrivateKey(key) {
  if (!key || key.type !== 'private' || key.extractable !== false ||
      key.algorithm?.name !== 'ECDH' || key.algorithm?.namedCurve !== 'P-256' ||
      !key.usages?.includes('deriveBits')) {
    throw new TypeError('A non-extractable P-256 ECDH private key is required');
  }
}

function assertChallenge(challenge) {
  if (!challenge || typeof challenge.challengeId !== 'string' ||
      typeof challenge.accountId !== 'string' || typeof challenge.deviceId !== 'string' ||
      typeof challenge.nonce !== 'string' || !Number.isSafeInteger(challenge.expiresAt) ||
      challenge.expiresAt <= Date.now()) {
    throw new Error('Invalid or expired device verification challenge');
  }
  assertP256PublicJwk(challenge.serverPublicKeyJwk);
}

function canonicalPublicJwk(jwk) {
  assertP256PublicJwk(jwk);
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
}

/** Stable SHA-256 fingerprint of the public P-256 coordinates. */
export async function fingerprintDevicePublicKey(publicKeyJwk) {
  const digest = await cryptoApi().subtle.digest('SHA-256', encoder.encode(canonicalPublicJwk(publicKeyJwk)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Return a base64url HMAC proof. This is a possession proof, not a signature:
 * the server must verify it with the private half of its one-use challenge key.
 */
export async function createDeviceProofOfPossession({ privateKey, challenge }) {
  assertPrivateKey(privateKey);
  assertChallenge(challenge);
  const subtle = cryptoApi().subtle;
  const serverPublic = await subtle.importKey('jwk', challenge.serverPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: serverPublic }, privateKey, 256);
  const salt = await subtle.digest('SHA-256', encoder.encode(challenge.nonce));
  const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const proofKey = await subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: encoder.encode('freeupper-device-possession-v1|' +
      challenge.accountId + '|' + challenge.deviceId + '|' + challenge.challengeId)
  }, material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  const payload = encoder.encode([
    'freeupper-device-proof-v1',
    challenge.challengeId,
    challenge.accountId,
    challenge.deviceId,
    challenge.nonce,
    String(challenge.expiresAt)
  ].join('|'));
  const signature = new Uint8Array(await subtle.sign('HMAC', proofKey, payload));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return { challengeId: challenge.challengeId, proof: btoa(binary)
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') };
}
