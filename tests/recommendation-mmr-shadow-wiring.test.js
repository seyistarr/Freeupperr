import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// M1b shadow wiring: disposable PGlite only. Stub core/config/profile/
// cohort/deliveries mirror production shapes; M1a artefact + M1b
// wiring applied unapplied-to-production.
const m1a = await readFile(new URL(
  '../supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql',
  import.meta.url), 'utf8');
const m1b = await readFile(new URL(
  '../supabase/migrations/20261231130000_recommendation_home_mmr_shadow_wiring.sql',
  import.meta.url), 'utf8');

const viewer = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const post = n => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const KEY = 'test-hmac-key-at-least-32-characters-long';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${viewer}'), ('${other}');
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
    CREATE TABLE public.posts(id uuid PRIMARY KEY, user_id uuid,
      created_at timestamptz DEFAULT now(), media_type text,
      sound_id uuid, is_hidden boolean DEFAULT false);
    CREATE TABLE public.profile_setup(user_id uuid PRIMARY KEY,
      home_country_code text);
    CREATE TABLE public.user_interests(user_id uuid, interest_key text,
      dismissed_at timestamptz, PRIMARY KEY(user_id,interest_key));
    CREATE TABLE public.post_location_snapshots(post_id uuid PRIMARY KEY,
      loc_country text);
    CREATE TABLE public.post_impressions(id bigint GENERATED ALWAYS AS
      IDENTITY PRIMARY KEY, user_id uuid, post_id uuid);
    CREATE FUNCTION public.rec_post_readable(uuid, uuid) RETURNS boolean
    LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM public.posts
      WHERE id=$1 AND NOT is_hidden) $$;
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
  `);
  // 30 posts: 5 own, 25 other authors alternating; 3 preview-seen,
  // 1 engaged-seen (must never count as recycled).
  let rows = [];
  for (let i = 1; i <= 30; i++) {
    const author = i <= 5 ? viewer
      : `00000000-0000-4000-8000-0000000002${String(i % 5).padStart(2, '0')}`;
    const age = i > 25 ? 120 : i;
    rows.push(`('${post(i)}','${author}',now()-interval '${age} days')`);
  }
  await db.exec(`INSERT INTO public.posts(id,user_id,created_at) VALUES ${rows.join(',')};
    UPDATE public.posts SET media_type='video',
      sound_id='00000000-0000-4000-8000-000000000301'
      WHERE id IN ('${post(6)}','${post(7)}');
    UPDATE public.posts SET media_type='image' WHERE media_type IS NULL;
    INSERT INTO public.profile_setup VALUES ('${viewer}','NG');
    INSERT INTO public.user_interests VALUES ('${viewer}','football',NULL);
    INSERT INTO public.post_topics VALUES
      ('${post(6)}','football'),('${post(7)}','music');
    INSERT INTO public.post_location_snapshots
      SELECT id,'NG' FROM public.posts;
    INSERT INTO public.user_seen_posts VALUES
      ('${viewer}','${post(10)}',now()-interval '5 days',false,'preview'),
      ('${viewer}','${post(11)}',now()-interval '4 days',false,'preview'),
      ('${viewer}','${post(12)}',now()-interval '3 days',true,'engaged');
    INSERT INTO public.rec_candidate_deliveries(user_id,post_id)
      VALUES ('${viewer}','${post(1)}'), ('${other}','${post(2)}');`);
  await db.exec(m1a);
  await db.exec(m1b);
  return db;
}
const q = async (db, sql) => (await db.query(sql)).rows;

test('defaults OFF: config, profile disabled, runner disabled no writes', async () => {
  const db = await setup();
  const cfg = await q(db, `SELECT key,value FROM public.rec_config
    WHERE key LIKE 'home_mmr%' ORDER BY key`);
  const map = Object.fromEntries(cfg.map(r => [r.key, r.value]));
  assert.equal(map.home_mmr_shadow_enabled, false);
  assert.equal(map.home_mmr_serving_enabled, false);
  assert.equal(map.home_mmr_allowlist_only, true);
  assert.equal(Number(map.home_mmr_shadow_sample_rate), 1);
  const prof = await q(db, `SELECT enabled, weights FROM public.rec_shadow_profiles
    WHERE variant='candidate_mmr'`);
  assert.equal(prof[0].enabled, false);
  assert.equal(prof[0].weights.ranking_version, 'home-mmr-v1');
  const run = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  assert.equal(run[0].r.status, 'disabled');
  const runs = await q(db, `SELECT count(*)::int c FROM public.rec_shadow_runs`);
  assert.equal(runs[0].c, 0);
});

test('enabled but secret unconfigured fails closed, aggregate only', async () => {
  const db = await setup();
  await db.exec(`UPDATE public.rec_config SET value='true'
      WHERE key='home_mmr_shadow_enabled';
    UPDATE public.rec_shadow_profiles SET enabled=true
      WHERE variant='candidate_mmr';`);
  const run = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}',NULL) AS r`);
  assert.equal(run[0].r.status, 'secret_unconfigured');
  const runs = await q(db, `SELECT metrics FROM public.rec_shadow_runs`);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].metrics.status, 'secret_unconfigured');
  assert.ok(!JSON.stringify(runs[0].metrics).includes(post(1)));
});

