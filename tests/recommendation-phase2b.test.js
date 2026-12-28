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
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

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
  // Shadow execution flag enforced in-path: enable in fixture only.
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_shadow_enabled'`);
  return db;
}
const asViewer = db => db.exec(`SET request.jwt.claim.sub = '${viewer}'`);
const friend = '00000000-0000-4000-8000-000000000005';
const stranger = '00000000-0000-4000-8000-000000000006';
async function seedPeople(db) {
  await db.exec(`
    INSERT INTO auth.users VALUES ('${friend}'),('${stranger}');
    INSERT INTO public.profiles(id, profile_country_code) VALUES
      ('${friend}','NG'),('${stranger}','NG');
    INSERT INTO public.profile_setup(user_id,home_country_code,home_region)
      VALUES ('${friend}','NG','Lagos'),('${stranger}','NG','Lagos');
    INSERT INTO public.follows(follower_id,following_id,status) VALUES
      ('${viewer}','${authorNg}','active'),
      ('${viewer}','${friend}','active'),
      ('${friend}','${viewer}','active');`);
}
const enableShadowProfiles = db => db.exec(
  `UPDATE public.rec_shadow_profiles SET enabled=true`);
const shadowIds = async (db, surface, tab, source, variant='candidate', limit=100) => {
  await enableShadowProfiles(db); // fixture-only explicit enablement
  await db.exec(`SET ROLE service_role`);
  const { rows } = await db.query(
    `SELECT post_id FROM public.rec_post_candidates_v2($1,$2,$3,$4,$5,$6)`,
    [viewer, surface, tab, limit, source, variant]);
  await db.exec(`RESET ROLE`);
  return rows.map(r => r.post_id);
};

test('flags disabled, candidate config modular, baseline reproduces 2a set', async () => {
  const db = await setup();
  const cfg = await db.query(`SELECT key, value FROM public.rec_config
    WHERE key LIKE 'phase2%' ORDER BY key`);
  const byKey = Object.fromEntries(cfg.rows.map(r => [r.key, r.value]));
  assert.equal(byKey.phase2_ranking_enabled, false);
  assert.equal(byKey.phase2b_shadow_enabled, true); // fixture-enabled
  assert.equal(byKey.phase2b_chips_enabled, false);
  assert.equal(byKey.phase2b_video_signals_enabled, false);
  const prof = await db.query(`SELECT variant, weights->>'freshness' f, old_post_cap, enabled
    FROM public.rec_shadow_profiles WHERE surface='home' ORDER BY variant`);
  assert.deepEqual(prof.rows.map(r => [r.variant, r.f, r.old_post_cap, r.enabled]),
    [['baseline','15',0,false],['candidate','30',4,false]]);
  const surfaces = await db.query(
    `SELECT count(*)::int c FROM public.rec_surface_profiles WHERE enabled`);
  assert.equal(surfaces.rows[0].c, 0);
  // per-profile enabled enforced in execution path: global flag is
  // fixture-on, profiles disabled -> execution raises, no fallback
  await db.exec(`SET ROLE service_role`);
  await assert.rejects(db.query(
    `SELECT post_id FROM public.rec_post_candidates_v2($1,'home','',100,'composer','baseline')`,
    [viewer]), /phase2b_shadow_profile_disabled/);
  await db.exec(`RESET ROLE`);
  await enableShadowProfiles(db);
  // candidate-set equivalence: v2 baseline == 2a core set (home)
  await db.exec(`SET ROLE service_role`);
  const v2 = (await db.query(
    `SELECT post_id FROM public.rec_post_candidates_v2($1,'home','',100,'composer','baseline')`,
    [viewer])).rows.map(r => r.post_id).sort();
  const v1 = (await db.query(
    `SELECT post_id FROM public.rec_post_candidates($1,'home','',100,'composer')`,
    [viewer])).rows.map(r => r.post_id).sort();
  await db.exec(`RESET ROLE`);
  assert.deepEqual(v2, v1, 'gate equivalence with Phase 2a core');
  assert.ok(!v2.includes(post(3)), 'blocked excluded');
  assert.ok(!v2.includes(post(2)), 'engaged-seen excluded home');
});

