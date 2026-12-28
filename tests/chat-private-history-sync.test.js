import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText, decryptPrivateText } from '../chat-private-text-crypto.js';
import { createPrivateTextHistoryWrap } from '../chat-private-text-recovery.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload,
  verifyPrivateTextPayload } from '../chat-private-text-signatures.js';
import { buildHistorySyncWraps } from '../chat-private-text-client.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CONV = '33333333-3333-4333-8333-333333333333';
const participants = [A, B];
const id = suffix => 'device_identifier_' + suffix;
const contextFor = (messageId, senderId) =>
  ({ conversationId: CONV, messageId, senderId });

async function device(accountId, deviceId, keyVersion = 1) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest),
    b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: deviceId, status: 'trusted',
    key_version: keyVersion, public_key_jwk: publicKeyJwk, fingerprint,
    privateKey: pair.privateKey };
}
async function signedRow(plaintext, messageId, sender, devices) {
  const context = contextFor(messageId, sender.account_id);
  const payload = await encryptPrivateText(plaintext, context, devices);
  const signing = await generatePrivateTextSigningKeyPair();
  const signature = await signPrivateTextPayload(payload, context, signing.privateKey);
  return {
    row: { id: messageId, conversation_id: CONV, sender_id: sender.account_id,
      encryption_version: 1,
      encrypted_payload: { ...payload, senderDeviceId: sender.device_id, signature } },
    context, signing
  };
}
const envelopeFromWrap = wrap => ({
  accountId: wrap.accountId, deviceId: wrap.deviceId,
  keyVersion: wrap.keyVersion, fingerprint: wrap.fingerprint,
  ephemeralPublicKey: wrap.wrappedKey.ephemeralPublicKey,
  salt: wrap.wrappedKey.salt, nonce: wrap.wrappedKey.nonce,
  wrappedKey: wrap.wrappedKey.wrappedKey
});
const decryptAs = (row, extraEnvelopes, accountId, dev) => decryptPrivateText(
  { ...row.encrypted_payload,
    keyEnvelopes: [...row.encrypted_payload.keyEnvelopes, ...extraEnvelopes] },
  contextFor(row.id, row.sender_id),
  { accountId, deviceId: dev.device_id, keyVersion: 1, privateKey: dev.privateKey });

test.skip('reinstall: peer device syncs old 1:1 text to the fresh device, signature unchanged', async () => {
  const sender = await device(A, id('sync_sender_01'));
  const oldRecipient = await device(B, id('sync_recipient_old'));
  const fresh = await device(B, id('sync_recipient_new'));
  const { row, context, signing } = await signedRow(
    'history after reinstall', '55555555-5555-4555-8555-555555555551',
    sender, [sender, oldRecipient]);
  const payloadBefore = JSON.stringify(row.encrypted_payload);

  // The fresh device cannot read it yet: no envelope was made for it.
  await assert.rejects(decryptAs(row, [], B, fresh));

  // The sender (a decrypting participant device) syncs. The recipient's
  // own old device could do the same; neither re-signs the payload.
  const wraps = await buildHistorySyncWraps({
    rows: [row], targets: [sender, oldRecipient, fresh],
    sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    participantAccountIds: participants
  });
  assert.equal(wraps.length, 1);
  assert.equal(wraps[0].messageId, row.id);
  assert.equal(wraps[0].deviceId, fresh.device_id);
  assert.equal(JSON.stringify(row.encrypted_payload), payloadBefore);
  assert.equal(await verifyPrivateTextPayload(
    row.encrypted_payload, context, row.encrypted_payload.signature,
    signing.publicKeyJwk), true);
  assert.equal(await decryptAs(row, [envelopeFromWrap(wraps[0])], B, fresh),
    'history after reinstall');
  // Old devices still read it exactly as before.
  assert.equal(await decryptAs(row, [], B, oldRecipient), 'history after reinstall');
});

test.skip('recipient device syncs peer-sent and own-sent history both directions', async () => {
  const aOld = await device(A, id('sync_a_old_01'));
  const aFresh = await device(A, id('sync_a_new_01'));
  const bDevice = await device(B, id('sync_b_01'));
  const fromA = await signedRow('from A before reinstall',
    '55555555-5555-4555-8555-555555555552', aOld, [aOld, bDevice]);
  const fromB = await signedRow('from B before reinstall',
    '55555555-5555-4555-8555-555555555553', bDevice, [bDevice, aOld]);

  // B's device is the only decrypting device online; it syncs both rows
  // for A's fresh device, including the row B itself sent.
  const wraps = await buildHistorySyncWraps({
    rows: [fromA.row, fromB.row], targets: [aOld, aFresh, bDevice],
    sourceDevice: bDevice, sourcePrivateKey: bDevice.privateKey,
    participantAccountIds: participants
  });
  assert.equal(wraps.length, 2);
  const byMessage = new Map(wraps.map(w => [w.messageId, envelopeFromWrap(w)]));
  assert.equal(await decryptAs(fromA.row, [byMessage.get(fromA.row.id)], A, aFresh),
    'from A before reinstall');
  assert.equal(await decryptAs(fromB.row, [byMessage.get(fromB.row.id)], A, aFresh),
    'from B before reinstall');
});

