import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDeviceSigningKeyPair, createDeviceSigningProof,
  verifyDeviceSigningProof, fingerprintSigningPublicKey, assertSigningPublicJwk
} from '../chat-private-device-signing.js';

const challenge = () => ({
  challengeId:'00000000-0000-4000-8000-000000000001',
  accountId:'11111111-1111-4111-8111-111111111111',
  deviceId:'device_identifier_00000001',
  operation:'register', targetDeviceId:'',
  nonce:'A'.repeat(43), expiresAt:Date.now()+60_000,
  ecdhFingerprint:'a'.repeat(64)
});

test.skip('ECDSA device proof binds account, device, operation, nonce, expiry and ECDH fingerprint', async () => {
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

test.skip('ECDSA proof rejects a substituted public key and fingerprint', async () => {
  const first = await generateDeviceSigningKeyPair();
  const second = await generateDeviceSigningKeyPair();
  const binding = challenge();
  const proof = await createDeviceSigningProof({ ...first, challenge:binding });
  assert.equal(await verifyDeviceSigningProof({ publicKeyJwk:second.publicKeyJwk, challenge:binding, proof }), false);
  assert.notEqual(await fingerprintSigningPublicKey(first.publicKeyJwk),
    await fingerprintSigningPublicKey(second.publicKeyJwk));
});

test.skip('private JWK material and extractable signing keys are rejected', async () => {
  const pair = await generateDeviceSigningKeyPair();
  assert.equal(pair.privateKey.extractable, false);
  assert.throws(() => assertSigningPublicJwk({ ...pair.publicKeyJwk, d:'private-material' }),
    /public P-256 ECDSA JWK/);
  assert.doesNotThrow(() => assertSigningPublicJwk(pair.publicKeyJwk));
});

test.skip('recovery-authority proof binds backup ID, key version and authority fingerprint', async () => {
  const pair = await generateDeviceSigningKeyPair();
  const authority = { backupId:'22222222-2222-4222-8222-222222222222',
    keyVersion:3, fingerprint:'b'.repeat(64) };
  const binding = { ...challenge(), operation:'recovery-authority-register',
    recoveryAuthority:authority };
  const proof = await createDeviceSigningProof({ ...pair, challenge:binding });
  assert.equal(await verifyDeviceSigningProof(
    { publicKeyJwk:pair.publicKeyJwk, challenge:binding, proof }), true);
  for (const altered of [
    { ...authority, backupId:'33333333-3333-4333-8333-333333333333' },
    { ...authority, keyVersion:4 },
    { ...authority, fingerprint:'c'.repeat(64) }
  ]) {
    assert.equal(await verifyDeviceSigningProof({ publicKeyJwk:pair.publicKeyJwk,
      challenge:{ ...binding, recoveryAuthority:altered }, proof }), false);
  }
  // The payload context is mandatory for this operation.
  await assert.rejects(createDeviceSigningProof({ ...pair,
    challenge:{ ...challenge(), operation:'recovery-authority-register' } }));
});