test('non-allowlist viewer skipped; allowlist run aggregate guardrails', async () => {
  const db = await setup();
  await db.exec(`UPDATE public.rec_config SET value='true'
      WHERE key='home_mmr_shadow_enabled';
    UPDATE public.rec_shadow_profiles SET enabled=true
      WHERE variant='candidate_mmr';`);
  const skip = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${other}','${KEY}') AS r`);
  assert.equal(skip[0].r.status, 'skipped_not_allowlist');
  const run = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  const m = run[0].r;
  assert.equal(m.status, 'ok');
  assert.equal(m.evidence_class, 'real_allowlist');
  assert.equal(m.candidate_count, 30);
  assert.ok(m.own_top10 <= 3, `own_top10 ${m.own_top10}`);
  assert.ok(m.old_top10 <= 4, `old_top10 ${m.old_top10}`);
  assert.equal(m.engaged_recycled, 0);
  assert.equal(m.recycled_count, 2);
  assert.equal(m.snapshot_reset, false);
  assert.equal(m.snapshot_page1_matches_ranked, true);
  assert.equal(m.snapshot_page2_matches_ranked, true);
  assert.equal(m.snapshot_duplicates, 0);
  assert.equal(m.snapshot_gaps, 0);
  assert.equal(m.strata_violations, 0);
  assert.equal(m.recycled_order_violations, 0);
  assert.equal(m.leakage_top20, 0);
  assert.equal(m.seen_repeat_top20, 0);
  assert.ok(m.top_author_share_top20 > 0 && m.top_author_share_top20 <= 1);
  assert.ok(m.author_count_top20 >= 2);
  assert.ok(m.median_age_days_top20 >= 0);
  assert.ok(m.pool_shares_top20.home >= 1);
  assert.ok(m.kendall_tau_pre >= -1 && m.kendall_tau_pre <= 1);
  assert.ok(m.rbo_top20_pre > 0 && m.rbo_top20_pre <= 1);
  assert.equal(m.interest_available, true);
  assert.equal(m.location_available, true);
  assert.equal(m.location_share_mmr_top20, 1);
  assert.ok(m.interest_drop_pp <= 100);
  assert.equal(m.simulated_v6_inputs.media_type_present, 30);
  assert.equal(m.simulated_v6_inputs.sound_id_present, 2);
  assert.equal(m.simulated_v6_inputs.exploration, 'derived_client_formula');
  assert.equal(m.simulated_v6_inputs.client_local_signals, 'unavailable');
  assert.ok(!JSON.stringify(m).includes(post(1)), 'no post ids in metrics');
  const health = await q(db,
    `SELECT public.rec_home_mmr_shadow_health(7) AS h`);
  assert.equal(health[0].h.ok_runs, 1);
  assert.equal(health[0].h.engaged_recycled_total, 0);
});

test('sampler: allowlist deliveries only, 30-min session dedupe', async () => {
  const db = await setup();
  await db.exec(`UPDATE public.rec_config SET value='true'
      WHERE key='home_mmr_shadow_enabled';
    UPDATE public.rec_shadow_profiles SET enabled=true
      WHERE variant='candidate_mmr';`);
  const first = await q(db,
    `SELECT public.rec_home_mmr_shadow_sample('${KEY}') AS r`);
  assert.equal(first[0].r.ran, 1);
  const second = await q(db,
    `SELECT public.rec_home_mmr_shadow_sample('${KEY}') AS r`);
  assert.equal(second[0].r.ran, 0);
});

test('grants service-role only; retention prune 30d candidate_mmr only', async () => {
  const db = await setup();
  const grants = await q(db, `
    SELECT proname,
      has_function_privilege('anon', oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', oid, 'EXECUTE') AS svc
    FROM pg_proc WHERE proname LIKE 'rec_home_mmr_shadow%'`);
  assert.equal(grants.length, 4);
  for (const g of grants) {
    assert.equal(g.anon, false, g.proname);
    assert.equal(g.auth, false, g.proname);
    assert.equal(g.svc, true, g.proname);
  }
  await db.exec(`INSERT INTO public.rec_shadow_runs(user_id,surface,metrics,created_at)
    VALUES ('${viewer}','home','{"variant":"candidate_mmr","status":"ok"}',
            now()-interval '31 days'),
           ('${viewer}','home','{"variant":"candidate","status":"ok"}',
            now()-interval '31 days'),
           ('${viewer}','home','{"variant":"candidate_mmr","status":"ok"}',now())`);
  const pruned = await q(db,
    `SELECT public.rec_home_mmr_shadow_prune() AS n`);
  assert.equal(pruned[0].n, 1);
  const left = await q(db, `SELECT count(*)::int c FROM public.rec_shadow_runs`);
  assert.equal(left[0].c, 2);
});

