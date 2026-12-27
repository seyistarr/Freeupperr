import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { PGlite } from '@electric-sql/pglite';

// Recommendation Engine Phase 1: seen exclusion + impression logging.
// Disposable PGlite only — never connects to hosted Supabase. The stub
// schema mirrors verified production shapes (posts/blocks/post_views/
// my_age_band) so the migration runs exactly as written.

const migration = await readFile(
  new URL('../supabase/migrations/20261227210000_recommendation_phase1_seen.sql', import.meta.url),
  'utf8'
);

const viewer = '00000000-0000-4000-8000-000000000001';
const author = '00000000-0000-4000-8000-000000000002';
const teen = '00000000-0000-4000-8000-000000000003';
const blockedAuthor = '00000000-0000-4000-8000-000000000004';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const eventId = n => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE TABLE public.posts(
      id uuid PRIMARY KEY, user_id uuid NOT NULL, source text DEFAULT 'composer',
      visibility text DEFAULT 'public', publishing_state text DEFAULT 'published',
      is_hidden boolean DEFAULT false, is_deleted boolean DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.user_blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.post_views(
      user_id uuid, post_id uuid, session_id text, viewed_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY, date_of_birth date);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, dob date,
      is_private boolean DEFAULT false, suspended boolean DEFAULT false,
      hide_all_posts boolean DEFAULT false);
    CREATE FUNCTION public.permanent_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION public.verification_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION public.privacy_v2_approved_edge(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE FUNCTION public.my_age_band() RETURNS text LANGUAGE sql STABLE
      SECURITY DEFINER SET search_path = '' AS $$
      SELECT CASE WHEN dob IS NULL THEN 'unknown'
        WHEN dob > current_date - interval '13 years' THEN 'under_13'
        WHEN dob > current_date - interval '18 years' THEN 'teen'
        ELSE 'adult' END
      FROM (SELECT COALESCE(s.date_of_birth, p.dob) AS dob
            FROM public.profiles p LEFT JOIN public.profile_setup s ON s.user_id = p.id
            WHERE p.id = auth.uid()) x $$;
    INSERT INTO auth.users VALUES ('${viewer}'),('${author}'),('${teen}'),('${blockedAuthor}');
    INSERT INTO public.profiles VALUES ('${viewer}', NULL),('${author}', NULL),
      ('${teen}', current_date - interval '15 years'),('${blockedAuthor}', NULL);
  `);
  // Posts: 1 unseen, 2 will be seen, 3 own, 4 blocked author, 5 hidden-by-viewer,
  // 6 engaged-seen, 7 recycled (>90d), 8 adult-rated, 9 draft, 10 studio source.
  await db.exec(`
    INSERT INTO public.posts(id,user_id,created_at) VALUES
      ('${post(1)}','${author}', now() - interval '1 hour'),
      ('${post(2)}','${author}', now() - interval '2 hours'),
      ('${post(3)}','${viewer}', now() - interval '3 hours'),
      ('${post(4)}','${blockedAuthor}', now() - interval '4 hours'),
      ('${post(5)}','${author}', now() - interval '5 hours'),
      ('${post(6)}','${author}', now() - interval '6 hours'),
      ('${post(7)}','${author}', now() - interval '7 hours'),
      ('${post(8)}','${author}', now() - interval '8 hours'),
      ('${post(10)}','${author}', now() - interval '10 hours');
    INSERT INTO public.posts(id,user_id,publishing_state) VALUES ('${post(9)}','${author}','draft');
    UPDATE public.posts SET source='studio' WHERE id='${post(10)}';
    INSERT INTO public.posts(id,user_id,visibility) VALUES
      ('${post(11)}','${author}','only_me'),
      ('${post(12)}','${author}','followers');
    INSERT INTO public.blocks VALUES ('${viewer}','${blockedAuthor}');
    INSERT INTO public.post_views VALUES ('${viewer}','${post(2)}', now() - interval '1 day');
  `);
  await db.exec(migration);
  await db.exec(`UPDATE public.posts SET age_rating='adult' WHERE id='${post(8)}'`);
  return db;
}

async function asUser(db, user, sql, params = []) {
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [user || '']);
  return db.query(sql, params);
}
const rpc = (db, user, sql, params) => asUser(db, user, sql, params).then(r => r.rows);

test('migration: RLS-locked tables, no client grants, backfill from post_views', async () => {
  const db = await setup();
  try {
    for (const table of ['post_impressions', 'user_seen_posts', 'user_hidden_posts', 'rec_config']) {
      const { rows } = await db.query(
        `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${table}'::regclass`);
      assert.equal(rows[0].relrowsecurity, true, table);
      for (const role of ['anon', 'authenticated']) {
        const grant = await db.query(
          `SELECT has_table_privilege($1, 'public.${table}', 'SELECT') AS allowed`, [role]);
        assert.equal(grant.rows[0].allowed, false, `${role} must not read ${table}`);
      }
    }
    // Backfill: post 2 seen via post_views seed.
    const seen = await db.query(
      `SELECT post_id FROM public.user_seen_posts WHERE user_id='${viewer}'`);
    assert.deepEqual(seen.rows.map(r => r.post_id), [post(2)]);
    // Age gate flag defaults off (D4).
    const flag = await db.query(`SELECT value FROM public.rec_config WHERE key='age_gate_enforced'`);
    assert.equal(flag.rows[0].value, false);
    // RPC grants: authenticated only, prune is service-role only.
    const prune = await db.query(
      `SELECT has_function_privilege('authenticated','public.prune_impressions()','EXECUTE') AS allowed`);
    assert.equal(prune.rows[0].allowed, false);
  } finally { await db.close(); }
});