test('Following demote: follows+friends only, unseen first, seen follows, own excluded', async () => {
  const db = await setup(); await seedPeople(db);
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,source,created_at) VALUES
      ('${post(11)}','${authorNg}','followed unseen','video','studio',now()-interval '5 hours'),
      ('${post(12)}','${friend}','friend seen','video','studio',now()-interval '1 hour'),
      ('${post(13)}','${stranger}','stranger','video','studio',now()),
      ('${post(14)}','${viewer}','own video','video','studio',now()),
      ('${post(15)}','${authorNg}','followed seen older','video','studio',now()-interval '9 hours');
    INSERT INTO public.user_seen_posts(user_id,post_id,engaged,seen_strength) VALUES
      ('${viewer}','${post(12)}',false,'preview'),
      ('${viewer}','${post(15)}',true,'engaged');`);
  const ids = await shadowIds(db, 'video', 'following', 'studio');
  assert.deepEqual(ids, [post(11), post(12), post(15)],
    'unseen first chronological, then seen chronological; no stranger/own');
});

test('seen semantics per surface: home preview excluded, video preview deprioritized, watched excluded, own exception', async () => {
  const db = await setup(); await seedPeople(db);
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,source,tags) VALUES
      ('${post(21)}','${authorNg}','preview home','music','composer',ARRAY['music']),
      ('${post(22)}','${authorNg}','preview video','music','studio',ARRAY['music']),
      ('${post(23)}','${authorNg}','watched video','music','studio',ARRAY['music']),
      ('${post(24)}','${viewer}','own preview home','music','composer',ARRAY['music']),
      ('${post(25)}','${viewer}','own preview video','music','studio',ARRAY['music']);
    INSERT INTO public.user_seen_posts(user_id,post_id,engaged,seen_strength) VALUES
      ('${viewer}','${post(21)}',false,'preview'),
      ('${viewer}','${post(22)}',false,'preview'),
      ('${viewer}','${post(23)}',false,'watched'),
      ('${viewer}','${post(24)}',false,'preview'),
      ('${viewer}','${post(25)}',false,'preview');`);
  const home = await shadowIds(db, 'home', '', 'composer');
  assert.ok(!home.includes(post(21)), 'home preview excluded');
  assert.ok(home.includes(post(24)), 'home own-post exception');
  const video = await shadowIds(db, 'video', 'foryou', 'studio');
  assert.ok(video.includes(post(22)), 'video preview deprioritized, not excluded');
  assert.ok(!video.includes(post(23)), 'video watched excluded');
  assert.ok(video.includes(post(25)), 'video own-post exception (For You)');
});

test('freshness candidate + soft old cap: median age drops, interest retained (Batch 2 direction)', async () => {
  const db = await setup();
  // 8 old interest posts + 8 fresh non-interest posts, same author pool
  let values = [];
  for (let i = 0; i < 12; i++)
    values.push(`('${post(30+i)}','${authorNg}','old music ${i}','music album','composer',ARRAY['music'],now()-interval '${120+i} days')`);
  for (let i = 0; i < 6; i++)
    values.push(`('${post(50+i)}','${authorUs}','fresh ${i}','daily update','composer',ARRAY[]::text[],now()-interval '${i+1} hours')`);
  await db.exec(`INSERT INTO public.posts(id,user_id,title,content,source,tags,created_at)
    VALUES ${values.join(',')}`);
  await db.exec(`UPDATE public.posts SET views=1000
    WHERE title LIKE 'fresh %'`);
  const top = async variant => {
    const ids = await shadowIds(db, 'home', '', 'composer', variant, 10);
    const { rows } = await db.query(
      `SELECT extract(epoch FROM (now()-created_at))/86400.0 AS age,
              tags @> ARRAY['music'] AS music
       FROM public.posts WHERE id = ANY($1)`, [ids]);
    const ages = rows.map(r => Number(r.age)).sort((a,b) => a-b);
    return { median: ages[Math.floor(ages.length/2)],
             old: ages.filter(a => a > 90).length,
             music: rows.filter(r => r.music).length };
  };
  const base = await top('baseline');
  const cand = await top('candidate');
  assert.ok(cand.median < base.median,
    `candidate fresher: ${cand.median} < ${base.median}`);
  assert.ok(cand.old <= 4, `soft cap holds in top10: ${cand.old} <= 4`);
  assert.ok(cand.music >= 3, `interest relevance retained: ${cand.music}`);
});

