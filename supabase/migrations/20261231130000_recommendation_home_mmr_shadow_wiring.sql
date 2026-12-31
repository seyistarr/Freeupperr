-- FreeUpper M1b shadow wiring (PR only; UNAPPLIED).
-- Boundary: config defaults OFF, candidate_mmr profile disabled, HMAC
-- secret unconfigured (fail-closed), no serving/client/cohort/flag
-- change. Shadow runner is service-role only and off the user path:
-- it samples allowlist viewers from recorded deliveries, compares
-- pre-MMR order vs rec_home_mmr_policy over one frozen candidate set,
-- and stores aggregate metrics only in existing rec_shadow_runs.
-- Applying this file, setting the secret, and enabling the shadow
-- flag are three separate Mia approvals. Re-applying this file is
-- NOT a kill switch (it preserves enabled config/profile); the
-- shadow flag off is the kill switch. Changing the sample rate
-- resets the evidence window (recorded in docs).
BEGIN;

INSERT INTO public.rec_config(key, value) VALUES
  ('home_mmr_shadow_enabled', 'false'::jsonb),
  ('home_mmr_serving_enabled', 'false'::jsonb),
  ('home_mmr_allowlist_only', 'true'::jsonb),
  ('home_mmr_shadow_sample_rate', '1.0'::jsonb),
  ('home_mmr_shadow_latency_p95_bound_ms', '250'::jsonb),
  ('home_mmr_shadow_reset_rate_bound', '0.05'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- candidate_mmr clones the settled Home candidate profile
-- (freshness 22 + soft cap 4) and records MMR parameters.
-- Enabled is never refreshed by this migration.
INSERT INTO public.rec_shadow_profiles
  (surface, tab, variant, quotas, weights, seen_policy, old_post_cap, enabled)
SELECT surface, tab, 'candidate_mmr', quotas,
       weights || '{"mmr_lambda":0.78,"mmr_candidate_limit":80,
                    "ranking_version":"home-mmr-v1"}'::jsonb,
       seen_policy, old_post_cap, false
FROM public.rec_shadow_profiles
WHERE surface='home' AND tab='' AND variant='candidate'
ON CONFLICT (surface, tab, variant) DO UPDATE
  SET quotas=EXCLUDED.quotas, weights=EXCLUDED.weights,
      seen_policy=EXCLUDED.seen_policy, old_post_cap=EXCLUDED.old_post_cap;

