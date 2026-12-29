import test from 'node:test';
import assert from 'node:assert/strict';
import { createE2EEDevicesHandler } from '../supabase/functions/e2ee-devices/handler.js';

// Phase 2 group-key epochs: conversation-devices for a group returns only
// the caller's own trusted devices (no device-count cap), and the
// group-key-* actions are member-only wrappers over the database RPCs.
// Uses a fake Supabase client (chainable query builder over in-memory
// rows plus fake RPCs that record their arguments).

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const jwk = ch => ({ kty: 'EC', crv: 'P-256', x: ch.repeat(43), y: ch.repeat(43) });
const fp = ch => ch.repeat(64);
let deviceSeq = 0;
function device(account, ch, status = 'trusted') {
  deviceSeq += 1;
  return {
    account_id: account,
    device_id: 'device_identifier_' + String(deviceSeq).padStart(8, '0'),
    public_key_jwk: jwk(ch), fingerprint: fp(ch),
    signing_public_key_jwk: jwk(ch.toUpperCase()), signing_fingerprint: fp(ch),
    signing_key_version: 1, key_version: 1, status,
    created_at: '2026-12-2' + (deviceSeq % 10) + 'T00:00:00.000Z'
  };
}

function fakeDb(tables, rpcHandlers = {}, rpcCalls = []) {
  return {
    async rpc(name, args) {
      rpcCalls.push([name, args]);
      if (rpcHandlers[name]) return rpcHandlers[name](args);
      if (name === 'e2ee_group_key_state') {
        const members = (tables.conversation_members || [])
          .filter(row => row.conversation_id === args.p_conversation)
          .map(row => row.user_id);
        return { data: {
          epoch: 1, epochs: [1], needsRotation: false,
          memberCount: members.length,
          peerHasDevice: (tables.e2ee_devices || []).some(row =>
            row.status === 'trusted' && row.account_id !== args.p_account &&
            members.includes(row.account_id)),
          myWraps: []
        }, error: null };
      }
      return { data: {}, error: null };
    },
    from(table) {
      const filters = [];
      let columns = null;
      let orderBy = null;
      const rows = () => {
        let result = (tables[table] || []).filter(row =>
          filters.every(([op, column, value]) =>
            op === 'eq' ? row[column] === value : value.includes(row[column])));
        if (orderBy) result = [...result].sort((a, b) =>
          String(a[orderBy]) < String(b[orderBy]) ? -1 : 1);
        if (columns && columns !== '*') {
          const fields = columns.split(',').map(field => field.trim());
          result = result.map(row =>
            Object.fromEntries(fields.filter(field => field in row)
              .map(field => [field, row[field]])));
        }
        return result;
      };
      const builder = {
        select(value) { columns = value; return builder; },
        eq(column, value) { filters.push(['eq', column, value]); return builder; },
        in(column, value) { filters.push(['in', column, value]); return builder; },
        order(column) { orderBy = column; return builder; },
        limit() { return builder; },
        async maybeSingle() { return { data: rows()[0] ?? null, error: null }; },
        then(resolve, reject) {
          return Promise.resolve({ data: rows(), error: null }).then(resolve, reject);
        }
      };
      return builder;
    }
  };
}

function handlerFor(tables, callerId, rpcHandlers = {}) {
  const rpcCalls = [];
  const db = fakeDb(tables, rpcHandlers, rpcCalls);
  const handler = createE2EEDevicesHandler({
    createClient: (endpoint, key) => key === 'anon-key'
      ? { auth: { getUser: async () => ({
          data: { user: { id: callerId, email_confirmed_at: '2026-01-01T00:00:00Z' } },
          error: null }) } }
      : db,
    env: new Map([
      ['SUPABASE_URL', 'https://example.test'],
      ['SUPABASE_ANON_KEY', 'anon-key'],
      ['SUPABASE_SERVICE_ROLE_KEY', 'service-key']
    ]),
    logger: { error() {} }
  });
  handler.rpcCalls = rpcCalls;
  return handler;
}

const wrapFor = (account, ch, overrides = {}) => ({
  accountId: account,
  deviceId: 'device_identifier_00000001',
  keyVersion: 1,
  fingerprint: fp(ch),
  wrappedKey: {
    ephemeralPublicKey: jwk('e'), salt: 's'.repeat(22),
    nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64)
  },
  ...overrides
});

