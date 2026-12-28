import test from 'node:test';
import assert from 'node:assert/strict';
import { createE2EEDevicesHandler } from '../supabase/functions/e2ee-devices/handler.js';

// History-sync actions: participant-only 1:1 wrap get/put over the
// database RPCs, with block gating on writes. Fake Supabase client in
// the style of e2ee-group-directory-handler.test.js.
const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const mid = n => '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
const jwk = ch => ({ kty: 'EC', crv: 'P-256', x: ch.repeat(43), y: ch.repeat(43) });
const fp = ch => ch.repeat(64);
const deviceId = n => 'device_identifier_' + String(n).padStart(8, '0');
const wrapFor = (message, account, device, ch, overrides = {}) => ({
  messageId: mid(message), accountId: uid(account), deviceId: deviceId(device),
  keyVersion: 1, fingerprint: fp(ch),
  wrappedKey: { ephemeralPublicKey: jwk('e'), salt: 's'.repeat(22),
    nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64) },
  ...overrides
});

function fakeDb(tables, rpcHandlers, rpcCalls) {
  return {
    async rpc(name, args) {
      rpcCalls.push([name, args]);
      if (rpcHandlers[name]) return rpcHandlers[name](args);
      return { data: {}, error: null };
    },
    from(table) {
      const filters = [];
      let columns = null;
      const rows = () => {
        let result = (tables[table] || []).filter(row =>
          filters.every(([column, value]) => row[column] === value));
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
        eq(column, value) { filters.push([column, value]); return builder; },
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
async function call(handler, body) {
  const response = await handler(new Request('https://example.test/e2ee-devices', {
    method: 'POST',
    headers: { Authorization: 'Bearer token', Origin: 'https://freeupper.com',
      'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }));
  return { status: response.status, body: await response.json() };
}
function tables(blocked = false) {
  return {
    conversations: [
      { id: cid(1), user1_id: uid(1), user2_id: uid(2), is_group: false, is_note: false },
      { id: cid(2), user1_id: uid(1), user2_id: null, is_group: true, is_note: false }
    ],
    blocks: blocked ? [{ id: 'b1', blocker_id: uid(2), blocked_id: uid(1) }] : []
  };
}
const rpcs = {
  e2ee_history_wraps_get: async () => ({ data: [{ message_id: mid(1) }], error: null }),
  e2ee_history_wraps_put: async () => ({ data: { inserted: 1 }, error: null })
};

test.skip('participant can get and put history wraps via RPCs', async () => {
  const handler = handlerFor(tables(), uid(1), rpcs);
  const got = await call(handler, { action: 'history-wraps-get',
    conversationId: cid(1), messageIds: [mid(1), mid(1)] });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.wraps.length, 1);
  const put = await call(handler, { action: 'history-wraps-put',
    conversationId: cid(1), actorDeviceId: deviceId(1),
    wraps: [wrapFor(1, 2, 3, 'c')] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.inserted, 1);
  assert.deepEqual(handler.rpcCalls.map(([name]) => name),
    ['e2ee_history_wraps_get', 'e2ee_history_wraps_put']);
  // Duplicate message ids are deduped before the RPC.
  assert.deepEqual(handler.rpcCalls[0][1].p_message_ids, [mid(1)]);
});

test.skip('non-participant, group and malformed batches are rejected', async () => {
  const outsider = handlerFor(tables(), uid(3), rpcs);
  assert.equal((await call(outsider, { action: 'history-wraps-get',
    conversationId: cid(1), messageIds: [mid(1)] })).status, 404);
  const caller = handlerFor(tables(), uid(1), rpcs);
  assert.equal((await call(caller, { action: 'history-wraps-get',
    conversationId: cid(2), messageIds: [mid(1)] })).status, 404);
  assert.equal((await call(caller, { action: 'history-wraps-get',
    conversationId: cid(1), messageIds: [] })).status, 400);
  assert.equal((await call(caller, { action: 'history-wraps-put',
    conversationId: cid(1), actorDeviceId: deviceId(1),
    wraps: [wrapFor(1, 2, 3, 'c'), wrapFor(1, 2, 3, 'c')] })).status, 400);
  const bad = wrapFor(1, 2, 3, 'c');
  bad.wrappedKey = { ...bad.wrappedKey, plaintext: 'nope' };
  assert.equal((await call(caller, { action: 'history-wraps-put',
    conversationId: cid(1), actorDeviceId: deviceId(1), wraps: [bad] })).status, 400);
  assert.deepEqual(caller.rpcCalls, []);
});

test.skip('block stops new wraps but not reading existing ones', async () => {
  const handler = handlerFor(tables(true), uid(1), rpcs);
  assert.equal((await call(handler, { action: 'history-wraps-put',
    conversationId: cid(1), actorDeviceId: deviceId(1),
    wraps: [wrapFor(1, 2, 3, 'c')] })).status, 403);
  assert.equal((await call(handler, { action: 'history-wraps-get',
    conversationId: cid(1), messageIds: [mid(1)] })).status, 200);
});
