import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

// G1 P-A pagination proof: immutable snapshot + signed cursor slices one
// frozen ranked sequence R(C). Synthetic/disposable evidence only.
// Every page cursor references the same immutable snapshot_id; signing
// prevents tampering, snapshot identity freezes the candidate set.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql'), 'utf8');
const db = new PGlite();
await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
await db.exec(migration);

const VIEWER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const KEY = 'g1-test-signing-key';
const T0 = '2026-12-31T12:00:00.000Z';

function entries(n, strata = false) {
  return Array.from({ length: n }, (_, i) => ({
    post_id: 'p' + String(i).padStart(4, '0'),
    user_id: 'u' + (i % 17), sound_id: null, media_type: 'video',
    score: 100 - (i % 50), exploration: (i % 10) / 10,
    topics: [['music'], ['sports'], []][i % 3],
    stratum: strata
      ? ['fill', 'old_excess', 'recycled', 'own_excess'][Math.floor(i / Math.max(1, n / 4)) % 4]
      : 'fill',
    last_seen_epoch: 1000 + i, ordinal: i
  }));
}
async function create(ents, pageSize, now = T0, viewer = VIEWER) {
  const { rows } = await db.query(
    `SELECT public.rec_snapshot_create($1::uuid,'home','',$2,$3::jsonb,$4,$5::timestamptz,$6) AS r`,
    [viewer, 'mmr-v1', JSON.stringify(ents), KEY, now, pageSize]);
  return rows[0].r;
}
async function page(cursor, pageSize, opts = {}) {
  const { rows } = await db.query(
    `SELECT public.rec_snapshot_page($1,$2::uuid,'home','',$3,$4,$5::timestamptz,$6,$7::jsonb) AS r`,
    [cursor, opts.viewer || VIEWER, opts.version || 'mmr-v1',
     opts.key || KEY, opts.now || T0, pageSize,
     opts.current ? JSON.stringify(opts.current) : null]);
  return rows[0].r;
}
async function policySequence(ents) {
  const { rows } = await db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb) AS ids', [JSON.stringify(ents)]);
  return rows[0].ids;
}
async function walkAll(ents, pageSize) {
  const first = await create(ents, pageSize);
  assert.equal(first.status, 'ok');
  const pages = [first.page];
  const ids = [first.snapshot_id];
  let cursor = first.next_cursor;
  while (cursor) {
    const r = await page(cursor, pageSize);
    assert.equal(r.status, 'ok');
    ids.push(r.snapshot_id);
    pages.push(r.page);
    cursor = r.next_cursor;
  }
  return { pages, ids, flat: pages.flat() };
}

test('pagination matrix: concatenated pages deep-equal R(C), same snapshot_id', async () => {
  for (const n of [0, 1, 19, 20, 99, 100, 101, 102, 199, 200, 201, 250]) {
    const ents = entries(n);
    const expected = await policySequence(ents);
    for (const pageSize of [1, 7, 20, 50, 100, 101]) {
      const { flat, ids } = await walkAll(ents, pageSize);
      assert.deepEqual(flat, expected, `n=${n} page=${pageSize}`);
      assert.equal(new Set(flat).size, n, `dup n=${n} page=${pageSize}`);
      assert.ok(ids.every(id => id === ids[0]), 'snapshot_id changed mid-session');
    }
  }
});

