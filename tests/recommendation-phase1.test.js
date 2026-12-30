import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { PGlite } from '@electric-sql/pglite';

// Recommendation Engine Phase 1: seen exclusion + impression logging.
// Disposable PGlite only — never connects to hosted Supabase. The stub
// schema mirrors verified production shapes (2026-12-27 read-only
// verification): all three block tables (blocks / user_blocks /
// blocked_users), privacy_v2 approved-edge semantics (active follow +
// follow_approvals row + not suspended + public-or-owner-approval),
// restrictive visibility gates, suspended/hide-all authors, and the
// permanent/verification readable functions exactly as deployed
// (verification_owner_active is currently a false stub in production,
// so verification posts are unreadable until that feature activates).

const migration = await readFile(
  new URL('../supabase/migrations/20261227210000_recommendation_phase1_seen.sql', import.meta.url),
  'utf8'
);

const viewer = '00000000-0000-4000-8000-000000000001';
const author = '00000000-0000-4000-8000-000000000002';
const teen = '00000000-0000-4000-8000-000000000003';
const privateAuthor = '00000000-0000-4000-8000-000000000005';
const suspendedAuthor = '00000000-0000-4000-8000-000000000006';
const hideAllAuthor = '00000000-0000-4000-8000-000000000007';
const blockAuthor = n => `00000000-0000-4000-8000-00000000001${n}`; // 11..16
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
      id uuid PRIMARY KEY, user_id uuid NOT NULL, source text NOT NULL DEFAULT 'composer',
      visibility text DEFAULT 'public', publishing_state text NOT NULL DEFAULT 'published',
      is_hidden boolean DEFAULT false, is_deleted boolean DEFAULT false,
      created_at timestamptz DEFAULT now());
    -- Production block tables, exact columns.
    CREATE TABLE public.blocks(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      blocker_id uuid NOT NULL, blocked_id uuid NOT NULL, created_at timestamptz);
    CREATE TABLE public.user_blocks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      blocker_id uuid, blocked_id uuid, created_at timestamptz);
    CREATE TABLE public.blocked_users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      blocker_id uuid, blocked_id uuid, reason text, created_at timestamptz);
    CREATE TABLE public.post_views(
      user_id uuid, post_id uuid, session_id text, viewed_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY, date_of_birth date);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, dob date,
      is_private boolean DEFAULT false, suspended boolean DEFAULT false,
      hide_all_posts boolean DEFAULT false);
    CREATE TABLE public.follows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      follower_id uuid, following_id uuid, status text, created_at timestamptz);
    -- Engagement corroboration tables, production columns.
    CREATE TABLE public.post_likes(post_id uuid, user_id uuid, created_at timestamptz DEFAULT now());
    CREATE TABLE public.comments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id uuid, user_id uuid, parent_id uuid, message text,
      is_deleted boolean DEFAULT false, created_at timestamptz DEFAULT now());
    CREATE TABLE public.bookmarks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid, post_id uuid, created_at timestamptz DEFAULT now());
    CREATE TABLE public.reposts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id uuid, user_id uuid, comment text, created_at timestamptz DEFAULT now());
    CREATE TABLE public.shares(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid, post_id uuid, platform text, created_at timestamptz DEFAULT now());
    -- privacy_v2_private, production shapes + function semantics.
    CREATE SCHEMA privacy_v2_private;
    CREATE TABLE privacy_v2_private.follow_approvals(
      follower_id uuid, following_id uuid, approval_kind text,
      approved_by uuid, approved_at timestamptz);
    CREATE TABLE privacy_v2_private.post_deletions(
      post_id uuid, owner_id uuid, deleted_at timestamptz,
      purge_after timestamptz, permanent boolean,
      previous_state text, previous_hidden boolean);
    CREATE TABLE privacy_v2_private.verification_posts(
      post_id uuid, owner_id uuid, created_at timestamptz,
      expires_at timestamptz, retired_at timestamptz);
    CREATE FUNCTION privacy_v2_private.approved_edge(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT $1 IS NOT NULL AND $2 IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.follows f
        JOIN public.profiles p ON p.id = f.following_id
        JOIN privacy_v2_private.follow_approvals a
          ON a.follower_id = f.follower_id AND a.following_id = f.following_id
        WHERE f.follower_id = $1 AND f.following_id = $2
          AND f.status = 'active' AND p.suspended = false
          AND (p.is_private = false OR a.approval_kind = 'owner')) $$;
    CREATE FUNCTION privacy_v2_private.author_not_suspended(uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
      $$ SELECT EXISTS (SELECT 1 FROM public.profiles p
           WHERE p.id = $1 AND p.suspended IS FALSE) $$;
    CREATE FUNCTION privacy_v2_private.verification_owner_active(uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
      $$ SELECT false $$;
    CREATE FUNCTION privacy_v2_private.verification_post_active(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT privacy_v2_private.verification_owner_active($2)
        AND EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts
          WHERE post_id = $1 AND owner_id = $2
            AND retired_at IS NULL AND expires_at > now()) $$;
    CREATE FUNCTION public.privacy_v2_approved_edge(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND auth.uid() IN ($1, $2)
        AND privacy_v2_private.approved_edge($1, $2) $$;
    CREATE FUNCTION public.permanent_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM privacy_v2_private.post_deletions d
        WHERE d.post_id = $1 AND d.owner_id = auth.uid()
          AND $2 = auth.uid() AND d.permanent) $$;
    CREATE FUNCTION public.verification_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND (
        NOT EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts WHERE post_id = $1)
        OR privacy_v2_private.verification_post_active($1, $2)) $$;
    CREATE FUNCTION public.my_age_band() RETURNS text LANGUAGE sql STABLE
      SECURITY DEFINER SET search_path = '' AS $$
      SELECT CASE WHEN dob IS NULL THEN 'unknown'
        WHEN dob > current_date - interval '13 years' THEN 'under_13'
        WHEN dob > current_date - interval '18 years' THEN 'teen'
        ELSE 'adult' END
      FROM (SELECT COALESCE(s.date_of_birth, p.dob) AS dob
            FROM public.profiles p LEFT JOIN public.profile_setup s ON s.user_id = p.id
            WHERE p.id = auth.uid()) x $$;
  `);
  const users = [viewer, author, teen, privateAuthor, suspendedAuthor, hideAllAuthor,
    ...[1, 2, 3, 4, 5, 6].map(blockAuthor)];
  await db.exec(`
    INSERT INTO auth.users VALUES ${users.map(u => `('${u}')`).join(',')};
    INSERT INTO public.profiles(id) VALUES ${users.map(u => `('${u}')`).join(',')};
    UPDATE public.profiles SET dob = current_date - interval '15 years' WHERE id = '${teen}';
    UPDATE public.profiles SET is_private = true WHERE id = '${privateAuthor}';
    UPDATE public.profiles SET suspended = true WHERE id = '${suspendedAuthor}';
    UPDATE public.profiles SET hide_all_posts = true WHERE id = '${hideAllAuthor}';
  `);
  // Posts: 1 unseen, 2 backfill-seen, 3 own, 5 hidden-by-viewer,
  // 6 engaged-seen, 7 recycled, 8 adult-rated, 9 draft, 10 studio,
  // 11 only_me, 12 followers-no-edge, 13 own draft, 14 own deleted,
  // 15 own hidden, 18 private-author public (approved edge),
  // 19 private-author followers (approved edge), 20-25 block tables
  // both directions, 26 friends mutual, 27 suspended author,
  // 28 hide-all author, 29 verification, 30 own verification,
  // 31 own permanently-deleted, 32 teen own adult-rated, 33 general.
  await db.exec(`
    INSERT INTO public.posts(id,user_id,created_at) VALUES
      ('${post(1)}','${author}', now() - interval '1 hour'),
      ('${post(2)}','${author}', now() - interval '2 hours'),
      ('${post(3)}','${viewer}', now() - interval '3 hours'),
      ('${post(5)}','${author}', now() - interval '5 hours'),
      ('${post(6)}','${author}', now() - interval '6 hours'),
      ('${post(7)}','${author}', now() - interval '7 hours'),
      ('${post(8)}','${author}', now() - interval '8 hours'),
      ('${post(10)}','${author}', now() - interval '10 hours'),
      ('${post(18)}','${privateAuthor}', now() - interval '18 hours'),
      ('${post(27)}','${suspendedAuthor}', now() - interval '27 hours'),
      ('${post(28)}','${hideAllAuthor}', now() - interval '28 hours'),
      ('${post(29)}','${author}', now() - interval '29 hours'),
      ('${post(30)}','${viewer}', now() - interval '30 hours'),
      ('${post(31)}','${viewer}', now() - interval '31 hours'),
      ('${post(32)}','${teen}', now() - interval '32 hours'),
      ('${post(33)}','${author}', now() - interval '33 hours');
    INSERT INTO public.posts(id,user_id,publishing_state) VALUES
      ('${post(9)}','${author}','draft'), ('${post(13)}','${viewer}','draft');
    INSERT INTO public.posts(id,user_id,is_deleted) VALUES ('${post(14)}','${viewer}',true);
    INSERT INTO public.posts(id,user_id,is_hidden) VALUES ('${post(15)}','${viewer}',true);
    UPDATE public.posts SET source='studio' WHERE id='${post(10)}';
    INSERT INTO public.posts(id,user_id,visibility) VALUES
      ('${post(11)}','${author}','only_me'),
      ('${post(12)}','${teen}','followers'),
      ('${post(19)}','${privateAuthor}','followers'),
      ('${post(26)}','${author}','friends');
    -- Block tables: every table, both directions.
    INSERT INTO public.posts(id,user_id) VALUES
      ('${post(20)}','${blockAuthor(1)}'), ('${post(21)}','${blockAuthor(2)}'),
      ('${post(22)}','${blockAuthor(3)}'), ('${post(23)}','${blockAuthor(4)}'),
      ('${post(24)}','${blockAuthor(5)}'), ('${post(25)}','${blockAuthor(6)}');
    INSERT INTO public.blocks(blocker_id,blocked_id) VALUES
      ('${viewer}','${blockAuthor(1)}'), ('${blockAuthor(2)}','${viewer}');
    INSERT INTO public.user_blocks(blocker_id,blocked_id) VALUES
      ('${viewer}','${blockAuthor(3)}'), ('${blockAuthor(4)}','${viewer}');
    INSERT INTO public.blocked_users(blocker_id,blocked_id) VALUES
      ('${viewer}','${blockAuthor(5)}'), ('${blockAuthor(6)}','${viewer}');
    -- Approved edges: viewer->privateAuthor (owner approval, private),
    -- viewer<->author mutual (friends post 26).
    INSERT INTO public.follows(follower_id,following_id,status) VALUES
      ('${viewer}','${privateAuthor}','active'),
      ('${viewer}','${author}','active'),
      ('${author}','${viewer}','active');
    INSERT INTO privacy_v2_private.follow_approvals(follower_id,following_id,approval_kind) VALUES
      ('${viewer}','${privateAuthor}','owner'),
      ('${viewer}','${author}','owner'),
      ('${author}','${viewer}','owner');
    INSERT INTO privacy_v2_private.verification_posts(post_id,owner_id,expires_at) VALUES
      ('${post(29)}','${author}', now() + interval '1 day'),
      ('${post(30)}','${viewer}', now() + interval '1 day');
    INSERT INTO privacy_v2_private.post_deletions(post_id,owner_id,permanent) VALUES
      ('${post(31)}','${viewer}',true);
    INSERT INTO public.post_views VALUES ('${viewer}','${post(2)}', now() - interval '1 day');
  `);
  await db.exec(migration);
  await db.exec(`
    UPDATE public.posts SET age_rating='adult' WHERE id IN ('${post(8)}','${post(32)}');
    UPDATE public.posts SET age_rating='general' WHERE id='${post(33)}';
  `);
  return db;
}

async function asUser(db, user, sql, params = []) {
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [user || '']);
  return db.query(sql, params);
}
const rpc = (db, user, sql, params) => asUser(db, user, sql, params).then(r => r.rows);
const candidates = async (db, user = viewer) =>
  (await rpc(db, user, `SELECT post_id, tier FROM public.get_home_candidates(150, NULL, 'composer')`));
const record = async (db, user, events) =>
  (await rpc(db, user, `SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify(events)]))[0].r;

