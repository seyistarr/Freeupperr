import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generateKeyPairSync } from 'node:crypto';
import { createDeviceProofOfPossession, fingerprintDevicePublicKey } from '../chat-private-media-device-proof.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

async function makeServerChallenge() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, challenge: {
    challengeId: 'challenge-123', accountId: 'account-abc', deviceId: 'device-1234567890',
    nonce: b64url(crypto.getRandomValues(new Uint8Array(32))),
    expiresAt: Date.now() + 60_000, serverPublicKeyJwk: publicKeyJwk
  }};
}

test.skip('proof is verifiable by the server challenge private key and bound to challenge fields', async () => {
  const device = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const privateJwk = await crypto.subtle.exportKey('jwk', device.privateKey);
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', device.publicKey);
  const { pair, challenge } = await makeServerChallenge();
  const result = await createDeviceProofOfPossession({ privateKey, challenge });
  assert.equal(result.challengeId, challenge.challengeId);

  const devicePublic = await crypto.subtle.importKey('jwk', publicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: devicePublic }, pair.privateKey, 256);
  const salt = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(challenge.nonce));
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const verifyKey = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt,
    info: new TextEncoder().encode('freeupper-device-possession-v1|' +
      challenge.accountId + '|' + challenge.deviceId + '|' + challenge.challengeId)
  }, material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['verify']);
  const payload = new TextEncoder().encode([
    'freeupper-device-proof-v1', challenge.challengeId, challenge.accountId,
    challenge.deviceId, challenge.nonce, String(challenge.expiresAt)
  ].join('|'));
  const proof = Uint8Array.from(Buffer.from(result.proof, 'base64url'));
  assert.equal(await crypto.subtle.verify('HMAC', verifyKey, proof, payload), true);

  const altered = { ...challenge, accountId: 'another-account' };
  const alteredResult = await createDeviceProofOfPossession({ privateKey, challenge: altered });
  assert.notEqual(alteredResult.proof, result.proof);
});

test.skip('public-key fingerprint is stable and rejects private JWK material', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  assert.equal(await fingerprintDevicePublicKey(jwk), await fingerprintDevicePublicKey({ ...jwk, ext: false }));
  assert.notEqual(await fingerprintDevicePublicKey(jwk), '0'.repeat(64));
  await assert.rejects(fingerprintDevicePublicKey({ ...jwk, d: 'private' }), /public P-256 JWK/);
});

test.skip('expired challenges are rejected before producing a proof', async () => {
  const device = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const privateJwk = await crypto.subtle.exportKey('jwk', device.privateKey);
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const { challenge } = await makeServerChallenge();
  await assert.rejects(createDeviceProofOfPossession({ privateKey,
    challenge: { ...challenge, expiresAt: Date.now() - 1 } }), /expired/);
});
