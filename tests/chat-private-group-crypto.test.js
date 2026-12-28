import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generateGroupEpochKey, encryptGroupText, decryptGroupText,
  wrapGroupEpochKey, unwrapGroupEpochKey } from '../chat-private-group-crypto.js';
import { generatePrivateTextSigningKeyPair, signGroupTextPayload,
  verifyGroupTextPayload } from '../chat-private-text-signatures.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const OUTSIDER = '44444444-4444-4444-8444-444444444444';
const CONVERSATION = '55555555-5555-4555-8555-555555555555';
const context = { conversationId: CONVERSATION,
  messageId: '66666666-6666-4666-8666-666666666666', senderId: A };
const deviceId = suffix => 'device_identifier_' + suffix;

async function device(accountId, id, status = 'trusted') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: id, status, key_version: 1,
    public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey };
}
const unwrapAs = (envelope, epoch, item) => unwrapGroupEpochKey(
  envelope, { conversationId: CONVERSATION, epoch }, {
    accountId: item.account_id, deviceId: item.device_id,
    keyVersion: item.key_version, privateKey: item.privateKey
  });

test.skip('epoch keys are fresh 32-byte keys and group text round-trips', async () => {
  const first = generateGroupEpochKey();
  const second = generateGroupEpochKey();
  assert.equal(first.length, 32);
  assert.notDeepEqual(first, second);

  const payload = await encryptGroupText('hello group', context, 1, first);
  assert.deepEqual(Object.keys(payload).sort(),
    ['algorithm', 'ciphertext', 'epoch', 'nonce', 'version']);
  assert.equal(payload.version, 2);
  assert.equal(payload.algorithm, 'A256GCM');
  assert.equal(payload.epoch, 1);
  assert.equal(await decryptGroupText(payload, context, first), 'hello group');
  // The caller's key is not zeroed by encrypt/decrypt.
  assert.equal(await decryptGroupText(payload, context, first), 'hello group');
  await assert.rejects(() => decryptGroupText(payload, context, second));
  await assert.rejects(() => encryptGroupText('x', context, 0, first), /epoch/);
  await assert.rejects(() => encryptGroupText('x', context, 1, new Uint8Array(16)), /32-byte/);
});

test.skip('epoch key wraps per trusted device; outsiders and wrong identities fail', async () => {
  const memberB = await device(B, deviceId('wrap_member_b01'));
  const outsider = await device(OUTSIDER, deviceId('wrap_outsider01'));
  const rawKey = generateGroupEpochKey();
  const envelope = await wrapGroupEpochKey(rawKey, { conversationId: CONVERSATION, epoch: 1 }, memberB);
  assert.equal(envelope.accountId, B);
  assert.equal(envelope.deviceId, memberB.device_id);
  assert.deepEqual(await unwrapAs(envelope, 1, memberB), rawKey);

  // Addressed to B: an outsider identity is rejected outright, and the
  // outsider private key presented under B's identity fails the AEAD check.
  await assert.rejects(() => unwrapAs(envelope, 1, outsider));
  await assert.rejects(() => unwrapGroupEpochKey(envelope,
    { conversationId: CONVERSATION, epoch: 1 }, {
      accountId: B, deviceId: memberB.device_id, keyVersion: 1,
      privateKey: outsider.privateKey
    }));
  // Wraps are bound to conversation and epoch: replaying under either fails.
  await assert.rejects(() => unwrapGroupEpochKey(envelope,
    { conversationId: '77777777-7777-4777-8777-777777777777', epoch: 1 }, {
      accountId: B, deviceId: memberB.device_id, keyVersion: 1,
      privateKey: memberB.privateKey
    }));
  await assert.rejects(() => unwrapAs(envelope, 2, memberB));

  // Only validated trusted devices with matching fingerprints receive wraps.
  const pending = await device(C, deviceId('wrap_pending_c1'), 'pending');
  await assert.rejects(
    () => wrapGroupEpochKey(rawKey, { conversationId: CONVERSATION, epoch: 1 }, pending),
    /trusted/);
  await assert.rejects(
    () => wrapGroupEpochKey(rawKey, { conversationId: CONVERSATION, epoch: 1 },
      { ...memberB, fingerprint: '0'.repeat(64) }),
    /fingerprint mismatch/);
});