test('migration: RLS-locked tables, no client grants, backfill from post_views', async () => {
  const db = await setup();
  try {
    for (const table of ['post_impressions', 'user_seen_posts', 'user_hidden_posts',
      'rec_config', 'rec_candidate_deliveries', 'rec_local_seen_imports']) {
      const { rows } = await db.query(
        `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${table}'::regclass`);
      assert.equal(rows[0].relrowsecurity, true, table);
      for (const role of ['anon', 'authenticated']) {
        const grant = await db.query(
          `SELECT has_table_privilege($1, 'public.${table}', 'SELECT') AS allowed`, [role]);
        assert.equal(grant.rows[0].allowed, false, `${role} must not read ${table}`);
      }
    }
    for (const fn of ['rec_blocked_between(uuid,uuid)', 'rec_post_readable(uuid,uuid)']) {
      const grant = await db.query(
        `SELECT has_function_privilege('authenticated','public.${fn}','EXECUTE') AS allowed`);
      assert.equal(grant.rows[0].allowed, false, `${fn} must not be client-callable`);
    }
    const seen = await db.query(
      `SELECT post_id FROM public.user_seen_posts WHERE user_id='${viewer}'`);
    assert.deepEqual(seen.rows.map(r => r.post_id), [post(2)]);
    const flag = await db.query(`SELECT value FROM public.rec_config WHERE key='age_gate_enforced'`);
    assert.equal(flag.rows[0].value, false);
    const prune = await db.query(
      `SELECT has_function_privilege('authenticated','public.prune_impressions()','EXECUTE') AS allowed`);
    assert.equal(prune.rows[0].allowed, false);
  } finally { await db.close(); }
});