test('idempotent re-apply keeps defaults and profile disabled', async () => {
  const db = await setup();
  await db.exec(m1b);
  const prof = await q(db, `SELECT enabled FROM public.rec_shadow_profiles
    WHERE variant='candidate_mmr'`);
  assert.equal(prof[0].enabled, false);
  const cfg = await q(db, `SELECT value FROM public.rec_config
    WHERE key='home_mmr_shadow_enabled'`);
  assert.equal(cfg[0].value, false);
});

async function enable(db) {
  await db.exec(`UPDATE public.rec_config SET value='true'
      WHERE key='home_mmr_shadow_enabled';
    UPDATE public.rec_shadow_profiles SET enabled=true
      WHERE variant='candidate_mmr';`);
}

test('sample rate honoured: 0 runs nobody, partial subset, 1 all', async () => {
  const db = await setup(); await enable(db);
  // 19 extra allowlist viewers with deliveries (20 total).
  let users = [], allow = [`'${viewer}'`], deliveries = [];
  for (let i = 0; i < 19; i++) {
    const u = `00000000-0000-4000-8000-0000000010${String(i).padStart(2,'0')}`;
    users.push(`('${u}')`); allow.push(`'${u}'`);
    deliveries.push(`('${u}','${post(1)}')`);
  }
  await db.exec(`INSERT INTO auth.users VALUES ${users.join(',')};
    UPDATE public.rec_home_cohort_config
      SET allowlist = ARRAY[${allow.join(',')}]::uuid[];
    INSERT INTO public.rec_candidate_deliveries(user_id,post_id)
      VALUES ${deliveries.join(',')}
      ON CONFLICT DO NOTHING;
    UPDATE public.rec_config SET value='0'
      WHERE key='home_mmr_shadow_sample_rate';`);
  let r = await q(db, `SELECT public.rec_home_mmr_shadow_sample('${KEY}') AS r`);
  assert.equal(r[0].r.ran, 0);
  assert.equal(r[0].r.sampled_out, 20);
  await db.exec(`UPDATE public.rec_config SET value='0.5'
    WHERE key='home_mmr_shadow_sample_rate';`);
  r = await q(db, `SELECT public.rec_home_mmr_shadow_sample('${KEY}') AS r`);
  assert.ok(r[0].r.ran > 0 && r[0].r.ran < 20,
    `partial ran ${r[0].r.ran}`);
  assert.equal(r[0].r.ran + r[0].r.sampled_out, 20);
  // Clear dedupe window, rate 1 runs everyone eligible.
  await db.exec(`DELETE FROM public.rec_shadow_runs;
    UPDATE public.rec_config SET value='1'
      WHERE key='home_mmr_shadow_sample_rate';`);
  r = await q(db, `SELECT public.rec_home_mmr_shadow_sample('${KEY}') AS r`);
  assert.equal(r[0].r.ran, 20);
  assert.equal(r[0].r.sampled_out, 0);
});

test('health sessions count ok runs only; bounds breach flagged', async () => {
  const db = await setup(); await enable(db);
  await q(db, `SELECT public.rec_home_mmr_shadow_run('${viewer}',NULL) AS r`);
  let h = await q(db, `SELECT public.rec_home_mmr_shadow_health(7) AS h`);
  assert.equal(h[0].h.ok_runs, 0);
  assert.equal(h[0].h.sessions, 0, 'secret-unconfigured must not count');
  await q(db, `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  h = await q(db, `SELECT public.rec_home_mmr_shadow_health(7) AS h`);
  assert.equal(h[0].h.ok_runs, 1);
  assert.equal(h[0].h.sessions, 1);
  assert.equal(h[0].h.latency_bound_breached, false);
  await db.exec(`UPDATE public.rec_config SET value='0'
    WHERE key='home_mmr_shadow_latency_p95_bound_ms';`);
  h = await q(db, `SELECT public.rec_home_mmr_shadow_health(7) AS h`);
  assert.equal(h[0].h.latency_bound_breached, true);
});

test('leakage measured: hidden candidate in feed counts, not hardcoded', async () => {
  const db = await setup(); await enable(db);
  await db.exec(`UPDATE public.posts SET is_hidden=true WHERE id='${post(6)}'`);
  const run = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${viewer}','${KEY}') AS r`);
  assert.equal(run[0].r.status, 'ok');
  assert.ok(run[0].r.leakage_total >= 1,
    `leakage_total ${run[0].r.leakage_total}`);
});

test('error recording never raises for nonexistent viewer', async () => {
  const db = await setup(); await enable(db);
  await db.exec(`UPDATE public.rec_config SET value='false'
    WHERE key='home_mmr_allowlist_only';`);
  const ghost = '00000000-0000-4000-8000-000000000099';
  const run = await q(db,
    `SELECT public.rec_home_mmr_shadow_run('${ghost}',NULL) AS r`);
  assert.equal(run[0].r.status, 'secret_unconfigured');
});

test('re-apply after enable preserves config (not a kill switch)', async () => {
  const db = await setup(); await enable(db);
  await db.exec(m1b);
  const cfg = await q(db, `SELECT value FROM public.rec_config
    WHERE key='home_mmr_shadow_enabled'`);
  assert.equal(cfg[0].value, true);
});
