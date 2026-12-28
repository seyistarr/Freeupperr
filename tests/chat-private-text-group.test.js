import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { generateGroupEpochKey, encryptGroupText, decryptGroupText,
  wrapGroupEpochKey, unwrapGroupEpochKey } from '../chat-private-group-crypto.js';
import { ensureCurrentGroupEpochKey, distributeGroupEpochKeys,
  missingGroupEpochDevices, groupStateEpochs, groupKeyWaitingError,
  distributeGroupKeys, rewrapMissingGroupEnvelopes } from '../chat-private-text-client.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const CONVERSATION = '55555555-5555-4555-8555-555555555555';
const context = { conversationId: CONVERSATION,
  messageId: '66666666-6666-4666-8666-666666666666', senderId: A };
const deviceId = suffix => 'device_identifier_' + suffix;

async function device(accountId, id, wrapEpochs = []) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const canonical = JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty,
    x: publicKeyJwk.x, y: publicKeyJwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return { account_id: accountId, device_id: id, status: 'trusted', key_version: 1,
    public_key_jwk: publicKeyJwk, fingerprint, privateKey: pair.privateKey, wrapEpochs };
}
const conflict = epoch => Object.assign(new Error('epoch already exists'),
  { status: 409, epoch });

test.skip('send creates the first epoch, and rotates when membership changed', async () => {
  const created = [];
  const deps = {
    createEpoch: async state => {
      created.push(state);
      return { epoch: (state.epoch || 0) + 1, rawKey: generateGroupEpochKey() };
    },
    loadEpochKey: async () => { throw new Error('must not load'); },
    refetchState: async () => { throw new Error('must not refetch'); }
  };
  assert.equal((await ensureCurrentGroupEpochKey({
    state: { epoch: null, epochs: [], needsRotation: false }, ...deps })).epoch, 1);
  assert.equal((await ensureCurrentGroupEpochKey({
    state: { epoch: 2, epochs: [1, 2], needsRotation: true }, ...deps })).epoch, 3);
  assert.equal(created.length, 2);
});

test.skip('send reuses the current epoch when this device holds its wrap', async () => {
  const rawKey = generateGroupEpochKey();
  const result = await ensureCurrentGroupEpochKey({
    state: { epoch: 2, epochs: [1, 2], needsRotation: false },
    createEpoch: async () => { throw new Error('must not create a rival epoch'); },
    loadEpochKey: async state => ({ epoch: state.epoch, rawKey }),
    refetchState: async () => { throw new Error('must not refetch'); }
  });
  assert.equal(result.epoch, 2);
  assert.equal(result.rawKey, rawKey);
});

test.skip('losing the epoch-create race adopts the winner epoch', async () => {
  const winnerKey = generateGroupEpochKey();
  let refetches = 0;
  const result = await ensureCurrentGroupEpochKey({
    state: { epoch: 1, epochs: [1], needsRotation: true },
    createEpoch: async () => { throw conflict(2); },
    loadEpochKey: async state => state.epoch === 2
      ? { epoch: 2, rawKey: winnerKey } : null,
    refetchState: async () => {
      refetches++;
      return { epoch: 2, epochs: [1, 2], needsRotation: false };
    }
  });
  assert.equal(result.epoch, 2);
  assert.equal(result.rawKey, winnerKey);
  assert.equal(refetches, 1);
});

test.skip('no wrap for the current epoch is a waiting state, never a rival epoch', async () => {
  // Existing epoch, this device was never distributed a wrap.
  await assert.rejects(() => ensureCurrentGroupEpochKey({
    state: { epoch: 2, epochs: [1, 2], needsRotation: false },
    createEpoch: async () => { throw new Error('must not create a rival epoch'); },
    loadEpochKey: async () => null,
    refetchState: async () => { throw new Error('must not refetch'); }
  }), error => error.code === 'group_key_waiting');

  // Same after losing the create race to a winner who did not wrap for us:
  // the send waits for distribution instead of using the older epoch.
  await assert.rejects(() => ensureCurrentGroupEpochKey({
    state: { epoch: 1, epochs: [1], needsRotation: true },
    createEpoch: async () => { throw conflict(2); },
    loadEpochKey: async () => null,
    refetchState: async () => ({ epoch: 2, epochs: [1, 2], needsRotation: false })
  }), error => error.code === 'group_key_waiting');

  assert.equal(groupKeyWaitingError().code, 'group_key_waiting');
});