test('candidates: all three block tables both directions, hard gates incl. own posts', async () => {
  const db = await setup();
  try {
    await db.exec(`
      INSERT INTO public.user_hidden_posts VALUES ('${viewer}','${post(5)}');
      INSERT INTO public.user_seen_posts(user_id,post_id,engaged) VALUES ('${viewer}','${post(6)}',true);
      INSERT INTO public.user_seen_posts(user_id,post_id,first_seen_at,last_seen_at)
        VALUES ('${viewer}','${post(7)}', now()-interval '100 days', now()-interval '100 days');
      INSERT INTO public.user_seen_posts(user_id,post_id) VALUES ('${viewer}','${post(3)}');
    `);
    const rows = await candidates(db);
    const ids = rows.map(r => r.post_id);
    assert.ok(ids.includes(post(1)), 'unseen included');
    assert.ok(ids.includes(post(3)), 'own published included even when seen');
    assert.ok(ids.includes(post(18)), 'private author public post with approved edge');
    assert.ok(ids.includes(post(19)), 'followers post with approved edge');
    assert.ok(ids.includes(post(26)), 'friends post with mutual approved edges');
    for (const n of [20, 21, 22, 23, 24, 25]) {
      assert.ok(!ids.includes(post(n)), `blocked author post ${n} excluded (all tables, both directions)`);
    }
    assert.ok(!ids.includes(post(2)), 'seen excluded');
    assert.ok(!ids.includes(post(5)), 'hidden excluded');
    assert.ok(!ids.includes(post(6)), 'engaged-seen excluded');
    assert.ok(!ids.includes(post(9)), 'draft excluded');
    assert.ok(!ids.includes(post(10)), 'studio source excluded');
    assert.ok(!ids.includes(post(11)), 'only_me never recommended to others');
    assert.ok(!ids.includes(post(12)), 'followers without approved edge excluded');
    // Finding 3: own-post exception never waives hard conditions.
    assert.ok(!ids.includes(post(13)), 'own draft NEVER in candidate pool');
    assert.ok(!ids.includes(post(14)), 'own deleted NEVER in candidate pool');
    assert.ok(!ids.includes(post(15)), 'own hidden NEVER in candidate pool');
    assert.ok(!ids.includes(post(30)), 'own verification post excluded while inactive');
    assert.ok(!ids.includes(post(31)), 'own permanently-deleted excluded');
    assert.ok(!ids.includes(post(27)), 'suspended author excluded');
    assert.ok(!ids.includes(post(28)), 'hide-all author excluded');
    assert.ok(!ids.includes(post(29)), 'verification post excluded while inactive');
    const recycled = rows.find(r => r.post_id === post(7));
    assert.equal(recycled.tier, 1, 'seen >90d unengaged recycles at tier 1');
    assert.equal(rows[rows.length - 1].post_id, post(7), 'recycling tier sorts last');
    assert.deepEqual(Object.keys(rows[0]).sort(), ['post_id', 'tier']);
    // Delivery log recorded exactly the returned ids for this user.
    const deliveries = await db.query(
      `SELECT post_id FROM public.rec_candidate_deliveries WHERE user_id='${viewer}'`);
    assert.deepEqual(deliveries.rows.map(r => r.post_id).sort(), [...ids].sort());
    await assert.rejects(candidates(db, null), /not_signed_in/);
  } finally { await db.close(); }
});