test('location: coded pipeline repair, session-modal legacy, active stamp, no profile-country inference', async () => {
  const db = await setup(); await seedPeople(db);
  // name-only sessions self-repair via trigger + backfill map
  await db.exec(`INSERT INTO public.user_sessions(user_id,country,country_code)
    VALUES ('${stranger}','Nigeria',NULL)`);
  let r = await db.query(`SELECT country_code FROM public.user_sessions
    WHERE user_id=$1`, [stranger]);
  assert.equal(r.rows[0].country_code, 'NG', 'trigger repairs name-only session');
  // legacy unknown-location post + modal author sessions
  await db.exec(`
    UPDATE public.profile_setup SET home_country_code=NULL WHERE user_id='${stranger}';
    INSERT INTO public.posts(id,user_id,title,content) VALUES
      ('${post(51)}','${stranger}','legacy','hello');
    -- simulate pre-2b snapshot state for the legacy mapping section:
    UPDATE public.post_location_snapshots
      SET loc_country=NULL, loc_active_country=NULL, loc_source='none'
      WHERE post_id='${post(51)}';
    INSERT INTO public.user_sessions(user_id,country,country_code) VALUES
      ('${stranger}','Nigeria','NG'),('${stranger}','Nigeria','NG'),
      ('${stranger}','Nigeria','NG');`);
  // run B2 mapping statement shape (migration already applied; verify
  // semantics by re-running its UPDATE against the fixture)
  await db.exec(`
    WITH modal AS (
      SELECT user_id, country_code, count(*) AS n,
             sum(count(*)) OVER (PARTITION BY user_id) AS total
      FROM public.user_sessions WHERE country_code IS NOT NULL
      GROUP BY user_id, country_code
    ), winners AS (
      SELECT DISTINCT ON (user_id) user_id, country_code FROM modal
      WHERE total >= 3 AND n::numeric / total >= 0.6
      ORDER BY user_id, n DESC
    )
    UPDATE public.post_location_snapshots pls
    SET loc_country = w.country_code, loc_source = 'session_modal',
        distribution_level = 2
    FROM public.posts p JOIN winners w ON w.user_id = p.user_id
    WHERE pls.post_id = p.id AND pls.loc_country IS NULL;`);
  r = await db.query(`SELECT loc_country, loc_source FROM public.post_location_snapshots
    WHERE post_id=$1`, [post(51)]);
  assert.deepEqual(r.rows[0], { loc_country: 'NG', loc_source: 'session_modal' });
  // active stamp: author with no home, coded session, profile country
  // deliberately different -- stamp must use session, never profile.
  await db.exec(`
    UPDATE public.profiles SET profile_country_code='US' WHERE id='${stranger}';
    INSERT INTO public.posts(id,user_id,title,content) VALUES
      ('${post(52)}','${stranger}','new post','hello');`);
  r = await db.query(`SELECT loc_country, loc_active_country, loc_source
    FROM public.post_location_snapshots WHERE post_id=$1`, [post(52)]);
  assert.deepEqual(r.rows[0],
    { loc_country: 'NG', loc_active_country: 'NG', loc_source: 'active' },
    'active stamped from session; editable profile country ignored');
  // home author: home primary, active secondary distinct
  await db.exec(`
    INSERT INTO public.user_sessions(user_id,country,country_code,last_seen_at)
      VALUES ('${authorNg}','United States','US',now());
    INSERT INTO public.posts(id,user_id,title,content) VALUES
      ('${post(53)}','${authorNg}','travel post','hello');`);
  r = await db.query(`SELECT loc_country, loc_active_country, loc_source
    FROM public.post_location_snapshots WHERE post_id=$1`, [post(53)]);
  assert.deepEqual(r.rows[0],
    { loc_country: 'NG', loc_active_country: 'US', loc_source: 'home' });
});