test('record_impressions: validation, dedupe, seen materialization, integrity caps', async () => {
  const db = await setup();
  try {
    const events = JSON.stringify([
      { post_id: post(1), surface: 'home', kind: 'seen', dwell_ms: 900, position: 0, client_event_id: eventId(1) },
      { post_id: post(1), surface: 'home', kind: 'seen', dwell_ms: 900, position: 0, client_event_id: eventId(1) }, // duplicate id
      { post_id: post(9), surface: 'home', kind: 'seen', client_event_id: eventId(2) }, // draft: dropped
      { post_id: post(5), surface: 'bogus', kind: 'seen', client_event_id: eventId(3) }, // bad surface
      { post_id: 'not-a-uuid', surface: 'home', kind: 'seen', client_event_id: eventId(4) },
      { post_id: post(6), surface: 'home', kind: 'engaged', client_event_id: eventId(5) },
      { post_id: post(5), surface: 'home', kind: 'rendered', client_event_id: eventId(6) }
    ]);
    const [out] = await rpc(db, viewer, `SELECT public.record_impressions($1::jsonb) AS r`, [events]);
    assert.equal(out.r.accepted, 3); // seen(1), engaged(6), rendered(5)
    // Retry is idempotent.
    const [retry] = await rpc(db, viewer, `SELECT public.record_impressions($1::jsonb) AS r`, [events]);
    assert.equal(retry.r.accepted, 0);
    const seen = await db.query(
      `SELECT post_id, seen_count, engaged FROM public.user_seen_posts WHERE user_id='${viewer}' ORDER BY post_id`);
    const byId = new Map(seen.rows.map(r => [r.post_id, r]));
    assert.equal(byId.get(post(1)).seen_count, 1);
    assert.equal(byId.get(post(6)).engaged, true);
    assert.equal(byId.has(post(5)), false, 'rendered must not mark seen');
    // Fabricated repeats within the hour cannot inflate seen_count.
    const spam = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({
      post_id: post(1), surface: 'home', kind: 'seen', client_event_id: eventId(20 + i)
    })));
    await rpc(db, viewer, `SELECT public.record_impressions($1::jsonb) AS r`, [spam]);
    const after = await db.query(
      `SELECT seen_count FROM public.user_seen_posts WHERE user_id='${viewer}' AND post_id='${post(1)}'`);
    assert.equal(after.rows[0].seen_count, 1);
    // Batch cap + auth required.
    await assert.rejects(
      rpc(db, viewer, `SELECT public.record_impressions($1::jsonb)`,
        [JSON.stringify(Array.from({ length: 51 }, () => ({})))]), /batch_too_large/);
    await assert.rejects(
      rpc(db, null, `SELECT public.record_impressions('[]'::jsonb)`), /not_signed_in/);
  } finally { await db.close(); }
});

