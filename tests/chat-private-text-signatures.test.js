import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText } from '../chat-private-text-crypto.js';
import {
  generatePrivateTextSigningKeyPair, signPrivateTextPayload, verifyPrivateTextPayload
} from '../chat-private-text-signatures.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const context = {
  conversationId: '33333333-3333-4333-8333-333333333333',
  messageId: '44444444-4444-4444-8444-444444444444',
  senderId: A
};

async function device(accountId, deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: deviceId, status: 'trusted', key_version: 1,
    public_key_jwk: publicKeyJwk, fingerprint };
}

test('ECDSA signature authenticates the complete encrypted payload and message context', async () => {
  const devices = [await device(A, 'device_sender_0001'), await device(B, 'device_receiver_001')];
  const payload = await encryptPrivateText('signed private text', context, devices);
  const identity = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, identity.privateKey);
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, identity.publicKeyJwk), true);
  assert.equal(await verifyPrivateTextPayload(payload, { ...context, senderId: B },
    signature, identity.publicKeyJwk), false);
  const changed = { ...payload, ciphertext: (payload.ciphertext[0] === 'A' ? 'B' : 'A') + payload.ciphertext.slice(1) };
  assert.equal(await verifyPrivateTextPayload(changed, context, signature, identity.publicKeyJwk), false);
  const changedEnvelope = { ...payload, keyEnvelopes: payload.keyEnvelopes.map((e, i) =>
    i ? e : { ...e, wrappedKey: (e.wrappedKey[0] === 'A' ? 'B' : 'A') + e.wrappedKey.slice(1) }) };
  assert.equal(await verifyPrivateTextPayload(changedEnvelope, context, signature, identity.publicKeyJwk), false);
});

test('single-envelope (sender-only) payload signs and verifies', async () => {
  const devices = [await device(A, 'device_sender_only_1')];
  const payload = await encryptPrivateText('sender only', context, devices);
  assert.equal(payload.keyEnvelopes.length, 1);
  const identity = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, identity.privateKey);
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, identity.publicKeyJwk), true);
});

test('signature verification rejects malformed keys and payloads', async () => {
  const identity = await generatePrivateTextSigningKeyPair();
  await assert.rejects(() => signPrivateTextPayload({}, context, identity.privateKey));
  assert.equal(await verifyPrivateTextPayload({}, context,
    { algorithm: 'ES256', signature: 'invalid' }, identity.publicKeyJwk), false);
  await assert.rejects(() => verifyPrivateTextPayload({
    version: 1, algorithm: 'A256GCM', nonce: 'n', ciphertext: 'c', keyEnvelopes: []
  }, context, { algorithm: 'ES256', signature: 'A'.repeat(86) }, identity.publicKeyJwk));
});