test('record_impressions: delivery validation, meaningful view, corroborated engagement', async () => {
  const db = await setup();
  try {
    // Fake feed impressions for a never-delivered post are rejected.
    let out = await record(db, viewer, [
      { post_id: post(1), surface: 'home', kind: 'rendered', client_event_id: eventId(1) },
      { post_id: post(1), surface: 'home', kind: 'seen', dwell_ms: 900, client_event_id: eventId(2) }
    ]);
    assert.equal(out.accepted, 0, 'undelivered home rendered/seen rejected');

    await candidates(db); // delivers post 1 (and others) to viewer

    // Seen without prior rendered, and seen with too-short dwell: rejected.
    out = await record(db, viewer, [
      { post_id: post(1), surface: 'home', kind: 'seen', dwell_ms: 900, client_event_id: eventId(3) },
      { post_id: post(33), surface: 'home', kind: 'rendered', client_event_id: eventId(4) },
      { post_id: post(33), surface: 'home', kind: 'seen', dwell_ms: 100, client_event_id: eventId(5) }
    ]);
    assert.equal(out.accepted, 1, 'only rendered accepted; seen ordering/dwell enforced');

    // Rendered then seen in one batch (client queue order) works.
    const batch = [
      { post_id: post(1), surface: 'home', kind: 'rendered', position: 0, client_event_id: eventId(6) },
      { post_id: post(1), surface: 'home', kind: 'seen', dwell_ms: 900, position: 0, client_event_id: eventId(7) },
      { post_id: post(1), surface: 'home', kind: 'rendered', client_event_id: eventId(8) }, // dup rendered/hr
      { post_id: post(9), surface: 'home', kind: 'seen', dwell_ms: 900, client_event_id: eventId(9) }, // draft
      { post_id: post(13), surface: 'profile', kind: 'opened', client_event_id: eventId(10) }, // own draft
      { post_id: 'not-a-uuid', surface: 'home', kind: 'seen', dwell_ms: 900, client_event_id: eventId(11) }
    ];
    out = await record(db, viewer, batch);
    assert.equal(out.accepted, 2, 'rendered+seen accepted, rest dropped');
    out = await record(db, viewer, batch);
    assert.equal(out.accepted, 0, 'retry idempotent (client_event_id dedupe)');

    // Engagement: no action / uncorroborated action rejected; real like accepted.
    out = await record(db, viewer, [
      { post_id: post(1), surface: 'home', kind: 'engaged', client_event_id: eventId(12) },
      { post_id: post(1), surface: 'home', kind: 'engaged', action: 'like', client_event_id: eventId(13) }
    ]);
    assert.equal(out.accepted, 0, 'engaged requires corroborating interaction row');
    await db.exec(`INSERT INTO public.post_likes(post_id,user_id) VALUES ('${post(1)}','${viewer}')`);
    out = await record(db, viewer, [
      { post_id: post(1), surface: 'home', kind: 'engaged', action: 'like', client_event_id: eventId(14) },
      { post_id: post(1), surface: 'home', kind: 'engaged', action: 'comment', client_event_id: eventId(15) }
    ]);
    assert.equal(out.accepted, 1, 'corroborated like accepted, uncorroborated comment rejected');

    // Non-feed opened path: readable public post ok; private/blocked/draft not.
    out = await record(db, viewer, [
      { post_id: post(33), surface: 'shared', kind: 'opened', client_event_id: eventId(16) },
      { post_id: post(11), surface: 'profile', kind: 'opened', client_event_id: eventId(17) },
      { post_id: post(20), surface: 'profile', kind: 'opened', client_event_id: eventId(18) },
      { post_id: post(24), surface: 'search', kind: 'opened', client_event_id: eventId(19) }
    ]);
    assert.equal(out.accepted, 1, 'opened only for readable, unblocked posts');

    const seen = await db.query(
      `SELECT post_id, seen_count, engaged FROM public.user_seen_posts WHERE user_id='${viewer}' ORDER BY post_id`);
    const byId = new Map(seen.rows.map(r => [r.post_id, r]));
    assert.equal(byId.get(post(1)).seen_count, 1);
    assert.equal(byId.get(post(1)).engaged, true);
    assert.equal(byId.has(post(33)), true, 'opened materializes seen');
    const deliveredFlags = await db.query(
      `SELECT kind, delivered FROM public.post_impressions WHERE user_id='${viewer}' ORDER BY id`);
    assert.ok(deliveredFlags.rows.filter(r => r.kind === 'seen').every(r => r.delivered),
      'feed seen events are delivery-backed');

    await assert.rejects(
      record(db, viewer, Array.from({ length: 51 }, () => ({}))), /batch_too_large/);
    await assert.rejects(record(db, null, []), /not_signed_in/);
  } finally { await db.close(); }
});

