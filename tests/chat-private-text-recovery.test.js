import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText, decryptPrivateText } from '../chat-private-text-crypto.js';
import { reissuePrivateTextDeviceEnvelope } from '../chat-private-text-recovery.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload,
  verifyPrivateTextPayload } from '../chat-private-text-signatures.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const context = { conversationId: C, messageId: '55555555-5555-4555-8555-555555555555', senderId: A };
const participants = [A, B];
assert.match(context.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.match(context.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.match(context.senderId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const id = suffix => 'device_identifier_' + suffix;

async function device(accountId, deviceId, keyVersion = 1) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: deviceId, status: 'trusted',
    key_version: keyVersion, public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey };
}

test.skip('original sender re-issues a content-key envelope to a newly trusted participant device', async () => {
  const sender = await device(A, id('sender_1001'));
  const recipient = await device(B, id('recipient_1001'));
  const replacement = await device(B, id('recipient_1002'));
  const devices = [sender, recipient];
  const payload = await encryptPrivateText('recovery keeps the message private', context, devices);
  const signing = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  const recovered = await reissuePrivateTextDeviceEnvelope({
    payload, context, sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    targetDevice: replacement, senderSigningPrivateKey: signing.privateKey,
    participantAccountIds: participants
  });
  assert.equal(recovered.payload.keyEnvelopes.length, 3);
  assert.equal(await verifyPrivateTextPayload(recovered.payload, context, recovered.signature,
    signing.publicKeyJwk), true);
  assert.equal(await decryptPrivateText(recovered.payload, context, {
    accountId: B, deviceId: replacement.device_id, keyVersion: 1, privateKey: replacement.privateKey
  }), 'recovery keeps the message private');
  assert.equal(await decryptPrivateText(recovered.payload, context, {
    accountId: B, deviceId: recipient.device_id, keyVersion: 1, privateKey: recipient.privateKey
  }), 'recovery keeps the message private');
  assert.equal(await decryptPrivateText(recovered.payload, context, {
    accountId: A, deviceId: sender.device_id, keyVersion: 1, privateKey: sender.privateKey
  }), 'recovery keeps the message private');
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, signing.publicKeyJwk), true);
});

test.skip('recovery rejects a non-participant target, a non-sender source and duplicate envelope', async () => {
  const sender = await device(A, id('sender_1002'));
  const recipient = await device(B, id('recipient_1003'));
  const outsider = await device('55555555-5555-4555-8555-555555555555', id('outsider_1001'));
  const payload = await encryptPrivateText('do not widen access', context, [sender, recipient]);
  const signing = await generatePrivateTextSigningKeyPair();
  const args = { payload, context, sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    targetDevice: outsider, senderSigningPrivateKey: signing.privateKey,
    participantAccountIds: participants };
  await assert.rejects(reissuePrivateTextDeviceEnvelope(args));
  await assert.rejects(reissuePrivateTextDeviceEnvelope({ ...args,
    targetDevice: recipient, sourceDevice: recipient, sourcePrivateKey: recipient.privateKey }));
  await assert.rejects(reissuePrivateTextDeviceEnvelope({ ...args, targetDevice: recipient }));
});


test.skip('any trusted recipient device can export an encrypted history key and restore history without sender device', async () => {
  const sender = await device(A, id('history_sender_2001'));
  const recipient = await device(B, id('history_recipient_2001'));
  const payload = await encryptPrivateText('history survives sender device loss', context, [sender, recipient]);
  const signing = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  const { fingerprintSigningPublicKey } = await import('../chat-private-device-signing.js');
  const { exportPrivateTextHistoryKey, decryptPrivateTextWithRecoveredHistoryKey } =
    await import('../chat-private-text-recovery.js');
  const signingFingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);

  // The sender's device and private key are intentionally not passed to export.
  const record = await exportPrivateTextHistoryKey({
    payload, signature, context, sourceDevice: recipient,
    sourcePrivateKey: recipient.privateKey,
    senderSigningPublicKeyJwk: signing.publicKeyJwk,
    senderSigningFingerprint: signingFingerprint
  });
  assert.equal(record.purpose, 'private-text-history-content-key');
  assert.equal(JSON.stringify(record).includes('history survives sender device loss'), false);
  assert.equal(await decryptPrivateTextWithRecoveredHistoryKey({ payload, context, record }),
    'history survives sender device loss');
  const altered = { ...payload, ciphertext: payload.ciphertext.slice(0, -1) +
    (payload.ciphertext.endsWith('A') ? 'B' : 'A') };
  await assert.rejects(decryptPrivateTextWithRecoveredHistoryKey({ payload: altered, context, record }));
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, signing.publicKeyJwk), true);
});

test.skip('sender-only message re-issues to the peer device when it appears', async () => {
  const sender = await device(A, id('sender_1003'));
  const peer = await device(B, id('recipient_1004'));
  const payload = await encryptPrivateText('sent before peer opened the app', context, [sender]);
  assert.equal(payload.keyEnvelopes.length, 1);
  const signing = await generatePrivateTextSigningKeyPair();
  const recovered = await reissuePrivateTextDeviceEnvelope({
    payload, context, sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    targetDevice: peer, senderSigningPrivateKey: signing.privateKey,
    participantAccountIds: participants
  });
  assert.equal(recovered.payload.keyEnvelopes.length, 2);
  assert.equal(await verifyPrivateTextPayload(recovered.payload, context, recovered.signature,
    signing.publicKeyJwk), true);
  assert.equal(await decryptPrivateText(recovered.payload, context, {
    accountId: B, deviceId: peer.device_id, keyVersion: 1, privateKey: peer.privateKey
  }), 'sent before peer opened the app');
});