test.skip('distribution wraps every missing epoch, old ones included, page by page', async () => {
  const epoch1 = generateGroupEpochKey();
  const epoch2 = generateGroupEpochKey();
  const sender = await device(A, deviceId('dist_sender_001'), [1, 2]);
  const established = await device(B, deviceId('dist_member_b01'), [1, 2]);
  const newMember = await device(C, deviceId('dist_member_c01'), []);
  const newDevice = await device(B, deviceId('dist_member_b02'), [2]);
  const pending = { ...(await device(C, deviceId('dist_pending_c1'), [])),
    status: 'pending' };
  const pages = new Map([
    [0, { devices: [sender, established, newMember, pending, newMember],
      totalMembers: 3, nextOffset: 500 }],
    [500, { devices: [newDevice], totalMembers: 3, nextOffset: null }]
  ]);
  const puts = [];
  const distributed = await distributeGroupEpochKeys({
    epochKeys: new Map([[1, epoch1], [2, epoch2]]),
    fetchPage: async offset => pages.get(offset) || { devices: [], nextOffset: null },
    wrapDevice: (rawKey, epoch, item) =>
      wrapGroupEpochKey(rawKey, { conversationId: CONVERSATION, epoch }, item),
    putWraps: async (epoch, wraps) => { puts.push({ epoch, wraps }); return { inserted: wraps.length }; }
  });

  // New member gets both epochs (full history), the new device only the
  // epoch it misses; established devices, the pending device and the
  // duplicate directory entry get nothing.
  assert.equal(distributed, 3);
  const targets = puts.flatMap(({ epoch, wraps }) =>
    wraps.map(wrap => epoch + ':' + wrap.deviceId)).sort();
  assert.deepEqual(targets, [
    '1:' + deviceId('dist_member_b02'),
    '1:' + deviceId('dist_member_c01'),
    '2:' + deviceId('dist_member_c01')
  ]);

  // The wraps actually open: the new member decrypts pre-join history.
  const history = await encryptGroupText('before C joined', context, 1, epoch1);
  const historyWrap = puts.find(item => item.epoch === 1).wraps
    .find(wrap => wrap.deviceId === newMember.device_id);
  const unwrapped = await unwrapGroupEpochKey(historyWrap,
    { conversationId: CONVERSATION, epoch: 1 }, {
      accountId: C, deviceId: newMember.device_id, keyVersion: 1,
      privateKey: newMember.privateKey
    });
  assert.equal(await decryptGroupText(history, context, unwrapped), 'before C joined');
});

test.skip('distribution is bounded per call and skips devices already wrapped', async () => {
  let fetches = 0;
  const distributed = await distributeGroupEpochKeys({
    epochKeys: new Map([[1, generateGroupEpochKey()]]),
    fetchPage: async offset => {
      fetches++;
      return { devices: [{ account_id: B, device_id: deviceId('bound_member_b1'),
        status: 'trusted', wrapEpochs: [1] }], nextOffset: offset + 500 };
    },
    wrapDevice: async () => { throw new Error('must not wrap'); },
    putWraps: async () => { throw new Error('must not put'); },
    maxPages: 20
  });
  assert.equal(distributed, 0);
  assert.equal(fetches, 20);
  assert.deepEqual(missingGroupEpochDevices(undefined, 1), []);
  assert.deepEqual(groupStateEpochs({ epoch: 2, epochs: [{ epoch: 1 }, 2, 'x'] }), [1, 2]);
  assert.deepEqual(groupStateEpochs(null), []);
});

test.skip('the old group rewrap name remains as the distribution alias', () => {
  assert.equal(rewrapMissingGroupEnvelopes, distributeGroupKeys);
});

test.skip('chat predicate covers 1:1 and group shapes, never notes or self-chats', async () => {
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

test.skip('chat treats version 2 rows as encrypted everywhere version 1 is', async () => {
  const source = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
  // The only remaining bare v1 check is the envelope waiting label, which
  // is v1-only by construction.
  const bare = source.match(/encryption_version === 1(?!\s*\|\|)/g) || [];
  assert.deepEqual(bare, []);
  assert.match(source, /encryption_version !== 1 \|\|/);
});