test('record_impressions: hourly cap truncates batch and lock serializes concurrency', async () => {
  const db = await setup();
  try {
    // The advisory transaction lock is the concurrency guard: prove it
    // is taken and held for the whole transaction (a concurrent batch
    // for the same user must wait, then recount under the lock).
    assert.match(migration, /pg_advisory_xact_lock\(hashtext\('record_impressions:' \|\| v_user::text\)\)/);
    await asUser(db, viewer, 'BEGIN');
    await record(db, viewer, [
      { post_id: post(33), surface: 'shared', kind: 'opened', client_event_id: eventId(30) }
    ]);
    const locks = await db.query(
      `SELECT count(*)::int AS n FROM pg_locks
       WHERE locktype='advisory' AND granted AND pid = pg_backend_pid()`);
    assert.ok(locks.rows[0].n >= 1, 'advisory lock held inside transaction');
    await db.query('COMMIT');

    // Fill to 595 accepted this hour, then a 20-event batch must be
    // truncated at exactly 600 (no overshoot), next batch fully limited.
    await db.exec(`
      INSERT INTO public.post_impressions(user_id,post_id,surface,kind,client_event_id)
      SELECT '${viewer}', '${post(1)}', 'home', 'rendered',
        ('00000000-0000-4000-8000-f0000000' || lpad(to_hex(g), 4, '0'))::uuid
      FROM generate_series(1, 594) g;
      INSERT INTO public.posts(id,user_id)
      SELECT ('00000000-0000-4000-8000-0000000003' || lpad(to_hex(g), 2, '0'))::uuid, '${author}'
      FROM generate_series(1, 20) g;
    `);
    const bulkPost = n => `00000000-0000-4000-8000-0000000003${n.toString(16).padStart(2, '0')}`;
    const events = Array.from({ length: 20 }, (_, i) => ({
      post_id: bulkPost(i + 1), surface: 'shared', kind: 'opened',
      client_event_id: eventId(40 + i)
    }));
    const out = await record(db, viewer, events);
    assert.equal(out.accepted, 5, 'batch truncated at the 600/hour cap');
    assert.equal(out.rate_limited, true);
    const again = await record(db, viewer, events.slice(5, 10).map((e, i) => ({
      ...e, client_event_id: eventId(70 + i)
    })));
    assert.equal(again.accepted, 0);
    assert.equal(again.rate_limited, true);
    const total = await db.query(
      `SELECT count(*)::int AS n FROM public.post_impressions
       WHERE user_id='${viewer}' AND created_at > now() - interval '1 hour'`);
    assert.equal(total.rows[0].n, 600, 'cap is exact, never overshot');
  } finally { await db.close(); }
});

