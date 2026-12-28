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

const viewer = '00000000-0000-4000-8000-000000000001';
const authorNg = '00000000-0000-4000-8000-000000000002';
const authorUs = '00000000-0000-4000-8000-000000000003';
const blocked = '00000000-0000-4000-8000-000000000004';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const CATALOG = ['comedy','music','dance','movies_tv','gaming','esports','sports','politics','news_current_events','fashion_beauty','food_drink','food_culture','travel','lifestyle','relationships','family_parenting','health_fitness','education','science_technology','business_finance','careers_jobs','art_creativity','diy_crafts','automotive','pets_animals','religion_spirituality','self_improvement','culture_language','history','books_writing','photography','nature_outdoors','home_garden','shopping_products','celebrity_pop_culture','podcasts'];

async function setup() {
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
      profile_country_code text, profile_region text);
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY,
      home_country_code text, home_region text, detected_country_code text);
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
    CREATE FUNCTION public.permanent_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION public.verification_post_readable(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION public.my_age_band() RETURNS text LANGUAGE sql STABLE AS
      $$ SELECT 'unknown' $$;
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
    GRANT SELECT, UPDATE ON public.posts TO authenticated; -- production table grants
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
  await db.exec(migration);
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
  await db.query(`SELECT public.apply_interest_delta('ai', 0.1)`);
  r = await db.query(`SELECT behaviour_strength::float b FROM public.user_interests
    WHERE user_id=$1 AND interest_key='science_technology'`, [viewer]);
  assert.equal(r.rows[0].b, 0.1);
});

test('post snapshot stamped server-side, topics backfilled, client cannot forge location', async () => {
  const db = await setup();
  const { rows } = await db.query(
    `SELECT loc_country, loc_source, distribution_level FROM public.posts WHERE id=$1`, [post(1)]);
  assert.deepEqual(rows[0], { loc_country: 'NG', loc_source: 'home', distribution_level: 2 });
  const topics = await db.query(
    `SELECT topic_key, weight::float w, source FROM public.post_topics WHERE post_id=$1 ORDER BY weight DESC`, [post(1)]);
  assert.equal(topics.rows[0].topic_key, 'music');
  const kw = await db.query(
    `SELECT topic_key FROM public.post_topics WHERE post_id=$1`, [post(2)]);
  assert.ok(kw.rows.some(r => r.topic_key === 'sports'), 'football tag/keyword -> sports');
  await db.exec(`SET ROLE authenticated; SET request.jwt.claims = '{"role":"authenticated"}'`);
  await assert.rejects(
    db.query(`UPDATE public.posts SET loc_country='US' WHERE id=$1`, [post(1)]),
    /post_location_read_only/);
  await db.exec(`RESET ROLE`);
});

test('shadow core: gates hold, pools attributed, divergence logged, nothing served live', async () => {
  const db = await setup(); await asViewer(db);
  const { rows } = await db.query(`SELECT * FROM public.get_home_candidates_shadow(100)`);
  const ids = rows.map(r => r.post_id);
  assert.ok(ids.includes(post(1)), 'local interest post in shadow pool');
  assert.ok(!ids.includes(post(3)), 'blocked author excluded');
  assert.ok(!ids.includes(post(4)), 'draft excluded');
  assert.ok(!ids.includes(post(2)), 'engaged-seen excluded on home');
  assert.equal(rows.find(r => r.post_id === post(1)).pool, 'home');
  const runs = await db.query(`SELECT metrics FROM public.rec_shadow_runs WHERE user_id=$1`, [viewer]);
  assert.equal(runs.rows.length, 1);
  assert.ok(runs.rows[0].metrics.shadow_count >= 1);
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
        'rec_shadow_runs','campuses','campus_members','profiles_interests_backup_2a')`);
  assert.equal(grants.rows[0].c, 0);
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(
    db.query(`SELECT * FROM public.rec_post_candidates($1,'home','',10,'composer')`, [viewer]),
    /permission denied/);
  await db.exec(`RESET ROLE`);
  await db.query(`INSERT INTO public.post_impressions(user_id,post_id,surface,kind,client_event_id)
    VALUES ($1,$2,'video_foryou','rendered',gen_random_uuid())`, [viewer, post(1)]);
});