test('video instrumentation: delivery-validated watched/skipped, strength upgrades, skip never marks seen', async () => {
  const db = await setup(); await seedPeople(db);
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_video_signals_enabled'`);
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,source) VALUES
      ('${post(61)}','${authorNg}','vid','music','studio'),
      ('${post(62)}','${authorNg}','vid2','music','studio'),
      ('${post(63)}','${authorNg}','undelivered','music','studio');
    INSERT INTO public.rec_candidate_deliveries(user_id,post_id,first_delivered_at) VALUES
      ('${viewer}','${post(61)}',now()-interval '15 seconds'),
      ('${viewer}','${post(62)}',now()-interval '15 seconds');`);
  await asViewer(db);
  const ev = (id, kind, extra={}) => ({
    post_id: id, surface: 'video_foryou', kind,
    client_event_id: crypto.randomUUID(), ...extra });
  let out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([
      ev(post(61),'rendered'), ev(post(62),'rendered'),
      ev(post(63),'rendered'), // undelivered: rejected
      ev(post(61),'watched',{watch_ms:5000,completion_pct:80,replay_count:1}),
      ev(post(62),'skipped',{watch_ms:900}),
      ev(post(63),'watched',{watch_ms:9000,completion_pct:90}),
    ])]);
  assert.equal(out.rows[0].r.accepted, 4);
  let r = await db.query(`SELECT seen_strength FROM public.user_seen_posts
    WHERE user_id=$1 AND post_id=$2`, [viewer, post(61)]);
  assert.equal(r.rows[0].seen_strength, 'watched');
  r = await db.query(`SELECT count(*)::int c FROM public.user_seen_posts
    WHERE user_id=$1 AND post_id=$2`, [viewer, post(62)]);
  assert.equal(r.rows[0].c, 0, 'skip does not mark seen');
  r = await db.query(`SELECT watch_ms, completion_pct, replay_count
    FROM public.post_impressions WHERE post_id=$1 AND kind='watched'`, [post(61)]);
  assert.deepEqual(r.rows[0], { watch_ms: 5000, completion_pct: 80, replay_count: 1 });
  // weak watch rejected
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([ev(post(62),'watched',{watch_ms:1000,completion_pct:5})])]);
  assert.equal(out.rows[0].r.accepted, 0);
});

test('chips flag off, snapshot pagination consistent, fairness metrics, campus tag only', async () => {
  const db = await setup(); await seedPeople(db);
  await asViewer(db);
  await assert.rejects(
    db.query(`SELECT public.set_my_post_topics($1,ARRAY['music'])`, [post(1)]),
    /chips_disabled/);
  const sugOff = await db.query(`SELECT topic_key FROM public.suggest_post_topics($1)`, [post(1)]);
  assert.equal(sugOff.rows.length, 0, 'H2 suggest flag-gated');
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_chips_enabled'`);
  const sug = await db.query(`SELECT topic_key FROM public.suggest_post_topics($1)`, [post(1)]);
  assert.ok(sug.rows.length >= 1 && sug.rows.length <= 3);
  // enable chips in fixture only: author max-3 enforced
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_chips_enabled';
    INSERT INTO public.posts(id,user_id,title,content) VALUES
      ('${post(71)}','${viewer}','mine','hello')`);
  await assert.rejects(
    db.query(`SELECT public.set_my_post_topics($1,ARRAY['music','sports','gaming','travel'])`, [post(71)]),
    /too_many_topics/);
  const saved = await db.query(
    `SELECT public.set_my_post_topics($1,ARRAY['football','music']) AS r`, [post(71)]);
  assert.equal(saved.rows[0].r.saved, 2, 'aliases canonicalized, max-3');
  // snapshot pagination: pages disjoint, union = snapshot, TTL set
  await enableShadowProfiles(db);
  await db.exec(`SET ROLE service_role`);
  const snap = (await db.query(
    `SELECT public.rec_shadow_snapshot($1,'home','',100,'composer','candidate') AS id`,
    [viewer])).rows[0].id;
  const page = async (off, lim) => (await db.query(
    `SELECT post_id, pos AS position FROM public.rec_snapshot_page($1,$2,$3)`,
    [snap, off, lim])).rows;
  const p1 = await page(0, 2), p2 = await page(2, 2), all = await page(0, 100);
  assert.deepEqual([...p1, ...p2].map(r => r.post_id),
    all.slice(0, 4).map(r => r.post_id), 'stable pagination');
  assert.deepEqual(all.map(r => r.position), all.map((_, i) => i));
  const fair = (await db.query(
    `SELECT public.rec_shadow_fairness($1,'home','','candidate') AS m`,
    [viewer])).rows[0].m;
  await db.exec(`RESET ROLE`);
  assert.ok(fair.slots >= 1 && fair.distinct_authors >= 1);
  assert.ok(fair.top_author_share > 0 && fair.top_author_share <= 1);
  assert.ok(fair.hhi > 0 && fair.hhi <= 1);
  const ttl = await db.query(`SELECT expires_at > created_at + interval '29 minutes'
      AND expires_at < created_at + interval '31 minutes' AS ok
    FROM public.feed_snapshots WHERE id=$1`, [snap]);
  assert.equal(ttl.rows[0].ok, true, '30-min TTL');
  // campus pool-tag only: non-member still sees campus-tagged post
  await db.exec(`
    INSERT INTO public.campuses(id,name) VALUES
      ('00000000-0000-4000-8000-0000000000c1','Test Campus');
    INSERT INTO public.campus_members VALUES
      ('${authorNg}','00000000-0000-4000-8000-0000000000c1');
    INSERT INTO public.posts(id,user_id,title,content,tags) VALUES
      ('${post(72)}','${authorNg}','campus post','music',ARRAY['music']);`);
  const home = await shadowIds(db, 'home', '', 'composer');
  assert.ok(home.includes(post(72)), 'campus tag never restricts visibility');
  // privacy: shadow tables/RPCs not client-accessible
  await db.exec(`SET ROLE authenticated`);
  await assert.rejects(db.query(
    `SELECT * FROM public.rec_post_candidates_v2($1,'home','',10,'composer','candidate')`,
    [viewer]), /permission denied/);
  await assert.rejects(db.query(
    `SELECT * FROM public.get_candidates_shadow_v2($1)`, [viewer]),
    /permission denied/);
  await assert.rejects(db.query(
    `SELECT loc_country FROM public.post_location_snapshots LIMIT 1`),
    /permission denied/);
  await db.exec(`RESET ROLE`);
});

test('video watch session accumulator: watched/skip/replay/completion, flag off no-op', async () => {
  const vm = await import('node:vm');
  const src = await readFile(new URL('../video-watch-signals.js', import.meta.url), 'utf8');
  const sandbox = { console };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  const api = sandbox.FreeUpperVideoWatch;
  assert.equal(api.enabled(), false);
  assert.equal(api.attach(null, post(1)), null);
  const s = api.createWatchSession({ durationMs: 10000 });
  s.play(0); s.position(9000); s.position(500); // loop wrap = replay
  s.pause(12000);
  const r = s.finish(12000);
  assert.equal(r.kind, 'watched');
  assert.equal(r.replay_count, 1);
  assert.equal(r.completion_pct, 100);
  assert.equal(r.watch_ms, 12000);
  const skip = api.createWatchSession({ durationMs: 30000 });
  skip.play(0); skip.pause(900);
  assert.equal(skip.finish(900).kind, 'skipped');
  const mid = api.createWatchSession({ durationMs: 30000 });
  mid.play(0); mid.position(9000); mid.pause(2500);
  assert.equal(mid.finish(2500).kind, 'watched', '>=25% completion counts watched');
});

test('H1 source-aware ranking: session_modal/active never home pool', async () => {
  const db = await setup(); await seedPeople(db);
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags) VALUES
      ('${post(81)}','${authorNg}','modal post','daily',ARRAY[]::text[]),
      ('${post(82)}','${authorNg}','home post','daily',ARRAY[]::text[]),
      ('${post(83)}','${authorNg}','active post','daily',ARRAY[]::text[]);
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='session_modal', loc_active_country=NULL WHERE post_id='${post(81)}';
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='home', loc_active_country=NULL WHERE post_id='${post(82)}';
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='active', loc_active_country=NULL WHERE post_id='${post(83)}';
    INSERT INTO public.user_sessions(user_id,country,country_code,last_seen_at)
      VALUES ('${viewer}','Nigeria','NG',now());`);
  await enableShadowProfiles(db);
  await db.exec(`SET ROLE service_role`);
  const { rows } = await db.query(
    `SELECT post_id, pool FROM public.rec_post_candidates_v2($1,'home','',100,'composer','candidate')`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  const pool = Object.fromEntries(rows.map(r => [r.post_id, r.pool]));
  assert.notEqual(pool[post(81)], 'home', 'session_modal never home');
  assert.notEqual(pool[post(83)], 'home', 'active never home');
  // authorNg followed by viewer -> following pool wins for home post;
  // use stranger-authored home post to prove home pool eligibility
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags) VALUES
      ('${post(84)}','${stranger}','stranger home','daily',ARRAY[]::text[]);
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='home', loc_active_country=NULL WHERE post_id='${post(84)}';`);
  await db.exec(`SET ROLE service_role`);
  const r2 = await db.query(
    `SELECT pool FROM public.rec_post_candidates_v2($1,'home','',100,'composer','candidate')
     WHERE post_id=$2`, [viewer, post(84)]);
  await db.exec(`RESET ROLE`);
  assert.equal(r2.rows[0].pool, 'home');
  // Legacy 2a shadow path is source-gated too (H1 throughout
  // ranking): stranger modal/active posts never home pool there,
  // stranger home-source post does.
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,tags) VALUES
      ('${post(85)}','${stranger}','legacy modal','daily',ARRAY[]::text[]),
      ('${post(86)}','${stranger}','legacy active','daily',ARRAY[]::text[]),
      ('${post(87)}','${stranger}','legacy home','daily',ARRAY[]::text[]);
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='session_modal', loc_active_country=NULL WHERE post_id='${post(85)}';
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='active', loc_active_country=NULL WHERE post_id='${post(86)}';
    UPDATE public.post_location_snapshots SET loc_country='NG',
      loc_source='home', loc_active_country=NULL WHERE post_id='${post(87)}';`);
  await db.exec(`SET ROLE service_role`);
  const legacy = await db.query(
    `SELECT post_id, pool FROM public.rec_post_candidates($1,'home','',100,'composer')`,
    [viewer]);
  await db.exec(`RESET ROLE`);
  const lpool = Object.fromEntries(legacy.rows.map(r => [r.post_id, r.pool]));
  assert.notEqual(lpool[post(85)], 'home', 'legacy session_modal never home');
  assert.notEqual(lpool[post(86)], 'home', 'legacy active never home');
  assert.equal(lpool[post(87)], 'home', 'legacy home source eligible');
});

