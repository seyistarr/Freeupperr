import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText, decryptPrivateText } from '../chat-private-text-crypto.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload,
  verifyPrivateTextPayload } from '../chat-private-text-signatures.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const MESSAGE = '44444444-4444-4444-8444-444444444444';
const context = { conversationId: CONVERSATION, messageId: MESSAGE, senderId: A };
const deviceId = suffix => 'device_identifier_' + suffix;

async function device(accountId, id) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: id, status: 'trusted', key_version: 1,
    public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey };
}

test.skip('private text decrypts only on each included trusted device', async () => {
  const sender = await device(A, deviceId('sender_0001'));
  const senderSecond = await device(A, deviceId('sender_0002'));
  const recipient = await device(B, deviceId('recipient_001'));
  const recipientSecond = await device(B, deviceId('recipient_002'));
  const devices = [sender, senderSecond, recipient, recipientSecond];
  const payload = await encryptPrivateText('Hello, private FreeUpper!', context, devices);
  assert.equal(payload.version, 1);
  assert.equal(payload.algorithm, 'A256GCM');
  assert.equal(payload.keyEnvelopes.length, 4);
  for (const item of devices) {
    assert.equal(await decryptPrivateText(payload, context, {
      accountId: item.account_id, deviceId: item.device_id,
      keyVersion: item.key_version, privateKey: item.privateKey
    }), 'Hello, private FreeUpper!');
  }
});

test.skip('ciphertext is bound to conversation, message and sender identities', async () => {
  const sender = await device(A, deviceId('sender_0003'));
  const recipient = await device(B, deviceId('recipient_003'));
  const payload = await encryptPrivateText('context-bound', context, [sender, recipient]);
  await assert.rejects(() => decryptPrivateText(payload, { ...context, messageId: '55555555-5555-4555-8555-555555555555' }, {
    accountId: B, deviceId: recipient.device_id, keyVersion: 1, privateKey: recipient.privateKey
  }));
  await assert.rejects(() => decryptPrivateText(payload, { ...context, senderId: B }, {
    accountId: B, deviceId: recipient.device_id, keyVersion: 1, privateKey: recipient.privateKey
  }));
});

test.skip('tampering, wrong device keys and mismatched key versions fail closed', async () => {
  const sender = await device(A, deviceId('sender_0004'));
  const recipient = await device(B, deviceId('recipient_004'));
  const impostor = await device(B, deviceId('impostor_004'));
  const payload = await encryptPrivateText('authenticated payload', context, [sender, recipient]);
  const tampered = { ...payload, ciphertext: payload.ciphertext.slice(0, -2) + 'AA' };
  await assert.rejects(() => decryptPrivateText(tampered, context, {
    accountId: B, deviceId: recipient.device_id, keyVersion: 1, privateKey: recipient.privateKey
  }));
  await assert.rejects(() => decryptPrivateText(payload, context, {
    accountId: B, deviceId: recipient.device_id, keyVersion: 2, privateKey: recipient.privateKey
  }));
  await assert.rejects(() => decryptPrivateText(payload, context, {
    accountId: B, deviceId: impostor.device_id, keyVersion: 1, privateKey: impostor.privateKey
  }));
});

test.skip('sender-only encryption is allowed; untrusted, duplicate, empty and oversized device sets are rejected', async () => {
  const sender = await device(A, deviceId('sender_0005'));
  const recipient = await device(B, deviceId('recipient_005'));
  // Peer has no device yet: wrap for the sender only, never plaintext.
  const senderOnly = await encryptPrivateText('waiting for peer', context, [sender]);
  assert.equal(senderOnly.keyEnvelopes.length, 1);
  assert.equal(await decryptPrivateText(senderOnly, context, {
    accountId: A, deviceId: sender.device_id, keyVersion: 1, privateKey: sender.privateKey
  }), 'waiting for peer');
  await assert.rejects(() => encryptPrivateText('no downgrade', context, []));
  await assert.rejects(() => encryptPrivateText('no downgrade', context, [sender, { ...recipient, status: 'pending' }]));
  await assert.rejects(() => encryptPrivateText('duplicate', context, [sender, recipient, recipient]));
  await assert.rejects(() => encryptPrivateText('x'.repeat(65 * 1024), context, [sender, recipient]));
});

test.skip('ECDSA signatures authenticate ciphertext, envelopes and message context', async () => {
  const sender = await device(A, deviceId('signature_sender_01'));
  const recipient = await device(B, deviceId('signature_recipient_01'));
  const signing = await generatePrivateTextSigningKeyPair();
  const payload = await encryptPrivateText('signed private text', context, [sender, recipient]);
  const signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  assert.equal(await verifyPrivateTextPayload(payload, context, signature, signing.publicKeyJwk), true);
  const tampered = { ...payload, ciphertext: (payload.ciphertext[0] === 'A' ? 'B' : 'A') + payload.ciphertext.slice(1) };
  assert.equal(await verifyPrivateTextPayload(tampered, context, signature, signing.publicKeyJwk), false);
  assert.equal(await verifyPrivateTextPayload(payload,
    { ...context, messageId: '66666666-6666-4666-8666-666666666666' },
    signature, signing.publicKeyJwk), false);
});
