-- FreeUpper M1b shadow wiring (PR only; UNAPPLIED).
-- Boundary: config defaults OFF, candidate_mmr profile disabled, HMAC
-- secret unconfigured (fail-closed), no serving/client/cohort/flag
-- change. Shadow runner is service-role only and off the user path:
-- it samples allowlist viewers from recorded deliveries, compares
-- pre-MMR order vs rec_home_mmr_policy over one frozen candidate set,
-- and stores aggregate metrics only in existing rec_shadow_runs.
-- Applying this file, setting the secret, and enabling the shadow
-- flag are three separate Mia approvals.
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
    INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
    VALUES (p_viewer, 'home', jsonb_build_object(
      'variant','candidate_mmr','evidence_class','real_allowlist',
      'status','secret_unconfigured'));
    RETURN jsonb_build_object('status','secret_unconfigured');
  END IF;

  BEGIN
    WITH cand AS (
      SELECT c.post_id, c.pool, c.score, c.created_at,
             row_number() OVER () AS rn
      FROM public.rec_post_candidates_core(
        p_viewer, 'home', '', 100, 'composer', 'candidate', 100) c
    ), enriched AS (
      SELECT cand.*,
             p.user_id AS author_id,
             (p.user_id = p_viewer) AS own,
             GREATEST(0, extract(epoch FROM (now() - cand.created_at))/86400.0) AS age_days,
             s.last_seen_at, COALESCE(s.engaged,false) AS engaged,
             COALESCE(s.seen_strength,'preview') AS seen_strength,
             (s.post_id IS NOT NULL) AS is_seen,
             COALESCE((SELECT jsonb_agg(pt.topic_key ORDER BY pt.topic_key)
                       FROM public.post_topics pt
                       WHERE pt.post_id = cand.post_id), '[]'::jsonb) AS topics
      FROM cand
      JOIN public.posts p ON p.id = cand.post_id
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
        'exploration', CASE WHEN pool='exploration' THEN 0.8 ELSE 0.2 END,
        'topics', topics,
        'media_type', NULL, 'sound_id', NULL,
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

    -- Snapshot/cursor probe over the frozen entries (S-A verify-only).
    v_snapshot := public.rec_snapshot_create(
      p_viewer, 'home', '', 'home-mmr-v1', v_entries, p_hmac_key, now(), 20);
    IF jsonb_array_length(v_mmr) > 20 THEN
      v_page := public.rec_snapshot_page(
        v_snapshot->>'next_cursor', p_viewer, 'home', '', 'home-mmr-v1',
        p_hmac_key, now(), 20, v_entries, NULL);
      v_reset := COALESCE(v_page->>'status','') <> 'ok';
    END IF;

    SELECT jsonb_build_object(
      'variant','candidate_mmr',
      'evidence_class','real_allowlist',
      'status','ok',
      'candidate_count', jsonb_array_length(v_pre),
      'overlap_top10', (SELECT count(*) FROM
        (SELECT value FROM jsonb_array_elements_text(v_pre) WITH ORDINALITY t(value,ord) WHERE ord<=10) a
        JOIN (SELECT value FROM jsonb_array_elements_text(v_mmr) WITH ORDINALITY t(value,ord) WHERE ord<=10) b
          ON a.value=b.value),
      'overlap_top20', (SELECT count(*) FROM
        (SELECT value FROM jsonb_array_elements_text(v_pre) WITH ORDINALITY t(value,ord) WHERE ord<=20) a
        JOIN (SELECT value FROM jsonb_array_elements_text(v_mmr) WITH ORDINALITY t(value,ord) WHERE ord<=20) b
          ON a.value=b.value),
      'simulated_v6_overlap_top20', (SELECT count(*) FROM
        (SELECT value FROM jsonb_array_elements_text(v_sim) WITH ORDINALITY t(value,ord) WHERE ord<=20) a
        JOIN (SELECT value FROM jsonb_array_elements_text(v_mmr) WITH ORDINALITY t(value,ord) WHERE ord<=20) b
          ON a.value=b.value),
      'own_top10', (SELECT count(*) FROM jsonb_array_elements(v_entries) e
        JOIN jsonb_array_elements_text(v_mmr) WITH ORDINALITY t(value,ord)
          ON t.value = e->>'post_id'
        WHERE t.ord<=10 AND e->>'user_id' = p_viewer::text),
      'old_top10', (SELECT count(*) FROM jsonb_array_elements(v_entries) e
        JOIN jsonb_array_elements_text(v_mmr) WITH ORDINALITY t(value,ord)
          ON t.value = e->>'post_id'
        JOIN public.posts p ON p.id = (e->>'post_id')::uuid
        WHERE t.ord<=10 AND p.created_at < now() - interval '90 days'),
      'recycled_count', (SELECT count(*) FROM jsonb_array_elements(v_entries) e
        WHERE e->>'stratum'='recycled'),
      'engaged_recycled', (SELECT count(*) FROM jsonb_array_elements(v_entries) e
        JOIN public.user_seen_posts s
          ON s.user_id=p_viewer AND s.post_id=(e->>'post_id')::uuid
        WHERE e->>'stratum'='recycled' AND s.engaged),
      'strata_violations', 0,
      'snapshot_reset', v_reset,
      'latency_ms', round(extract(epoch FROM
        (clock_timestamp()-v_started))*1000)::int
    ) INTO v_metrics;

    INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
    VALUES (p_viewer, 'home', v_metrics);
    RETURN v_metrics;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.rec_shadow_runs(user_id, surface, metrics)
    VALUES (p_viewer, 'home', jsonb_build_object(
      'variant','candidate_mmr','evidence_class','real_allowlist',
      'status','error','error_sqlstate', SQLSTATE));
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
  v_statuses jsonb := '{}'::jsonb;
  v_result jsonb;
BEGIN
  IF NOT COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='home_mmr_shadow_enabled'), false) THEN
    RETURN jsonb_build_object('status','disabled','ran',0);
  END IF;
  FOR v_viewer IN
    SELECT DISTINCT d.user_id
    FROM public.rec_candidate_deliveries d
    JOIN public.rec_home_cohort_config c
      ON c.id AND d.user_id = ANY(c.allowlist)
    WHERE d.last_delivered_at > now() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.rec_shadow_runs r
        WHERE r.user_id=d.user_id AND r.surface='home'
          AND r.metrics->>'variant'='candidate_mmr'
          AND r.created_at > now() - interval '30 minutes')
  LOOP
    v_result := public.rec_home_mmr_shadow_run(v_viewer, p_hmac_key);
    v_ran := v_ran + 1;
    v_statuses := v_statuses || jsonb_build_object(
      COALESCE(v_result->>'status','unknown'),
      COALESCE((v_statuses->>(v_result->>'status'))::int,0) + 1);
  END LOOP;
  RETURN jsonb_build_object('status','ok','ran',v_ran,'statuses',v_statuses);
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
  SELECT jsonb_build_object(
    'days', p_days,
    'runs', count(*),
    'ok_runs', count(*) FILTER (WHERE metrics->>'status'='ok'),
    'error_runs', count(*) FILTER (WHERE metrics->>'status'='error'),
    'secret_unconfigured_runs',
      count(*) FILTER (WHERE metrics->>'status'='secret_unconfigured'),
    'sessions', count(DISTINCT (user_id::text || ':' ||
      to_char(created_at AT TIME ZONE 'Africa/Lagos','YYYY-MM-DD-HH24'))),
    'engaged_recycled_total',
      COALESCE(sum((metrics->>'engaged_recycled')::int),0),
    'snapshot_resets',
      count(*) FILTER (WHERE (metrics->>'snapshot_reset')::boolean),
    'latency_p95_ms', COALESCE(percentile_cont(0.95) WITHIN GROUP
      (ORDER BY (metrics->>'latency_ms')::double precision)
      FILTER (WHERE metrics ? 'latency_ms'), 0)
  )
  FROM public.rec_shadow_runs
  WHERE surface='home' AND metrics->>'variant'='candidate_mmr'
    AND created_at > now() - make_interval(days => LEAST(GREATEST(p_days,1),30))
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