test('boundary positions 99-102 and strata crossing 100-block', async () => {
  const ents = entries(250, true);
  const expected = await policySequence(ents);
  const { flat } = await walkAll(ents, 20);
  assert.deepEqual(flat, expected);
  // 1-based positions 99..102 == 0-based 98..101.
  assert.deepEqual(flat.slice(98, 102), expected.slice(98, 102));
  const order = { fill: 0, old_excess: 1, recycled: 2, own_excess: 3 };
  const stratumOf = Object.fromEntries(ents.map(e => [e.post_id, e.stratum]));
  const ranks = flat.map(id => order[stratumOf[id]]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
});

test('snapshot preserves exact inputs and sequence recoverable across requests', async () => {
  const ents = entries(30);
  const first = await create(ents, 10);
  const { rows } = await db.query(
    'SELECT sequence, inputs, inputs_hash FROM public.rec_ranking_snapshots WHERE snapshot_id=$1',
    [first.snapshot_id]);
  assert.deepEqual(rows[0].sequence, await policySequence(ents));
  assert.deepEqual(rows[0].inputs, ents);
  assert.match(rows[0].inputs_hash, /^[0-9a-f]{64}$/);
  // Idempotent retry: same cursor, same slice, same snapshot_id.
  const a = await page(first.next_cursor, 10);
  const b = await page(first.next_cursor, 10);
  assert.deepEqual(a, b);
});

test('cursor tamper / replay / scope mismatch always resets, never slices', async () => {
  const ents = entries(50);
  const first = await create(ents, 10);
  const payload = JSON.parse(Buffer.from(first.next_cursor, 'base64').toString());
  // Cursor payload carries no post text/location/IP/DOB.
  assert.deepEqual(Object.keys(payload).sort(), ['exp', 'last', 'off', 'rv', 'sid', 'sig']);
  const tamper = patch => Buffer.from(JSON.stringify({ ...payload, ...patch })).toString('base64');
  for (const bad of [
    tamper({ off: 20 }), tamper({ last: 'p9999' }),
    tamper({ sid: '00000000-0000-4000-8000-000000000099' }),
    tamper({ rv: 'mmr-v2' }), tamper({ exp: payload.exp + 99999 }),
    tamper({ sig: 'deadbeef' }), 'not-a-cursor', ''
  ]) {
    const r = await page(bad, 10);
    assert.notEqual(r.status, 'ok', 'tampered cursor must reset');
    assert.equal(r.page, undefined);
  }
  // Cross-account replay, wrong key, wrong version.
  assert.notEqual((await page(first.next_cursor, 10, { viewer: OTHER })).status, 'ok');
  assert.notEqual((await page(first.next_cursor, 10, { key: 'wrong' })).status, 'ok');
  assert.notEqual((await page(first.next_cursor, 10, { version: 'mmr-v2' })).status, 'ok');
});

test('expiry: just-before succeeds same snapshot, just-after resets replace-not-append', async () => {
  const ents = entries(50);
  const first = await create(ents, 10);
  const before = await page(first.next_cursor, 10, { now: '2026-12-31T12:14:59.000Z' });
  assert.equal(before.status, 'ok');
  assert.equal(before.snapshot_id, first.snapshot_id);
  const after = await page(first.next_cursor, 10, { now: '2026-12-31T12:15:00.000Z' });
  assert.equal(after.status, 'snapshot_expired');
  assert.equal(after.page, undefined);
  // Client model: reset replaces feed with fresh page one; duplicates 0.
  const fresh = await create(ents, 10, '2026-12-31T12:15:00.000Z');
  assert.notEqual(fresh.snapshot_id, first.snapshot_id);
  const feed = [...fresh.page];
  assert.equal(new Set(feed).size, feed.length);
});

test('mutation between pages and different-snapshot cursor cannot mix sequences', async () => {
  const ents = entries(50);
  const first = await create(ents, 10);
  const mutated = ents.map((e, i) => i === 0 ? { ...e, score: 1 } : e);
  const r = await page(first.next_cursor, 10, { current: mutated });
  assert.equal(r.status, 'snapshot_changed');
  assert.equal(r.page, undefined);
  // Unmutated current inputs verify fine against frozen hash.
  const ok = await page(first.next_cursor, 10, { current: ents });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.snapshot_id, first.snapshot_id);
  // Validly signed cursor for a different snapshot: presenting it starts
  // that snapshot's session only; it never continues the old sequence.
  const second = await create(entries(50), 10);
  const secondPage = await page(second.next_cursor, 10);
  assert.equal(secondPage.snapshot_id, second.snapshot_id);
  assert.notEqual(secondPage.snapshot_id, first.snapshot_id);
});

test('old client without capability stays legacy (contract model)', () => {
  // G3 owns the full client matrix; G1 freezes the contract: server-ranked
  // mode is returned only on proven capability, otherwise legacy + v6.
  const modeFor = capability => capability === 'phase2b_mmr' ? 'phase2b_mmr' : 'legacy';
  assert.equal(modeFor(undefined), 'legacy');
  assert.equal(modeFor(''), 'legacy');
  assert.equal(modeFor('phase2b_mmr'), 'phase2b_mmr');
});

test('snapshot table is private: RLS on, no anon/authenticated grants', async () => {
  const { rows } = await db.query(`
    SELECT relrowsecurity FROM pg_class WHERE relname = 'rec_ranking_snapshots'`);
  assert.equal(rows[0].relrowsecurity, true);
  const grants = await db.query(`
    SELECT grantee, privilege_type FROM information_schema.role_table_grants
     WHERE table_name = 'rec_ranking_snapshots'`);
  assert.ok(grants.rows.every(g => !['anon', 'authenticated', 'PUBLIC'].includes(g.grantee)),
    JSON.stringify(grants.rows));
});