-- One shadow comparison for one allowlist viewer. Service-role only;
-- caller derives p_viewer from authenticated context / deliveries,
-- never from client input. Returns a status object; never raises
-- into serving (off-path by construction) and records failures
-- aggregate-only (fail-visible).
CREATE OR REPLACE FUNCTION public.rec_home_mmr_shadow_run(
  p_viewer uuid,
  p_hmac_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_enabled boolean;
  v_profile_enabled boolean;
  v_allowlist_only boolean;
  v_entries jsonb;
  v_pre jsonb;
  v_mmr jsonb;
  v_sim jsonb;
  v_metrics jsonb;
  v_snapshot jsonb;
  v_page jsonb;
  v_reset boolean := false;
  v_page1_match boolean;
  v_page2_match boolean;
BEGIN
  SELECT COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='home_mmr_shadow_enabled'), false),
         COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='home_mmr_allowlist_only'), true)
    INTO v_enabled, v_allowlist_only;
  IF NOT v_enabled THEN
    RETURN jsonb_build_object('status','disabled');
  END IF;
  SELECT COALESCE(enabled, false) INTO v_profile_enabled
  FROM public.rec_shadow_profiles
  WHERE surface='home' AND tab='' AND variant='candidate_mmr';
  IF NOT COALESCE(v_profile_enabled, false) THEN
    RETURN jsonb_build_object('status','profile_disabled');
  END IF;
  IF v_allowlist_only AND NOT EXISTS (
    SELECT 1 FROM public.rec_home_cohort_config c
    WHERE c.id AND p_viewer = ANY(c.allowlist)) THEN
    RETURN jsonb_build_object('status','skipped_not_allowlist');
  END IF;
  -- HMAC secret unconfigured: shadow fails closed, serving untouched.
  IF p_hmac_key IS NULL OR length(p_hmac_key) < 32 THEN
    BEGIN
      INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
      VALUES (p_viewer, 'home', jsonb_build_object(
        'variant','candidate_mmr','evidence_class','real_allowlist',
        'status','secret_unconfigured'));
    EXCEPTION WHEN OTHERS THEN NULL; -- recording must never raise
    END;
    RETURN jsonb_build_object('status','secret_unconfigured');
  END IF;

  BEGIN
    WITH cand AS (
      SELECT c.post_id, c.pool, c.score, c.created_at,
             row_number() OVER () AS rn
      FROM public.rec_post_candidates_core(
        p_viewer, 'home', '', 100, 'composer', 'candidate', 100) c
    ), viewer_ctx AS (
      SELECT (SELECT ps.home_country_code FROM public.profile_setup ps
              WHERE ps.user_id = p_viewer) AS home_country,
             EXISTS (SELECT 1 FROM public.user_interests ui
                     WHERE ui.user_id = p_viewer
                       AND ui.dismissed_at IS NULL) AS has_interests
    ), enriched AS (
      SELECT cand.*,
             p.user_id AS author_id,
             (p.user_id = p_viewer) AS own,
             GREATEST(0, extract(epoch FROM (now() - cand.created_at))/86400.0) AS age_days,
             s.last_seen_at, COALESCE(s.engaged,false) AS engaged,
             COALESCE(s.seen_strength,'preview') AS seen_strength,
             (s.post_id IS NOT NULL) AS is_seen,
             p.media_type, p.sound_id,
             (SELECT count(*) FROM public.posts ap
              WHERE ap.user_id = p.user_id) AS author_post_count,
             (SELECT count(*) FROM public.post_impressions pi
              WHERE pi.post_id = cand.post_id) AS impression_count,
             COALESCE((SELECT jsonb_agg(pt.topic_key ORDER BY pt.topic_key)
                       FROM public.post_topics pt
                       WHERE pt.post_id = cand.post_id), '[]'::jsonb) AS topics,
             EXISTS (SELECT 1 FROM public.post_topics pt
                     JOIN public.user_interests ui
                       ON ui.interest_key = pt.topic_key
                      AND ui.user_id = p_viewer AND ui.dismissed_at IS NULL
                     WHERE pt.post_id = cand.post_id) AS interest_match,
             vc.has_interests AS interest_available,
             (vc.home_country IS NOT NULL AND ls.loc_country IS NOT NULL
              AND upper(ls.loc_country) = upper(vc.home_country))
               AS location_match,
             (vc.home_country IS NOT NULL AND ls.loc_country IS NOT NULL)
               AS location_available
      FROM cand
      JOIN public.posts p ON p.id = cand.post_id
      CROSS JOIN viewer_ctx vc
      LEFT JOIN public.post_location_snapshots ls ON ls.post_id = cand.post_id
      LEFT JOIN public.user_seen_posts s
        ON s.user_id = p_viewer AND s.post_id = cand.post_id
    ), ranked AS (
      SELECT *,
        row_number() OVER (PARTITION BY own ORDER BY rn) AS own_rn,
        row_number() OVER (PARTITION BY (age_days > 90) ORDER BY rn) AS old_rn
      FROM enriched
    )
    SELECT
      COALESCE(jsonb_agg(jsonb_build_object(
        'post_id', post_id::text,
        'user_id', author_id::text,
        'ordinal', rn - 1,
        'score', LEAST(100, GREATEST(0, score::double precision)),
        -- Genuine exploration: mirrors client explorationComponent
        -- (uncertainty/newness/small-creator, weights .55/.20/.25)
        -- from real impression count, age and creator post count.
        -- No fabricated pool-based value.
        'exploration', (
          0.55 * (1.0 / sqrt(1 + impression_count / 25.0))
          + 0.20 * exp(-(age_days * 24.0) / 72.0)
          + 0.25 * (1.0 / sqrt(1 + author_post_count / 10.0))),
        'topics', topics,
        'media_type', media_type, 'sound_id', sound_id::text,
        'pool', pool, 'age_days', age_days, 'own', own,
        'is_seen', is_seen, 'engaged', engaged,
        'interest_match', interest_match,
        'interest_available', interest_available,
        'location_match', location_match,
        'location_available', location_available,
        'author_post_count', author_post_count,
        'last_seen_epoch', CASE WHEN last_seen_at IS NULL THEN NULL
          ELSE extract(epoch FROM last_seen_at) END,
        'stratum', CASE
          WHEN own AND own_rn > 3 THEN 'own_excess'
          WHEN is_seen AND NOT engaged AND seen_strength='preview'
               AND NOT own THEN 'recycled'
          WHEN age_days > 90 AND old_rn > 4 AND NOT own THEN 'old_excess'
          ELSE 'fill' END
      ) ORDER BY rn), '[]'::jsonb),
      COALESCE(jsonb_agg(post_id::text ORDER BY rn), '[]'::jsonb)
    INTO v_entries, v_pre
    FROM ranked;

    v_mmr := public.rec_home_mmr_policy(v_entries);
    -- Simulated client v6 over the same frozen set (whole-pool MMR).
    -- Labelled simulated: client-local signals are unavailable here.
    v_sim := public.rec_mmr_rank(v_entries, '{}'::jsonb);

    -- Snapshot/cursor probe over the ACTUAL ranked sequence:
    -- rec_snapshot_create applies rec_home_mmr_policy internally, so
    -- its page 1 must equal v_mmr[1..20] and the cursor page must
    -- equal v_mmr[21..40]. Both equalities are measured, not assumed.
    v_snapshot := public.rec_snapshot_create(
      p_viewer, 'home', '', 'home-mmr-v1', v_entries, p_hmac_key, now(), 20);
    v_page1_match := (v_snapshot->'page') = COALESCE(
      (SELECT jsonb_agg(value ORDER BY ord)
       FROM jsonb_array_elements(v_mmr) WITH ORDINALITY t(value,ord)
       WHERE ord <= 20), '[]'::jsonb);
    IF jsonb_array_length(v_mmr) > 20 THEN
      v_page := public.rec_snapshot_page(
        v_snapshot->>'next_cursor', p_viewer, 'home', '', 'home-mmr-v1',
        p_hmac_key, now(), 20, v_entries, NULL);
      v_reset := COALESCE(v_page->>'status','') <> 'ok';
      v_page2_match := NOT v_reset AND (v_page->'page') = COALESCE(
        (SELECT jsonb_agg(value ORDER BY ord)
         FROM jsonb_array_elements(v_mmr) WITH ORDINALITY t(value,ord)
         WHERE ord > 20 AND ord <= 40), '[]'::jsonb);
    ELSE
      v_page2_match := true; -- no second page exists to mismatch
    END IF;

    -- All guardrails below are MEASURED from the frozen entries and
    -- the three sequences (pre / policy-MMR / simulated v6). No
    -- hardcoded success values. Shares are over top-20 (or fewer).
    WITH ent AS (
      SELECT e->>'post_id' AS post_id, e->>'user_id' AS author_id,
             e->>'stratum' AS stratum, e->>'pool' AS pool,
             (e->>'age_days')::double precision AS age_days,
             (e->>'own')::boolean AS own,
             (e->>'is_seen')::boolean AS is_seen,
             (e->>'engaged')::boolean AS engaged,
             (e->>'interest_match')::boolean AS interest_match,
             (e->>'interest_available')::boolean AS interest_available,
             (e->>'location_match')::boolean AS location_match,
             (e->>'location_available')::boolean AS location_available,
             (e->>'author_post_count')::int AS author_post_count,
             e->>'media_type' AS media_type, e->'topics' AS topics,
             (e->>'last_seen_epoch')::double precision AS last_seen_epoch,
             CASE e->>'stratum' WHEN 'fill' THEN 0 WHEN 'old_excess' THEN 1
                  WHEN 'recycled' THEN 2 ELSE 3 END AS stratum_rank
      FROM jsonb_array_elements(v_entries) e
    ), mmr AS (
      SELECT value AS post_id, ord FROM jsonb_array_elements_text(v_mmr)
        WITH ORDINALITY t(value,ord)
    ), pre AS (
      SELECT value AS post_id, ord FROM jsonb_array_elements_text(v_pre)
        WITH ORDINALITY t(value,ord)
    ), sim AS (
      SELECT value AS post_id, ord FROM jsonb_array_elements_text(v_sim)
        WITH ORDINALITY t(value,ord)
    ), mmr_ent AS (
      SELECT m.ord, e.* FROM mmr m JOIN ent e ON e.post_id = m.post_id
    ), top20 AS (SELECT * FROM mmr_ent WHERE ord <= 20),
    pre20 AS (SELECT e.* FROM pre p JOIN ent e ON e.post_id=p.post_id
              WHERE p.ord <= 20),
    agg AS (
      SELECT
        (SELECT count(*) FROM mmr_ent a JOIN mmr_ent b
          ON a.ord < b.ord AND a.stratum_rank > b.stratum_rank)
          AS strata_violations,
        (SELECT count(*) FROM mmr_ent a JOIN mmr_ent b
          ON a.ord < b.ord AND a.stratum='recycled' AND b.stratum='recycled'
         AND a.last_seen_epoch > b.last_seen_epoch)
          AS recycled_order_violations,
        (SELECT count(*) FROM top20 t
          WHERE NOT public.rec_post_readable(t.post_id::uuid, p_viewer))
          AS leakage_top20,
        (SELECT count(*) FROM mmr_ent t
          WHERE NOT public.rec_post_readable(t.post_id::uuid, p_viewer))
          AS leakage_total,
        (SELECT count(*) FROM top20 WHERE is_seen AND NOT engaged AND stratum <> 'recycled')
          AS seen_repeat_top20,
        (SELECT count(*) FROM top20 WHERE engaged) AS engaged_seen_top20,
        (SELECT count(*) FROM top20 WHERE own) AS own_top20,
        (SELECT count(*) FROM mmr_ent WHERE ord<=10 AND own) AS own_top10,
        (SELECT count(*) FROM mmr_ent WHERE ord<=10 AND age_days > 90)
          AS old_top10,
        (SELECT count(*) FROM ent WHERE stratum='recycled') AS recycled_count,
        (SELECT count(*) FROM ent WHERE stratum='recycled' AND engaged)
          AS engaged_recycled,
        (SELECT count(DISTINCT author_id) FROM top20) AS author_count_top20,
        (SELECT COALESCE(max(c),0) FROM
          (SELECT count(*) c FROM top20 GROUP BY author_id) x)
          AS top_author_count_top20,
        (SELECT count(DISTINCT topic) FROM top20 t,
          jsonb_array_elements_text(t.topics) topic) AS topic_count_top20,
        (SELECT count(DISTINCT media_type) FROM top20
          WHERE media_type IS NOT NULL) AS media_type_count_top20,
        (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY age_days)
          FROM top20) AS median_age_days_top20,
        (SELECT count(*) FROM top20 WHERE author_post_count <= 5)
          AS smaller_creator_top20,
        (SELECT COALESCE(jsonb_object_agg(pool, c), '{}'::jsonb) FROM
          (SELECT pool, count(*) c FROM top20 GROUP BY pool) x)
          AS pool_shares_top20,
        (SELECT bool_or(interest_available) FROM ent) AS interest_available,
        (SELECT bool_or(location_available) FROM ent) AS location_available,
        (SELECT avg(interest_match::int) FROM pre20) AS interest_pre,
        (SELECT avg(interest_match::int) FROM top20) AS interest_mmr,
        (SELECT avg(location_match::int) FROM pre20) AS location_pre,
        (SELECT avg(location_match::int) FROM top20) AS location_mmr,
        (SELECT count(*) FROM top20) AS top20_n,
        -- Kendall tau vs pre and vs simulated v6 over common items
        (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE
           sum(CASE WHEN (a.ord-b.ord)*(c.ord-d.ord) > 0 THEN 1 ELSE -1 END)
             ::double precision / count(*) END
         FROM mmr a JOIN mmr b ON a.post_id < b.post_id
         JOIN pre c ON c.post_id = a.post_id
         JOIN pre d ON d.post_id = b.post_id) AS kendall_pre,
        (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE
           sum(CASE WHEN (a.ord-b.ord)*(c.ord-d.ord) > 0 THEN 1 ELSE -1 END)
             ::double precision / count(*) END
         FROM mmr a JOIN mmr b ON a.post_id < b.post_id
         JOIN sim c ON c.post_id = a.post_id
         JOIN sim d ON d.post_id = b.post_id) AS kendall_sim,
        -- Truncated RBO (p=0.9, depth 20) vs pre and vs simulated v6
        (SELECT 0.1 * COALESCE(sum(power(0.9, d-1) * ov / d),0) FROM (
           SELECT d, (SELECT count(*) FROM
             (SELECT post_id FROM mmr WHERE ord<=d) x
             JOIN (SELECT post_id FROM pre WHERE ord<=d) y
               ON x.post_id=y.post_id) AS ov
           FROM generate_series(1,20) d) r) AS rbo_pre,
        (SELECT 0.1 * COALESCE(sum(power(0.9, d-1) * ov / d),0) FROM (
           SELECT d, (SELECT count(*) FROM
             (SELECT post_id FROM mmr WHERE ord<=d) x
             JOIN (SELECT post_id FROM sim WHERE ord<=d) y
               ON x.post_id=y.post_id) AS ov
           FROM generate_series(1,20) d) r) AS rbo_sim,
        (SELECT count(*) FROM mmr a JOIN pre b ON a.post_id=b.post_id
          WHERE a.ord<=10 AND b.ord<=10) AS overlap_top10,
        (SELECT count(*) FROM mmr a JOIN pre b ON a.post_id=b.post_id
          WHERE a.ord<=20 AND b.ord<=20) AS overlap_top20,
        (SELECT count(*) FROM mmr a JOIN sim b ON a.post_id=b.post_id
          WHERE a.ord<=20 AND b.ord<=20) AS sim_overlap_top20,
        (SELECT count(*) FROM jsonb_array_elements(v_entries) e
          WHERE e->>'media_type' IS NOT NULL) AS media_present,
        (SELECT count(*) FROM jsonb_array_elements(v_entries) e
          WHERE e->>'sound_id' IS NOT NULL) AS sound_present
    )
    SELECT jsonb_build_object(
      'variant','candidate_mmr',
      'evidence_class','real_allowlist',
      'status','ok',
      'candidate_count', jsonb_array_length(v_pre),
      'overlap_top10', overlap_top10,
      'overlap_top20', overlap_top20,
      'simulated_v6_overlap_top20', sim_overlap_top20,
      'kendall_tau_pre', kendall_pre,
      'kendall_tau_simulated_v6', kendall_sim,
      'rbo_top20_pre', rbo_pre,
      'rbo_top20_simulated_v6', rbo_sim,
      'strata_violations', strata_violations,
      'recycled_order_violations', recycled_order_violations,
      'leakage_top20', leakage_top20,
      'leakage_total', leakage_total,
      'seen_repeat_top20', seen_repeat_top20,
      'engaged_seen_top20', engaged_seen_top20,
      'own_top10', own_top10,
      'own_top20', own_top20,
      'old_top10', old_top10,
      'recycled_count', recycled_count,
      'engaged_recycled', engaged_recycled,
      'author_count_top20', author_count_top20,
      'top_author_share_top20',
        CASE WHEN top20_n=0 THEN NULL
             ELSE top_author_count_top20::double precision/top20_n END,
      'topic_count_top20', topic_count_top20,
      'media_type_count_top20', media_type_count_top20,
      'median_age_days_top20', median_age_days_top20,
      'smaller_creator_share_top20',
        CASE WHEN top20_n=0 THEN NULL
             ELSE smaller_creator_top20::double precision/top20_n END,
      'pool_shares_top20', pool_shares_top20,
      'interest_available', COALESCE(interest_available,false),
      'interest_share_pre_top20',
        CASE WHEN interest_available THEN interest_pre END,
      'interest_share_mmr_top20',
        CASE WHEN interest_available THEN interest_mmr END,
      'interest_drop_pp',
        CASE WHEN interest_available
             THEN (interest_pre-interest_mmr)*100 END,
      'location_available', COALESCE(location_available,false),
      'location_share_pre_top20',
        CASE WHEN location_available THEN location_pre END,
      'location_share_mmr_top20',
        CASE WHEN location_available THEN location_mmr END,
      'location_drop_pp',
        CASE WHEN location_available
             THEN (location_pre-location_mmr)*100 END,
      'simulated_v6_inputs', jsonb_build_object(
        'media_type_present', media_present,
        'sound_id_present', sound_present,
        'exploration', 'derived_client_formula',
        'client_local_signals', 'unavailable'),
      'snapshot_reset', v_reset,
      'snapshot_page1_matches_ranked', v_page1_match,
      'snapshot_page2_matches_ranked', v_page2_match,
      'snapshot_duplicates', (SELECT count(*) - count(DISTINCT value)
        FROM jsonb_array_elements_text(v_mmr) value),
      'snapshot_gaps', jsonb_array_length(v_pre) - jsonb_array_length(v_mmr),
      'latency_ms', round(extract(epoch FROM
        (clock_timestamp()-v_started))*1000)::int
    ) INTO v_metrics FROM agg;

    INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
    VALUES (p_viewer, 'home', v_metrics);
    RETURN v_metrics;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
      VALUES (p_viewer, 'home', jsonb_build_object(
        'variant','candidate_mmr','evidence_class','real_allowlist',
        'status','error','error_sqlstate', SQLSTATE));
    EXCEPTION WHEN OTHERS THEN NULL; -- recording must never raise
    END;
    RETURN jsonb_build_object('status','error','error_sqlstate',SQLSTATE);
  END;