test('import_local_seen: one-time, capped, skips own/draft/blocked', async () => {
  const db = await setup();
  try {
    const [out] = await rpc(db, viewer,
      `SELECT public.import_local_seen($1::uuid[], $2::uuid[]) AS r`,
      [[post(1), post(3), post(9), post(20)], [post(33), post(13)]]);
    assert.equal(out.r.status, 'imported');
    assert.equal(out.r.seen_imported, 1, 'only readable published non-own unblocked seen imported');
    assert.equal(out.r.hidden_imported, 1, 'own draft hidden import skipped');
    const [again] = await rpc(db, viewer,
      `SELECT public.import_local_seen($1::uuid[], $2::uuid[]) AS r`,
      [[post(33)], []]);
    assert.equal(again.r.status, 'already_imported');
    const ids = (await candidates(db)).map(r => r.post_id);
    assert.ok(!ids.includes(post(1)), 'imported seen excluded from candidates');
    assert.ok(!ids.includes(post(33)), 'imported hidden excluded from candidates');
  } finally { await db.close(); }
});

test('age gate hook: teen filtered only when flag on; no own-post waiver; unknown unaffected', async () => {
  const db = await setup();
  try {
    await db.exec(`UPDATE public.rec_config SET value='true'::jsonb WHERE key='age_gate_enforced'`);
    const teenIds = (await candidates(db, teen)).map(r => r.post_id);
    assert.ok(!teenIds.includes(post(8)), 'teen must not receive adult-rated');
    assert.ok(!teenIds.includes(post(1)), 'teen must not receive unclassified while enforced');
    assert.ok(!teenIds.includes(post(32)), 'teen own adult-rated post gets no waiver');
    assert.ok(teenIds.includes(post(33)), 'teen receives general-rated');
    const unknownIds = (await candidates(db, viewer)).map(r => r.post_id);
    assert.ok(unknownIds.includes(post(8)), 'unknown-age keeps adult-equivalent eligibility (D1)');
  } finally { await db.close(); }
});

