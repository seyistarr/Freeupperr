-- Phase 2b Home serving integration (PR only; NOT applied by this PR).
-- Boundary: Phase 1 remains default for everyone. Candidate serving
-- requires ALL of: phase2_ranking_enabled=true, home surface profile
-- enabled, kill switch disengaged, and deterministic cohort/allowlist
-- membership. This migration seeds percent=0, empty allowlist, kill
-- switch ENGAGED, and does not flip any existing flag/surface.
-- Video personalization/watch collection are untouched.
BEGIN;

-- Persist Mia's settled candidate (freshness 22 + soft cap 4) in the
-- home candidate profile. Enabled state is deliberately not refreshed:
-- shadow enablement and serving enablement stay separate decisions.
UPDATE public.rec_shadow_profiles
SET weights = weights || '{"freshness":22}'::jsonb,
    old_post_cap = 4
WHERE surface='home' AND tab='' AND variant='candidate';

-- Singleton cohort config. RPC-only; no client grants.
CREATE TABLE IF NOT EXISTS public.rec_home_cohort_config (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  percent numeric NOT NULL DEFAULT 0 CHECK (percent >= 0 AND percent <= 100),
  allowlist uuid[] NOT NULL DEFAULT '{}'::uuid[],
  kill_switch_engaged boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.rec_home_cohort_config(id) VALUES (true)
ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.rec_home_cohort_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rec_home_cohort_config FROM PUBLIC, anon, authenticated;

-- Aggregate-safe observability: daily request/result counts per mode.
-- No user ids, post ids, locations, or per-user history.
CREATE TABLE IF NOT EXISTS public.rec_serving_daily (
  day date NOT NULL DEFAULT CURRENT_DATE,
  mode text NOT NULL CHECK (mode IN ('phase1','phase2b')),
  requests bigint NOT NULL DEFAULT 0,
  results bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, mode)
);
ALTER TABLE public.rec_serving_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rec_serving_daily FROM PUBLIC, anon, authenticated;

-- Deterministic bucket in [0,100): stable across sessions/devices,
-- derived only from the user id (no device/IP/location input).
CREATE OR REPLACE FUNCTION public.rec_home_cohort_bucket(p_user uuid)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT (('x' || substr(md5(p_user::text), 1, 8))::bit(32)::bigint)::numeric
         / 4294967296.0 * 100
$$;
REVOKE ALL ON FUNCTION public.rec_home_cohort_bucket(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_cohort_bucket(uuid) TO service_role;

-- Extract the ranking core from the shadow wrapper so serving does not
-- depend on shadow flags, without duplicating ~240 lines of ranking SQL
-- or weakening gates: the generated core is byte-identical to
-- rec_post_candidates_v2 except (a) function name, (b) shadow-flag and
-- shadow-profile-enabled checks removed (callers enforce their own
-- gates: shadow wrapper below, cohort RPC further below). All privacy,
-- block, hidden, visibility, age, seen and source-aware location gates
-- inside the core are preserved verbatim. Fail loudly if the expected
-- check text is not found (drift protection).
DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_post_candidates_v2'
    AND pg_get_function_identity_arguments(p.oid) =
        'p_viewer uuid, p_surface text, p_tab text, p_limit integer, p_source text, p_variant text';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'rec_post_candidates_v2 not found; apply 20261228120000 first';
  END IF;
  v_new := replace(v_def,
    'FUNCTION public.rec_post_candidates_v2(',
    'FUNCTION public.rec_post_candidates_core(');
  v_new := regexp_replace(v_new,
    'IF NOT COALESCE\(\(SELECT \(value\)::boolean FROM public\.rec_config\s+WHERE key\s*=\s*''phase2b_shadow_enabled''\), false\) THEN\s+RAISE EXCEPTION ''phase2b_shadow_disabled'';\s+END IF;',
    'NULL; -- shadow gate enforced by callers');
  v_new := regexp_replace(v_new,
    'IF NOT COALESCE\(v_profile_enabled, false\) THEN\s+RAISE EXCEPTION ''phase2b_shadow_profile_disabled'';\s+END IF;',
    'IF v_quotas IS NULL THEN RAISE EXCEPTION ''rec_profile_missing''; END IF;');
  IF v_new LIKE '%phase2b_shadow_disabled%'
     OR v_new LIKE '%phase2b_shadow_profile_disabled%'
     OR v_new NOT LIKE '%rec_post_candidates_core%'
     OR v_new NOT LIKE '%rec_profile_missing%' THEN
    RAISE EXCEPTION 'core extraction drift: expected shadow checks not found';
  END IF;
  EXECUTE v_new;
END $$;
REVOKE ALL ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text)
  TO service_role;

