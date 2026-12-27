import test from 'node:test';
import assert from 'node:assert/strict';
import { createE2EEDevicesHandler } from '../supabase/functions/e2ee-devices/handler.js';

// Phase 2 group device directory: conversation-devices for a group returns
// trusted devices + historical signing keys for all current members, with
// participants/joined_at for the client's history boundary. Uses a fake
// Supabase client (chainable query builder over in-memory rows).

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

function fakeDb(tables) {
  return {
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

function handlerFor(tables, callerId) {
  const db = fakeDb(tables);
  return createE2EEDevicesHandler({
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
}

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

test('group member gets all current members devices, participants and historical keys', async () => {
  const handler = handlerFor(groupTables(), uid(1));
  const { status, body } = await call(handler,
    { action: 'conversation-devices', conversationId: cid(1) });
  assert.equal(status, 200, JSON.stringify(body));
  // Own device first, then other members'; revoked and removed-member
  // devices are not recipient devices. The block row does not gate groups.
  assert.deepEqual(body.devices.map(row => row.account_id), [uid(1), uid(2), uid(3)]);
  assert.equal(body.peerHasDevice, true);
  assert.deepEqual(body.participants, [
    { account_id: uid(1), joined_at: '2026-12-01T00:00:00.000Z' },
    { account_id: uid(2), joined_at: '2026-12-02T00:00:00.000Z' },
    { account_id: uid(3), joined_at: '2026-12-03T00:00:00.000Z' },
    { account_id: uid(5), joined_at: '2026-12-04T00:00:00.000Z' }
  ]);
  assert.deepEqual(body.participantsWithoutDevice, [uid(5)]);
  const historicalAccounts = body.historicalSigningKeys.map(row => row.account_id);
  assert.ok(historicalAccounts.includes(uid(2)), 'revoked/rotated keys included');
  assert.ok(!historicalAccounts.includes(uid(4)), 'removed member excluded');
  assert.ok(body.historicalSigningKeys.some(row =>
    row.account_id === uid(2) && row.status === 'revoked'));
  assert.ok(body.historicalSigningKeys.some(row =>
    row.account_id === uid(2) && row.status === 'historical'));
});

test('non-member and note get 404; member without peer devices waits', async () => {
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
  assert.deepEqual(waiting.body.participantsWithoutDevice, [uid(5)]);
  assert.deepEqual(waiting.body.devices.map(row => row.account_id), [uid(1)]);
});

test('consent-conversation answers group members, 404s non-members', async () => {
  const member = handlerFor(groupTables(), uid(2));
  const ok = await call(member, { action: 'consent-conversation', conversationId: cid(1) });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { enabled: true });
  const removed = handlerFor(groupTables(), uid(4));
  assert.equal((await call(removed,
    { action: 'consent-conversation', conversationId: cid(1) })).status, 404);
});

test('group over the 500-device envelope cap gets a clear 409', async () => {
  const tables = groupTables();
  tables.e2ee_devices = Array.from({ length: 501 }, (_, index) =>
    device(index % 2 ? uid(2) : uid(1), 'a'));
  const handler = handlerFor(tables, uid(1));
  const { status, body } = await call(handler,
    { action: 'conversation-devices', conversationId: cid(1) });
  assert.equal(status, 409);
  assert.match(body.error, /too many devices/);
});

test('1:1 directory behaviour is unchanged, including the block gate', async () => {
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
