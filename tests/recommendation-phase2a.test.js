import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Phase 2a signal foundation, shadow mode. Disposable PGlite only.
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

const viewer = '00000000-0000-4000-8000-000000000001';
const authorNg = '00000000-0000-4000-8000-000000000002';
const authorUs = '00000000-0000-4000-8000-000000000003';
const blocked = '00000000-0000-4000-8000-000000000004';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const CATALOG = ['comedy','music','dance','movies_tv','gaming','esports','sports','politics','news_current_events','fashion_beauty','food_drink','food_culture','travel','lifestyle','relationships','family_parenting','health_fitness','education','science_technology','business_finance','careers_jobs','art_creativity','diy_crafts','automotive','pets_animals','religion_spirituality','self_improvement','culture_language','history','books_writing','photography','nature_outdoors','home_garden','shopping_products','celebrity_pop_culture','podcasts'];

async function setup(preMigration='') {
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
  if (preMigration) await db.exec(preMigration);
  await db.exec(migration);
  await db.exec(shadowFix);
  return db;
}
const asViewer = db => db.exec(`SET request.jwt.claim.sub = '${viewer}'`);

test('interest backfill is lossless: aliases merge, trending kept, unknown quarantined', async () => {
  const db = await setup();
  const { rows } = await db.query(
    `SELECT interest_key, signup_strength::float s, behaviour_strength::float b, sources, provenance
     FROM public.user_interests WHERE user_id=$1 ORDER BY interest_key`, [viewer]);
  const byKey = Object.fromEntries(rows.map(r => [r.interest_key, r]));
  assert.equal(byKey.music.s, 0.5);
  assert.equal(byKey.art_creativity.s, 0.8); // legacy art max wins
  assert.equal(byKey.art_creativity.b, 0.3); // behaviour preserved
  assert.ok(byKey.art_creativity.provenance.includes('legacy_alias:art'));
  assert.equal(byKey.celebrity_pop_culture.s, 0.6); // entertainment mapped
  assert.equal(byKey.trending.s, 0.9); // inactive custom preserved
  const q = await db.query(`SELECT raw_key FROM public.interest_quarantine WHERE user_id=$1`, [viewer]);
  assert.deepEqual(q.rows.map(r => r.raw_key), ['mystery_key']);
  const cat = await db.query(`SELECT count(*)::int c, count(*) FILTER (WHERE status='active')::int a FROM public.interest_catalog`);
  assert.deepEqual(cat.rows[0], { c: 37, a: 36 });
  const backup = await db.query(`SELECT count(*)::int c FROM public.profiles_interests_backup_2a`);
  assert.equal(backup.rows[0].c, 1);
});

test('writers merge per-row, canonicalize, never wipe on empty save', async () => {
  const db = await setup(); await asViewer(db);
  await db.query(`SELECT public.set_my_interests(ARRAY['football','brand_new_key'])`);
  let r = await db.query(`SELECT signup_strength::float s FROM public.user_interests
    WHERE user_id=$1 AND interest_key='sports'`, [viewer]);
  assert.equal(r.rows[0].s, 0.5);
  await db.query(`SELECT public.save_my_interests('{}'::jsonb, true)`);
  r = await db.query(`SELECT count(*)::int c FROM public.user_interests WHERE user_id=$1`, [viewer]);
  assert.ok(r.rows[0].c >= 5, 'empty save must not wipe interests');
  const mine = await db.query(`SELECT interests FROM public.get_my_interests()`);
  assert.ok(mine.rows[0].interests.music, 'canonical cache readable owner-only');
  assert.ok(!mine.rows[0].interests.art, 'drift key canonicalized away');
  // genuine 0.4 floor: music signup 0.5, behaviour 0 -> effective 0.4
  assert.equal(mine.rows[0].interests.music.strength, 0.4);
  // empty set_my_interests is a no-op, not an error/wipe
  const empty = await db.query(`SELECT public.set_my_interests(ARRAY[]::text[]) AS r`);
  assert.equal(empty.rows[0].r.saved, 0);
  // client cannot set behaviour via save (stripped + signup capped)
  await db.query(`SELECT public.save_my_interests(
    '{"gaming":{"sources":["behavior"],"strength":1}}'::jsonb, true)`);
  r = await db.query(`SELECT behaviour_strength::float b, signup_strength::float s
    FROM public.user_interests WHERE user_id=$1 AND interest_key='gaming'`, [viewer]);
  assert.equal(r.rows[0].b, 0, 'client behaviour stripped');
  assert.ok(r.rows[0].s <= 0.5, 'client signup capped');
  // dismissed re-selection clears dismissed_at via save
  await db.query(`UPDATE public.user_interests SET dismissed_at=now()
    WHERE user_id=$1 AND interest_key='music'`, [viewer]);
  await db.query(`SELECT public.save_my_interests(
    '{"music":{"sources":["onboarding"],"strength":0.5}}'::jsonb, true)`);
  r = await db.query(`SELECT dismissed_at FROM public.user_interests
    WHERE user_id=$1 AND interest_key='music'`, [viewer]);
  assert.equal(r.rows[0].dismissed_at, null);
  // delta is service-role only; authenticated execution denied
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(
    db.query(`SELECT public.apply_interest_delta($1,'ai',0.1)`, [viewer]),
    /permission denied/);
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  for (let i=0;i<10;i++)
    await db.query(`SELECT public.apply_interest_delta($1,'ai',0.25)`, [viewer]);
  await db.exec(`RESET ROLE`);
  r = await db.query(`SELECT behaviour_strength::float b FROM public.user_interests
    WHERE user_id=$1 AND interest_key='science_technology'`, [viewer]);
  assert.equal(r.rows[0].b, 0.25, 'daily anti-inflation bound: 10 calls cap at 0.25');
});