async function call(handler, body) {
  const response = await handler(new Request('https://example.test/e2ee-devices', {
    method: 'POST',
    headers: { Authorization: 'Bearer token', Origin: 'https://freeupper.com',
      'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }));
  return { status: response.status, body: await response.json() };
}

// Group cid(1): members uid(1) caller, uid(2), uid(3), uid(5) (no device).
// uid(4) was removed: has a trusted device + history but is not a member.
// uid(2) also has a revoked device and a rotated signing key in history.
// A block row exists between caller and uid(2); group directory must ignore it.
function groupTables() {
  deviceSeq = 0;
  return {
    conversations: [
      { id: cid(1), user1_id: uid(1), user2_id: null, is_group: true, is_note: false },
      { id: cid(2), user1_id: uid(1), user2_id: null, is_group: true, is_note: false },
      { id: cid(3), user1_id: uid(1), user2_id: uid(1), is_group: true, is_note: true },
      { id: cid(4), user1_id: uid(1), user2_id: uid(2), is_group: false, is_note: false }
    ],
    conversation_members: [
      { conversation_id: cid(1), user_id: uid(1), role: 'admin', joined_at: '2026-12-01T00:00:00.000Z' },
      { conversation_id: cid(1), user_id: uid(2), role: 'member', joined_at: '2026-12-02T00:00:00.000Z' },
      { conversation_id: cid(1), user_id: uid(3), role: 'member', joined_at: '2026-12-03T00:00:00.000Z' },
      { conversation_id: cid(1), user_id: uid(5), role: 'member', joined_at: '2026-12-04T00:00:00.000Z' },
      { conversation_id: cid(2), user_id: uid(1), role: 'admin', joined_at: '2026-12-01T00:00:00.000Z' },
      { conversation_id: cid(2), user_id: uid(5), role: 'member', joined_at: '2026-12-05T00:00:00.000Z' }
    ],
    blocks: [{ id: 'block-1', blocker_id: uid(1), blocked_id: uid(2) }],
    e2ee_devices: [
      device(uid(1), 'a'), device(uid(2), 'b'), device(uid(2), 'c', 'revoked'),
      device(uid(3), 'd'), device(uid(4), 'e')
    ],
    e2ee_device_key_history: [
      { account_id: uid(2), device_id: 'device_identifier_00000002',
        signing_public_key_jwk: jwk('Z'), signing_fingerprint: fp('f'),
        signing_key_version: 1 },
      { account_id: uid(4), device_id: 'device_identifier_00000005',
        signing_public_key_jwk: jwk('Y'), signing_fingerprint: fp('e'),
        signing_key_version: 1 }
    ]
  };
}

test.skip('group conversation-devices returns only the caller own devices', async () => {
  const handler = handlerFor(groupTables(), uid(1));
  const { status, body } = await call(handler,
    { action: 'conversation-devices', conversationId: cid(1) });
  assert.equal(status, 200, JSON.stringify(body));
  // Own trusted device only: no other members' devices, no participants
  // list, no historical keys (those are paged/on-demand group actions).
  // The block row between caller and uid(2) does not gate groups.
  assert.deepEqual(body.devices.map(row => row.account_id), [uid(1)]);
  assert.equal(body.isGroup, true);
  assert.equal(body.peerHasDevice, true);
  assert.equal(body.memberCount, 4);
  assert.equal(body.participants, undefined);
  assert.equal(body.participantsWithoutDevice, undefined);
  assert.equal(body.historicalSigningKeys, undefined);
  assert.deepEqual(handler.rpcCalls.map(([name]) => name),
    ['e2ee_group_key_state']);
});

test.skip('non-member and note get 404; member without peer devices waits', async () => {
  const removed = handlerFor(groupTables(), uid(4));
  assert.equal((await call(removed,
    { action: 'conversation-devices', conversationId: cid(1) })).status, 404);
  const caller = handlerFor(groupTables(), uid(1));
  assert.equal((await call(caller,
    { action: 'conversation-devices', conversationId: cid(3) })).status, 404);
  // Group where no other member has a device yet: sender-only wrap.
  const waiting = await call(caller,
    { action: 'conversation-devices', conversationId: cid(2) });
  assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
  assert.equal(waiting.body.peerHasDevice, false);
  assert.equal(waiting.body.memberCount, 2);
  assert.equal(waiting.body.isGroup, true);
  assert.deepEqual(waiting.body.devices.map(row => row.account_id), [uid(1)]);
});

test.skip('consent-conversation answers group members, 404s non-members', async () => {
  const member = handlerFor(groupTables(), uid(2));
  const ok = await call(member, { action: 'consent-conversation', conversationId: cid(1) });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { enabled: true });
  const removed = handlerFor(groupTables(), uid(4));
  assert.equal((await call(removed,
    { action: 'consent-conversation', conversationId: cid(1) })).status, 404);
});

test.skip('group with 501 trusted devices is fine: no directory cap', async () => {
  const tables = groupTables();
  tables.e2ee_devices = [device(uid(1), 'a'),
    ...Array.from({ length: 500 }, () => device(uid(2), 'b'))];
  const handler = handlerFor(tables, uid(1));
  const { status, body } = await call(handler,
    { action: 'conversation-devices', conversationId: cid(1) });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.devices.map(row => row.account_id), [uid(1)]);
  assert.equal(body.peerHasDevice, true);
});

test.skip('1:1 directory behaviour is unchanged, including the block gate', async () => {
  const tables = groupTables();
  tables.blocks = [];
  const handler = handlerFor(tables, uid(1));
  const { status, body } = await call(handler,
    { action: 'conversation-devices', conversationId: cid(4) });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.devices.map(row => row.account_id), [uid(1), uid(2)]);
  assert.equal(body.peerHasDevice, true);
  assert.equal(body.participants, undefined);
  const blocked = handlerFor(groupTables(), uid(1));
  assert.equal((await call(blocked,
    { action: 'conversation-devices', conversationId: cid(4) })).status, 403);
});

const groupActionBodies = [
  { action: 'group-key-state', conversationId: cid(1) },
  { action: 'group-directory-page', conversationId: cid(1), offset: 0, limit: 2 },
  { action: 'group-key-create', conversationId: cid(1), epoch: 1,
    actorDeviceId: 'device_identifier_00000001', wraps: [wrapFor(uid(1), 'a')] },
  { action: 'group-key-wraps-put', conversationId: cid(1), epoch: 1,
    actorDeviceId: 'device_identifier_00000001', wraps: [wrapFor(uid(2), 'b')] },
  { action: 'group-signer-keys', conversationId: cid(1), accountIds: [uid(2)] }
];

test.skip('group actions are member-only: non-member, note and 1:1 get 404', async () => {
  const removed = handlerFor(groupTables(), uid(4));
  for (const body of groupActionBodies)
    assert.equal((await call(removed, body)).status, 404, body.action);
  assert.deepEqual(removed.rpcCalls, [], 'no RPC runs for a non-member');
  const member = handlerFor(groupTables(), uid(1));
  for (const body of groupActionBodies) {
    assert.equal((await call(member,
      { ...body, conversationId: cid(3) })).status, 404, body.action + ' note');
    assert.equal((await call(member,
      { ...body, conversationId: cid(4) })).status, 404, body.action + ' 1:1');
    assert.equal((await call(member,
      { ...body, conversationId: cid(99) })).status, 404, body.action + ' missing');
  }
  assert.deepEqual(member.rpcCalls, []);
});

test.skip('group-key-state returns the RPC state plus isGroup', async () => {
  const state = { epoch: 2, epochs: [1, 2], needsRotation: true,
    memberCount: 4, peerHasDevice: true, myWraps: [{ epoch: 1 }] };
  const handler = handlerFor(groupTables(), uid(1), {
    e2ee_group_key_state: async () => ({ data: state, error: null })
  });
  const { status, body } = await call(handler,
    { action: 'group-key-state', conversationId: cid(1) });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body, { ...state, isGroup: true });
  assert.deepEqual(handler.rpcCalls,
    [['e2ee_group_key_state', { p_conversation: cid(1), p_account: uid(1) }]]);
});

