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

test.skip('ECDSA signature authenticates the complete encrypted payload and message context', async () => {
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

test.skip('single-envelope (sender-only) payload signs and verifies', async () => {
  const devices = [await device(A, 'device_sender_only_1')];
  const payload = await encryptPrivateText('sender only', context, devices);
  assert.equal(payload.keyEnvelopes.length, 1);
  const identity = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, identity.privateKey);
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, identity.publicKeyJwk), true);
});

// Postgres jsonb does not preserve object key order (keys come back sorted by
// length, then bytewise). A signature must verify against the stored row.
function jsonbRoundTrip(value) {
  if (Array.isArray(value)) return value.map(jsonbRoundTrip);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort((a, b) => a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1))
      .map(([key, item]) => [key, jsonbRoundTrip(item)]));
  }
  return value;
}

test.skip('signature verifies after a jsonb storage round-trip reorders JWK keys', async () => {
  const devices = [await device(A, 'device_sender_0001'), await device(B, 'device_receiver_001')];
  const payload = await encryptPrivateText('stored then read back', context, devices);
  const identity = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, identity.privateKey);
  const stored = jsonbRoundTrip(JSON.parse(JSON.stringify(payload)));
  assert.notDeepEqual(Object.keys(stored.keyEnvelopes[0].ephemeralPublicKey),
    Object.keys(payload.keyEnvelopes[0].ephemeralPublicKey));
  assert.equal(await verifyPrivateTextPayload(stored, context, signature, identity.publicKeyJwk), true);
  const tampered = jsonbRoundTrip(JSON.parse(JSON.stringify(payload)));
  tampered.keyEnvelopes[0].ephemeralPublicKey.x =
    (tampered.keyEnvelopes[0].ephemeralPublicKey.x[0] === 'A' ? 'B' : 'A') +
    tampered.keyEnvelopes[0].ephemeralPublicKey.x.slice(1);
  assert.equal(await verifyPrivateTextPayload(tampered, context, signature, identity.publicKeyJwk), false);
});

test.skip('legacy signatures over the raw exported JWK still verify after storage', async () => {
  const devices = [await device(A, 'device_sender_0001')];
  const payload = await encryptPrivateText('signed before canonicalization', context, devices);
  const identity = await generatePrivateTextSigningKeyPair();
  // Reproduce the pre-fix signing bytes: raw ephemeral JWK as exported.
  const envelopes = payload.keyEnvelopes.map(item => ({
    accountId: item.accountId, deviceId: item.deviceId, keyVersion: item.keyVersion,
    fingerprint: item.fingerprint, ephemeralPublicKey: item.ephemeralPublicKey,
    salt: item.salt, nonce: item.nonce, wrappedKey: item.wrappedKey
  }));
  const bytes = new TextEncoder().encode(JSON.stringify({
    domain: 'freeupper-private-text-signature-v1',
    conversationId: context.conversationId, messageId: context.messageId,
    senderId: context.senderId, version: payload.version, algorithm: payload.algorithm,
    nonce: payload.nonce, ciphertext: payload.ciphertext, keyEnvelopes: envelopes
  }));
  const raw = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.privateKey, bytes);
  const signature = { algorithm: 'ES256', signature: Buffer.from(raw).toString('base64url') };
  const stored = jsonbRoundTrip(JSON.parse(JSON.stringify(payload)));
  assert.equal(await verifyPrivateTextPayload(stored, context, signature, identity.publicKeyJwk), true);
});

test.skip('legacy signatures verify whatever member order the sender browser exported', async () => {
  const devices = [await device(A, 'device_sender_0001'), await device(B, 'device_receiver_001')];
  const payload = await encryptPrivateText('signed from an unknown browser order', context, devices);
  const identity = await generatePrivateTextSigningKeyPair();
  // An order none of the known legacy orderings cover (Safari's export order
  // is unknown): verification must still find it via permutation search.
  const order = ['y', 'ext', 'x', 'kty', 'key_ops', 'crv'];
  const reorder = jwk => Object.fromEntries(order.filter(k => k in jwk).map(k => [k, jwk[k]]));
  const envelopes = payload.keyEnvelopes.map(item => ({
    accountId: item.accountId, deviceId: item.deviceId, keyVersion: item.keyVersion,
    fingerprint: item.fingerprint, ephemeralPublicKey: reorder(item.ephemeralPublicKey),
    salt: item.salt, nonce: item.nonce, wrappedKey: item.wrappedKey
  })).sort((a, b) => (a.accountId + ':' + a.deviceId).localeCompare(b.accountId + ':' + b.deviceId));
  const bytes = new TextEncoder().encode(JSON.stringify({
    domain: 'freeupper-private-text-signature-v1',
    conversationId: context.conversationId, messageId: context.messageId,
    senderId: context.senderId, version: payload.version, algorithm: payload.algorithm,
    nonce: payload.nonce, ciphertext: payload.ciphertext, keyEnvelopes: envelopes
  }));
  const raw = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.privateKey, bytes);
  const signature = { algorithm: 'ES256', signature: Buffer.from(raw).toString('base64url') };
  const stored = jsonbRoundTrip(JSON.parse(JSON.stringify(payload)));
  assert.equal(await verifyPrivateTextPayload(stored, context, signature, identity.publicKeyJwk), true);
  const tampered = jsonbRoundTrip(JSON.parse(JSON.stringify(payload)));
  const key = tampered.keyEnvelopes[0].ephemeralPublicKey;
  key.x = (key.x[0] === 'A' ? 'B' : 'A') + key.x.slice(1);
  assert.equal(await verifyPrivateTextPayload(tampered, context, signature, identity.publicKeyJwk), false);
});

test.skip('signature verification rejects malformed keys and payloads', async () => {
  const identity = await generatePrivateTextSigningKeyPair();
  await assert.rejects(() => signPrivateTextPayload({}, context, identity.privateKey));
  assert.equal(await verifyPrivateTextPayload({}, context,
    { algorithm: 'ES256', signature: 'invalid' }, identity.publicKeyJwk), false);
  await assert.rejects(() => verifyPrivateTextPayload({
    version: 1, algorithm: 'A256GCM', nonce: 'n', ciphertext: 'c', keyEnvelopes: []
  }, context, { algorithm: 'ES256', signature: 'A'.repeat(86) }, identity.publicKeyJwk));
});
