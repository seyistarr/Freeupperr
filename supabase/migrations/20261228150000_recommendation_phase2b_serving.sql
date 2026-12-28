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
-- No user ids, post ids, locations, or per-user history. Candidate
-- requests are counted exactly; Phase 1 requests are sampled at 1%
-- and stored as x100 estimates, so the default path does not take a
-- hot-row write per request (expected observability writes =
-- candidate requests + ~1% of Phase 1 requests). Observability
-- failures never fail serving (wrapped, see RPC below).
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
-- gates: shadow wrapper below, cohort RPC further below), (c) limit
-- ceiling raised 300 -> 10150 so candidate pagination can reach the
-- same depth as Phase 1 (offset 10000 + page 150); the shadow wrapper
-- below re-clamps to 300, preserving its contract, (d) deterministic
-- post-id tiebreakers appended to ranking window/order clauses, and
-- (e) quota composition decoupled from the requested limit via
-- p_quota_basis: quota fill is round(basis * quota%), so a basis that
-- scales with page depth reshuffles ordering between page requests
-- (duplicates/gaps on heterogeneous corpora). Serving pins basis=100
-- -- exactly the shadow-validated top-100 composition -- making the
-- ordering limit-invariant and pages stable slices; the shadow
-- wrapper passes its own clamped limit as basis, preserving its
-- prior composition at every limit. All
-- privacy, block, hidden, visibility, age, seen and source-aware
-- location gates inside the core are preserved verbatim. Fail loudly
-- if the expected check text is not found (drift protection).
-- Idempotent: on re-apply, if the core already exists with the
-- expected contract, extraction is skipped (the live v2 is by then
-- the wrapper, which must not be re-extracted). A core with an
-- unexpected contract raises instead of silently keeping it.
DO $$
DECLARE
  v_def text;
  v_new text;
  v_core text;
  v_from_core boolean := false;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_core
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_post_candidates_core'
    AND pg_get_function_identity_arguments(p.oid) =
        'p_viewer uuid, p_surface text, p_tab text, p_limit integer, p_source text, p_variant text, p_quota_basis integer';
  IF v_core IS NOT NULL THEN
    IF v_core LIKE '%rec_profile_missing%'
       AND v_core LIKE '%10150%'
       AND v_core LIKE '%p_quota_basis%'
       AND v_core LIKE '%round(v_quota_basis%'
       AND v_core NOT LIKE '%round(v_limit%'
       AND v_core NOT LIKE '%phase2b_shadow_disabled%'
       AND v_core NOT LIKE '%phase2b_shadow_profile_disabled%' THEN
      RETURN; -- already extracted with expected contract
    END IF;
    RAISE EXCEPTION 'rec_post_candidates_core exists with unexpected contract';
  END IF;
  -- Upgrade path: a core extracted by an earlier revision of this
  -- migration (6-arg, quota basis = limit) is re-extracted from
  -- itself; otherwise extract from the live shadow v2.
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_post_candidates_core'
    AND pg_get_function_identity_arguments(p.oid) =
        'p_viewer uuid, p_surface text, p_tab text, p_limit integer, p_source text, p_variant text';
  IF v_def IS NOT NULL THEN
    v_from_core := true;
  ELSE
    SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'rec_post_candidates_v2'
      AND pg_get_function_identity_arguments(p.oid) =
          'p_viewer uuid, p_surface text, p_tab text, p_limit integer, p_source text, p_variant text';
  END IF;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'rec_post_candidates_v2 not found; apply 20261228120000 first';
  END IF;
  v_new := replace(v_def,
    'FUNCTION public.rec_post_candidates_v2(',
    'FUNCTION public.rec_post_candidates_core(');
  -- Add the quota-basis parameter (default 100 = validated top-100).
  v_new := regexp_replace(v_new,
    'p_variant text DEFAULT ''candidate''(::text)?\)',
    'p_variant text DEFAULT ''candidate''::text, p_quota_basis integer DEFAULT 100)');
  v_new := regexp_replace(v_new,
    'IF NOT COALESCE\(\(SELECT \(value\)::boolean FROM public\.rec_config\s+WHERE key\s*=\s*''phase2b_shadow_enabled''\), false\) THEN\s+RAISE EXCEPTION ''phase2b_shadow_disabled'';\s+END IF;',
    'NULL; -- shadow gate enforced by callers');
  v_new := regexp_replace(v_new,
    'IF NOT COALESCE\(v_profile_enabled, false\) THEN\s+RAISE EXCEPTION ''phase2b_shadow_profile_disabled'';\s+END IF;',
    'IF v_quotas IS NULL THEN RAISE EXCEPTION ''rec_profile_missing''; END IF;');
  v_new := replace(v_new,
    'LEAST(GREATEST(COALESCE(p_limit, 100), 1), 300)',
    'LEAST(GREATEST(COALESCE(p_limit, 100), 1), 10150)');
  -- Declare the clamped quota basis next to v_limit.
  v_new := replace(v_new,
    'LEAST(GREATEST(COALESCE(p_limit, 100), 1), 10150);',
    'LEAST(GREATEST(COALESCE(p_limit, 100), 1), 10150);'
    || chr(10) || '  v_quota_basis integer := '
    || 'LEAST(GREATEST(COALESCE(p_quota_basis, 100), 1), 10150);');
  -- Quota fill keys off the basis, never the requested limit.
  v_new := replace(v_new, 'round(v_limit', 'round(v_quota_basis');
  v_new := replace(v_new,
    'ORDER BY affinity_raw DESC, ccreated DESC) AS pool_rank',
    'ORDER BY affinity_raw DESC, ccreated DESC, cid ASC) AS pool_rank');
  v_new := replace(v_new,
    'ORDER BY fill, total_score DESC, ccreated DESC) AS old_rank',
    'ORDER BY fill, total_score DESC, ccreated DESC, cid ASC) AS old_rank');
  v_new := replace(v_new,
    'fill, total_score DESC, ccreated DESC' || chr(10) || '  LIMIT v_limit;',
    'fill, total_score DESC, ccreated DESC, cid ASC' || chr(10) || '  LIMIT v_limit;');
  IF v_new LIKE '%phase2b_shadow_disabled%'
     OR v_new LIKE '%phase2b_shadow_profile_disabled%'
     OR v_new NOT LIKE '%rec_post_candidates_core%'
     OR v_new NOT LIKE '%rec_profile_missing%'
     OR v_new NOT LIKE '%10150%'
     OR v_new NOT LIKE '%p_quota_basis integer DEFAULT 100%'
     OR v_new NOT LIKE '%round(v_quota_basis%'
     OR v_new LIKE '%round(v_limit%'
     OR v_new NOT LIKE '%cid ASC%' THEN
    RAISE EXCEPTION 'core extraction drift: expected shadow checks not found';
  END IF;
  IF v_from_core THEN
    -- Wrapper depends on the 6-arg core; both are recreated below
    -- (wrapper) and by EXECUTE (core). Same transaction: no window
    -- where either is missing for other sessions.
    DROP FUNCTION public.rec_post_candidates_v2(uuid, text, text, int, text, text);
    DROP FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text);
  END IF;
  EXECUTE v_new;
