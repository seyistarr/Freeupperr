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

test.skip('encrypted history backup restores keys and decrypts history without sender device', async () => {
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

test.skip('history backup skips rows whose sender signing key is unavailable (BK-4a when none readable)', async () => {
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
  }), error => error.code === 'BK-4a' && error.skippedCount === 1);
});


test.skip('history backup and restore verify revoked sender history through its authenticated historical signing key', async () => {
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

test.skip('mixed readable + unreadable rows: backup succeeds, unreadable skipped and counted', async () => {
  const sender = await device(A, id('sender_mixed_3004'));
  const recipient = await device(B, id('recipient_mixed_3004'));
  const stranger = await device(B, id('stranger_mixed_3004'));
  const signing = await generatePrivateTextSigningKeyPair();
  sender.signing_public_key_jwk = signing.publicKeyJwk;
  sender.signing_fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  async function rowFor(messageId, recipients) {
    const context = { conversationId: C, messageId, senderId: A };
    const payload = await encryptPrivateText('mixed history', context, recipients);
    payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
    payload.senderDeviceId = sender.device_id;
    return { id: messageId, conversation_id: C, sender_id: A, encryption_version: 1, encrypted_payload: payload };
  }
  const readable = await rowFor('77777777-7777-4777-8777-777777777777', [sender, recipient]);
  // Encrypted only for a previous install: this device has no envelope.
  const unreadable = await rowFor('88888888-8888-4888-8888-888888888888', [sender, stranger]);
  const { secret } = generateE2EERecoveryKit();
  const backup = await createPrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret,
    rows: [unreadable, readable],
    trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey
  });
  assert.equal(backup.backedUpCount, 1);
  assert.equal(backup.skippedCount, 1);
  assert.equal(JSON.stringify(backup).includes('skipped'), false);
});

test.skip('authority-only backup succeeds when no row is readable on this device', async () => {
  const sender = await device(A, id('sender_authonly_3005'));
  const recipient = await device(B, id('recipient_authonly_3005'));
  const stranger = await device(B, id('stranger_authonly_3005'));
  const signing = await generatePrivateTextSigningKeyPair();
  sender.signing_public_key_jwk = signing.publicKeyJwk;
  sender.signing_fingerprint = await fingerprintSigningPublicKey(signing.publicKeyJwk);
  const context = { conversationId: C, messageId: '99999999-9999-4999-8999-999999999999', senderId: A };
  const payload = await encryptPrivateText('locked for now', context, [sender, stranger]);
  payload.signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  payload.senderDeviceId = sender.device_id;
  const row = { id: context.messageId, conversation_id: C, sender_id: A, encryption_version: 1, encrypted_payload: payload };
  const { generateRecoverableIdentityKeyPair } = await import('../chat-private-recovery-crypto.js');
  const authority = await generateRecoverableIdentityKeyPair('device-signing');
  const { secret } = generateE2EERecoveryKit();
  const backup = await createPrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret, rows: [row],
    trustedDevicesByConversation: [{ conversationId: C, devices: [sender, recipient] }],
    localDeviceId: recipient.device_id, localPrivateKey: recipient.privateKey,
    recoveryAuthorityPrivateKey: authority.backupRecord
  });
  assert.equal(backup.backedUpCount, 0);
  assert.equal(backup.skippedCount, 1);
  const restored = await restorePrivateTextHistoryBackup({
    accountId: B, backupId, keyVersion: 1, recoverySecret: secret, encryptedBackup: backup,
    authenticatedSenderKeys: []
  });
  assert.equal(restored.length, 0);
  assert.equal(restored.recoveryAuthorityPrivateKey.purpose, 'device-signing');
});