test.skip('media content (fu:2) syncs by envelope rewrap alone', async () => {
  const sender = await device(A, id('sync_media_sender'));
  const recipient = await device(B, id('sync_media_old'));
  const fresh = await device(B, id('sync_media_new'));
  const content = JSON.stringify({ fu: 2, kind: 'image', caption: 'look',
    replyTo: null, items: [{ assetId: '66666666-6666-4666-8666-666666666666',
      url: 'https://example.invalid/blob.bin', key: 'k'.repeat(43),
      noncePrefix: 'n'.repeat(11), chunkSize: 262144, size: 1234,
      mime: 'image/jpeg', name: 'photo.jpg', type: 'image' }] });
  const { row } = await signedRow(content,
    '55555555-5555-4555-8555-555555555554', sender, [sender, recipient]);
  const wraps = await buildHistorySyncWraps({
    rows: [row], targets: [sender, recipient, fresh],
    sourceDevice: recipient, sourcePrivateKey: recipient.privateKey,
    participantAccountIds: participants
  });
  assert.equal(wraps.length, 1);
  assert.equal(await decryptAs(row, [envelopeFromWrap(wraps[0])], B, fresh), content);
});

test.skip('sync skips covered devices, undecryptable rows and respects the wrap bound', async () => {
  const sender = await device(A, id('sync_bound_sender'));
  const recipient = await device(B, id('sync_bound_old'));
  const fresh1 = await device(B, id('sync_bound_new1'));
  const fresh2 = await device(A, id('sync_bound_new2'));
  const rows = [];
  for (let i = 0; i < 3; i++) {
    const { row } = await signedRow('bounded ' + i,
      '55555555-5555-4555-8555-55555555556' + i, sender, [sender, recipient]);
    rows.push(row);
  }
  const existing = new Map([[rows[0].id, [{
    accountId: B, deviceId: fresh1.device_id, keyVersion: 1,
    fingerprint: fresh1.fingerprint, ephemeralPublicKey: {}, salt: 'x',
    nonce: 'y', wrappedKey: 'z'
  }]]]);
  const wraps = await buildHistorySyncWraps({
    rows, existingWrapsByMessage: existing,
    targets: [sender, recipient, fresh1, fresh2],
    sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    participantAccountIds: participants, maxWraps: 4
  });
  // Row 0 needs only fresh2; rows 1-2 need both fresh devices: 5 missing,
  // capped at 4, and never a duplicate for an already-covered device.
  assert.equal(wraps.length, 4);
  assert.equal(new Set(wraps.map(w => w.messageId + ':' + w.deviceId)).size, 4);
  assert.ok(!wraps.some(w => w.messageId === rows[0].id && w.deviceId === fresh1.device_id));

  // A source device with no envelope for the row cannot sync it.
  const stranger = await device(A, id('sync_bound_stranger'));
  assert.deepEqual(await buildHistorySyncWraps({
    rows, targets: [fresh1], sourceDevice: stranger,
    sourcePrivateKey: stranger.privateKey, participantAccountIds: participants
  }), []);
});

test.skip('history wrap rejects non-participant targets and duplicate payload envelopes', async () => {
  const sender = await device(A, id('sync_guard_sender'));
  const recipient = await device(B, id('sync_guard_recipient'));
  const outsider = await device(
    '77777777-7777-4777-8777-777777777777', id('sync_guard_outsider'));
  const { row, context } = await signedRow('guarded',
    '55555555-5555-4555-8555-555555555570', sender, [sender, recipient]);
  const args = { payload: row.encrypted_payload, context,
    sourceDevice: recipient, sourcePrivateKey: recipient.privateKey,
    participantAccountIds: participants };
  await assert.rejects(createPrivateTextHistoryWrap(
    { ...args, targetDevice: outsider }));
  await assert.rejects(createPrivateTextHistoryWrap(
    { ...args, targetDevice: recipient }));
});