test.skip('group-directory-page passes pagination, clamps limit, rejects bad pages', async () => {
  const pageResult = { participants: [{ account_id: uid(1), joined_at: null }],
    devices: [], totalMembers: 5000, nextOffset: 1000 };
  const handler = handlerFor(groupTables(), uid(1), {
    e2ee_group_directory_page: async () => ({ data: pageResult, error: null })
  });
  const page = await call(handler, { action: 'group-directory-page',
    conversationId: cid(1), offset: 500, limit: 1000 });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual(page.body, pageResult);
  assert.deepEqual(handler.rpcCalls[0],
    ['e2ee_group_directory_page',
     { p_conversation: cid(1), p_offset: 500, p_limit: 500 }]);
  await call(handler, { action: 'group-directory-page', conversationId: cid(1) });
  assert.deepEqual(handler.rpcCalls[1][1],
    { p_conversation: cid(1), p_offset: 0, p_limit: 500 });
  for (const bad of [{ offset: -1 }, { limit: 0 }, { limit: 2.5 },
                     { offset: '0' }])
    assert.equal((await call(handler, { action: 'group-directory-page',
      conversationId: cid(1), ...bad })).status, 400, JSON.stringify(bad));
  assert.equal(handler.rpcCalls.length, 2);
});

test.skip('group-key-create maps first-writer conflict to 409 with the epoch', async () => {
  const conflict = handlerFor(groupTables(), uid(1), {
    e2ee_group_create_epoch: async () =>
      ({ data: { created: false, epoch: 3 }, error: null })
  });
  const body = { action: 'group-key-create', conversationId: cid(1), epoch: 3,
    actorDeviceId: 'device_identifier_00000001',
    wraps: [wrapFor(uid(1), 'a'), wrapFor(uid(2), 'b')] };
  const lost = await call(conflict, body);
  assert.equal(lost.status, 409);
  assert.equal(lost.body.epoch, 3);
  assert.match(lost.body.error, /already exists/);
  assert.deepEqual(conflict.rpcCalls[0],
    ['e2ee_group_create_epoch', { p_conversation: cid(1), p_epoch: 3,
      p_actor: uid(1), p_actor_device: 'device_identifier_00000001',
      p_wraps: body.wraps }]);

  const winner = handlerFor(groupTables(), uid(1), {
    e2ee_group_create_epoch: async () =>
      ({ data: { created: true, epoch: 1 }, error: null }),
    e2ee_group_put_wraps: async () => ({ data: { inserted: 2 }, error: null })
  });
  const created = await call(winner, { ...body, epoch: 1 });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body, { created: true, epoch: 1 });
  const put = await call(winner, { action: 'group-key-wraps-put',
    conversationId: cid(1), epoch: 1,
    actorDeviceId: 'device_identifier_00000001', wraps: body.wraps });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body, { inserted: 2 });
  assert.equal(winner.rpcCalls[1][0], 'e2ee_group_put_wraps');

  const failing = handlerFor(groupTables(), uid(1), {
    e2ee_group_create_epoch: async () =>
      ({ data: null, error: { message: 'target not a member' } })
  });
  assert.equal((await call(failing, body)).status, 409);
});