-- Shadow wrapper keeps its exact prior contract: shadow flag +
-- per-profile enabled enforced, then delegate to the core.
CREATE OR REPLACE FUNCTION public.rec_post_candidates_v2(
  p_viewer uuid,
  p_surface text DEFAULT 'home',
  p_tab text DEFAULT '',
  p_limit int DEFAULT 100,
  p_source text DEFAULT 'composer',
  p_variant text DEFAULT 'candidate'
)
RETURNS TABLE(post_id uuid, pool text, score numeric, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='phase2b_shadow_enabled'), false) THEN
    RAISE EXCEPTION 'phase2b_shadow_disabled';
  END IF;
  IF NOT COALESCE((SELECT enabled FROM public.rec_shadow_profiles
                   WHERE surface = p_surface AND tab = COALESCE(p_tab, '')
                     AND variant = COALESCE(p_variant, 'candidate')), false) THEN
    RAISE EXCEPTION 'phase2b_shadow_profile_disabled';
  END IF;
  RETURN QUERY SELECT c.post_id, c.pool, c.score, c.created_at
  FROM public.rec_post_candidates_core(
    p_viewer, p_surface, p_tab, p_limit, p_source, p_variant) c;
END $$;
REVOKE ALL ON FUNCTION public.rec_post_candidates_v2(uuid, text, text, int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_candidates_v2(uuid, text, text, int, text, text)
  TO service_role;

-- Cohort-aware Home serving RPC. Disabled / non-cohort / kill-switch
-- paths delegate to get_home_candidates verbatim (exact Phase 1,
-- including delivery recording). Candidate path records deliveries the
-- same way so impression validation keeps its authenticity anchor.
CREATE OR REPLACE FUNCTION public.get_home_candidates_serving(
  p_limit int DEFAULT 100,
  p_cursor text DEFAULT NULL,
  p_source text DEFAULT 'composer'
)
RETURNS TABLE(post_id uuid, tier int, created_at timestamptz, serving_mode text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_user uuid := auth.uid();
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 150);
  v_offset int := 0;
  v_eligible boolean := false;
  v_count int := 0;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_cursor IS NOT NULL AND p_cursor ~ '^[0-9]+$' THEN
    v_offset := LEAST(p_cursor::int, 10000);
  END IF;

  SELECT
    COALESCE((SELECT (value)::boolean FROM public.rec_config
              WHERE key='phase2_ranking_enabled'), false)
    AND COALESCE((SELECT enabled FROM public.rec_surface_profiles
                  WHERE surface='home' AND tab=''), false)
    AND NOT c.kill_switch_engaged
    AND (v_user = ANY(c.allowlist)
         OR public.rec_home_cohort_bucket(v_user) < c.percent)
  INTO v_eligible
  FROM public.rec_home_cohort_config c WHERE c.id;

  IF NOT COALESCE(v_eligible, false) OR COALESCE(p_source,'composer') <> 'composer' THEN
    RETURN QUERY
      SELECT h.post_id, h.tier, h.created_at, 'phase1'::text
      FROM public.get_home_candidates(p_limit, p_cursor, p_source) h;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    INSERT INTO public.rec_serving_daily(day, mode, requests, results)
    VALUES (CURRENT_DATE, 'phase1', 1, v_count)
    ON CONFLICT (day, mode) DO UPDATE SET
      requests = public.rec_serving_daily.requests + 1,
      results = public.rec_serving_daily.results + EXCLUDED.results;
    RETURN;
  END IF;

  RETURN QUERY
  WITH cand AS (
    SELECT c.post_id AS cid, c.created_at AS ccreated,
           row_number() OVER () AS rn
    FROM public.rec_post_candidates_core(
      v_user, 'home', '', LEAST(v_limit + v_offset, 300),
      'composer', 'candidate') c
  ),
  page AS (
    SELECT cid, ccreated, rn FROM cand
    WHERE rn > v_offset ORDER BY rn LIMIT v_limit
  ),
  delivered AS (
    INSERT INTO public.rec_candidate_deliveries (user_id, post_id)
    SELECT v_user, cid FROM page
    ON CONFLICT (user_id, post_id) DO UPDATE SET
      last_delivered_at = now(),
      expires_at = now() + interval '7 days'
    RETURNING post_id
  )
  SELECT page.cid, 0, page.ccreated, 'phase2b'::text
  FROM page ORDER BY page.rn;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  INSERT INTO public.rec_serving_daily(day, mode, requests, results)
  VALUES (CURRENT_DATE, 'phase2b', 1, v_count)
  ON CONFLICT (day, mode) DO UPDATE SET
    requests = public.rec_serving_daily.requests + 1,
    results = public.rec_serving_daily.results + EXCLUDED.results;
END $$;
REVOKE ALL ON FUNCTION public.get_home_candidates_serving(int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates_serving(int, text, text)
  TO authenticated;

COMMIT;
