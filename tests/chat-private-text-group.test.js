import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { encryptPrivateText, decryptPrivateText } from '../chat-private-text-crypto.js';
import { reissuePrivateTextDeviceEnvelope } from '../chat-private-text-recovery.js';
import { missingGroupEnvelopeDevices } from '../chat-private-text-client.js';
import { generatePrivateTextSigningKeyPair, signPrivateTextPayload,
  verifyPrivateTextPayload } from '../chat-private-text-signatures.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const OUTSIDER = '44444444-4444-4444-8444-444444444444';
const context = { conversationId: '55555555-5555-4555-8555-555555555555',
  messageId: '66666666-6666-4666-8666-666666666666', senderId: A };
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
const decryptAs = (payload, item) => decryptPrivateText(payload, context, {
  accountId: item.account_id, deviceId: item.device_id,
  keyVersion: item.key_version, privateKey: item.privateKey
});

test('group text wraps for every member account device; a non-member device cannot decrypt', async () => {
  const sender = await device(A, deviceId('group_sender_01'));
  const memberB = await device(B, deviceId('group_member_b1'));
  const memberBSecond = await device(B, deviceId('group_member_b2'));
  const memberC = await device(C, deviceId('group_member_c1'));
  const outsider = await device(OUTSIDER, deviceId('group_outsider1'));
  const members = [sender, memberB, memberBSecond, memberC];
  const payload = await encryptPrivateText('hello group', context, members);
  assert.equal(payload.keyEnvelopes.length, 4);
  assert.deepEqual([...new Set(payload.keyEnvelopes.map(item => item.accountId))].sort(), [A, B, C]);
  for (const item of members) assert.equal(await decryptAs(payload, item), 'hello group');
  await assert.rejects(() => decryptAs(payload, outsider));
  // An outsider key presented under a member identity also fails closed.
  await assert.rejects(() => decryptPrivateText(payload, context, {
    accountId: B, deviceId: memberB.device_id, keyVersion: 1, privateKey: outsider.privateKey
  }));
});

test('device cap is 500, not 100', async () => {
  const sender = await device(A, deviceId('group_sender_02'));
  // 101 entries pass the cap check and fail later on duplicates instead.
  await assert.rejects(
    () => encryptPrivateText('large group', context, Array.from({ length: 101 }, () => sender)),
    /Duplicate trusted device/);
  await assert.rejects(
    () => encryptPrivateText('too large', context, Array.from({ length: 501 }, () => sender)),
    /At least one trusted device/);
});

test('group rewrap targets respect the join cutoff and fail closed', () => {
  const joined = '2026-12-20T00:00:00.000Z';
  const participants = [
    { account_id: A, joined_at: '2026-12-01T00:00:00.000Z' },
    { account_id: B, joined_at: joined },
    { account_id: C } // joined_at missing: never targeted
  ];
  const devices = [
    { account_id: A, device_id: deviceId('cutoff_sender1'), status: 'trusted' },
    { account_id: A, device_id: deviceId('cutoff_sender2'), status: 'trusted' },
    { account_id: B, device_id: deviceId('cutoff_memberb'), status: 'trusted' },
    { account_id: C, device_id: deviceId('cutoff_memberc'), status: 'trusted' },
    { account_id: OUTSIDER, device_id: deviceId('cutoff_outside'), status: 'trusted' },
    { account_id: B, device_id: deviceId('cutoff_pending'), status: 'pending' }
  ];
  const payload = { keyEnvelopes: [{ accountId: A, deviceId: deviceId('cutoff_sender1') }] };
  const targetsAt = createdAt => missingGroupEnvelopeDevices({
    devices, participants, payload, createdAt
  }).map(item => item.device_id);

  // Before B joined: only the sender's own second device may be added.
  assert.deepEqual(targetsAt('2026-12-19T23:59:59.000Z'), [deviceId('cutoff_sender2')]);
  // At/after B joined: B's trusted device joins the target set. C (no
  // joined_at), the outsider and the pending device never appear.
  assert.deepEqual(targetsAt(joined), [deviceId('cutoff_sender2'), deviceId('cutoff_memberb')]);
  assert.deepEqual(targetsAt('2026-12-21T00:00:00.000Z'),
    [deviceId('cutoff_sender2'), deviceId('cutoff_memberb')]);
  // Unparseable message time or missing directory metadata: no targets.
  assert.deepEqual(targetsAt('not-a-date'), []);
  assert.deepEqual(missingGroupEnvelopeDevices({
    devices, participants: undefined, payload, createdAt: joined
  }), []);
});

test('sender re-issues a group envelope for a later member device, never for a non-member', async () => {
  const sender = await device(A, deviceId('group_sender_03'));
  const memberB = await device(B, deviceId('group_member_b3'));
  const lateMember = await device(C, deviceId('group_member_c3'));
  const outsider = await device(OUTSIDER, deviceId('group_outsider3'));
  // Sent before C had a device: wraps for A and B only.
  const payload = await encryptPrivateText('sent before C opened the app', context, [sender, memberB]);
  const signing = await generatePrivateTextSigningKeyPair();
  const recovered = await reissuePrivateTextDeviceEnvelope({
    payload, context, sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    targetDevice: lateMember, senderSigningPrivateKey: signing.privateKey,
    participantAccountIds: [A, B, C]
  });
  assert.equal(recovered.payload.keyEnvelopes.length, 3);
  assert.equal(await verifyPrivateTextPayload(recovered.payload, context, recovered.signature,
    signing.publicKeyJwk), true);
  assert.equal(await decryptAs(recovered.payload, lateMember), 'sent before C opened the app');
  await assert.rejects(reissuePrivateTextDeviceEnvelope({
    payload, context, sourceDevice: sender, sourcePrivateKey: sender.privateKey,
    targetDevice: outsider, senderSigningPrivateKey: signing.privateKey,
    participantAccountIds: [A, B, C]
  }));
});

test('chat predicate covers 1:1 and group shapes, never notes or self-chats', async () => {
  const source = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
  const match = source.match(/function isPrivateTextConversation\(conversationId\) \{[\s\S]*?\n    \}/);
  assert.ok(match, 'isPrivateTextConversation must stay extractable for harnesses');
  const conversations = [
    { id: 'dm', is_group: false, is_note: false, user1_id: A, user2_id: B },
    { id: 'group', is_group: true, is_note: false },
    { id: 'note', is_group: false, is_note: true, user1_id: A, user2_id: A },
    { id: 'group-note', is_group: true, is_note: true },
    { id: 'self', is_group: false, is_note: false, user1_id: A, user2_id: A },
    { id: 'incomplete', is_group: false, is_note: false, user1_id: A, user2_id: null }
  ];
  const predicate = new Function('conversations',
    match[0] + '\nreturn isPrivateTextConversation;')(conversations);
  assert.equal(predicate('dm'), true);
  assert.equal(predicate('group'), true);
  assert.equal(predicate('note'), false);
  assert.equal(predicate('group-note'), false);
  assert.equal(predicate('self'), false);
  assert.equal(predicate('incomplete'), false);
  assert.equal(predicate('missing'), false);
});