test('get_home_candidates: seen/hidden/block exclusion, own exception, recycling tier, source filter', async () => {
  const db = await setup();
  try {
    // Seed state: post2 backfilled seen, post5 hidden, post6 engaged-seen,
    // post7 seen 100 days ago unengaged (recycling), post3 own (also seen).
    await db.exec(`
      INSERT INTO public.user_hidden_posts VALUES ('${viewer}','${post(5)}');
      INSERT INTO public.user_seen_posts(user_id,post_id,engaged) VALUES ('${viewer}','${post(6)}',true);
      INSERT INTO public.user_seen_posts(user_id,post_id,first_seen_at,last_seen_at)
        VALUES ('${viewer}','${post(7)}', now()-interval '100 days', now()-interval '100 days');
      INSERT INTO public.user_seen_posts(user_id,post_id) VALUES ('${viewer}','${post(3)}');
    `);
    const rows = await rpc(db, viewer,
      `SELECT post_id, tier FROM public.get_home_candidates(100, NULL, 'composer')`);
    const ids = rows.map(r => r.post_id);
    assert.ok(ids.includes(post(1)), 'unseen included');
    assert.ok(ids.includes(post(3)), 'own post included even when seen');
    assert.ok(ids.includes(post(8)), 'adult-rated included while gate flag off / unknown age');
    assert.ok(!ids.includes(post(2)), 'seen excluded');
    assert.ok(!ids.includes(post(4)), 'blocked author excluded');
    assert.ok(!ids.includes(post(5)), 'hidden excluded');
    assert.ok(!ids.includes(post(6)), 'engaged-seen excluded from Home');
    assert.ok(!ids.includes(post(9)), 'draft excluded');
    assert.ok(!ids.includes(post(10)), 'studio source excluded from composer pool');
    assert.ok(!ids.includes(post(11)), 'only_me never recommended to others');
    assert.ok(!ids.includes(post(12)), 'followers post without approved edge excluded');
    const recycled = rows.find(r => r.post_id === post(7));
    assert.equal(recycled.tier, 1, 'seen >90d unengaged recycles at tier 1');
    assert.equal(rows[rows.length - 1].post_id, post(7), 'recycling tier sorts last');
    // Response carries no private signals: ids + tier + created_at only.
    assert.deepEqual(Object.keys(rows[0]).sort(), ['post_id', 'tier']);
    await assert.rejects(rpc(db, null, `SELECT * FROM public.get_home_candidates(10,NULL,'composer')`),
      /not_signed_in/);
  } finally { await db.close(); }
});

test('age gate hook: teen filtered only when enforcement flag on; unknown-age unaffected (D1/D4)', async () => {
  const db = await setup();
  try {
    await db.exec(`UPDATE public.rec_config SET value='true'::jsonb WHERE key='age_gate_enforced'`);
    const teenRows = await rpc(db, teen,
      `SELECT post_id FROM public.get_home_candidates(100, NULL, 'composer')`);
    assert.ok(!teenRows.some(r => r.post_id === post(8)), 'teen must not receive adult-rated');
    assert.ok(!teenRows.some(r => r.post_id === post(1)), 'teen must not receive unclassified while enforced');
    const unknownRows = await rpc(db, viewer,
      `SELECT post_id FROM public.get_home_candidates(100, NULL, 'composer')`);
    assert.ok(unknownRows.some(r => r.post_id === post(8)),
      'unknown-age keeps adult-equivalent content eligibility (D1)');
  } finally { await db.close(); }
});