test('hide/unhide round-trip; draft hide is not an existence oracle', async () => {
  const db = await setup();
  try {
    await rpc(db, viewer, `SELECT public.hide_post($1::uuid)`, [post(1)]);
    assert.ok(!(await candidates(db)).some(r => r.post_id === post(1)));
    await rpc(db, viewer, `SELECT public.unhide_post($1::uuid)`, [post(1)]);
    assert.ok((await candidates(db)).some(r => r.post_id === post(1)));
    await assert.rejects(rpc(db, viewer, `SELECT public.hide_post($1::uuid)`, [post(9)]),
      /post_not_found/);
    await assert.rejects(rpc(db, viewer, `SELECT public.hide_post($1::uuid)`, [post(13)]),
      /post_not_found/);
  } finally { await db.close(); }
});

function reporterHarness() {
  return readFile(new URL('../impression-reporter.js', import.meta.url), 'utf8').then(source => {
    const store = new Map([['freeupper_impression_queue_v1', JSON.stringify([{ post_id: post(1) }])]]);
    const calls = [];
    let session = { user: { id: viewer } };
    let rpcError = null;
    const window = {
      localStorage: {
        getItem: k => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k)
      },
      location: { pathname: '/index.html', search: '' },
      crypto: globalThis.crypto,
      sb: {
        auth: { getSession: async () => ({ data: { session } }) },
        rpc: async (name, args) => {
          calls.push([name, args, session?.user?.id]);
          return rpcError ? { data: null, error: rpcError }
            : { data: { accepted: args.p_events?.length ?? 0 }, error: null };
        }
      },
      addEventListener: () => {}
    };
    const context = vm.createContext({
      window, document: { addEventListener: () => {}, visibilityState: 'visible' },
      setTimeout, clearTimeout, console
    });
    window.window = window;
    vm.runInContext(source, context);
    return {
      R: window.FreeUpperImpressions, store, calls,
      setSession: s => { session = s; },
      setRpcError: e => { rpcError = e; }
    };
  });
}