test.skip('group wrap batches are shape-validated before the RPC', async () => {
  const handler = handlerFor(groupTables(), uid(1), {
    e2ee_group_create_epoch: async () =>
      ({ data: { created: true, epoch: 1 }, error: null })
  });
  const base = { action: 'group-key-create', conversationId: cid(1), epoch: 1,
    actorDeviceId: 'device_identifier_00000001' };
  const extraEnvelopeKey = wrapFor(uid(1), 'a');
  extraEnvelopeKey.wrappedKey = { ...extraEnvelopeKey.wrappedKey,
    accountId: uid(1) };
  const missingSalt = wrapFor(uid(1), 'a');
  delete missingSalt.wrappedKey.salt;
  const badBatches = [
    [], 'wraps', [null],
    Array.from({ length: 501 }, (_, i) =>
      wrapFor(uid(1), 'a', { deviceId: 'device_identifier_' +
        String(i).padStart(8, '0') })),
    [wrapFor(uid(1), 'a', { fingerprint: 'not-hex' })],
    [wrapFor(uid(1), 'a', { keyVersion: 0 })],
    [wrapFor(uid(1), 'a', { wrappedKey: 'opaque' })],
    [extraEnvelopeKey], [missingSalt],
    [wrapFor(uid(1), 'a'), wrapFor(uid(1), 'a')]
  ];
  for (const wraps of badBatches)
    assert.equal((await call(handler, { ...base, wraps })).status, 400,
      JSON.stringify(wraps).slice(0, 80));
  assert.equal((await call(handler,
    { ...base, epoch: 0, wraps: [wrapFor(uid(1), 'a')] })).status, 400);
  assert.equal((await call(handler,
    { ...base, actorDeviceId: 'short', wraps: [wrapFor(uid(1), 'a')] })).status,
    400);
  assert.deepEqual(handler.rpcCalls, []);
});

test.skip('group-signer-keys bounds the account list and allows removed senders', async () => {
  const keys = [{ account_id: uid(4), device_id: 'device_identifier_00000005',
    public_key_jwk: jwk('Y'), fingerprint: fp('e'), key_version: 1,
    status: 'revoked' }];
  const handler = handlerFor(groupTables(), uid(1), {
    e2ee_group_signer_keys: async () => ({ data: keys, error: null })
  });
  // uid(4) is not a current member; their old messages still verify.
  const { status, body } = await call(handler, { action: 'group-signer-keys',
    conversationId: cid(1), accountIds: [uid(4), uid(4), uid(2)] });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.historicalSigningKeys, keys);
  assert.deepEqual(body.signerKeys, keys);
  assert.deepEqual(handler.rpcCalls[0],
    ['e2ee_group_signer_keys',
     { p_conversation: cid(1), p_account_ids: [uid(4), uid(2)] }]);
  for (const accountIds of [[], Array.from({ length: 101 }, () => uid(2)),
                            ['not-a-uuid'], uid(2)])
    assert.equal((await call(handler, { action: 'group-signer-keys',
      conversationId: cid(1), accountIds })).status, 400);
  assert.equal(handler.rpcCalls.length, 1);
});
