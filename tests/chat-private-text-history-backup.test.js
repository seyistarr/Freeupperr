import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText } from '../chat-private-text-crypto.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload } from '../chat-private-text-signatures.js';
import { fingerprintSigningPublicKey } from '../chat-private-device-signing.js';
import { generateE2EERecoveryKit } from '../chat-private-recovery-crypto.js';
import {
  createPrivateTextHistoryBackup, restorePrivateTextHistoryBackup,
  decryptWithRestoredPrivateTextHistoryKey
} from '../chat-private-text-history-backup.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const backupId = '44444444-4444-4444-8444-444444444444';
const messageId = '55555555-5555-4555-8555-555555555555';
const id = suffix => 'device_identifier_' + suffix;

async function device(accountId, deviceId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: deviceId, status: 'trusted',
    key_version: 1, public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey };
}

test('encrypted history backup restores keys and decrypts history without sender device', async () => {
  const sender = await device(A, id('sender_3001'));
  const recipient = await device(B, id('recipient_3001'));
  const context = { conversationId: C, messageId, senderId: A };
  const payload = await encryptPrivateText('private history survives device loss', context, [sender, recipient]);
  const signing = await generatePrivateTextSigningKeyPair();
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  sender.signing_public_key_jwk = signing.publicKeyJwk;
  sender.signing_fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  payload.senderDeviceId = sender.device_id;
  const row = { id: messageId, conversation_id: C, sender_id: A,
    encryption_version: 1, encrypted_payload: payload };
  const { secret } = generateE2EERecoveryKit();
  const backup = await createPrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret,
    rows: [row], trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey
  });
  assert.equal(JSON.stringify(backup).includes('private history survives device loss'), false);
  const fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  const restored = await restorePrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret, encryptedBackup: backup,
    authenticatedSenderKeys: [{ accountId: A, fingerprint, publicKeyJwk: signing.publicKeyJwk, status: 'trusted' }]
  });
  assert.equal(restored.length, 1);
  assert.equal(await decryptWithRestoredPrivateTextHistoryKey({
    row, restoredRecord: restored[0],
    authenticatedSenderKeys: [{ accountId: A, fingerprint, publicKeyJwk: signing.publicKeyJwk, status: 'trusted' }]
  }), 'private history survives device loss');
});

test('history backup fails closed when authenticated sender signing key is unavailable', async () => {
  const sender = await device(A, id('sender_3002'));
  const recipient = await device(B, id('recipient_3002'));
  const context = { conversationId: C, messageId, senderId: A };
  const payload = await encryptPrivateText('do not trust unverified key', context, [sender, recipient]);
  const signing = await generatePrivateTextSigningKeyPair();
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  const row = { id: messageId, conversation_id: C, sender_id: A,
    encryption_version: 1, encrypted_payload: { ...payload, senderDeviceId: sender.device_id } };
  const { secret } = generateE2EERecoveryKit();
  await assert.rejects(createPrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret,
    rows: [row], trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey
  }), /Authenticated historical sender signing key is unavailable/);
});


test('history backup and restore verify revoked sender history through its authenticated historical signing key', async () => {
  const sender = await device(A, id('sender_historical_3003'));
  const recipient = await device(B, id('recipient_historical_3003'));
  const context = { conversationId: C, messageId: '66666666-6666-4666-8666-666666666666', senderId: A };
  const payload = await encryptPrivateText('history signed before sender revocation', context, [sender, recipient]);
  const signing = await generatePrivateTextSigningKeyPair();
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  payload.senderDeviceId = sender.device_id;
  const fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  sender.status = 'revoked';
  const devices = [recipient];
  Object.defineProperty(devices, 'historicalSigningKeys', {
    value: [{ account_id: A, device_id: sender.device_id,
      public_key_jwk: signing.publicKeyJwk, fingerprint, status: 'historical' }]
  });
  const row = { id: context.messageId, conversation_id: C, sender_id: A,
    encryption_version: 1, encrypted_payload: payload };
  const { secret } = generateE2EERecoveryKit();
  const backup = await createPrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret,
    rows: [row], trustedDevicesByConversation: [{ conversationId: C, devices }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey
  });
  const authenticatedSenderKeys = [{
    accountId: A, fingerprint, publicKeyJwk: signing.publicKeyJwk, status: 'historical'
  }];
  const restored = await restorePrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret,
    encryptedBackup: backup, authenticatedSenderKeys
  });
  assert.equal(restored.length, 1);
  assert.equal(await decryptWithRestoredPrivateTextHistoryKey({
    row, restoredRecord: restored[0], authenticatedSenderKeys
  }), 'history signed before sender revocation');
});