test.skip('a new member given old epoch wraps reads the full history', async () => {
  const epoch1 = generateGroupEpochKey();
  const epoch2 = generateGroupEpochKey();
  const history = await encryptGroupText('before C joined', context, 1, epoch1);
  const recent = await encryptGroupText('after C joined',
    { ...context, messageId: '88888888-8888-4888-8888-888888888888' }, 2, epoch2);

  // C joins later; distribution wraps every epoch for C's device, with no
  // join cutoff, so pre-join history decrypts.
  const memberC = await device(C, deviceId('history_memberc'));
  const wrapped1 = await wrapGroupEpochKey(epoch1, { conversationId: CONVERSATION, epoch: 1 }, memberC);
  const wrapped2 = await wrapGroupEpochKey(epoch2, { conversationId: CONVERSATION, epoch: 2 }, memberC);
  assert.equal(await decryptGroupText(history, context, await unwrapAs(wrapped1, 1, memberC)),
    'before C joined');
  assert.equal(await decryptGroupText(recent,
    { ...context, messageId: '88888888-8888-4888-8888-888888888888' },
    await unwrapAs(wrapped2, 2, memberC)), 'after C joined');
});

test.skip('a removed member without the new epoch key cannot read new messages', async () => {
  const epoch1 = generateGroupEpochKey();
  const epoch2 = generateGroupEpochKey();
  const removed = await device(B, deviceId('removed_memberb'));
  // B legitimately held epoch 1, then was removed and the group rotated.
  const wrapped1 = await wrapGroupEpochKey(epoch1, { conversationId: CONVERSATION, epoch: 1 }, removed);
  const heldKey = await unwrapAs(wrapped1, 1, removed);
  const afterRemoval = await encryptGroupText('after B was removed', context, 2, epoch2);
  await assert.rejects(() => decryptGroupText(afterRemoval, context, heldKey));
  // Relabelling the payload as epoch 1 also fails: the epoch is in the AAD.
  await assert.rejects(() => decryptGroupText(
    { ...afterRemoval, epoch: 1 }, context, heldKey));
});

test.skip('tampered ciphertext, context or signature fails closed', async () => {
  const rawKey = generateGroupEpochKey();
  const payload = await encryptGroupText('signed group text', context, 3, rawKey);
  const signing = await generatePrivateTextSigningKeyPair();
  const signature = await signGroupTextPayload(payload, context, signing.privateKey);
  assert.equal(signature.algorithm, 'ES256');
  assert.equal(await verifyGroupTextPayload(payload, context, signature,
    signing.publicKeyJwk), true);

  const flipped = (payload.ciphertext[0] === 'A' ? 'B' : 'A') + payload.ciphertext.slice(1);
  const tampered = { ...payload, ciphertext: flipped };
  assert.equal(await verifyGroupTextPayload(tampered, context, signature,
    signing.publicKeyJwk), false);
  await assert.rejects(() => decryptGroupText(tampered, context, rawKey));

  // Epoch, sender and message are all bound into the signature.
  assert.equal(await verifyGroupTextPayload({ ...payload, epoch: 4 }, context,
    signature, signing.publicKeyJwk), false);
  assert.equal(await verifyGroupTextPayload(payload, { ...context, senderId: B },
    signature, signing.publicKeyJwk), false);
  assert.equal(await verifyGroupTextPayload(payload,
    { ...context, messageId: '99999999-9999-4999-8999-999999999999' },
    signature, signing.publicKeyJwk), false);

  const otherSigning = await generatePrivateTextSigningKeyPair();
  assert.equal(await verifyGroupTextPayload(payload, context, signature,
    otherSigning.publicKeyJwk), false);
  assert.equal(await verifyGroupTextPayload(payload, context,
    { algorithm: 'ES256', signature: 'AAAA' }, signing.publicKeyJwk), false);
});
