import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Phase 2b shadow-only implementation. Disposable PGlite only.
// Applies 2a + viewer-context fix + 2b migration in order.
// Stub schema mirrors verified production shapes (2026-12-28): catalog
// table, profiles.interests JSONB {sources,strength} + legacy numbers,
// profile_setup home fields, user_sessions coded country (no raw IP
// reads), Phase 1 tables/helpers, posts counters/tags/category.
const migration = await readFile(
  new URL('../supabase/migrations/20261228060000_recommendation_phase2a_signals.sql', import.meta.url),
  'utf8');
const shadowFix = await readFile(
  new URL('../supabase/migrations/20261228070000_phase2a_shadow_viewer_context.sql', import.meta.url),
  'utf8');
const phase2b = await readFile(
  new URL('../supabase/migrations/20261228120000_recommendation_phase2b_shadow.sql', import.meta.url),
  'utf8');
const phase2bBackfill = await readFile(
  new URL('../supabase/migrations/20261228121000_phase2b_location_backfills.sql', import.meta.url),
  'utf8');
const serving = await readFile(
  new URL('../supabase/migrations/20261228150000_recommendation_phase2b_serving.sql', import.meta.url),
  'utf8');
const seenFix = await readFile(
  new URL('../supabase/migrations/20261228160000_recommendation_seen_recycling.sql', import.meta.url),
  'utf8');
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const viewer = '00000000-0000-4000-8000-000000000001';
const authorNg = '00000000-0000-4000-8000-000000000002';
const authorUs = '00000000-0000-4000-8000-000000000003';
const blocked = '00000000-0000-4000-8000-000000000004';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const CATALOG = ['comedy','music','dance','movies_tv','gaming','esports','sports','politics','news_current_events','fashion_beauty','food_drink','food_culture','travel','lifestyle','relationships','family_parenting','health_fitness','education','science_technology','business_finance','careers_jobs','art_creativity','diy_crafts','automotive','pets_animals','religion_spirituality','self_improvement','culture_language','history','books_writing','photography','nature_outdoors','home_garden','shopping_products','celebrity_pop_culture','podcasts'];