END $$;
REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_run(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_run(uuid, text)
  TO service_role;

-- Off-path sampler: 100% of allowlist viewers with Home deliveries
-- in the last 24h, at most one comparison per viewer per 30 minutes
-- (session proxy). Scheduled by service-role host; never in serving.
CREATE OR REPLACE FUNCTION public.rec_home_mmr_shadow_sample(
  p_hmac_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_viewer uuid;
  v_ran int := 0;
  v_sampled_out int := 0;
  v_statuses jsonb := '{}'::jsonb;
  v_result jsonb;
  v_rate double precision;
BEGIN
  IF NOT COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='home_mmr_shadow_enabled'), false) THEN
    RETURN jsonb_build_object('status','disabled','ran',0);
  END IF;
  -- Sample rate honoured deterministically per viewer per Lagos day:
  -- rate 0 runs nobody, rate 1 runs every eligible viewer, partial
  -- rates select a stable subset. Changing the rate resets the
  -- evidence window (docs); it never silently does nothing.
  v_rate := LEAST(1, GREATEST(0, COALESCE(
    (SELECT (value)::double precision FROM public.rec_config
     WHERE key='home_mmr_shadow_sample_rate'), 1.0)));
  FOR v_viewer IN
    SELECT DISTINCT d.user_id
    FROM public.rec_candidate_deliveries d
    JOIN public.rec_home_cohort_config c
      ON c.id AND d.user_id = ANY(c.allowlist)
    WHERE d.last_delivered_at > now() - interval '24 hours'
  LOOP
    IF (abs(hashtext(v_viewer::text || ':' ||
          to_char(now() AT TIME ZONE 'Africa/Lagos','YYYY-MM-DD')))
        % 10000) / 10000.0 >= v_rate THEN
      v_sampled_out := v_sampled_out + 1;
      CONTINUE;
    END IF;
    -- Serialize concurrent samplers per viewer, then re-check the
    -- 30-minute dedupe under the lock (no double-run race).
    PERFORM pg_advisory_xact_lock(
      hashtext('rec_home_mmr_shadow:' || v_viewer::text));
    IF EXISTS (SELECT 1 FROM public.rec_shadow_runs r
        WHERE r.user_id=v_viewer AND r.surface='home'
          AND r.metrics->>'variant'='candidate_mmr'
          AND r.created_at > now() - interval '30 minutes') THEN
      CONTINUE;
    END IF;
    v_result := public.rec_home_mmr_shadow_run(v_viewer, p_hmac_key);
    v_ran := v_ran + 1;
    v_statuses := v_statuses || jsonb_build_object(
      COALESCE(v_result->>'status','unknown'),
      COALESCE((v_statuses->>(v_result->>'status'))::int,0) + 1);
  END LOOP;
  RETURN jsonb_build_object('status','ok','ran',v_ran,
    'sampled_out',v_sampled_out,'sample_rate',v_rate,
    'statuses',v_statuses);
