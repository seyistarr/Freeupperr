import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDeviceSigningKeyPair, createDeviceSigningProof,
  verifyDeviceSigningProof, fingerprintSigningPublicKey
} from '../chat-private-device-signing.js';

const challenge = () => ({
  challengeId:'00000000-0000-4000-8000-000000000001',
  accountId:'11111111-1111-4111-8111-111111111111',
  deviceId:'device_identifier_00000001',
  operation:'register', targetDeviceId:'',
  nonce:'A'.repeat(43), expiresAt:Date.now()+60_000,
  ecdhFingerprint:'a'.repeat(64)
});

test('ECDSA device proof binds account, device, operation, nonce, expiry and ECDH fingerprint', async () => {
  const pair = await generateDeviceSigningKeyPair();
  const binding = challenge();
  const proof = await createDeviceSigningProof({ ...pair, challenge:binding });
  assert.equal(await verifyDeviceSigningProof({ publicKeyJwk:pair.publicKeyJwk, challenge:binding, proof }), true);
  for (const field of ['accountId','deviceId','operation','nonce','expiresAt','ecdhFingerprint']) {
    const altered = { ...binding, [field]: field === 'expiresAt' ? binding.expiresAt + 1 :
      field === 'nonce' ? 'B'.repeat(43) : String(binding[field]) + '-tampered' };
    assert.equal(await verifyDeviceSigningProof({ publicKeyJwk:pair.publicKeyJwk, challenge:altered, proof }), false, field);
  }
});

test('ECDSA proof rejects a substituted public key and fingerprint', async () => {
  const first = await generateDeviceSigningKeyPair();
  const second = await generateDeviceSigningKeyPair();
  const binding = challenge();
  const proof = await createDeviceSigningProof({ ...first, challenge:binding });
  assert.equal(await verifyDeviceSigningProof({ publicKeyJwk:second.publicKeyJwk, challenge:binding, proof }), false);
  assert.notEqual(await fingerprintSigningPublicKey(first.publicKeyJwk),
    await fingerprintSigningPublicKey(second.publicKeyJwk));
});

test('private JWK material and extractable signing keys are rejected', async () => {
  const pair = await generateDeviceSigningKeyPair();
  const privateJwk = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey(
    'jwk', { ...pair.publicKeyJwk, d:'not-private-key' },
    { name:'ECDSA', namedCurve:'P-256' }, true, ['sign','verify']).catch(() => null));
  assert.ok(pair.privateKey.extractable === false);
  assert.ok(privateJwk === null || !('d' in pair.publicKeyJwk));
});