async function setup(preMigration='', { skipSeenFix = false } = {}) {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE TABLE public.freeupper_interests(key text PRIMARY KEY, label text,
      emoji text, group_name text, sort_order int, active boolean DEFAULT true,
      created_at timestamptz DEFAULT now());
    INSERT INTO public.freeupper_interests(key,label,sort_order)
      SELECT k, k, row_number() OVER () FROM unnest(ARRAY[${CATALOG.map(k => `'${k}'`).join(',')}]) k;
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, is_private boolean DEFAULT false,
      suspended boolean DEFAULT false, hide_all_posts boolean DEFAULT false,
      interests jsonb DEFAULT '{}'::jsonb, onboarding_completed boolean DEFAULT false,
      profile_country_code text, profile_region text, dob date);
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY,
      home_country_code text, home_region text, detected_country_code text,
      date_of_birth date);
    CREATE TABLE public.user_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid, country_code text, region text, city text, country text,
      last_seen_at timestamptz DEFAULT now());
    CREATE TABLE public.follows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      follower_id uuid, following_id uuid, status text, created_at timestamptz);
    CREATE TABLE public.posts(id uuid PRIMARY KEY, user_id uuid NOT NULL,
      title text, content text, category text DEFAULT 'General', tags text[] DEFAULT '{}',
      source text NOT NULL DEFAULT 'composer', visibility text DEFAULT 'public',
      publishing_state text NOT NULL DEFAULT 'published',
      is_hidden boolean DEFAULT false, is_deleted boolean DEFAULT false,
      age_rating text NOT NULL DEFAULT 'unclassified',
      like_count int DEFAULT 0, comment_count int DEFAULT 0,
      share_count int DEFAULT 0, views int DEFAULT 0,
      created_at timestamptz DEFAULT now());
    CREATE TABLE public.user_seen_posts(user_id uuid, post_id uuid,
      first_seen_at timestamptz DEFAULT now(), last_seen_at timestamptz DEFAULT now(),
      seen_count int DEFAULT 1, max_dwell_ms int DEFAULT 0,
      engaged boolean DEFAULT false, PRIMARY KEY(user_id, post_id));
    CREATE TABLE public.user_hidden_posts(user_id uuid, post_id uuid,
      created_at timestamptz DEFAULT now(), PRIMARY KEY(user_id, post_id));
    CREATE TABLE public.post_impressions(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id uuid, post_id uuid,
      surface text CHECK (surface IN ('home','explore','gallery','trending','search','market','profile','shared')),
      kind text, client_event_id uuid, created_at timestamptz DEFAULT now());
    CREATE TABLE public.rec_config(key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
    INSERT INTO public.rec_config VALUES ('age_gate_enforced','false'::jsonb, now());
    CREATE TABLE public.blocks(blocker_id uuid, blocked_id uuid);
    CREATE FUNCTION public.rec_blocked_between(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT EXISTS (SELECT 1 FROM public.blocks b
           WHERE (b.blocker_id=$1 AND b.blocked_id=$2)
              OR (b.blocker_id=$2 AND b.blocked_id=$1)) $$;
    CREATE FUNCTION public.privacy_v2_approved_edge(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT false $$;
    -- Production-faithful stubs: readable/age helpers key off
    -- auth.uid() exactly as live (verified 2026-12-28). Under
    -- service-role execution auth.uid() is NULL and both readable
    -- gates return false -- the boundary the shadow fix must cross
    -- via explicit viewer context, not by widening access.
    CREATE SCHEMA privacy_v2_private;
    CREATE TABLE privacy_v2_private.post_deletions(
      post_id uuid, owner_id uuid, permanent boolean DEFAULT false);
    CREATE TABLE privacy_v2_private.verification_posts(
      post_id uuid PRIMARY KEY, active boolean DEFAULT true);
    CREATE FUNCTION privacy_v2_private.verification_post_active(uuid,uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT COALESCE((SELECT active FROM privacy_v2_private.verification_posts
                          WHERE post_id=$1), false) $$;
    CREATE FUNCTION public.permanent_post_readable(p_post uuid,p_owner uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT auth.uid() IS NOT NULL AND NOT EXISTS(
           SELECT 1 FROM privacy_v2_private.post_deletions d
           WHERE d.post_id=p_post AND d.owner_id=auth.uid()
             AND p_owner=auth.uid() AND d.permanent) $$;
    CREATE FUNCTION public.verification_post_readable(p_post uuid,p_owner uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT auth.uid() IS NOT NULL AND (
           NOT EXISTS(SELECT 1 FROM privacy_v2_private.verification_posts
                      WHERE post_id=p_post)
           OR privacy_v2_private.verification_post_active(p_post,p_owner)) $$;
    CREATE FUNCTION public.my_age_band() RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT CASE WHEN dob IS NULL THEN 'unknown'
                     WHEN dob > current_date - interval '13 years' THEN 'under_13'
                     WHEN dob > current_date - interval '18 years' THEN 'teen'
                     ELSE 'adult' END
         FROM (SELECT COALESCE(s.date_of_birth, p.dob::date) AS dob
               FROM public.profiles p
               LEFT JOIN public.profile_setup s ON s.user_id=p.id
               WHERE p.id=auth.uid()) x $$;
    -- D10 RPCs (pre-2a shapes the migration rewires)
    CREATE FUNCTION public.get_my_interests()
      RETURNS TABLE(interests jsonb, onboarding_completed boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT interests, onboarding_completed FROM public.profiles WHERE id=auth.uid() $$;
    CREATE FUNCTION public.save_my_interests(jsonb, boolean DEFAULT NULL)
      RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS
      $$ SELECT true $$;
    GRANT EXECUTE ON FUNCTION public.get_my_interests() TO authenticated;
    GRANT EXECUTE ON FUNCTION public.save_my_interests(jsonb,boolean) TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.posts TO anon, authenticated; -- production table grants
  `);
  await db.exec(`
    INSERT INTO auth.users VALUES ('${viewer}'),('${authorNg}'),('${authorUs}'),('${blocked}');
    INSERT INTO public.profiles(id, interests, onboarding_completed, profile_country_code) VALUES
      ('${viewer}', '{"music":{"sources":["onboarding"],"strength":0.5},
                      "art":0.8, "art_creativity":{"sources":["behavior"],"strength":0.3},
                      "entertainment":0.6, "trending":0.9, "mystery_key":0.7}'::jsonb, true, 'NG'),
      ('${authorNg}', '{}'::jsonb, false, 'NG'),
      ('${authorUs}', '{}'::jsonb, false, 'US'),
      ('${blocked}', '{}'::jsonb, false, 'NG');
    INSERT INTO public.profile_setup VALUES
      ('${viewer}','NG','Lagos',NULL), ('${authorNg}','NG','Lagos',NULL),
      ('${authorUs}','US','New York',NULL), ('${blocked}','NG','Lagos',NULL);
    -- viewer modal sessions already home; authorUs gets modal backfill test below
    INSERT INTO public.posts(id,user_id,title,content,tags,created_at) VALUES
      ('${post(1)}','${authorNg}','New song out','my music album drops today',ARRAY['music'],now()-interval '2 hours'),
      ('${post(2)}','${authorUs}','Match day','football premier league tonight',ARRAY['football'],now()-interval '2 hours'),
      ('${post(3)}','${blocked}','Song','music music',ARRAY['music'],now()-interval '1 hour'),
      ('${post(4)}','${authorNg}','Draft song','music',ARRAY['music'],now());
    UPDATE public.posts SET publishing_state='draft' WHERE id='${post(4)}';
    INSERT INTO public.blocks VALUES ('${viewer}','${blocked}');
    INSERT INTO public.user_seen_posts(user_id,post_id,engaged) VALUES ('${viewer}','${post(2)}',true);
  `);
  await db.exec(`
    ALTER TABLE public.post_impressions
      ADD COLUMN action text, ADD COLUMN delivered boolean DEFAULT false,
      ADD COLUMN dwell_ms int, ADD COLUMN position int, ADD COLUMN session_id text;
    CREATE UNIQUE INDEX post_impressions_user_event_uidx
      ON public.post_impressions(user_id, client_event_id);
    CREATE TABLE public.rec_candidate_deliveries(user_id uuid, post_id uuid,
      first_delivered_at timestamptz DEFAULT now(),
      last_delivered_at timestamptz DEFAULT now(),
      expires_at timestamptz DEFAULT now() + interval '7 days',
      PRIMARY KEY(user_id, post_id));
    CREATE TABLE public.post_likes(user_id uuid, post_id uuid);
    CREATE TABLE public.comments(user_id uuid, post_id uuid, is_deleted boolean DEFAULT false);
    CREATE TABLE public.shares(user_id uuid, post_id uuid);
    CREATE TABLE public.bookmarks(user_id uuid, post_id uuid);
    CREATE TABLE public.reposts(user_id uuid, post_id uuid);
  `);
  if (preMigration) await db.exec(preMigration);
  await db.exec(migration);
  await db.exec(shadowFix);
  await db.exec(`
    CREATE FUNCTION public.rec_post_readable(p_post uuid, p_viewer uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
      $$ SELECT EXISTS (SELECT 1 FROM public.posts p
           JOIN public.profiles a ON a.id=p.user_id
           WHERE p.id=p_post AND p.publishing_state='published'
             AND p.is_deleted IS FALSE AND p.is_hidden IS FALSE
             AND a.suspended IS FALSE
             AND public.rec_permanent_post_readable_for(p.id,p.user_id,p_viewer)
             AND public.rec_verification_post_readable_for(p.id,p.user_id,p_viewer)
             AND NOT public.rec_blocked_between(p_viewer,p.user_id)
             AND (p.user_id=p_viewer OR p.visibility='public')) $$;
  `);
  await db.exec(`GRANT EXECUTE ON FUNCTION
    public.rec_post_candidates(uuid,text,text,int,text) TO service_role`);
  await db.exec(phase2b);
  await db.exec(phase2bBackfill);
  // Phase 1 serving stub: chronological gated ids (real Phase 1 RPC is
  // proven by recommendation-phase1.test.js; here we prove delegation).
  await db.exec(`
    CREATE OR REPLACE FUNCTION public.get_home_candidates(
      p_limit int DEFAULT 100, p_cursor text DEFAULT NULL,
      p_source text DEFAULT 'composer')
    RETURNS TABLE(post_id uuid, tier int, created_at timestamptz)
    LANGUAGE sql SECURITY DEFINER SET search_path='' AS $fn$
      SELECT p.id, 0, p.created_at FROM public.posts p
      WHERE p.publishing_state='published' AND p.is_hidden IS FALSE
        AND p.is_deleted IS FALSE
        AND (p_source IS NULL OR p.source=p_source)
      ORDER BY p.created_at DESC
      LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),150)
      OFFSET CASE WHEN p_cursor ~ '^[0-9]+$' THEN p_cursor::int ELSE 0 END
    $fn$;
    GRANT EXECUTE ON FUNCTION public.get_home_candidates(int,text,text) TO authenticated;`);
  await db.exec(serving);
  if (!skipSeenFix) await db.exec(seenFix);
  // Shadow execution flag enforced in-path: enable in fixture only.
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_shadow_enabled'`);
  return db;
}
const asViewer = db => db.exec(`SET request.jwt.claim.sub = '${viewer}'`);
const serve = async (db, limit=100, cursor=null) => {
  await db.exec(`SET ROLE authenticated`); await asViewer(db);
  const { rows } = await db.query(
    `SELECT post_id, tier, serving_mode FROM public.get_home_candidates_serving($1,$2,'composer')`,
    [limit, cursor]);
  await db.exec(`RESET ROLE`);
  return rows;
};
const phase1 = async db => {
  await db.exec(`SET ROLE authenticated`); await asViewer(db);
  const { rows } = await db.query(
    `SELECT post_id, tier FROM public.get_home_candidates(100,NULL,'composer')`);
  await db.exec(`RESET ROLE`);
  return rows;
};
const enableAll = db => db.exec(`
  UPDATE public.rec_config SET value='true'::jsonb WHERE key='phase2_ranking_enabled';
  UPDATE public.rec_surface_profiles SET enabled=true WHERE surface='home' AND tab='';
  UPDATE public.rec_home_cohort_config SET kill_switch_engaged=false, percent=100`);

test('seeded config: percent 0, empty allowlist, kill switch engaged, freshness 22 cap 4', async () => {
  const db = await setup();
  const { rows } = await db.query(`SELECT percent, allowlist, kill_switch_engaged
    FROM public.rec_home_cohort_config`);
  assert.equal(Number(rows[0].percent), 0);
  assert.deepEqual(rows[0].allowlist, []);
  assert.equal(rows[0].kill_switch_engaged, true);
  const prof = await db.query(`SELECT weights, old_post_cap, enabled
    FROM public.rec_shadow_profiles WHERE surface='home' AND variant='candidate'`);
  assert.equal(prof.rows[0].weights.freshness, 22);
  assert.equal(prof.rows[0].old_post_cap, 4);
  const flags = await db.query(`SELECT value FROM public.rec_config
    WHERE key='phase2_ranking_enabled'`);
  assert.equal(flags.rows[0].value, false);
  const surf = await db.query(`SELECT count(*)::int n FROM public.rec_surface_profiles WHERE enabled`);
  assert.equal(surf.rows[0].n, 0);
});

test('disabled serving is exact Phase 1; deterministic bucket; 0% nobody', async () => {
  const db = await setup();
  const served = await serve(db);
  assert.ok(served.every(r => r.serving_mode === 'phase1'));
  assert.deepEqual(served.map(r => [r.post_id, r.tier]),
    (await phase1(db)).map(r => [r.post_id, r.tier]));
  const b = await db.query(`SELECT public.rec_home_cohort_bucket($1) a,
    public.rec_home_cohort_bucket($1) b`, [viewer]);
  assert.equal(b.rows[0].a, b.rows[0].b);
  assert.ok(Number(b.rows[0].a) >= 0 && Number(b.rows[0].a) < 100);
  // All flags on but percent 0 + empty allowlist: still Phase 1.
  await db.exec(`
    UPDATE public.rec_config SET value='true'::jsonb WHERE key='phase2_ranking_enabled';
    UPDATE public.rec_surface_profiles SET enabled=true WHERE surface='home';
    UPDATE public.rec_home_cohort_config SET kill_switch_engaged=false, percent=0`);
  assert.ok((await serve(db)).every(r => r.serving_mode === 'phase1'));
});

test('cohort candidate serving, kill switch and non-cohort restore Phase 1', async () => {
  const db = await setup();
  await enableAll(db);
  const cand = await serve(db);
  assert.ok(cand.length > 0 && cand.every(r => r.serving_mode === 'phase2b'));
  // Blocked author + draft never leak into candidate serving.
  assert.ok(!cand.some(r => r.post_id === post(3)));
  assert.ok(!cand.some(r => r.post_id === post(4)));
  // Delivery anchor recorded for candidate ids.
  const del = await db.query(`SELECT count(*)::int n FROM public.rec_candidate_deliveries
    WHERE user_id=$1`, [viewer]);
  assert.equal(del.rows[0].n, cand.length);
  // Kill switch immediately restores Phase 1.
  await db.exec(`UPDATE public.rec_home_cohort_config SET kill_switch_engaged=true`);
  const killed = await serve(db);
  assert.ok(killed.every(r => r.serving_mode === 'phase1'));
  assert.deepEqual(killed.map(r => r.post_id), (await phase1(db)).map(r => r.post_id));
  // Non-cohort: percent below bucket, no allowlist.
  const bucket = Number((await db.query(
    `SELECT public.rec_home_cohort_bucket($1) b`, [viewer])).rows[0].b);
  await db.exec(`UPDATE public.rec_home_cohort_config
    SET kill_switch_engaged=false, percent=${Math.max(0, bucket - 0.001)}`);
  if (bucket > 0.001) {
    assert.ok((await serve(db)).every(r => r.serving_mode === 'phase1'));
  }
  // Allowlist admits internal user regardless of percent.
  await db.exec(`UPDATE public.rec_home_cohort_config
    SET percent=0, allowlist=ARRAY['${viewer}'::uuid]`);
  assert.ok((await serve(db)).every(r => r.serving_mode === 'phase2b'));
  // Aggregate observability, no user/post columns. Candidate counted
  // exactly; Phase 1 sampled 1% x100 estimate, so its row may be
  // absent and any stored count is a multiple of 100.
  const daily = await db.query(`SELECT mode, requests FROM public.rec_serving_daily ORDER BY mode`);
  assert.ok(daily.rows.some(r => r.mode === 'phase2b' && Number(r.requests) >= 2));
  assert.ok(daily.rows.filter(r => r.mode === 'phase1')
    .every(r => Number(r.requests) % 100 === 0));
});

test('candidate gates: private, hidden, age-restricted cannot leak', async () => {
  const db = await setup();
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags,visibility,created_at)
      VALUES ('${post(10)}','${authorUs}','Private','music',ARRAY['music'],'followers',now());
    INSERT INTO public.posts(id,user_id,title,content,tags,is_hidden,created_at)
      VALUES ('${post(11)}','${authorNg}','Hidden','music',ARRAY['music'],true,now());
    INSERT INTO public.posts(id,user_id,title,content,tags,age_rating,created_at)
      VALUES ('${post(12)}','${authorNg}','Adult','music',ARRAY['music'],'adult',now());
    UPDATE public.profile_setup SET date_of_birth=current_date - interval '15 years'
      WHERE user_id='${viewer}';
    UPDATE public.rec_config SET value='true'::jsonb WHERE key='age_gate_enforced';`);
  await enableAll(db);
  const cand = await serve(db);
  for (const n of [10, 11, 12]) assert.ok(!cand.some(r => r.post_id === post(n)), `post ${n} leaked`);
});

test('soft cap 4: excess >90d posts demote below cap window', async () => {
  const db = await setup();
  // Six old high-engagement posts + six fresh posts.
  for (let i = 0; i < 6; i++) {
    await db.query(`INSERT INTO public.posts(id,user_id,title,content,tags,like_count,views,created_at)
      VALUES ($1,$2,'Old','music',ARRAY['music'],100,100,now()-interval '200 days')`,
      [post(20 + i), authorNg]);
    await db.query(`INSERT INTO public.posts(id,user_id,title,content,tags,created_at)
      VALUES ($1,$2,'Fresh','music',ARRAY['music'],now()-interval '1 hour')`,
      [post(30 + i), authorNg]);
  }
  await enableAll(db);
  const cand = await serve(db, 10);
  const oldInTop10 = cand.filter(r =>
    [20,21,22,23,24,25].some(n => r.post_id === post(n))).length;
  assert.ok(oldInTop10 <= 4, `old posts in top10: ${oldInTop10}`);
});

test('shadow wrapper contract preserved; core/serving grants locked', async () => {
  const db = await setup();
  await db.exec(`UPDATE public.rec_config SET value='false'::jsonb
    WHERE key='phase2b_shadow_enabled'`);
  await db.exec(`SET ROLE service_role`);
  await assert.rejects(
    db.query(`SELECT * FROM public.rec_post_candidates_v2($1,'home','',10,'composer','candidate')`, [viewer]),
    /phase2b_shadow_disabled/);
  await db.exec(`RESET ROLE`);
  const grants = await db.query(`
    SELECT has_function_privilege('authenticated',
      'public.rec_post_candidates_core(uuid,text,text,int,text,text,int)','EXECUTE') core_auth,
    has_function_privilege('authenticated',
      'public.get_home_candidates_serving(int,text,text)','EXECUTE') serving_auth,
    has_function_privilege('anon',
      'public.get_home_candidates_serving(int,text,text)','EXECUTE') serving_anon,
    has_table_privilege('authenticated','public.rec_home_cohort_config','SELECT') cfg_auth`);
  assert.deepEqual(grants.rows[0], {
    core_auth: false, serving_auth: true, serving_anon: false, cfg_auth: false });
});

test('client wiring: serving RPC with Phase 1 fallback, version/cache together', async () => {
  const posts = await readFile(new URL('../posts.js', import.meta.url), 'utf8');
  assert.match(posts, /get_home_candidates_serving/);
  assert.match(posts, /sb\.rpc\('get_home_candidates', rpcArgs\)/);
  const sw = await readFile(new URL('../service-worker.js', import.meta.url), 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
});

test('candidate pagination beyond 300: page 4+, no overlap or gap', async () => {
  const db = await setup();
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags,created_at)
    SELECT gen_random_uuid(), '${authorNg}', 'Bulk', 'music', ARRAY['music'],
           now() - (g || ' minutes')::interval
    FROM generate_series(1, 400) g`);
  await enableAll(db);
  const pages = [];
  for (const offset of [0, 100, 200, 300, 400]) {
    pages.push(await serve(db, 100, String(offset)));
  }
  assert.deepEqual(pages.map(p => p.length), [100, 100, 100, 100, 1]);
  assert.ok(pages.flat().every(r => r.serving_mode === 'phase2b'));
  const ids = pages.flat().map(r => r.post_id);
  assert.equal(new Set(ids).size, 401, 'overlap or gap across pages');
  // Stable ordering: re-requesting page 4 returns the same slice.
  const again = await serve(db, 100, '300');
  assert.deepEqual(again.map(r => r.post_id), pages[3].map(r => r.post_id));
  // Shadow wrapper contract unchanged: still capped at 300.
  await db.exec(`UPDATE public.rec_shadow_profiles SET enabled=true
    WHERE surface='home' AND variant='candidate'`);
  await db.exec(`SET ROLE service_role`);
  const shadow = await db.query(
    `SELECT count(*)::int n FROM public.rec_post_candidates_v2($1,'home','',400,'composer','candidate')`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  assert.equal(shadow.rows[0].n, 300);
});

test('migration idempotent: double-apply preserves config and serving', async () => {
  const db = await setup();
  await enableAll(db);
  const before = await serve(db);
  assert.ok(before.every(r => r.serving_mode === 'phase2b'));
  await db.exec(serving); // second apply must not fail or reset state
  const cfg = await db.query(`SELECT percent, kill_switch_engaged
    FROM public.rec_home_cohort_config`);
  assert.equal(Number(cfg.rows[0].percent), 100);
  assert.equal(cfg.rows[0].kill_switch_engaged, false);
  const prof = await db.query(`SELECT weights, old_post_cap
    FROM public.rec_shadow_profiles WHERE surface='home' AND variant='candidate'`);
  assert.equal(prof.rows[0].weights.freshness, 22);
  assert.equal(prof.rows[0].old_post_cap, 4);
  const after = await serve(db);
  assert.deepEqual(after.map(r => r.post_id), before.map(r => r.post_id));
});

test('observability failure cannot fail serving (candidate or Phase 1)', async () => {
  const db = await setup();
  await enableAll(db);
  await db.exec(`DROP TABLE public.rec_serving_daily`);
  const cand = await serve(db);
  assert.ok(cand.length > 0 && cand.every(r => r.serving_mode === 'phase2b'));
  await db.exec(`UPDATE public.rec_home_cohort_config SET kill_switch_engaged=true`);
  for (let i = 0; i < 20; i++) {
    const rows = await serve(db);
    assert.ok(rows.every(r => r.serving_mode === 'phase1'));
  }
});

test('heterogeneous pagination: 600 mixed posts, unique=total, top100 unchanged', async () => {
  const db = await setup();
  // Remove seed posts so the eligible corpus is exactly the fixture.
  await db.exec(`DELETE FROM public.posts WHERE id IN ('${post(1)}','${post(2)}')`);
  // Extra authors across countries; viewer follows one (following pool).
  await db.exec(`
    INSERT INTO auth.users
      SELECT ('00000000-0000-4000-8000-0000000001' || lpad(g::text,2,'0'))::uuid
      FROM generate_series(50,57) g;
    INSERT INTO public.profiles(id) VALUES
      ('00000000-0000-4000-8000-000000000150'),
      ('00000000-0000-4000-8000-000000000151'),
      ('00000000-0000-4000-8000-000000000152'),
      ('00000000-0000-4000-8000-000000000153'),
      ('00000000-0000-4000-8000-000000000154'),
      ('00000000-0000-4000-8000-000000000155'),
      ('00000000-0000-4000-8000-000000000156'),
      ('00000000-0000-4000-8000-000000000157');
    INSERT INTO public.profile_setup(user_id, home_country_code, home_region) VALUES
      ('00000000-0000-4000-8000-000000000150','NG','Lagos'),
      ('00000000-0000-4000-8000-000000000151','NG','Abuja'),
      ('00000000-0000-4000-8000-000000000152','US','New York'),
      ('00000000-0000-4000-8000-000000000153','GB','London'),
      ('00000000-0000-4000-8000-000000000154','GH','Accra'),
      ('00000000-0000-4000-8000-000000000155','NG','Lagos'),
      ('00000000-0000-4000-8000-000000000156','US','Texas'),
      ('00000000-0000-4000-8000-000000000157','NG','Kano');
    INSERT INTO public.follows(follower_id, following_id, status)
      VALUES ('${viewer}','00000000-0000-4000-8000-000000000152','active');
    -- 600 posts: mixed authors/countries, ages 1h..400d, engagement
    -- pseudo-random but deterministic in g.
    INSERT INTO public.posts(id,user_id,title,content,tags,like_count,
        comment_count,share_count,views,created_at)
    SELECT gen_random_uuid(),
      ('00000000-0000-4000-8000-0000000001' || lpad((50 + (g % 8))::text,2,'0'))::uuid,
      'Mixed ' || g, 'body ' || g, ARRAY['mixed'],
      (g * 37) % 120, (g * 17) % 40, (g * 11) % 25, (g * 53) % 900,
      now() - ((g * 29) % 9600 || ' hours')::interval
    FROM generate_series(1,600) g;
    -- Topic affinity for a third of the corpus (interest pool).
    INSERT INTO public.post_topics(post_id, topic_key, weight, source)
    SELECT id, 'music', 0.9, 'keyword' FROM public.posts
    WHERE (abs(hashtext(id::text)) % 3) = 0
    ON CONFLICT DO NOTHING;`);
  await enableAll(db);
  // Pre-fix candidate top-100 = shadow candidate at limit 100
  // (quota basis was the limit, 100). Serving page 1 must match it
  // exactly: basis pinned to 100 preserves the validated top-100.
  await db.exec(`UPDATE public.rec_shadow_profiles SET enabled=true
    WHERE surface='home' AND variant='candidate'`);
  await db.exec(`SET ROLE service_role`);
  const shadowTop = await db.query(
    `SELECT post_id FROM public.rec_post_candidates_v2($1,'home','',100,'composer','candidate')`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  const pages = [];
  for (const offset of [0,100,200,300,400,500,600]) {
    pages.push(await serve(db, 100, String(offset)));
  }
  assert.deepEqual(pages.map(p => p.length), [100,100,100,100,100,100,0]);
  assert.ok(pages.flat().every(r => r.serving_mode === 'phase2b'));
  const ids = pages.flat().map(r => r.post_id);
  assert.equal(ids.length, 600);
  assert.equal(new Set(ids).size, 600, 'duplicates or gaps across pages');
  assert.deepEqual(pages[0].map(r => r.post_id),
    shadowTop.rows.map(r => r.post_id),
    'serving top-100 differs from shadow-validated candidate');
  // Limit-invariance: one 600-row core request (basis 100) sliced
  // equals the paginated union in order.
  await db.exec(`SET ROLE service_role`);
  const whole = await db.query(
    `SELECT post_id FROM public.rec_post_candidates_core($1,'home','',600,'composer','candidate',100)`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  assert.deepEqual(whole.rows.map(r => r.post_id), ids);
});

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const bulkPosts = (db, { start, count, author, title, source = 'composer', visibility = 'public', hidden = false }) =>
  db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags,source,visibility,is_hidden,created_at)
    SELECT ('00000000-0000-4000-8000-' || lpad((${start} + g)::text, 12, '0'))::uuid,
      '${author}', '${title} ' || g, 'music', ARRAY['music'], '${source}',
      '${visibility}', ${hidden}, now() - (g || ' hours')::interval
    FROM generate_series(1, ${count}) g`);
const markSeen = (db, title, strength, engaged, daysAgoExpr = '1') => db.exec(`
  INSERT INTO public.user_seen_posts(user_id,post_id,seen_strength,engaged,last_seen_at)
  SELECT '${viewer}', id, '${strength}', ${engaged},
         now() - (${daysAgoExpr} || ' days')::interval
  FROM public.posts WHERE title LIKE '${title} %'`);

test('seen-recycling: starved viewer recycles preview oldest-first, engaged/watched/leaks never', async () => {
  const db = await setup();
  await bulkPosts(db, { start: 1000, count: 8, author: viewer, title: 'Own' });
  await bulkPosts(db, { start: 1100, count: 30, author: authorNg, title: 'Recycle' });
  await bulkPosts(db, { start: 1200, count: 10, author: authorNg, title: 'Engaged' });
  await bulkPosts(db, { start: 1300, count: 5, author: authorUs, title: 'Watched' });
  await bulkPosts(db, { start: 1400, count: 3, author: authorNg, title: 'StudioSeen', source: 'studio' });
  await bulkPosts(db, { start: 1500, count: 1, author: blocked, title: 'BlockedSeen' });
  await bulkPosts(db, { start: 1600, count: 1, author: authorUs, title: 'PrivateSeen', visibility: 'followers' });
  await bulkPosts(db, { start: 1700, count: 1, author: authorNg, title: 'HiddenSeen', hidden: true });
  // Recycle 1 seen 30d ago ... Recycle 30 seen 1d ago.
  await db.exec(`
    INSERT INTO public.user_seen_posts(user_id,post_id,seen_strength,engaged,last_seen_at)
    SELECT '${viewer}', id, 'preview', false,
           now() - ((31 - split_part(title,' ',2)::int) || ' days')::interval
    FROM public.posts WHERE title LIKE 'Recycle %'`);
  await markSeen(db, 'Engaged', 'engaged', true);
  await markSeen(db, 'Watched', 'watched', false);
  await markSeen(db, 'StudioSeen', 'preview', false);
  await markSeen(db, 'BlockedSeen', 'preview', false);
  await markSeen(db, 'PrivateSeen', 'preview', false);
  await markSeen(db, 'HiddenSeen', 'preview', false);
  await enableAll(db);
  const cand = await serve(db, 100);
  const ids = cand.map(r => r.post_id);
  // 8 own + 1 seed unseen + 30 recycled; nothing else.
  assert.equal(ids.length, 39);
  assert.ok(ids.slice(0, 20).filter(id =>
    Array.from({ length: 8 }, (_, i) => uid(1001 + i)).includes(id)).length <= 3,
    'own posts dominate top 20');
  for (let i = 1; i <= 8; i++) assert.ok(ids.includes(uid(1000 + i)), 'own demoted, not excluded');
  const recycled = ids.filter(id =>
    Array.from({ length: 30 }, (_, i) => uid(1101 + i)).includes(id));
  assert.deepEqual(recycled,
    Array.from({ length: 30 }, (_, i) => uid(1101 + i)),
    'recycled preview not oldest-seen first');
  assert.ok(ids.indexOf(post(1)) < ids.indexOf(uid(1101)),
    'recycled outranked unseen');
  for (const n of [1201, 1301, 1401, 1501, 1601, 1701]) {
    assert.ok(!ids.includes(uid(n)), `post ${n} leaked/recycled`);
  }
  assert.ok(!ids.includes(post(2)), 'engaged seed recycled');
  // Baseline shadow variant is untouched by the fix: no recycling.
  await db.exec(`UPDATE public.rec_shadow_profiles SET enabled=true
    WHERE surface='home' AND variant IN ('baseline','candidate')`);
  await db.exec(`SET ROLE service_role`);
  const base = await db.query(
    `SELECT post_id FROM public.rec_post_candidates_v2($1,'home','',100,'composer','baseline')`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  assert.ok(!base.rows.some(r => r.post_id === uid(1101)),
    'baseline recycled preview-seen');
});

test('own-post cap: 28 own posts cannot dominate top 20', async () => {
  const db = await setup();
  await bulkPosts(db, { start: 2000, count: 28, author: viewer, title: 'OwnMany' });
  await bulkPosts(db, { start: 2100, count: 30, author: authorNg, title: 'OtherMany' });
  await enableAll(db);
  const cand = await serve(db, 100);
  const ids = cand.map(r => r.post_id);
  const own = Array.from({ length: 28 }, (_, i) => uid(2001 + i));
  assert.ok(ids.slice(0, 20).filter(id => own.includes(id)).length <= 3);
  for (const id of own) assert.ok(ids.includes(id), 'own excluded instead of demoted');
});

test('healthy inventory: preview-seen stays excluded, no recycling', async () => {
  const db = await setup();
  await bulkPosts(db, { start: 3000, count: 3, author: viewer, title: 'OwnFew' });
  await bulkPosts(db, { start: 3100, count: 30, author: authorNg, title: 'UnseenMany' });
  await bulkPosts(db, { start: 3200, count: 10, author: authorUs, title: 'PreviewSeen' });
  await markSeen(db, 'PreviewSeen', 'preview', false);
  await enableAll(db);
  const cand = await serve(db, 100);
  const ids = cand.map(r => r.post_id);
  for (let i = 1; i <= 10; i++) {
    assert.ok(!ids.includes(uid(3200 + i)), 'preview recycled despite healthy inventory');
  }
  assert.ok(ids.slice(0, 20).filter(id =>
    [uid(3001), uid(3002), uid(3003)].includes(id)).length <= 3);
});

test('seen-recycling migration idempotent: double-apply preserves serving', async () => {
  const db = await setup();
  await bulkPosts(db, { start: 4000, count: 25, author: authorNg, title: 'IdemSeen' });
  await markSeen(db, 'IdemSeen', 'preview', false);
  await enableAll(db);
  const before = await serve(db, 100);
  await db.exec(seenFix);
  const after = await serve(db, 100);
  assert.deepEqual(after.map(r => r.post_id), before.map(r => r.post_id));
});

test('isolation: baseline and video ordering exactly pre-fix, Home cap intact', async () => {
  const db = await setup('', { skipSeenFix: true });
  // Reviewer fixture shape on both sources: 28 own + 30 other fresh,
  // 10 own-old + 10 other-old. Composer drives baseline, studio video.
  const aged = (start, count, author, title, source, days) => db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags,source,created_at)
    SELECT ('00000000-0000-4000-8000-' || lpad((${start} + g)::text, 12, '0'))::uuid,
      '${author}', '${title} ' || g, 'music', ARRAY['music'], '${source}',
      now() - ((${days} + g) || ' days')::interval
    FROM generate_series(1, ${count}) g`);
  for (const [base, source] of [[5000, 'composer'], [6000, 'studio']]) {
    await bulkPosts(db, { start: base, count: 28, author: viewer, title: `IsoOwn${base}`, source });
    await bulkPosts(db, { start: base + 100, count: 30, author: authorNg, title: `IsoOther${base}`, source });
    await aged(base + 200, 10, viewer, `IsoOwnOld${base}`, source, 100);
    await aged(base + 300, 10, authorNg, `IsoOtherOld${base}`, source, 100);
  }
  await db.exec(`UPDATE public.rec_shadow_profiles SET enabled=true
    WHERE (surface='home' AND variant='baseline')
       OR (surface='video' AND tab='foryou' AND variant='candidate')`);
  const capture = async () => {
    await db.exec(`SET ROLE service_role`);
    const base = await db.query(
      `SELECT post_id, pool, score FROM public.rec_post_candidates_v2($1,'home','',100,'composer','baseline')`,
      [viewer]);
    const video = await db.query(
      `SELECT post_id, pool, score FROM public.rec_post_candidates_v2($1,'video','foryou',100,'studio','candidate')`,
      [viewer]);
    await db.exec(`RESET ROLE`);
    return { base: base.rows, video: video.rows };
  };
  const pre = await capture();
  const ownVideo = new Set(Array.from({ length: 38 }, (_, i) =>
    uid(i < 28 ? 6001 + i : 6201 + (i - 28))));
  const preOwnTop20 = pre.video.slice(0, 20).filter(r => ownVideo.has(r.post_id)).length;
  await db.exec(seenFix);
  const postFix = await capture();
  assert.deepEqual(postFix.base, pre.base, 'baseline ordering changed by Home fix');
  assert.deepEqual(postFix.video, pre.video, 'video ordering changed by Home fix');
  assert.equal(postFix.video.slice(0, 20).filter(r => ownVideo.has(r.post_id)).length,
    preOwnTop20, 'video own-post top-20 changed');
  // Home candidate improvement remains: own capped in top 20.
  await enableAll(db);
  const home = await serve(db, 100);
  const ownHome = new Set(Array.from({ length: 38 }, (_, i) =>
    uid(i < 28 ? 5001 + i : 5201 + (i - 28))));
  assert.ok(home.slice(0, 20).filter(r => ownHome.has(r.post_id)).length <= 3,
    'Home own-post cap lost');
});