END $$;
REVOKE ALL ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text, int)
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
  -- Shadow contract unchanged: at most 300 rows, as before extraction,
  -- and quota basis = clamped limit, exactly the pre-extraction
  -- composition at every limit.
  RETURN QUERY SELECT c.post_id, c.pool, c.score, c.created_at
  FROM public.rec_post_candidates_core(
    p_viewer, p_surface, p_tab,
    LEAST(GREATEST(COALESCE(p_limit, 100), 1), 300),
    p_source, p_variant,
    LEAST(GREATEST(COALESCE(p_limit, 100), 1), 300)) c;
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
    -- Sampled Phase 1 observability (1%, stored x100 as estimate):
    -- no hot-row write on the default path. Wrapped so an
    -- observability failure can never fail serving or roll back
    -- Phase 1 delivery recording (already done above).
    BEGIN
      IF random() < 0.01 THEN
        INSERT INTO public.rec_serving_daily(day, mode, requests, results)
        VALUES (CURRENT_DATE, 'phase1', 100, v_count * 100)
        ON CONFLICT (day, mode) DO UPDATE SET
          requests = public.rec_serving_daily.requests + EXCLUDED.requests,
          results = public.rec_serving_daily.results + EXCLUDED.results;
      END IF;
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    RETURN;
  END IF;

  -- Candidate pagination reaches Phase 1 depth: offset up to 10000,
  -- page up to 150, core ceiling 10150. Ordering is limit-invariant:
  -- quota basis pinned to 100 (the shadow-validated top-100
  -- composition) regardless of page depth, plus deterministic
  -- tiebreakers, so pages are stable slices (no overlap/gap).
  RETURN QUERY
  WITH cand AS (
    SELECT c.post_id AS cid, c.created_at AS ccreated,
           row_number() OVER () AS rn
    FROM public.rec_post_candidates_core(
      v_user, 'home', '', v_limit + v_offset,
      'composer', 'candidate', 100) c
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
  -- Candidate observability counted exactly (cohort volume only),
  -- wrapped so failure never fails serving or delivery recording.
  BEGIN
    INSERT INTO public.rec_serving_daily(day, mode, requests, results)
    VALUES (CURRENT_DATE, 'phase2b', 1, v_count)
    ON CONFLICT (day, mode) DO UPDATE SET
      requests = public.rec_serving_daily.requests + 1,
      results = public.rec_serving_daily.results + EXCLUDED.results;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END $$;
REVOKE ALL ON FUNCTION public.get_home_candidates_serving(int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates_serving(int, text, text)
  TO authenticated;

COMMIT;