test('post snapshot stamped server-side, topics backfilled, client cannot forge location', async () => {
  const db = await setup();
  const { rows } = await db.query(
    `SELECT loc_country, loc_source, distribution_level FROM public.post_location_snapshots WHERE post_id=$1`, [post(1)]);
  assert.deepEqual(rows[0], { loc_country: 'NG', loc_source: 'home', distribution_level: 2 });
  const topics = await db.query(
    `SELECT topic_key, weight::float w, source FROM public.post_topics WHERE post_id=$1 ORDER BY weight DESC`, [post(1)]);
  assert.equal(topics.rows[0].topic_key, 'music');
  const kw = await db.query(
    `SELECT topic_key FROM public.post_topics WHERE post_id=$1`, [post(2)]);
  assert.ok(kw.rows.some(r => r.topic_key === 'sports'), 'football tag/keyword -> sports');
  // CRITICAL: no snapshot columns on posts (table grants + select('*')
  // would expose them via PostgREST); side table denied to clients.
  const cols = await db.query(`SELECT count(*)::int c FROM information_schema.columns
    WHERE table_schema='public' AND table_name='posts'
      AND column_name IN ('loc_country','loc_region','loc_city',
        'loc_active_country','loc_source','campus_id','distribution_level','breakout_score')`);
  assert.equal(cols.rows[0].c, 0);
  for (const role of ['anon','authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    const pub = await db.query(`SELECT id FROM public.posts WHERE id=$1`, [post(1)]);
    assert.equal(pub.rows.length, 1, role + ' still reads posts');
    await assert.rejects(
      db.query(`SELECT loc_city FROM public.post_location_snapshots WHERE post_id=$1`, [post(1)]),
      /permission denied/);
    await db.exec(`RESET ROLE`);
  }
  // new post stamped into side table server-side
  await db.query(`INSERT INTO public.posts(id,user_id,title,content)
    VALUES ($1,$2,'hello','music')`, [post(9), authorNg]);
  const snap = await db.query(`SELECT loc_country FROM public.post_location_snapshots WHERE post_id=$1`, [post(9)]);
  assert.equal(snap.rows[0].loc_country, 'NG');
});

test('shadow core: gates hold, pools attributed, divergence logged, nothing served live', async () => {
  const db = await setup(); await asViewer(db);
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(
    db.query(`SELECT * FROM public.get_home_candidates_shadow($1,100)`, [viewer]),
    /permission denied/, 'authenticated cannot run shadow / generate logs');
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  const { rows } = await db.query(`SELECT * FROM public.get_home_candidates_shadow($1,100)`, [viewer]);
  await db.exec(`RESET ROLE`);
  const ids = rows.map(r => r.post_id);
  assert.ok(ids.includes(post(1)), 'local interest post in shadow pool');
  assert.ok(!ids.includes(post(3)), 'blocked author excluded');
  assert.ok(!ids.includes(post(4)), 'draft excluded');
  assert.ok(!ids.includes(post(2)), 'engaged-seen excluded on home');
  assert.equal(rows.find(r => r.post_id === post(1)).pool, 'home');
  const runs = await db.query(`SELECT metrics FROM public.rec_shadow_runs WHERE user_id=$1`, [viewer]);
  assert.equal(runs.rows.length, 1);
  assert.ok(runs.rows[0].metrics.shadow_count >= 1);
  // divergence replica applies block/hidden gates: blocked post in neither list
  assert.ok(!runs.rows[0].metrics.phase1_top10.includes(post(3)));
  assert.ok(!runs.rows[0].metrics.shadow_top10.includes(post(3)));
  const cfg = await db.query(`SELECT value FROM public.rec_config WHERE key='phase2_ranking_enabled'`);
  assert.equal(cfg.rows[0].value, false);
  const seen = await db.query(`SELECT seen_strength FROM public.user_seen_posts WHERE post_id=$1`, [post(2)]);
  assert.equal(seen.rows[0].seen_strength, 'engaged');
});

test('privacy: new tables RPC-only, core not client-callable, surfaces extended', async () => {
  const db = await setup();
  const grants = await db.query(`
    SELECT count(*)::int c FROM information_schema.role_table_grants
    WHERE table_schema='public' AND grantee IN ('anon','authenticated')
      AND table_name IN ('user_interests','interest_catalog','interest_aliases',
        'interest_quarantine','post_topics','rec_surface_profiles','feed_snapshots',
        'rec_shadow_runs','campuses','campus_members','profiles_interests_backup_2a',
        'post_location_snapshots','interest_delta_log')`);
  assert.equal(grants.rows[0].c, 0);
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(
    db.query(`SELECT * FROM public.rec_post_candidates($1,'home','',10,'composer')`, [viewer]),
    /permission denied/);
  await db.exec(`RESET ROLE`);
  await db.query(`INSERT INTO public.post_impressions(user_id,post_id,surface,kind,client_event_id)
    VALUES ($1,$2,'video_foryou','rendered',gen_random_uuid())`, [viewer, post(1)]);
});

test('backfill verification aborts on partial strength loss', async () => {
  // Pre-existing conflicting row (lower strength) makes backfill
  // ON CONFLICT DO NOTHING keep 0.1 while raw expects 0.5 for music:
  // strengthened reconciliation must abort the whole migration.
  await assert.rejects(setup(`
    CREATE TABLE public.user_interests (
      user_id uuid NOT NULL, interest_key text NOT NULL,
      signup_strength numeric NOT NULL DEFAULT 0,
      behaviour_strength numeric NOT NULL DEFAULT 0,
      sources text[] NOT NULL DEFAULT '{}',
      provenance text[] NOT NULL DEFAULT '{}',
      first_selected_at timestamptz NOT NULL DEFAULT now(),
      last_signal_at timestamptz NOT NULL DEFAULT now(),
      dismissed_at timestamptz,
      PRIMARY KEY (user_id, interest_key));
    INSERT INTO public.user_interests(user_id,interest_key,signup_strength)
    VALUES ('${viewer}','music',0.1);`),
    /interest backfill verification failed/);
});

test('shadow viewer context: service-role (auth.uid NULL) still evaluates gates for p_viewer_id', async () => {
  const db = await setup();
  // Extra gate cases, inserted post-migration (snapshot trigger stamps).
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags) VALUES
      ('${post(5)}','${authorNg}','Followers only','music',ARRAY['music']),
      ('${post(6)}','${authorNg}','Hidden by viewer','music',ARRAY['music']),
      ('${post(7)}','${viewer}','Own permanently retired','music',ARRAY['music']),
      ('${post(8)}','${authorNg}','Inactive verification','music',ARRAY['music']),
      ('${post(10)}','${authorNg}','Active verification','music',ARRAY['music']);
    UPDATE public.posts SET visibility='followers' WHERE id='${post(5)}';
    INSERT INTO public.user_hidden_posts VALUES ('${viewer}','${post(6)}');
    INSERT INTO privacy_v2_private.post_deletions VALUES ('${post(7)}','${viewer}',true);
    INSERT INTO privacy_v2_private.verification_posts VALUES
      ('${post(8)}',false), ('${post(10)}',true);`);
  // Reproduce the production mismatch: no JWT claim, so auth.uid()
  // is NULL exactly as under service-role execution. The live
  // readable helpers therefore return false for every post...
  await db.exec(`SET request.jwt.claim.sub = ''`);
  const uid = await db.query(`SELECT auth.uid() AS u,
    public.permanent_post_readable($1,$2) AS perm,
    public.verification_post_readable($1,$2) AS ver`, [post(1), authorNg]);
  assert.deepEqual(uid.rows[0], { u: null, perm: false, ver: false },
    'boundary modelled: auth.uid()-keyed gates fail closed under service role');
  // ...but shadow, run as service_role with an explicit viewer,
  // evaluates the same gates in that viewer's context.
  await db.exec(`SET ROLE service_role`);
  const { rows } = await db.query(
    `SELECT * FROM public.get_home_candidates_shadow($1,100)`, [viewer]);
  await db.exec(`RESET ROLE`);
  const ids = rows.map(r => r.post_id);
  assert.ok(ids.includes(post(1)), 'ordinary post returned despite auth.uid NULL');
  assert.ok(ids.includes(post(10)), 'active verification post returned');
  assert.ok(!ids.includes(post(5)), 'followers-only post excluded for non-approved viewer');
  assert.ok(!ids.includes(post(6)), 'viewer-hidden post excluded');
  assert.ok(!ids.includes(post(7)), 'own permanently-retired post excluded');
  assert.ok(!ids.includes(post(8)), 'inactive verification post excluded');
  assert.ok(!ids.includes(post(3)), 'blocked author excluded');
  const runs = await db.query(
    `SELECT metrics FROM public.rec_shadow_runs WHERE user_id=$1`, [viewer]);
  assert.equal(runs.rows.length, 1);
  assert.ok(runs.rows[0].metrics.shadow_count >= 2, 'shadow evidence non-empty');
  assert.ok(runs.rows[0].metrics.phase1_count >= 2, 'phase1 replica non-empty');
  assert.ok(runs.rows[0].metrics.overlap >= 2, 'overlap computed on real sets');
  assert.ok(!runs.rows[0].metrics.phase1_top10.includes(post(5)));
  assert.ok(!runs.rows[0].metrics.phase1_top10.includes(post(8)));
  // No widened client access: authenticated still cannot execute the
  // shadow RPC or the viewer-scoped helpers.
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(
    db.query(`SELECT * FROM public.get_home_candidates_shadow($1,100)`, [viewer]),
    /permission denied/);
  await assert.rejects(
    db.query(`SELECT public.rec_permanent_post_readable_for($1,$2,$3)`,
      [post(1), authorNg, viewer]), /permission denied/);
  await assert.rejects(
    db.query(`SELECT public.rec_age_band_for($1)`, [viewer]),
    /permission denied/);
  await db.exec(`RESET ROLE`);
});

test('shadow age gate uses viewer band, not auth.uid band', async () => {
  const db = await setup();
  await db.exec(`
    UPDATE public.profile_setup
      SET date_of_birth = current_date - interval '15 years'
      WHERE user_id='${viewer}';
    UPDATE public.posts SET age_rating='adult' WHERE id='${post(1)}';
    UPDATE public.posts SET age_rating='general' WHERE id='${post(10)}';
    INSERT INTO public.posts(id,user_id,title,content,tags,age_rating)
      VALUES ('${post(10)}','${authorNg}','General post','music',ARRAY['music'],'general')
      ON CONFLICT (id) DO NOTHING;
    UPDATE public.rec_config SET value='true'::jsonb
      WHERE key='age_gate_enforced';
    SET request.jwt.claim.sub = '';`);
  await db.exec(`SET ROLE service_role`);
  const { rows } = await db.query(
    `SELECT * FROM public.get_home_candidates_shadow($1,100)`, [viewer]);
  await db.exec(`RESET ROLE`);
  const ids = rows.map(r => r.post_id);
  assert.ok(!ids.includes(post(1)), 'teen viewer: adult-rated post excluded in shadow');
  assert.ok(ids.includes(post(10)), 'teen viewer: general post still returned');
});