test('hide/unhide round-trip', async () => {
  const db = await setup();
  try {
    await rpc(db, viewer, `SELECT public.hide_post($1::uuid)`, [post(1)]);
    let rows = await rpc(db, viewer, `SELECT post_id FROM public.get_home_candidates(100,NULL,'composer')`);
    assert.ok(!rows.some(r => r.post_id === post(1)));
    await rpc(db, viewer, `SELECT public.unhide_post($1::uuid)`, [post(1)]);
    rows = await rpc(db, viewer, `SELECT post_id FROM public.get_home_candidates(100,NULL,'composer')`);
    assert.ok(rows.some(r => r.post_id === post(1)));
  } finally { await db.close(); }
});

test('client reporter: batching, dedupe, guest drop, offline queue', async () => {
  const source = await readFile(new URL('../impression-reporter.js', import.meta.url), 'utf8');
  const store = new Map();
  const calls = [];
  let session = { user: { id: viewer } };
  const window = {
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v))
    },
    crypto: globalThis.crypto,
    sb: {
      auth: { getSession: async () => ({ data: { session } }) },
      rpc: async (name, args) => { calls.push([name, args]); return { data: { accepted: args.p_events.length }, error: null }; }
    },
    addEventListener: () => {}
  };
  const context = vm.createContext({
    window, document: { addEventListener: () => {}, visibilityState: 'visible' },
    setTimeout, clearTimeout, console
  });
  window.window = window;
  vm.runInContext(source, context);
  const R = window.FreeUpperImpressions;
  assert.equal(R.seen(post(1), { surface: 'home', dwellMs: 600 }), true);
  assert.equal(R.seen(post(1), { surface: 'home', dwellMs: 600 }), false, 'session dedupe');
  assert.equal(R.report(post(2), 'bogus-kind'), false);
  assert.equal(R.opened(post(2)), true);
  await R.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'record_impressions');
  assert.equal(calls[0][1].p_events.length, 2);
  assert.ok(calls[0][1].p_events.every(e => e.client_event_id && e.session_id));
  assert.equal(R._queueLength(), 0);
  // Guest: queue dropped, nothing sent (D9).
  session = null;
  R.seen(post(3));
  await R.flush();
  assert.equal(calls.length, 1, 'guest events never sent');
  assert.equal(R._queueLength(), 0);
});

test('client wiring: v6 preserved, candidates with fallback, reporter precached', async () => {
  const [posts, index, render, sw] = await Promise.all([
    readFile(new URL('../posts.js', import.meta.url), 'utf8'),
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../index-render.js', import.meta.url), 'utf8'),
    readFile(new URL('../service-worker.js', import.meta.url), 'utf8')
  ]);
  assert.match(posts, /get_home_candidates/);
  assert.match(posts, /candidatePosts !== null \? Promise\.resolve\(candidatePosts\) : loadAllPosts/);
  assert.match(index, /loadFeedWithReposts\(0, 100, 'composer'\)/);
  assert.match(index, /impression-reporter\.js\?v=rec-phase1-v1/);
  assert.match(index, /_shuffleHomeOnce = !getCurrentUser\(\)\.isLoggedIn/);
  assert.match(render, /FreeUpperImpressions\.seen\(postId/);
  assert.match(sw, /APP_VERSION = '2\.4\.2'/);
  assert.match(sw, /freeupper-pwa-v59-recommendation-phase1-v1/);
  assert.match(sw, /impression-reporter\.js\?v=rec-phase1-v1/);
});