test('client reporter: per-user queues, account-switch isolation, guest drop', async () => {
  const { R, store, calls, setSession, setRpcError } = await reporterHarness();
  assert.equal(store.has('freeupper_impression_queue_v1'), false,
    'legacy browser-global queue deleted unattributed');
  R.setUser(viewer);
  assert.equal(R.rendered(post(1), { surface: 'home' }), true);
  assert.equal(R.rendered(post(1), { surface: 'home' }), false, 'session dedupe');
  assert.equal(R.seen(post(1), { surface: 'home', dwellMs: 600 }), true);
  assert.equal(R.engaged(post(1), {}), false, 'engaged without action rejected client-side');
  assert.equal(R.engaged(post(1), { action: 'like' }), true);
  // Offline/RPC failure: viewer's events stay parked under viewer's key.
  setRpcError({ message: 'offline' });
  await R.flush();
  assert.ok(store.has(`freeupper_impression_queue_v2:${viewer}`));
  setRpcError(null);

  // Account switch: author signs in; viewer's parked events must NOT upload.
  const other = author;
  setSession({ user: { id: other } });
  R.setUser(other);
  assert.equal(R._queueLength(), 0, 'new account starts with its own (empty) queue');
  R.rendered(post(33), { surface: 'home' });
  calls.length = 0;
  await R.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], other);
  assert.deepEqual([...calls[0][1].p_events.map(e => e.post_id)], [post(33)],
    "only the signed-in account's events upload");
  assert.ok(store.has(`freeupper_impression_queue_v2:${viewer}`),
    "previous account's queue remains parked, untouched");

  // Viewer returns: their parked queue uploads under viewer.
  setSession({ user: { id: viewer } });
  R.setUser(viewer);
  assert.equal(R._queueLength(), 3);
  calls.length = 0;
  await R.flush();
  assert.equal(calls[0][2], viewer);
  assert.equal(calls[0][1].p_events.length, 3);
  assert.equal(store.has(`freeupper_impression_queue_v2:${viewer}`), false);

  // Logout parks; guest events are dropped, never attributed later.
  R.rendered(post(5), { surface: 'home' });
  setSession(null);
  R.setUser(null);
  await R.flush();
  assert.ok(store.has(`freeupper_impression_queue_v2:${viewer}`), 'logout parks queue');
  R.seen(post(6), { surface: 'home', dwellMs: 600 });
  await R.flush();
  assert.equal(R._queueLength(), 0, 'guest events dropped (D9)');
});

test('client wiring: rendered lifecycle, engagement hooks, v6 preserved, cache v2', async () => {
  const [posts, index, render, sw] = await Promise.all([
    readFile(new URL('../posts.js', import.meta.url), 'utf8'),
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../index-render.js', import.meta.url), 'utf8'),
    readFile(new URL('../service-worker.js', import.meta.url), 'utf8')
  ]);
  assert.match(posts, /get_home_candidates/);
  assert.match(posts, /candidatePosts !== null \? Promise\.resolve\(candidatePosts\) : loadAllPosts/);
  for (const action of ['like', 'comment', 'share', 'bookmark', 'repost']) {
    assert.match(posts, new RegExp(`reportEngaged\\(postId, '${action}'\\)`),
      `engagement hook: ${action}`);
  }
  assert.match(index, /loadFeedWithReposts\(0, 100, 'composer'\)/);
  assert.match(index, /impression-reporter\.js\?v=rec-phase1-v2/);
  assert.match(index, /_shuffleHomeOnce = !getCurrentUser\(\)\.isLoggedIn/);
  assert.match(index, /FreeUpperImpressions\?\.setUser\(/);
  assert.doesNotMatch(index, /FreeUpperImpressions\?\.engaged/,
    'like engagement centralized in posts.js, not double-reported');
  assert.match(render, /FreeUpperImpressions\.rendered\(postId/);
  assert.match(render, /FreeUpperImpressions\.seen\(postId/);
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
  assert.match(sw, /impression-reporter\.js\?v=rec-phase1-v2/);
});
