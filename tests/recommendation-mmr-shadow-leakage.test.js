import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Shadow leakage viewer-context regression. Disposable PGlite only.
// Production-shaped readability: the live rec_post_readable and its
// permanent/verification/approved-edge sub-gates key off auth.uid(),
// so under service-role (auth.uid() NULL) every post reads unreadable
// -- the first-tick leakage_top20=20/20 false count. The fix adds
// rec_post_readable_for(post, viewer) and points only the shadow
// metric at it; serving readability is untouched.
const m1a = await readFile(new URL(
  '../supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql',
  import.meta.url), 'utf8');
const m1b = await readFile(new URL(
  '../supabase/migrations/20261231130000_recommendation_home_mmr_shadow_wiring.sql',
  import.meta.url), 'utf8');
const fix = await readFile(new URL(
  '../supabase/migrations/20261231210000_recommendation_shadow_leakage_viewer_context.sql',
  import.meta.url), 'utf8');

const viewer = '00000000-0000-4000-8000-000000000001';
const friend = '00000000-0000-4000-8000-000000000002';
const stranger = '00000000-0000-4000-8000-000000000003';
const priv = '00000000-0000-4000-8000-000000000004';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const KEY = 'test-hmac-key-at-least-32-characters-long';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA privacy_v2_private;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES
      ('${viewer}'),('${friend}'),('${stranger}'),('${priv}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;

    CREATE TABLE public.profiles(id uuid PRIMARY KEY,
      is_private boolean DEFAULT false, suspended boolean DEFAULT false,
      hide_all_posts boolean DEFAULT false);
    INSERT INTO public.profiles(id, is_private) VALUES
      ('${viewer}', false), ('${friend}', true),
      ('${stranger}', false), ('${priv}', true);
    CREATE TABLE public.posts(id uuid PRIMARY KEY, user_id uuid,
      created_at timestamptz DEFAULT now(), media_type text DEFAULT 'image',
      sound_id uuid, publishing_state text DEFAULT 'published',
      is_deleted boolean DEFAULT false, is_hidden boolean DEFAULT false,
      visibility text DEFAULT 'public');
    CREATE TABLE public.blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.user_blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.blocked_users(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.follows(follower_id uuid, following_id uuid,
      status text DEFAULT 'active', PRIMARY KEY(follower_id, following_id));
    CREATE TABLE privacy_v2_private.follow_approvals(
      follower_id uuid, following_id uuid, approval_kind text,
      PRIMARY KEY(follower_id, following_id));
    CREATE TABLE privacy_v2_private.post_deletions(
      post_id uuid, owner_id uuid, permanent boolean DEFAULT true);
    CREATE TABLE privacy_v2_private.verification_posts(
      post_id uuid PRIMARY KEY, owner_id uuid,
      retired_at timestamptz, expires_at timestamptz);

    -- Approved edges: viewer<->friend mutual (owner-approved);
    -- viewer->priv follow exists but NO owner approval row.
    INSERT INTO public.follows VALUES
      ('${viewer}','${friend}','active'), ('${friend}','${viewer}','active'),
      ('${viewer}','${priv}','active');
    INSERT INTO privacy_v2_private.follow_approvals VALUES
      ('${viewer}','${friend}','owner'), ('${friend}','${viewer}','owner');

    -- Live auth.uid()-gated gates, verbatim semantics.
    CREATE FUNCTION privacy_v2_private.approved_edge(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT $1 IS NOT NULL AND $2 IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.follows f
        JOIN public.profiles p ON p.id = f.following_id
        JOIN privacy_v2_private.follow_approvals a
          ON a.follower_id = f.follower_id AND a.following_id = f.following_id
        WHERE f.follower_id = $1 AND f.following_id = $2
          AND f.status = 'active' AND p.suspended = false
          AND (p.is_private = false OR a.approval_kind = 'owner'))
    $$;
    CREATE FUNCTION public.privacy_v2_approved_edge(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND auth.uid() IN ($1, $2)
        AND privacy_v2_private.approved_edge($1, $2)
    $$;
    CREATE FUNCTION privacy_v2_private.verification_post_active(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts
        WHERE post_id = $1 AND owner_id = $2 AND retired_at IS NULL
          AND expires_at > now())
    $$;
    CREATE FUNCTION public.permanent_post_readable(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM privacy_v2_private.post_deletions d
        WHERE d.post_id = $1 AND d.owner_id = auth.uid()
          AND $2 = auth.uid() AND d.permanent)
    $$;
    CREATE FUNCTION public.verification_post_readable(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT auth.uid() IS NOT NULL AND (
        NOT EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts
                    WHERE post_id = $1)
        OR privacy_v2_private.verification_post_active($1, $2))
    $$;
    CREATE FUNCTION public.rec_permanent_post_readable_for(uuid, uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT $3 IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM privacy_v2_private.post_deletions d
        WHERE d.post_id = $1 AND d.owner_id = $3 AND $2 = $3 AND d.permanent)
    $$;
    CREATE FUNCTION public.rec_verification_post_readable_for(uuid, uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT $3 IS NOT NULL AND (
        NOT EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts
                    WHERE post_id = $1)
        OR privacy_v2_private.verification_post_active($1, $2))
    $$;
    CREATE FUNCTION public.rec_blocked_between(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT $1 IS NOT NULL AND $2 IS NOT NULL AND $1 <> $2 AND (
        EXISTS (SELECT 1 FROM public.blocks b
          WHERE (b.blocker_id=$1 AND b.blocked_id=$2)
             OR (b.blocker_id=$2 AND b.blocked_id=$1))
        OR EXISTS (SELECT 1 FROM public.user_blocks ub
          WHERE (ub.blocker_id=$1 AND ub.blocked_id=$2)
             OR (ub.blocker_id=$2 AND ub.blocked_id=$1))
        OR EXISTS (SELECT 1 FROM public.blocked_users bu
          WHERE (bu.blocker_id=$1 AND bu.blocked_id=$2)
             OR (bu.blocker_id=$2 AND bu.blocked_id=$1)))
    $$;
    -- Live serving readability, untouched by the fix.
    CREATE FUNCTION public.rec_post_readable(uuid, uuid)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = '' AS $$
      SELECT EXISTS (SELECT 1 FROM public.posts p
        JOIN public.profiles author ON author.id = p.user_id
        WHERE p.id = $1 AND p.publishing_state = 'published'
          AND p.is_deleted IS FALSE AND p.is_hidden IS FALSE
          AND author.suspended IS FALSE
          AND COALESCE(author.hide_all_posts, false) = false
          AND public.permanent_post_readable(p.id, p.user_id)
          AND public.verification_post_readable(p.id, p.user_id)
          AND NOT public.rec_blocked_between($2, p.user_id)
          AND (p.user_id = $2
            OR (p.visibility = 'public' AND (author.is_private IS FALSE
                  OR public.privacy_v2_approved_edge($2, p.user_id)))
            OR (p.visibility = 'followers'
                  AND public.privacy_v2_approved_edge($2, p.user_id))
            OR (p.visibility = 'friends'
                  AND public.privacy_v2_approved_edge($2, p.user_id)
                  AND public.privacy_v2_approved_edge(p.user_id, $2))))
    $$;

    CREATE TABLE public.rec_config(key text PRIMARY KEY, value jsonb,
      updated_at timestamptz DEFAULT now());
    CREATE TABLE public.rec_shadow_profiles(
      surface text, tab text DEFAULT '', variant text DEFAULT 'candidate',
      quotas jsonb DEFAULT '{}', weights jsonb DEFAULT '{}',
      seen_policy text DEFAULT 'exclude', old_post_cap int DEFAULT 0,
      enabled boolean DEFAULT false, PRIMARY KEY(surface,tab,variant));
    INSERT INTO public.rec_shadow_profiles VALUES
      ('home','','candidate','{"home":25}',
       '{"affinity":25,"freshness":22}','exclude',4,true);
    CREATE TABLE public.rec_home_cohort_config(
      id boolean PRIMARY KEY DEFAULT true, percent numeric DEFAULT 10,
      allowlist uuid[] DEFAULT '{}', kill_switch_engaged boolean DEFAULT false,
      updated_at timestamptz DEFAULT now());
    INSERT INTO public.rec_home_cohort_config VALUES
      (true,10,ARRAY['${viewer}']::uuid[],false,now());
    CREATE TABLE public.rec_shadow_runs(
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
      surface text DEFAULT 'home', metrics jsonb,
      created_at timestamptz DEFAULT now());
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY,
      home_country_code text);
    CREATE TABLE public.user_interests(user_id uuid, interest_key text,
      dismissed_at timestamptz, PRIMARY KEY(user_id,interest_key));
    CREATE TABLE public.post_location_snapshots(post_id uuid PRIMARY KEY,
      loc_country text);
    CREATE TABLE public.post_impressions(id bigint GENERATED ALWAYS AS
      IDENTITY PRIMARY KEY, user_id uuid, post_id uuid);
    CREATE TABLE public.post_topics(post_id uuid, topic_key text,
      PRIMARY KEY(post_id,topic_key));
    CREATE TABLE public.user_seen_posts(user_id uuid, post_id uuid,
      last_seen_at timestamptz DEFAULT now(), engaged boolean DEFAULT false,
      seen_strength text DEFAULT 'preview', PRIMARY KEY(user_id,post_id));
    CREATE TABLE public.rec_candidate_deliveries(
      user_id uuid, post_id uuid,
      first_delivered_at timestamptz DEFAULT now(),
      last_delivered_at timestamptz DEFAULT now(),
      expires_at timestamptz DEFAULT now()+interval '7 days',
      PRIMARY KEY(user_id,post_id));
    CREATE FUNCTION public.rec_post_candidates_core(
      uuid,text,text,int,text,text,int)
    RETURNS TABLE(post_id uuid, pool text, score numeric,
                  created_at timestamptz)
    LANGUAGE sql STABLE AS $$
      SELECT p.id, 'home', (100 - row_number() OVER (ORDER BY p.id))::numeric,
             p.created_at
      FROM public.posts p ORDER BY p.id LIMIT $4 $$;
    INSERT INTO public.profile_setup VALUES ('${viewer}','NG');
  `);
  await db.exec(m1a);
  await db.exec(m1b);
  await db.exec(fix);
  return db;
}
const q = async (db, sql) => (await db.query(sql)).rows;
async function enable(db) {
  await db.exec(`UPDATE public.rec_config SET value='true'
      WHERE key='home_mmr_shadow_enabled';
    UPDATE public.rec_shadow_profiles SET enabled=true
      WHERE variant='candidate_mmr';`);
}
// Run as service_role with auth.uid() NULL: the production shadow path.
async function asServiceRole(db, sql) {
  await db.exec(`SET test.uid = ''; SET ROLE service_role;`);
  try { return await q(db, sql); }
  finally { await db.exec(`RESET ROLE;`); }
}

test('readable_for: viewer-parameterized under service-role, auth.uid NULL', async () => {
  const db = await setup();
  await db.exec(`
    INSERT INTO public.posts(id,user_id,visibility) VALUES
      ('${post(1)}','${stranger}','public'),
      ('${post(2)}','${priv}','public'),
      ('${post(3)}','${friend}','followers'),
      ('${post(4)}','${friend}','friends'),
      ('${post(5)}','${priv}','followers'),
      ('${post(6)}','${viewer}','followers'),
      ('${post(7)}','${stranger}','friends'),
      ('${post(8)}','${viewer}','public');
    UPDATE public.posts SET is_hidden=true WHERE id='${post(8)}';
    INSERT INTO public.posts(id,user_id,visibility) VALUES
      ('${post(9)}','${viewer}','public');
    INSERT INTO privacy_v2_private.post_deletions VALUES
      ('${post(9)}','${viewer}',true);
    INSERT INTO public.posts(id,user_id,visibility) VALUES
      ('${post(10)}','${stranger}','public'),
      ('${post(11)}','${stranger}','public');
    INSERT INTO privacy_v2_private.verification_posts VALUES
      ('${post(10)}','${stranger}',NULL,now()-interval '1 day'),
      ('${post(11)}','${stranger}',NULL,now()+interval '1 day');
  `);
  const rows = await asServiceRole(db, `
    SELECT public.rec_post_readable('${post(1)}','${viewer}') AS live_public,
      public.rec_post_readable_for('${post(1)}','${viewer}') AS public_ok,
      public.rec_post_readable_for('${post(2)}','${viewer}') AS private_unapproved,
      public.rec_post_readable_for('${post(3)}','${viewer}') AS followers_approved,
      public.rec_post_readable_for('${post(4)}','${viewer}') AS friends_mutual,
      public.rec_post_readable_for('${post(5)}','${viewer}') AS followers_unapproved,
      public.rec_post_readable_for('${post(6)}','${viewer}') AS own_followers,
      public.rec_post_readable_for('${post(7)}','${viewer}') AS friends_oneway,
      public.rec_post_readable_for('${post(8)}','${viewer}') AS own_hidden,
      public.rec_post_readable_for('${post(9)}','${viewer}') AS own_permanent,
      public.rec_post_readable_for('${post(10)}','${viewer}') AS verification_expired,
      public.rec_post_readable_for('${post(11)}','${viewer}') AS verification_active,
      public.rec_post_readable_for('${post(1)}',NULL) AS null_viewer`);
  const r = rows[0];
  // The defect: live helper false for a plain public post in shadow.
  assert.equal(r.live_public, false);
  assert.equal(r.public_ok, true);
  assert.equal(r.private_unapproved, false);
  assert.equal(r.followers_approved, true);
  assert.equal(r.friends_mutual, true);
  assert.equal(r.followers_unapproved, false);
  assert.equal(r.own_followers, true);
  assert.equal(r.friends_oneway, false);
  assert.equal(r.own_hidden, false);
  assert.equal(r.own_permanent, false);
  assert.equal(r.verification_expired, false);
  assert.equal(r.verification_active, true);
  assert.equal(r.null_viewer, false);
  // Blocked author: unreadable even when public.
  await db.exec(`INSERT INTO public.blocks VALUES ('${viewer}','${stranger}')`);
  const blocked = await asServiceRole(db,
    `SELECT public.rec_post_readable_for('${post(1)}','${viewer}') AS v`);
  assert.equal(blocked[0].v, false);
  // Serving helper unchanged for an authenticated viewer.
  await db.exec(`DELETE FROM public.blocks; SET test.uid = '${viewer}';`);
  const live = await q(db,
    `SELECT public.rec_post_readable('${post(1)}','${viewer}') AS v`);
  assert.equal(live[0].v, true);
  await db.exec(`SET test.uid = '';`);
  // Grants: service-role only, never client-callable.
  const grants = await q(db, `
    SELECT has_function_privilege('anon',
             'public.rec_post_readable_for(uuid,uuid)','EXECUTE') AS anon,
           has_function_privilege('authenticated',
             'public.rec_post_readable_for(uuid,uuid)','EXECUTE') AS auth,
           has_function_privilege('service_role',
             'public.rec_post_readable_for(uuid,uuid)','EXECUTE') AS svc`);
  assert.deepEqual([grants[0].anon, grants[0].auth, grants[0].svc],
    [false, false, true]);
  await db.close();
});

test('shadow run: leakage counts only truly unreadable, engaged split', async () => {
  const db = await setup(); await enable(db);
  // 30 candidates via stub core: own engaged, non-own engaged (core
  // would exclude it in production; metric must still classify it),
  // hidden, private-unapproved, friend-approved, rest public.
  let rows = [];
  for (let i = 1; i <= 30; i++) {
    const author = i === 1 ? viewer : i === 4 ? friend
      : i === 5 ? priv : stranger;
    const vis = i === 4 || i === 5 ? 'followers' : 'public';
    rows.push(`('${post(i)}','${author}',now()-interval '${i} days','${vis}')`);
  }
  await db.exec(`INSERT INTO public.posts(id,user_id,created_at,visibility)
      VALUES ${rows.join(',')};
    UPDATE public.posts SET is_hidden=true WHERE id='${post(3)}';
    INSERT INTO public.post_location_snapshots SELECT id,'NG' FROM public.posts;
    INSERT INTO public.user_seen_posts VALUES
      ('${viewer}','${post(1)}',now()-interval '2 days',true,'engaged'),
      ('${viewer}','${post(2)}',now()-interval '2 days',true,'engaged'),
      ('${viewer}','${post(6)}',now()-interval '3 days',false,'preview');`);
  const run = await asServiceRole(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  const m = run[0].r;
  assert.equal(m.status, 'ok', JSON.stringify(m));
  // Hidden (3) + private-unapproved followers (5) only. Friend-approved
  // (4), own engaged (1) and public posts are readable: no false count.
  assert.equal(m.leakage_total, 2, `leakage_total ${m.leakage_total}`);
  assert.equal(m.leakage_top20, 2, `leakage_top20 ${m.leakage_top20}`);
  assert.equal(m.engaged_seen_top20, 2);
  assert.equal(m.engaged_seen_nonown_top20, 1);
  assert.equal(m.engaged_own_top20, 1);
  assert.equal(m.engaged_recycled, 0);
  assert.equal(m.seen_repeat_nonown_recent_top20, 0);
  assert.equal(m.strata_violations, 0);
  const health = await asServiceRole(db,
    `SELECT public.rec_home_mmr_shadow_health(7) AS h`);
  assert.equal(health[0].h.leakage_top20_total, 2);
  assert.equal(health[0].h.engaged_seen_nonown_total, 1);
  assert.equal(health[0].h.old_cap_violation_total, 0);
  await db.close();
});

test('old cap: own old beyond window is old_excess; thin fill is soft excess', async () => {
  const db = await setup(); await enable(db);
  // Fill-rich: 6 fresh + 4 old non-own + 3 own old (old_rn 5..7).
  // Before the fix own old stayed in fill and could take old_top10
  // to 7; now fill old <= 4 and the cap holds when fill >= 10.
  let rows = [];
  for (let i = 1; i <= 6; i++)
    rows.push(`('${post(i)}','${stranger}',now()-interval '${i} days')`);
  for (let i = 7; i <= 10; i++)
    rows.push(`('${post(i)}','${stranger}',now()-interval '120 days')`);
  for (let i = 11; i <= 13; i++)
    rows.push(`('${post(i)}','${viewer}',now()-interval '130 days')`);
  await db.exec(`INSERT INTO public.posts(id,user_id,created_at)
      VALUES ${rows.join(',')};
    INSERT INTO public.post_location_snapshots SELECT id,'NG' FROM public.posts;`);
  let run = await asServiceRole(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  let m = run[0].r;
  assert.equal(m.status, 'ok');
  assert.ok(m.fill_count >= 10, `fill_count ${m.fill_count}`);
  assert.ok(m.old_top10 <= 4, `old_top10 ${m.old_top10}`);
  assert.equal(m.old_cap_violation_top10, 0);
  assert.ok(m.own_top10 <= 3, `own_top10 ${m.own_top10}`);
  assert.equal(m.leakage_total, 0);

  // Thin fill: 5 fresh + 10 old preview-recycled. Strata precedence
  // completes top-10 with recycled old posts; that is soft excess
  // with fill counts reported, not a cap violation.
  const db2 = await setup(); await enable(db2);
  rows = [];
  for (let i = 1; i <= 5; i++)
    rows.push(`('${post(i)}','${stranger}',now()-interval '${i} days')`);
  for (let i = 6; i <= 15; i++)
    rows.push(`('${post(i)}','${stranger}',now()-interval '120 days')`);
  const seen = [];
  for (let i = 6; i <= 15; i++)
    seen.push(`('${viewer}','${post(i)}',now()-interval '${20 - i} days',false,'preview')`);
  await db2.exec(`INSERT INTO public.posts(id,user_id,created_at)
      VALUES ${rows.join(',')};
    INSERT INTO public.post_location_snapshots SELECT id,'NG' FROM public.posts;
    INSERT INTO public.user_seen_posts VALUES ${seen.join(',')};`);
  run = await asServiceRole(db2,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  m = run[0].r;
  assert.equal(m.status, 'ok');
  assert.equal(m.fill_count, 5);
  assert.ok(m.old_top10 > 4, `old_top10 ${m.old_top10}`);
  assert.equal(m.old_cap_soft_excess_top10, m.old_top10 - 4);
  assert.equal(m.old_cap_violation_top10, 0);
  assert.equal(m.old_recycled_top10, m.old_top10);
  assert.equal(m.strata_violations, 0);
  assert.equal(m.recycled_order_violations, 0);
  assert.equal(m.leakage_total, 0);
  await db.close(); await db2.close();
});

test('fix migration idempotent; shadow defaults untouched', async () => {
  const db = await setup();
  await db.exec(fix);
  const cfg = await q(db, `SELECT value FROM public.rec_config
    WHERE key='home_mmr_shadow_enabled'`);
  assert.equal(cfg[0].value, false);
  const prof = await q(db, `SELECT enabled FROM public.rec_shadow_profiles
    WHERE variant='candidate_mmr'`);
  assert.equal(prof[0].enabled, false);
  await db.close();
});

test('drift guard: mutated runner fragment raises at apply, never installs broken runner', async () => {
  const db = await setup();
  await db.exec(m1a); await db.exec(m1b);
  // Mutate one transform target fragment (extra space) in the live def.
  await db.exec(`
    DO $do$ DECLARE v text; BEGIN
      SELECT pg_get_functiondef(p.oid) INTO v FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname='rec_home_mmr_shadow_run';
      EXECUTE replace(v, '''recycled_count'', recycled_count,',
                         '''recycled_count'',  recycled_count,');
    END $do$;`);
  await assert.rejects(() => db.exec(fix), /drift/);
  await db.close();
});

test('drift guard: stratum and old-cap JSON mutations also raise', async () => {
  for (const [from, to] of [
    ["WHEN age_days > 90 AND old_rn > 4 AND NOT own THEN 'old_excess'",
     "WHEN age_days > 90 AND old_rn > 4  AND NOT own THEN 'old_excess'"],
    ["'old_top10', old_top10,", "'old_top10',  old_top10,"],
  ]) {
    const db = await setup();
    await db.exec(m1a); await db.exec(m1b);
    await db.exec(`
      DO $do$ DECLARE v text; BEGIN
        SELECT pg_get_functiondef(p.oid) INTO v FROM pg_proc p
        JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname='rec_home_mmr_shadow_run';
        EXECUTE replace(v, $q$${from}$q$, $q$${to}$q$);
      END $do$;`);
    await assert.rejects(() => db.exec(fix), /drift/, from);
    await db.close();
  }
});

test('drift guard: one mutated leakage occurrence raises (count must be 2)', async () => {
  const db = await setup();
  await db.exec(m1a); await db.exec(m1b);
  await db.exec(`
    DO $do$ DECLARE v text; BEGIN
      SELECT pg_get_functiondef(p.oid) INTO v FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname='rec_home_mmr_shadow_run';
      EXECUTE regexp_replace(v,
        'rec_post_readable\\(t\\.post_id::uuid, p_viewer\\)',
        'rec_post_readable(t.post_id::uuid,  p_viewer)');
    END $do$;`);
  await assert.rejects(() => db.exec(fix), /drift/);
  await db.close();
});