test('H2/H3/country/flags: private topics, video fail-closed, fabricated watch, opened semantics', async () => {
  const db = await setup(); await seedPeople(db);
  // country mapping current ISO, obsolete absent
  const codes = await db.query(`SELECT code FROM public.rec_country_codes
    WHERE code IN ('DE','ZW','VN','YE','MM','RS','VU','CW','DD','RH','VD','YD','AC','UN')`);
  assert.deepEqual(codes.rows.map(r => r.code).sort(),
    ['CW','DE','MM','RS','VN','VU','YE','ZW']);
  const de = await db.query(
    `SELECT public.rec_country_code_for_name('Germany') AS c`);
  assert.equal(de.rows[0].c, 'DE');
  const bad = await db.query(
    `SELECT public.rec_country_code_for_name('Atlantis') AS c`);
  assert.equal(bad.rows[0].c, null);
  // H2 private post topics leak nothing even with chips enabled
  await db.exec(`
    UPDATE public.rec_config SET value='true'::jsonb WHERE key='phase2b_chips_enabled';
    INSERT INTO public.posts(id,user_id,title,content,tags,visibility) VALUES
      ('${post(91)}','${stranger}','secret','music',ARRAY['music'],'followers');`);
  await asViewer(db);
  let sug = await db.query(`SELECT topic_key FROM public.suggest_post_topics($1)`, [post(91)]);
  assert.equal(sug.rows.length, 0, 'private topics never leak');
  sug = await db.query(`SELECT topic_key FROM public.suggest_post_topics($1)`, [post(3)]);
  assert.equal(sug.rows.length, 0, 'blocked author topics never leak');
  // H3 fail closed while video flag disabled (default)
  await db.exec(`
    INSERT INTO public.posts(id,user_id,title,content,source) VALUES
      ('${post(92)}','${authorNg}','vid','music','studio');
    INSERT INTO public.rec_candidate_deliveries(user_id,post_id)
      VALUES ('${viewer}','${post(92)}');`);
  const ev = (id, kind, extra={}) => ({ post_id: id, surface: 'video_foryou',
    kind, client_event_id: crypto.randomUUID(), ...extra });
  let out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([ev(post(92),'rendered'),
      ev(post(92),'watched',{watch_ms:9000,completion_pct:90}),
      ev(post(92),'skipped',{watch_ms:100})])]);
  assert.equal(out.rows[0].r.accepted, 1, 'only rendered; watched/skipped fail closed');
  // enable: instant fabricated max is bounded by anchor elapsed
  // (~0 + 1s slack) and cannot pass watched / upgrade seen
  await db.exec(`UPDATE public.rec_config SET value='true'::jsonb
    WHERE key='phase2b_video_signals_enabled'`);
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([ev(post(92),'watched',
      {watch_ms:3600000,completion_pct:1000,replay_count:100})])]);
  assert.equal(out.rows[0].r.accepted, 0, 'instant-max fabricated watched rejected');
  let seen92 = await db.query(`SELECT count(*)::int c FROM public.user_seen_posts
    WHERE user_id=$1 AND post_id=$2 AND seen_strength='watched'`, [viewer, post(92)]);
  assert.equal(seen92.rows[0].c, 0, 'no seen upgrade from fabrication');
  // completion-only (no watch) cannot pass watched either
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([ev(post(92),'watched',{completion_pct:100})])]);
  assert.equal(out.rows[0].r.accepted, 0, 'completion-only rejected');
  // watched on a non-video surface rejected even when delivered
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([{ post_id: post(92), surface: 'home', kind: 'watched',
      client_event_id: crypto.randomUUID(), watch_ms: 9000, completion_pct: 90 }])]);
  assert.equal(out.rows[0].r.accepted, 0, 'non-video watched rejected');
  // with plausible elapsed anchor, fabricated values clamp to bound
  await db.exec(`
    UPDATE public.rec_candidate_deliveries
      SET first_delivered_at = now() - interval '15 seconds'
      WHERE user_id='${viewer}' AND post_id='${post(92)}';
    UPDATE public.post_impressions
      SET created_at = now() - interval '15 seconds'
      WHERE user_id='${viewer}' AND post_id='${post(92)}' AND kind='rendered';`);
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([ev(post(92),'watched',
      {watch_ms:3600000,completion_pct:1000,replay_count:100})])]);
  assert.equal(out.rows[0].r.accepted, 1);
  const imp = await db.query(`SELECT watch_ms, completion_pct, replay_count
    FROM public.post_impressions WHERE post_id=$1 AND kind='watched'`, [post(92)]);
  assert.ok(imp.rows[0].watch_ms <= 17000, `watch anchor-clamped ${imp.rows[0].watch_ms}`);
  assert.equal(imp.rows[0].completion_pct, 100);
  assert.ok(imp.rows[0].replay_count <= imp.rows[0].watch_ms/1000,
    'replays bounded by clamped watch');
  // opened preserves Phase 1 preview semantics (no watched upgrade)
  await db.exec(`INSERT INTO public.posts(id,user_id,title,content) VALUES
    ('${post(93)}','${authorNg}','open me','hello')`);
  out = await db.query(`SELECT public.record_impressions($1::jsonb) AS r`,
    [JSON.stringify([{ post_id: post(93), surface: 'shared', kind: 'opened',
      client_event_id: crypto.randomUUID() }])]);
  assert.equal(out.rows[0].r.accepted, 1);
  const seen = await db.query(`SELECT seen_strength FROM public.user_seen_posts
    WHERE user_id=$1 AND post_id=$2`, [viewer, post(93)]);
  assert.equal(seen.rows[0].seen_strength, 'preview', 'opened unchanged');
  // shadow flag enforced in execution path
  await db.exec(`UPDATE public.rec_config SET value='false'::jsonb
    WHERE key='phase2b_shadow_enabled'; SET ROLE service_role`);
  await assert.rejects(db.query(
    `SELECT * FROM public.rec_post_candidates_v2($1,'home','',10,'composer','candidate')`,
    [viewer]), /phase2b_shadow_disabled/);
  await db.exec(`RESET ROLE`);
});