END $$;
REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_sample(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_sample(text)
  TO service_role;

-- Aggregate health for the evidence window (no ids in output).
CREATE OR REPLACE FUNCTION public.rec_home_mmr_shadow_health(
  p_days int DEFAULT 7
)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH runs AS (
    SELECT * FROM public.rec_shadow_runs
    WHERE surface='home' AND metrics->>'variant'='candidate_mmr'
      AND created_at > now()
        - make_interval(days => LEAST(GREATEST(p_days,1),30))
  ), agg AS (
    SELECT count(*) AS runs,
      count(*) FILTER (WHERE metrics->>'status'='ok') AS ok_runs,
      count(*) FILTER (WHERE metrics->>'status'='error') AS error_runs,
      count(*) FILTER (WHERE metrics->>'status'='secret_unconfigured')
        AS secret_runs,
      -- Sessions count ELIGIBLE comparisons only (ok runs); failed
      -- or incomplete runs never inflate the 100-session bar.
      count(DISTINCT (user_id::text || ':' ||
        to_char(created_at AT TIME ZONE 'Africa/Lagos','YYYY-MM-DD-HH24')))
        FILTER (WHERE metrics->>'status'='ok') AS sessions,
      COALESCE(sum((metrics->>'engaged_recycled')::int)
        FILTER (WHERE metrics->>'status'='ok'),0) AS engaged_total,
      COALESCE(sum((metrics->>'strata_violations')::int)
        FILTER (WHERE metrics->>'status'='ok'),0) AS strata_total,
      COALESCE(sum((metrics->>'leakage_top20')::int)
        FILTER (WHERE metrics->>'status'='ok'),0) AS leakage_total,
      count(*) FILTER (WHERE metrics->>'status'='ok'
        AND (metrics->>'snapshot_reset')::boolean) AS resets,
      COALESCE(percentile_cont(0.95) WITHIN GROUP
        (ORDER BY (metrics->>'latency_ms')::double precision)
        FILTER (WHERE metrics->>'status'='ok'
                AND metrics ? 'latency_ms'), 0) AS latency_p95
    FROM runs
  ), bounds AS (
    SELECT COALESCE((SELECT (value)::double precision FROM public.rec_config
      WHERE key='home_mmr_shadow_latency_p95_bound_ms'),250) AS lat_bound,
      COALESCE((SELECT (value)::double precision FROM public.rec_config
      WHERE key='home_mmr_shadow_reset_rate_bound'),0.05) AS reset_bound
  )
  SELECT jsonb_build_object(
    'days', p_days,
    'runs', runs, 'ok_runs', ok_runs, 'error_runs', error_runs,
    'secret_unconfigured_runs', secret_runs,
    'sessions', sessions,
    'error_rate', CASE WHEN runs=0 THEN NULL
                       ELSE error_runs::double precision/runs END,
    'engaged_recycled_total', engaged_total,
    'strata_violations_total', strata_total,
    'leakage_top20_total', leakage_total,
    'snapshot_resets', resets,
    'snapshot_reset_rate', CASE WHEN ok_runs=0 THEN NULL
                                ELSE resets::double precision/ok_runs END,
    'latency_p95_ms', latency_p95,
    'latency_p95_bound_ms', lat_bound,
    'latency_bound_breached', ok_runs > 0 AND latency_p95 > lat_bound,
    'reset_rate_bound', reset_bound,
    'reset_bound_breached', ok_runs > 0
      AND resets::double precision/ok_runs > reset_bound
  ) FROM agg, bounds
$$;
REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_health(int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_health(int)
  TO service_role;

-- 30-day aggregate retention for candidate_mmr runs only.
CREATE OR REPLACE FUNCTION public.rec_home_mmr_shadow_prune()
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_deleted int;
BEGIN
  DELETE FROM public.rec_shadow_runs
  WHERE surface='home' AND metrics->>'variant'='candidate_mmr'
    AND created_at < now() - interval '30 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_prune()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_prune()
  TO service_role;

COMMIT;
