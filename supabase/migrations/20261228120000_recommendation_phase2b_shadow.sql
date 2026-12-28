-- Phase 2b shadow-only implementation (PR only; NOT applied by
-- this PR, production enablement NOT approved by Mia).
--
-- Boundary: no production ranking-weight changes (candidate weights
-- live in rec_shadow_profiles, surfaces stay disabled,
-- phase2_ranking_enabled stays false), no surface activation, no
-- widening of client access, Phase 1 live serving untouched.
-- SPLIT: this file = schema/security/shadow core only (no historical
-- backfills, no live triggers). Backfills+triggers are in
-- 20261228121000_phase2b_location_backfills.sql, separately approvable.
-- Sections are separately reviewable:
--   A. Modular shadow ranking config + candidate core v2
--      (freshness weight 30 candidate, soft >90d cap, Following
--      demote D13, campus pool-tag D15).
--   B. Location coverage: coded-session pipeline repair,
--      session-modal legacy mapping, active-country stamping.
--      No inference from editable profile country.
--   C. Video watch instrumentation (delivery-validated).
--   D. Author topic chips (D14, flag off), snapshot pagination
--      (D17, service-role), fairness metrics, D20 hooks only.
-- D18/D19 deferred to 2c. D20 parameters unapproved.
BEGIN;

-- =====================================================================
-- A. Modular shadow ranking config + candidate core v2
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.rec_shadow_profiles (
  surface text NOT NULL,
  tab text NOT NULL DEFAULT '',
  variant text NOT NULL DEFAULT 'candidate',
  quotas jsonb NOT NULL DEFAULT '{}'::jsonb,
  weights jsonb NOT NULL DEFAULT '{}'::jsonb,
  seen_policy text NOT NULL DEFAULT 'exclude'
    CHECK (seen_policy IN ('exclude','deprioritize_preview','demote')),
  old_post_cap int NOT NULL DEFAULT 0 CHECK (old_post_cap BETWEEN 0 AND 10),
  enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (surface, tab, variant)
);
-- Baseline reproduces 2a shadow; candidate trials freshness 30 +
-- soft >90d cap 4 (Batch 2 simulation: median 26.5d, interest
-- 32.4%, diversity 3.53). Neither is a production default.
INSERT INTO public.rec_shadow_profiles
  (surface, tab, variant, quotas, weights, seen_policy, old_post_cap, enabled) VALUES
  ('home','','baseline',
   '{"campus":10,"home":25,"active":15,"interest":20,"following":15,"exploration":10,"global":5}'::jsonb,
   '{"affinity":25,"satisfaction":25,"freshness":15,"location":15,"social":10,"quality":5,"exploration":5}'::jsonb,
   'exclude', 0, false),
  ('home','','candidate',
   '{"campus":10,"home":25,"active":15,"interest":20,"following":15,"exploration":10,"global":5}'::jsonb,
   '{"affinity":25,"satisfaction":25,"freshness":30,"location":15,"social":10,"quality":5,"exploration":5}'::jsonb,
   'exclude', 4, false),
  ('video','foryou','candidate',
   '{"campus":5,"home":15,"active":10,"interest":35,"following":10,"exploration":15,"global":10}'::jsonb,
   '{"affinity":25,"satisfaction":35,"freshness":30,"location":8,"social":7,"quality":5,"exploration":10}'::jsonb,
   'deprioritize_preview', 4, false),
  ('video','following','candidate','{}'::jsonb,'{}'::jsonb,'demote', 0, false)
ON CONFLICT (surface, tab, variant) DO UPDATE SET quotas=EXCLUDED.quotas,
  weights=EXCLUDED.weights, seen_policy=EXCLUDED.seen_policy,
  old_post_cap=EXCLUDED.old_post_cap; -- enabled never refreshed
ALTER TABLE public.rec_shadow_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rec_shadow_profiles FROM PUBLIC, anon, authenticated;

INSERT INTO public.rec_config(key, value) VALUES
  ('phase2b_shadow_enabled', 'false'::jsonb),
  ('phase2b_chips_enabled', 'false'::jsonb),
  ('phase2b_video_signals_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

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
#variable_conflict use_column
DECLARE
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 300);
  v_quotas jsonb;
  v_weights jsonb;
  v_seen_policy text;
  v_age_enforced boolean := false;
  v_band text := 'unknown';
  v_home_country text;
  v_home_region text;
  v_home_city text;
  v_active_country text;
  v_campus uuid;
  v_old_cap int := 0;
  v_profile_enabled boolean := false;
  v_following boolean := (p_surface='video' AND COALESCE(p_tab,'')='following');
BEGIN
  -- Flag enforced in execution path, not just config assertion.
  IF NOT COALESCE((SELECT (value)::boolean FROM public.rec_config
                   WHERE key='phase2b_shadow_enabled'), false) THEN
    RAISE EXCEPTION 'phase2b_shadow_disabled';
  END IF;
  -- Modular shadow config: freshness / location / affinity weights,
  -- quotas, seen policy and old-post cap are independent jsonb/int
  -- knobs per (surface, tab, variant); tuning one never rewrites
  -- the engine. Falls back to the 2a surface profile.
  SELECT quotas, weights, seen_policy, old_post_cap, enabled
    INTO v_quotas, v_weights, v_seen_policy, v_old_cap, v_profile_enabled
  FROM public.rec_shadow_profiles
  WHERE surface = p_surface AND tab = COALESCE(p_tab, '')
    AND variant = COALESCE(p_variant, 'candidate');
  -- Per-profile enabled is enforced in the execution path, not just
  -- config assertion: a disabled (or missing) profile never runs,
  -- even when the global shadow flag is on. No fallback profile.
  IF NOT COALESCE(v_profile_enabled, false) THEN
    RAISE EXCEPTION 'phase2b_shadow_profile_disabled';
  END IF;
  v_quotas := COALESCE(v_quotas, '{}'::jsonb);
  v_weights := COALESCE(v_weights,
    '{"affinity":25,"satisfaction":25,"freshness":15,"location":15,"social":10,"quality":5,"exploration":5}'::jsonb);
  v_seen_policy := COALESCE(v_seen_policy, 'exclude');

  SELECT COALESCE((value)::boolean, false) INTO v_age_enforced
  FROM public.rec_config WHERE key = 'age_gate_enforced';
  IF v_age_enforced THEN v_band := public.rec_age_band_for(p_viewer); END IF;

  SELECT home_country_code, home_region, home_city
    INTO v_home_country, v_home_region, v_home_city
  FROM public.profile_setup WHERE user_id = p_viewer;
  -- Active = latest coded session country (edge-derived, D3). Selected
  -- profile location is display, not active; IP-derived is fallback
  -- only and never stored raw.
  SELECT country_code INTO v_active_country
  FROM public.user_sessions
  WHERE user_id = p_viewer AND country_code IS NOT NULL
    AND last_seen_at > now() - interval '30 days'
  ORDER BY last_seen_at DESC NULLS LAST LIMIT 1;
  -- Active stays NULL when unknown: never conflated with home.
  SELECT campus_id INTO v_campus FROM public.campus_members
  WHERE user_id = p_viewer ORDER BY joined_at LIMIT 1;

  RETURN QUERY
  WITH viewer_interests AS (
    SELECT interest_key,
           LEAST(1, GREATEST(CASE WHEN signup_strength > 0 THEN 0.4 ELSE 0 END, behaviour_strength)) AS eff
    FROM public.user_interests
    WHERE user_id = p_viewer AND dismissed_at IS NULL
  ),
  followed AS (
    SELECT following_id FROM public.follows
    WHERE follower_id = p_viewer AND status = 'active'
  ),
  friends AS (
    SELECT f.following_id AS friend_id FROM followed f
    WHERE EXISTS (SELECT 1 FROM public.follows b
      WHERE b.follower_id = f.following_id AND b.following_id = p_viewer
        AND b.status = 'active')
  ),
  cand AS (
    SELECT p.id AS cid, p.user_id AS author_id, p.created_at AS ccreated,
      (p.user_id = p_viewer) AS own,
      EXISTS (SELECT 1 FROM followed f WHERE f.following_id = p.user_id) AS is_followed,
      EXISTS (SELECT 1 FROM friends fr WHERE fr.friend_id = p.user_id) AS is_friend,
      GREATEST(0, extract(epoch FROM (now() - p.created_at)) / 86400.0)::numeric AS age_days,
      (v_campus IS NOT NULL AND pls.campus_id = v_campus) AS same_campus,
      -- H1 source-aware: home tier ONLY for approved home source.
      -- session_modal/active/display/none can never qualify as home.
      CASE
        WHEN pls.loc_source = 'home' AND v_home_city IS NOT NULL
             AND pls.loc_city = v_home_city
             AND pls.loc_country = v_home_country THEN 0.9
        WHEN pls.loc_source = 'home' AND v_home_region IS NOT NULL
             AND pls.loc_region = v_home_region
             AND pls.loc_country = v_home_country THEN 0.65
        WHEN pls.loc_source = 'home' AND v_home_country IS NOT NULL
             AND pls.loc_country = v_home_country THEN 0.4
        ELSE 0 END AS home_tier,
      CASE
        WHEN v_active_country IS NOT NULL
             AND pls.loc_source IN ('active','session_modal')
             AND pls.loc_country = v_active_country THEN 0.4
        WHEN v_active_country IS NOT NULL
             AND pls.loc_active_country = v_active_country THEN 0.28
        ELSE 0 END AS active_tier,
      COALESCE((SELECT sum(vi.eff * pt.weight) FROM public.post_topics pt
                JOIN viewer_interests vi ON vi.interest_key = pt.topic_key
                WHERE pt.post_id = p.id), 0) AS affinity_raw,
      (1.0 / (1.0 + GREATEST(0, extract(epoch FROM (now() - p.created_at)) / 86400.0)))::numeric AS freshness,
      LEAST(1::numeric, (ln((1 + COALESCE(p.like_count,0) + 2*COALESCE(p.comment_count,0)
                   + 3*COALESCE(p.share_count,0))::double precision) / ln(101::double precision))::numeric) AS quality,
      CASE WHEN COALESCE(p.views,0) >= 20
           THEN LEAST(1, (COALESCE(p.like_count,0) + COALESCE(p.comment_count,0))::numeric
                         / GREATEST(p.views,1) * 5)
           ELSE 0.5::numeric END AS satisfaction,
      (s.post_id IS NOT NULL) AS is_seen,
      COALESCE(s.seen_strength, 'preview') AS seen_strength,
      s.last_seen_at AS last_seen
    FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    LEFT JOIN public.user_seen_posts s
      ON s.user_id = p_viewer AND s.post_id = p.id
    LEFT JOIN public.post_location_snapshots pls ON pls.post_id = p.id
    WHERE (p_source IS NULL OR p.source = p_source)
      AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE
      AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.rec_permanent_post_readable_for(p.id, p.user_id, p_viewer)
      AND public.rec_verification_post_readable_for(p.id, p.user_id, p_viewer)
      AND (
        p.user_id = p_viewer
        OR (p.visibility = 'public'
              AND (author.is_private IS FALSE
                   OR public.privacy_v2_approved_edge(p_viewer, p.user_id)))
        OR (p.visibility = 'followers'
              AND public.privacy_v2_approved_edge(p_viewer, p.user_id))
        OR (p.visibility = 'friends'
              AND public.privacy_v2_approved_edge(p_viewer, p.user_id)
              AND public.privacy_v2_approved_edge(p.user_id, p_viewer))
      )
      AND NOT EXISTS (SELECT 1 FROM public.user_hidden_posts h
                      WHERE h.user_id = p_viewer AND h.post_id = p.id)
      AND NOT public.rec_blocked_between(p_viewer, p.user_id)
      -- D13 Following purity: follows + friends only, own excluded,
      -- no trending/random dilution. Other surfaces unrestricted.
      AND (NOT v_following OR (
        p.user_id <> p_viewer AND (
          EXISTS (SELECT 1 FROM followed f WHERE f.following_id = p.user_id)
          OR EXISTS (SELECT 1 FROM friends fr WHERE fr.friend_id = p.user_id))))
      AND (
        p.user_id = p_viewer
        OR s.post_id IS NULL
        OR v_seen_policy = 'demote'
        OR (v_seen_policy = 'deprioritize_preview' AND s.seen_strength = 'preview'
              AND s.engaged = false)
        OR (s.engaged = false AND s.last_seen_at < now() - interval '90 days')
      )
      AND (NOT v_age_enforced OR v_band <> 'teen'
           OR p.age_rating IN ('general','teen'))
  ),
  scored AS (
    SELECT cid, ccreated, age_days, is_seen, own,
      CASE
        WHEN same_campus THEN 'campus'
        WHEN is_followed THEN 'following'
        WHEN home_tier > 0 THEN 'home'
        WHEN active_tier > 0 THEN 'active'
        WHEN affinity_raw > 0 THEN 'interest'
        WHEN ccreated > now() - interval '48 hours' THEN 'exploration'
        ELSE 'global' END AS pool_name,
      (
        COALESCE((v_weights->>'affinity')::numeric, 25) * LEAST(1, affinity_raw)
        + COALESCE((v_weights->>'satisfaction')::numeric, 25) * satisfaction
        + COALESCE((v_weights->>'freshness')::numeric, 15) * freshness
        + COALESCE((v_weights->>'location')::numeric, 15)
            * GREATEST(home_tier, active_tier, CASE WHEN same_campus THEN 1 ELSE 0 END)
        + COALESCE((v_weights->>'social')::numeric, 10)
            * CASE WHEN is_followed THEN 1 ELSE 0 END
        + COALESCE((v_weights->>'quality')::numeric, 5) * quality
        + COALESCE((v_weights->>'exploration')::numeric, 5)
            * CASE WHEN ccreated > now() - interval '48 hours' THEN 1 ELSE 0 END
      ) / 100.0
      -- Seen demotion: preview in deprioritize surfaces and recycled
      -- seen never outrank unseen equivalents.
      * CASE WHEN is_seen AND NOT own THEN 0.5 ELSE 1 END AS total_score,
      row_number() OVER (
        PARTITION BY CASE
          WHEN same_campus THEN 'campus'
          WHEN is_followed THEN 'following'
          WHEN home_tier > 0 THEN 'home'
          WHEN active_tier > 0 THEN 'active'
          WHEN affinity_raw > 0 THEN 'interest'
          WHEN ccreated > now() - interval '48 hours' THEN 'exploration'
          ELSE 'global' END
        ORDER BY affinity_raw DESC, ccreated DESC) AS pool_rank
    FROM cand
  ),
  quota_pick AS (
    SELECT * FROM scored
    WHERE pool_rank <= GREATEST(1, round(v_limit
      * COALESCE((v_quotas->>pool_name)::numeric, 0) / 100.0))
  ),
  picked AS (
    SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own, 0 AS fill FROM quota_pick
    UNION ALL
    SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own, 1 AS fill FROM scored
    WHERE cid NOT IN (SELECT cid FROM quota_pick)
  ),
  capped AS (
    SELECT *,
      row_number() OVER (PARTITION BY (age_days > 90)
        ORDER BY fill, total_score DESC, ccreated DESC) AS old_rank
    FROM picked
  )
  SELECT cid, pool_name, round(total_score, 4), ccreated
  FROM capped
  ORDER BY
    -- D13: Following unseen-first chronological, seen demoted after.
    CASE WHEN v_following THEN is_seen::int ELSE 0 END,
    CASE WHEN v_following THEN -extract(epoch FROM ccreated) ELSE 0 END,
    -- Soft >90d cap (shadow candidate): excess old posts demote
    -- below the cap window, never excluded.
    CASE WHEN NOT v_following AND v_old_cap > 0 AND age_days > 90
              AND old_rank > v_old_cap THEN 1 ELSE 0 END,
    fill, total_score DESC, ccreated DESC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION public.rec_post_candidates_v2(uuid, text, text, int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_candidates_v2(uuid, text, text, int, text, text)
  TO service_role;

-- Shadow comparison v2: service-role only, logs variant metrics.
CREATE OR REPLACE FUNCTION public.get_candidates_shadow_v2(
  p_viewer_id uuid, p_surface text DEFAULT 'home', p_tab text DEFAULT '',
  p_limit int DEFAULT 100, p_source text DEFAULT 'composer',
  p_variant text DEFAULT 'candidate')
RETURNS TABLE(post_id uuid, pool text, score numeric, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_ids uuid[];
BEGIN
  IF p_viewer_id IS NULL THEN RAISE EXCEPTION 'user_required'; END IF;
  SELECT array_agg(c.post_id) INTO v_ids
  FROM public.rec_post_candidates_v2(p_viewer_id, p_surface, p_tab, p_limit, p_source, p_variant) c;
  INSERT INTO public.rec_shadow_runs (user_id, surface, metrics)
  VALUES (p_viewer_id, p_surface || ':' || COALESCE(p_tab,'') || ':' || p_variant,
    jsonb_build_object('shadow_count', COALESCE(array_length(v_ids,1),0),
      'shadow_top10', COALESCE(v_ids[1:10],'{}')));
  RETURN QUERY SELECT c.post_id, c.pool, c.score, c.created_at
  FROM public.rec_post_candidates_v2(p_viewer_id, p_surface, p_tab, p_limit, p_source, p_variant) c;
END $$;
REVOKE ALL ON FUNCTION public.get_candidates_shadow_v2(uuid, text, text, int, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_candidates_shadow_v2(uuid, text, text, int, text, text)
  TO service_role;


-- A2. Legacy 2a shadow core source-gating (H1 throughout ranking).
-- get_home_candidates_shadow remains callable (service-role) for
-- shadow evidence continuity, so its core is replaced with a
-- source-aware version: home tier only when loc_source='home';
-- session_modal/active feed active tier only; viewer active country
-- is recency-bounded and never conflated with home. Live
-- get_home_candidates serving is untouched.
CREATE OR REPLACE FUNCTION public.rec_post_candidates(
  p_viewer uuid,
  p_surface text DEFAULT 'home',
  p_tab text DEFAULT '',
  p_limit int DEFAULT 100,
  p_source text DEFAULT 'composer'
)
RETURNS TABLE(post_id uuid, pool text, score numeric, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 300);
  v_quotas jsonb;
  v_weights jsonb;
  v_seen_policy text;
  v_age_enforced boolean := false;
  v_band text := 'unknown';
  v_home_country text;
  v_home_region text;
  v_home_city text;
  v_active_country text;
  v_campus uuid;
BEGIN
  SELECT quotas, weights, seen_policy INTO v_quotas, v_weights, v_seen_policy
  FROM public.rec_surface_profiles
  WHERE surface = p_surface AND tab = COALESCE(p_tab, '');
  v_quotas := COALESCE(v_quotas, '{}'::jsonb);
  v_weights := COALESCE(v_weights,
    '{"affinity":25,"satisfaction":25,"freshness":15,"location":15,"social":10,"quality":5,"exploration":5}'::jsonb);
  v_seen_policy := COALESCE(v_seen_policy, 'exclude');

  SELECT COALESCE((value)::boolean, false) INTO v_age_enforced
  FROM public.rec_config WHERE key = 'age_gate_enforced';
  IF v_age_enforced THEN v_band := public.rec_age_band_for(p_viewer); END IF;

  SELECT home_country_code, home_region, home_city
    INTO v_home_country, v_home_region, v_home_city
  FROM public.profile_setup WHERE user_id = p_viewer;
  -- Active = latest coded session country (edge-derived, D3). Selected
  -- profile location is display, not active; IP-derived is fallback
  -- only and never stored raw.
  SELECT country_code INTO v_active_country
  FROM public.user_sessions
  WHERE user_id = p_viewer AND country_code IS NOT NULL
    AND last_seen_at > now() - interval '30 days'
  ORDER BY last_seen_at DESC NULLS LAST LIMIT 1;
  -- Active stays NULL when unknown: never conflated with home.
  SELECT campus_id INTO v_campus FROM public.campus_members
  WHERE user_id = p_viewer ORDER BY joined_at LIMIT 1;

  RETURN QUERY
  WITH viewer_interests AS (
    SELECT interest_key,
           LEAST(1, GREATEST(CASE WHEN signup_strength > 0 THEN 0.4 ELSE 0 END, behaviour_strength)) AS eff
    FROM public.user_interests
    WHERE user_id = p_viewer AND dismissed_at IS NULL
  ),
  followed AS (
    SELECT following_id FROM public.follows
    WHERE follower_id = p_viewer AND status = 'active'
  ),
  cand AS (
    SELECT p.id AS cid, p.user_id AS author_id, p.created_at AS ccreated,
      (p.user_id = p_viewer) AS own,
      EXISTS (SELECT 1 FROM followed f WHERE f.following_id = p.user_id) AS is_followed,
      (v_campus IS NOT NULL AND pls.campus_id = v_campus) AS same_campus,
      -- H1 source-aware: home tier ONLY for approved home source.
      -- session_modal/active/display/none can never qualify as home,
      -- in the legacy 2a shadow path exactly as in v2.
      CASE
        WHEN pls.loc_source = 'home' AND v_home_city IS NOT NULL
             AND pls.loc_city = v_home_city
             AND pls.loc_country = v_home_country THEN 0.9
        WHEN pls.loc_source = 'home' AND v_home_region IS NOT NULL
             AND pls.loc_region = v_home_region
             AND pls.loc_country = v_home_country THEN 0.65
        WHEN pls.loc_source = 'home' AND v_home_country IS NOT NULL
             AND pls.loc_country = v_home_country THEN 0.4
        ELSE 0 END AS home_tier,
      CASE
        WHEN v_active_country IS NOT NULL
             AND pls.loc_source IN ('active','session_modal')
             AND pls.loc_country = v_active_country THEN 0.4
        WHEN v_active_country IS NOT NULL
             AND pls.loc_active_country = v_active_country THEN 0.28
        ELSE 0 END AS active_tier,
      COALESCE((SELECT sum(vi.eff * pt.weight) FROM public.post_topics pt
                JOIN viewer_interests vi ON vi.interest_key = pt.topic_key
                WHERE pt.post_id = p.id), 0) AS affinity_raw,
      (1.0 / (1.0 + GREATEST(0, extract(epoch FROM (now() - p.created_at)) / 86400.0)))::numeric AS freshness,
      LEAST(1::numeric, (ln((1 + COALESCE(p.like_count,0) + 2*COALESCE(p.comment_count,0)
                   + 3*COALESCE(p.share_count,0))::double precision) / ln(101::double precision))::numeric) AS quality,
      CASE WHEN COALESCE(p.views,0) >= 20
           THEN LEAST(1, (COALESCE(p.like_count,0) + COALESCE(p.comment_count,0))::numeric
                         / GREATEST(p.views,1) * 5)
           ELSE 0.5::numeric END AS satisfaction,
      (s.post_id IS NOT NULL) AS is_seen,
      COALESCE(s.seen_strength, 'preview') AS seen_strength,
      s.last_seen_at AS last_seen
    FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    LEFT JOIN public.user_seen_posts s
      ON s.user_id = p_viewer AND s.post_id = p.id
    LEFT JOIN public.post_location_snapshots pls ON pls.post_id = p.id
    WHERE (p_source IS NULL OR p.source = p_source)
      AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE
      AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.rec_permanent_post_readable_for(p.id, p.user_id, p_viewer)
      AND public.rec_verification_post_readable_for(p.id, p.user_id, p_viewer)
      AND (
        p.user_id = p_viewer
        OR (p.visibility = 'public'
              AND (author.is_private IS FALSE
                   OR public.privacy_v2_approved_edge(p_viewer, p.user_id)))
        OR (p.visibility = 'followers'
              AND public.privacy_v2_approved_edge(p_viewer, p.user_id))
        OR (p.visibility = 'friends'
              AND public.privacy_v2_approved_edge(p_viewer, p.user_id)
              AND public.privacy_v2_approved_edge(p.user_id, p_viewer))
      )
      AND NOT EXISTS (SELECT 1 FROM public.user_hidden_posts h
                      WHERE h.user_id = p_viewer AND h.post_id = p.id)
      AND NOT public.rec_blocked_between(p_viewer, p.user_id)
      AND (
        p.user_id = p_viewer
        OR s.post_id IS NULL
        OR (v_seen_policy = 'deprioritize_preview' AND s.seen_strength = 'preview'
              AND s.engaged = false)
        OR (s.engaged = false AND s.last_seen_at < now() - interval '90 days')
      )
      AND (NOT v_age_enforced OR v_band <> 'teen'
           OR p.age_rating IN ('general','teen'))
  ),
  scored AS (
    SELECT cid, ccreated,
      CASE
        WHEN same_campus THEN 'campus'
        WHEN is_followed THEN 'following'
        WHEN home_tier > 0 THEN 'home'
        WHEN active_tier > 0 THEN 'active'
        WHEN affinity_raw > 0 THEN 'interest'
        WHEN ccreated > now() - interval '48 hours' THEN 'exploration'
        ELSE 'global' END AS pool_name,
      (
        COALESCE((v_weights->>'affinity')::numeric, 25) * LEAST(1, affinity_raw)
        + COALESCE((v_weights->>'satisfaction')::numeric, 25) * satisfaction
        + COALESCE((v_weights->>'freshness')::numeric, 15) * freshness
        + COALESCE((v_weights->>'location')::numeric, 15)
            * GREATEST(home_tier, active_tier, CASE WHEN same_campus THEN 1 ELSE 0 END)
        + COALESCE((v_weights->>'social')::numeric, 10)
            * CASE WHEN is_followed THEN 1 ELSE 0 END
        + COALESCE((v_weights->>'quality')::numeric, 5) * quality
        + COALESCE((v_weights->>'exploration')::numeric, 5)
            * CASE WHEN ccreated > now() - interval '48 hours' THEN 1 ELSE 0 END
      ) / 100.0
      -- Seen demotion: preview in deprioritize surfaces and recycled
      -- seen never outrank unseen equivalents.
      * CASE WHEN is_seen AND NOT own THEN 0.5 ELSE 1 END AS total_score,
      row_number() OVER (
        PARTITION BY CASE
          WHEN same_campus THEN 'campus'
          WHEN is_followed THEN 'following'
          WHEN home_tier > 0 THEN 'home'
          WHEN active_tier > 0 THEN 'active'
          WHEN affinity_raw > 0 THEN 'interest'
          WHEN ccreated > now() - interval '48 hours' THEN 'exploration'
          ELSE 'global' END
        ORDER BY affinity_raw DESC, ccreated DESC) AS pool_rank
    FROM cand
  ),
  quota_pick AS (
    SELECT * FROM scored
    WHERE pool_rank <= GREATEST(1, round(v_limit
      * COALESCE((v_quotas->>pool_name)::numeric, 0) / 100.0))
  ),
  picked AS (
    SELECT cid, pool_name, total_score, ccreated, 0 AS fill FROM quota_pick
    UNION ALL
    SELECT cid, pool_name, total_score, ccreated, 1 AS fill FROM scored
    WHERE cid NOT IN (SELECT cid FROM quota_pick)
  )
  SELECT cid, pool_name, round(total_score, 4), ccreated
  FROM picked
  ORDER BY fill, total_score DESC, ccreated DESC
  LIMIT v_limit;
END $$;
REVOKE ALL ON FUNCTION public.rec_post_candidates(uuid, text, text, int, text)
  FROM PUBLIC, anon, authenticated;

-- =====================================================================
-- B1. Coded-session pipeline repair.
-- Production: country text 205/205, country_code 26/205 (historical
-- writer stored name only). Reference name->code map (ISO region
-- names; reference data only, ranking has no country branches),
-- backfill, and a trigger so future name-only writes self-repair.
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.rec_country_codes (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  name text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS rec_country_codes_name_idx
  ON public.rec_country_codes (lower(name));
INSERT INTO public.rec_country_codes(code, name) VALUES
    ('AD','Andorra'),
  ('AE','United Arab Emirates'),
  ('AF','Afghanistan'),
  ('AG','Antigua & Barbuda'),
  ('AI','Anguilla'),
  ('AL','Albania'),
  ('AM','Armenia'),
  ('CW','Curaçao'),
  ('AO','Angola'),
  ('AQ','Antarctica'),
  ('AR','Argentina'),
  ('AS','American Samoa'),
  ('AT','Austria'),
  ('AU','Australia'),
  ('AW','Aruba'),
  ('AX','Åland Islands'),
  ('AZ','Azerbaijan'),
  ('BA','Bosnia & Herzegovina'),
  ('BB','Barbados'),
  ('BD','Bangladesh'),
  ('BE','Belgium'),
  ('BF','Burkina Faso'),
  ('BG','Bulgaria'),
  ('BH','Bahrain'),
  ('BI','Burundi'),
  ('BJ','Benin'),
  ('BL','St. Barthélemy'),
  ('BM','Bermuda'),
  ('BN','Brunei'),
  ('BO','Bolivia'),
  ('BQ','Caribbean Netherlands'),
  ('BR','Brazil'),
  ('BS','Bahamas'),
  ('BT','Bhutan'),
  ('MM','Myanmar'),
  ('BV','Bouvet Island'),
  ('BW','Botswana'),
  ('BY','Belarus'),
  ('BZ','Belize'),
  ('CA','Canada'),
  ('CC','Cocos (Keeling) Islands'),
  ('CD','Congo - Kinshasa'),
  ('CF','Central African Republic'),
  ('CG','Congo - Brazzaville'),
  ('CH','Switzerland'),
  ('CI','Côte d’Ivoire'),
  ('CK','Cook Islands'),
  ('CL','Chile'),
  ('CM','Cameroon'),
  ('CN','China'),
  ('CO','Colombia'),
      ('CR','Costa Rica'),
  ('RS','Serbia'),
  ('CU','Cuba'),
  ('CV','Cape Verde'),
  ('CX','Christmas Island'),
  ('CY','Cyprus'),
  ('CZ','Czechia'),
  ('DE','Germany'),
    ('DJ','Djibouti'),
  ('DK','Denmark'),
  ('DM','Dominica'),
  ('DO','Dominican Republic'),
  ('DZ','Algeria'),
    ('EC','Ecuador'),
  ('EE','Estonia'),
  ('EG','Egypt'),
  ('EH','Western Sahara'),
  ('ER','Eritrea'),
  ('ES','Spain'),
  ('ET','Ethiopia'),
      ('FI','Finland'),
  ('FJ','Fiji'),
  ('FK','Falkland Islands'),
  ('FM','Micronesia'),
  ('FO','Faroe Islands'),
  ('FR','France'),
  ('GA','Gabon'),
  ('GB','United Kingdom'),
  ('GD','Grenada'),
  ('GE','Georgia'),
  ('GF','French Guiana'),
  ('GG','Guernsey'),
  ('GH','Ghana'),
  ('GI','Gibraltar'),
  ('GL','Greenland'),
  ('GM','Gambia'),
  ('GN','Guinea'),
  ('GP','Guadeloupe'),
  ('GQ','Equatorial Guinea'),
  ('GR','Greece'),
  ('GS','South Georgia & South Sandwich Islands'),
  ('GT','Guatemala'),
  ('GU','Guam'),
  ('GW','Guinea-Bissau'),
  ('GY','Guyana'),
  ('HK','Hong Kong SAR China'),
  ('HM','Heard & McDonald Islands'),
  ('HN','Honduras'),
  ('HR','Croatia'),
  ('HT','Haiti'),
  ('HU','Hungary'),
    ('ID','Indonesia'),
  ('IE','Ireland'),
  ('IL','Israel'),
  ('IM','Isle of Man'),
  ('IN','India'),
  ('IO','British Indian Ocean Territory'),
  ('IQ','Iraq'),
  ('IR','Iran'),
  ('IS','Iceland'),
  ('IT','Italy'),
  ('JE','Jersey'),
  ('JM','Jamaica'),
  ('JO','Jordan'),
  ('JP','Japan'),
  ('KE','Kenya'),
  ('KG','Kyrgyzstan'),
  ('KH','Cambodia'),
  ('KI','Kiribati'),
  ('KM','Comoros'),
  ('KN','St. Kitts & Nevis'),
  ('KP','North Korea'),
  ('KR','South Korea'),
  ('KW','Kuwait'),
  ('KY','Cayman Islands'),
  ('KZ','Kazakhstan'),
  ('LA','Laos'),
  ('LB','Lebanon'),
  ('LC','St. Lucia'),
  ('LI','Liechtenstein'),
  ('LK','Sri Lanka'),
  ('LR','Liberia'),
  ('LS','Lesotho'),
  ('LT','Lithuania'),
  ('LU','Luxembourg'),
  ('LV','Latvia'),
  ('LY','Libya'),
  ('MA','Morocco'),
  ('MC','Monaco'),
  ('MD','Moldova'),
  ('ME','Montenegro'),
  ('MF','St. Martin'),
  ('MG','Madagascar'),
  ('MH','Marshall Islands'),
  ('MK','North Macedonia'),
  ('ML','Mali'),
  ('MN','Mongolia'),
  ('MO','Macao SAR China'),
  ('MP','Northern Mariana Islands'),
  ('MQ','Martinique'),
  ('MR','Mauritania'),
  ('MS','Montserrat'),
  ('MT','Malta'),
  ('MU','Mauritius'),
  ('MV','Maldives'),
  ('MW','Malawi'),
  ('MX','Mexico'),
  ('MY','Malaysia'),
  ('MZ','Mozambique'),
  ('NA','Namibia'),
  ('NC','New Caledonia'),
  ('NE','Niger'),
  ('NF','Norfolk Island'),
  ('NG','Nigeria'),
  ('VU','Vanuatu'),
  ('NI','Nicaragua'),
  ('NL','Netherlands'),
  ('NO','Norway'),
  ('NP','Nepal'),
  ('NR','Nauru'),
  ('NU','Niue'),
  ('NZ','New Zealand'),
  ('OM','Oman'),
  ('PA','Panama'),
  ('PE','Peru'),
  ('PF','French Polynesia'),
  ('PG','Papua New Guinea'),
  ('PH','Philippines'),
  ('PK','Pakistan'),
  ('PL','Poland'),
  ('PM','St. Pierre & Miquelon'),
  ('PN','Pitcairn Islands'),
  ('PR','Puerto Rico'),
  ('PS','Palestinian Territories'),
  ('PT','Portugal'),
  ('PW','Palau'),
  ('PY','Paraguay'),
  ('QA','Qatar'),
    ('RE','Réunion'),
  ('ZW','Zimbabwe'),
  ('RO','Romania'),
  ('RU','Russia'),
  ('RW','Rwanda'),
  ('SA','Saudi Arabia'),
  ('SB','Solomon Islands'),
  ('SC','Seychelles'),
  ('SD','Sudan'),
  ('SE','Sweden'),
  ('SG','Singapore'),
  ('SH','St. Helena'),
  ('SI','Slovenia'),
  ('SJ','Svalbard & Jan Mayen'),
  ('SK','Slovakia'),
  ('SL','Sierra Leone'),
  ('SM','San Marino'),
  ('SN','Senegal'),
  ('SO','Somalia'),
  ('SR','Suriname'),
  ('SS','South Sudan'),
  ('ST','São Tomé & Príncipe'),
  ('SV','El Salvador'),
  ('SX','Sint Maarten'),
  ('SY','Syria'),
  ('SZ','Eswatini'),
    ('TC','Turks & Caicos Islands'),
  ('TD','Chad'),
  ('TF','French Southern Territories'),
  ('TG','Togo'),
  ('TH','Thailand'),
  ('TJ','Tajikistan'),
  ('TK','Tokelau'),
  ('TL','Timor-Leste'),
  ('TM','Turkmenistan'),
  ('TN','Tunisia'),
  ('TO','Tonga'),
  ('TR','Türkiye'),
  ('TT','Trinidad & Tobago'),
  ('TV','Tuvalu'),
  ('TW','Taiwan'),
  ('TZ','Tanzania'),
  ('UA','Ukraine'),
  ('UG','Uganda'),
  ('UM','U.S. Outlying Islands'),
    ('US','United States'),
  ('UY','Uruguay'),
  ('UZ','Uzbekistan'),
  ('VA','Vatican City'),
  ('VC','St. Vincent & Grenadines'),
  ('VN','Vietnam'),
  ('VE','Venezuela'),
  ('VG','British Virgin Islands'),
  ('VI','U.S. Virgin Islands'),
  ('WF','Wallis & Futuna'),
  ('WS','Samoa'),
        ('YE','Yemen'),
  ('YT','Mayotte'),
  ('ZA','South Africa'),
  ('ZM','Zambia')
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name;
-- Purge obsolete/non-ISO codes if an earlier draft seeded them.
DELETE FROM public.rec_country_codes WHERE code IN
  ('AC','AN','BU','CP','CQ','CS','DD','DG','EA','EU','EZ','IC','NH','QO',
   'RH','TA','UN','VD','XA','XB','XK','YD');

ALTER TABLE public.rec_country_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rec_country_codes FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rec_country_code_for_name(p_name text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT code FROM public.rec_country_codes
  WHERE lower(name) = lower(trim(COALESCE(p_name,''))) LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.rec_country_code_for_name(text)
  FROM PUBLIC, anon, authenticated;

-- =====================================================================
-- C. Video watch instrumentation: kinds watched/skipped, watch
-- fields, delivery validation on video/campus surfaces, seen
-- strength materialization. Reporter ships behind a disabled flag.
-- =====================================================================
ALTER TABLE public.post_impressions
  ADD COLUMN IF NOT EXISTS watch_ms int
    CHECK (watch_ms IS NULL OR (watch_ms >= 0 AND watch_ms <= 3600000)),
  ADD COLUMN IF NOT EXISTS completion_pct int
    CHECK (completion_pct IS NULL OR (completion_pct >= 0 AND completion_pct <= 100)),
  ADD COLUMN IF NOT EXISTS replay_count int
    CHECK (replay_count IS NULL OR (replay_count >= 0 AND replay_count <= 100));
DO $$
DECLARE v_name text;
BEGIN
  SELECT conname INTO v_name FROM pg_constraint
  WHERE conrelid = 'public.post_impressions'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%kind%rendered%seen%opened%engaged%';
  IF v_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.post_impressions DROP CONSTRAINT %I', v_name);
  END IF;
END $$;
ALTER TABLE public.post_impressions
  ADD CONSTRAINT post_impressions_kind_check
  CHECK (kind IN ('rendered','seen','opened','engaged','watched','skipped'));

CREATE OR REPLACE FUNCTION public.record_impressions(p_events jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_accepted int := 0;
  v_recent int;
  v_budget int;
  v_rate_limited boolean := false;
  v_event jsonb;
  v_post uuid;
  v_author uuid;
  v_kind text;
  v_surface text;
  v_action text;
  v_dwell int;
  v_position int;
  v_client_event uuid;
  v_inserted int;
  v_delivered boolean;
  v_anchor timestamptz;
  v_max_dwell int;
  v_watch int;
  v_completion int;
  v_replays int;
  v_video_enabled boolean := false;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'invalid_events';
  END IF;
  IF jsonb_array_length(p_events) > 50 THEN RAISE EXCEPTION 'batch_too_large'; END IF;

  -- Serialize this user's batches: count + insert below are atomic
  -- against concurrent calls, so the 600/hour cap cannot be bypassed
  -- by racing parallel requests.
  SELECT COALESCE((value)::boolean,false) INTO v_video_enabled
  FROM public.rec_config WHERE key='phase2b_video_signals_enabled';
  PERFORM pg_advisory_xact_lock(hashtext('record_impressions:' || v_user::text));

  SELECT count(*) INTO v_recent
  FROM public.post_impressions
  WHERE user_id = v_user AND created_at > now() - interval '1 hour';
  v_budget := 600 - v_recent;
  IF v_budget <= 0 THEN
    RETURN jsonb_build_object('accepted', 0, 'rate_limited', true);
  END IF;

  FOR v_event IN SELECT value FROM jsonb_array_elements(p_events) LOOP
    IF v_accepted >= v_budget THEN
      v_rate_limited := true;
      EXIT;
    END IF;
    BEGIN
      v_post := (v_event->>'post_id')::uuid;
      v_client_event := (v_event->>'client_event_id')::uuid;
    EXCEPTION WHEN OTHERS THEN
      CONTINUE; -- malformed id: drop the event, never fail the batch
    END;
    v_kind := v_event->>'kind';
    v_surface := v_event->>'surface';
    v_action := NULLIF(v_event->>'action', '');
    IF v_kind NOT IN ('rendered','seen','opened','engaged','watched','skipped') THEN CONTINUE; END IF;
    -- H3 fail closed: watched/skipped rejected while flag disabled.
    IF v_kind IN ('watched','skipped') AND NOT v_video_enabled THEN CONTINUE; END IF;
    IF v_surface NOT IN ('home','explore','gallery','trending','search','market','profile','shared','video_foryou','video_following','campus') THEN CONTINUE; END IF;
    -- Watched/skipped are video-surface kinds only.
    IF v_kind IN ('watched','skipped')
       AND v_surface NOT IN ('video_foryou','video_following') THEN CONTINUE; END IF;
    IF v_action IS NOT NULL AND v_action NOT IN ('like','comment','share','bookmark','repost') THEN CONTINUE; END IF;
    v_dwell := CASE WHEN (v_event->>'dwell_ms') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'dwell_ms')::int, 3600000) ELSE NULL END;
    v_position := CASE WHEN (v_event->>'position') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'position')::int, 1000) ELSE NULL END;
    v_watch := CASE WHEN (v_event->>'watch_ms') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'watch_ms')::int, 3600000) ELSE v_dwell END;
    v_completion := CASE WHEN (v_event->>'completion_pct') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'completion_pct')::int, 100) ELSE NULL END;
    v_replays := CASE WHEN (v_event->>'replay_count') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'replay_count')::int, 100) ELSE NULL END;

    -- Hard conditions for everyone (incl. author): real, published,
    -- not deleted, not hidden. Drafts/unpublished/deleted/hidden posts
    -- never accrue impressions.
    SELECT p.user_id INTO v_author
    FROM public.posts p
    WHERE p.id = v_post
      AND p.publishing_state = 'published'
      AND p.is_hidden IS FALSE
      AND p.is_deleted IS FALSE;
    IF NOT FOUND THEN CONTINUE; END IF;

    -- Canonical block rule, either direction, all three tables.
    IF public.rec_blocked_between(v_user, v_author) THEN CONTINUE; END IF;

    v_delivered := EXISTS (
      SELECT 1 FROM public.rec_candidate_deliveries d
      WHERE d.user_id = v_user AND d.post_id = v_post AND d.expires_at > now()
    );

    IF v_kind IN ('rendered','seen','watched','skipped')
       AND v_surface IN ('home','explore','gallery','trending','market',
                         'video_foryou','video_following','campus') THEN
      -- Recommendation surfaces: only server-delivered posts count.
      IF NOT v_delivered THEN CONTINUE; END IF;
    ELSIF v_kind <> 'engaged' THEN
      -- Non-feed rendered/seen and opened anywhere: the post must be
      -- readable by this viewer under production visibility gates.
      IF NOT public.rec_post_readable(v_post, v_user) THEN CONTINUE; END IF;
    END IF;

    -- H3 validate AFTER clamp: watch metrics are bounded by anchor
    -- elapsed plausibility (earliest delivery/rendered + 1s slack)
    -- BEFORE any threshold check, so fabricated instant-max events
    -- cannot pass watched or inflate seen strength. Completion
    -- credit requires plausible watch time; completion-only events
    -- (no watch) earn nothing. Replays bounded by clamped watch.
    IF v_kind IN ('watched','skipped') THEN
      SELECT LEAST(
        (SELECT min(d.first_delivered_at) FROM public.rec_candidate_deliveries d
          WHERE d.user_id = v_user AND d.post_id = v_post),
        (SELECT min(i.created_at) FROM public.post_impressions i
          WHERE i.user_id = v_user AND i.post_id = v_post AND i.kind = 'rendered'
            AND i.created_at > now() - interval '7 days')
      ) INTO v_anchor;
      IF v_anchor IS NULL THEN CONTINUE; END IF;
      v_max_dwell := GREATEST(0,
        (extract(epoch FROM (now() - v_anchor)) * 1000)::int + 1000);
      IF v_watch IS NOT NULL THEN
        v_watch := LEAST(v_watch, v_max_dwell, 3600000);
      END IF;
      IF v_completion IS NOT NULL AND COALESCE(v_watch, 0) < 1000 THEN
        v_completion := NULL;
      END IF;
      IF v_kind = 'skipped' THEN
        v_completion := NULL;
        v_replays := NULL;
      ELSIF v_replays IS NOT NULL THEN
        v_replays := LEAST(v_replays, COALESCE(v_watch, 0) / 1000, 100);
      END IF;
    ELSE
      -- Watch metrics are meaningless on non-video kinds: strip
      -- them so they can never be stored or inflate anything.
      v_watch := NULL;
      v_completion := NULL;
      v_replays := NULL;
    END IF;

    IF v_kind = 'rendered' THEN
      -- Denominator integrity: at most one rendered per post+surface
      -- per hour, however many client_event_ids are fabricated.
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'rendered' AND i.surface = v_surface
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    ELSIF v_kind = 'seen' THEN
      -- Meaningful view: minimum dwell + a prior rendered event for
      -- the same post+surface (ordering), at most one seen impression
      -- per post+surface per hour.
      IF v_dwell IS NULL OR v_dwell < 500 THEN CONTINUE; END IF;
      IF NOT EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'rendered' AND i.surface = v_surface
          AND i.created_at > now() - interval '7 days') THEN CONTINUE; END IF;
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'seen' AND i.surface = v_surface
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    ELSIF v_kind = 'watched' THEN
      -- Video watched (D12): prior rendered same surface + meaningful
      -- watch (>=3s clamped, or >=25% completion with >=2s
      -- clamped watch); one per post+surface/hour.
      IF NOT EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'rendered' AND i.surface = v_surface
          AND i.created_at > now() - interval '7 days') THEN CONTINUE; END IF;
      IF NOT (COALESCE(v_watch,0) >= 3000
              OR (COALESCE(v_watch,0) >= 2000
                  AND COALESCE(v_completion,0) >= 25)) THEN CONTINUE; END IF;
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'watched' AND i.surface = v_surface
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    ELSIF v_kind = 'skipped' THEN
      -- Fast skip (<2s): signal only, never marks seen.
      IF NOT EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'rendered' AND i.surface = v_surface
          AND i.created_at > now() - interval '7 days') THEN CONTINUE; END IF;
      IF v_watch IS NULL OR v_watch >= 2000 THEN CONTINUE; END IF;
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'skipped' AND i.surface = v_surface
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    ELSIF v_kind = 'opened' THEN
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'opened'
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    ELSIF v_kind = 'engaged' THEN
      -- Engagement must name an action and be corroborated by the
      -- viewer's own interaction row for that post.
      IF v_action IS NULL THEN CONTINUE; END IF;
      IF NOT (
        (v_action = 'like' AND EXISTS (SELECT 1 FROM public.post_likes l
           WHERE l.user_id = v_user AND l.post_id = v_post))
        OR (v_action = 'comment' AND EXISTS (SELECT 1 FROM public.comments c
           WHERE c.user_id = v_user AND c.post_id = v_post AND c.is_deleted IS NOT TRUE))
        OR (v_action = 'share' AND EXISTS (SELECT 1 FROM public.shares sh
           WHERE sh.user_id = v_user AND sh.post_id = v_post))
        OR (v_action = 'bookmark' AND EXISTS (SELECT 1 FROM public.bookmarks b
           WHERE b.user_id = v_user AND b.post_id = v_post))
        OR (v_action = 'repost' AND EXISTS (SELECT 1 FROM public.reposts r
           WHERE r.user_id = v_user AND r.post_id = v_post))
      ) THEN CONTINUE; END IF;
      IF v_author <> v_user AND NOT public.rec_post_readable(v_post, v_user) THEN
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM public.post_impressions i
        WHERE i.user_id = v_user AND i.post_id = v_post
          AND i.kind = 'engaged' AND i.action = v_action
          AND i.created_at > now() - interval '1 hour') THEN CONTINUE; END IF;
    END IF;

    -- Dwell plausibility: cannot exceed time since the earliest anchor
    -- (first delivery or first rendered in the window) + 2 min slack
    -- for batching/offline delay. Clamp rather than reject.
    IF v_dwell IS NOT NULL THEN
      SELECT LEAST(
        (SELECT min(d.first_delivered_at) FROM public.rec_candidate_deliveries d
          WHERE d.user_id = v_user AND d.post_id = v_post),
        (SELECT min(i.created_at) FROM public.post_impressions i
          WHERE i.user_id = v_user AND i.post_id = v_post AND i.kind = 'rendered'
            AND i.created_at > now() - interval '7 days')
      ) INTO v_anchor;
      IF v_anchor IS NOT NULL THEN
        v_max_dwell := GREATEST(0,
          (extract(epoch FROM (now() - v_anchor)) * 1000)::int + 120000);
        v_dwell := LEAST(v_dwell, v_max_dwell, 3600000);
      END IF;
    END IF;

    INSERT INTO public.post_impressions
      (user_id, post_id, surface, kind, action, delivered, dwell_ms, position, session_id, client_event_id,
       watch_ms, completion_pct, replay_count)
    VALUES
      (v_user, v_post, v_surface, v_kind, v_action, v_delivered, v_dwell, v_position,
       LEFT(NULLIF(v_event->>'session_id', ''), 128), v_client_event,
       v_watch, v_completion, v_replays)
    ON CONFLICT (user_id, client_event_id) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted = 0 THEN CONTINUE; END IF; -- duplicate retry: idempotent
    v_accepted := v_accepted + 1;

    IF v_kind IN ('seen','opened','engaged','watched') THEN
      INSERT INTO public.user_seen_posts
        (user_id, post_id, first_seen_at, last_seen_at, seen_count, max_dwell_ms, engaged, seen_strength)
      VALUES
        (v_user, v_post, now(), now(), 1, COALESCE(v_dwell, v_watch, 0), v_kind = 'engaged',
         CASE v_kind WHEN 'engaged' THEN 'engaged'
                     WHEN 'watched' THEN 'watched'
                     ELSE 'preview' END) -- opened preserves Phase 1 preview semantics
      ON CONFLICT (user_id, post_id) DO UPDATE SET
        last_seen_at = now(),
        seen_count = public.user_seen_posts.seen_count
          + CASE WHEN public.user_seen_posts.last_seen_at < now() - interval '1 hour' THEN 1 ELSE 0 END,
        max_dwell_ms = GREATEST(public.user_seen_posts.max_dwell_ms, COALESCE(EXCLUDED.max_dwell_ms, 0)),
        engaged = public.user_seen_posts.engaged OR EXCLUDED.engaged,
        -- Strength only ever upgrades: preview < watched < engaged.
        seen_strength = CASE
          WHEN public.user_seen_posts.engaged OR EXCLUDED.engaged THEN 'engaged'
          WHEN public.user_seen_posts.seen_strength = 'watched'
               OR EXCLUDED.seen_strength = 'watched' THEN 'watched'
          ELSE 'preview' END;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('accepted', v_accepted, 'rate_limited', v_rate_limited);
END $$;

REVOKE ALL ON FUNCTION public.record_impressions(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_impressions(jsonb) TO authenticated;

-- =====================================================================
-- D. D14 chips (flag off), D17 snapshots, fairness, D20 hooks.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.suggest_post_topics(p_post_id uuid)
RETURNS TABLE(topic_key text, weight numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE v_user uuid := auth.uid(); v_enabled boolean := false; v_author uuid;
BEGIN
  -- H2: flag-gated + owner-or-readable; unauthorized gets nothing.
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT COALESCE((value)::boolean,false) INTO v_enabled
  FROM public.rec_config WHERE key='phase2b_chips_enabled';
  IF NOT v_enabled THEN RETURN; END IF;
  SELECT user_id INTO v_author FROM public.posts WHERE id=p_post_id;
  IF v_author IS NULL THEN RETURN; END IF;
  IF v_author <> v_user AND NOT public.rec_post_readable(p_post_id, v_user) THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT pt.topic_key, pt.weight FROM public.post_topics pt
  WHERE pt.post_id = p_post_id ORDER BY pt.weight DESC LIMIT 3;
END $$;
REVOKE ALL ON FUNCTION public.suggest_post_topics(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.suggest_post_topics(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_my_post_topics(p_post_id uuid, p_keys text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_enabled boolean := false; v_saved int := 0;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  SELECT COALESCE((value)::boolean,false) INTO v_enabled
  FROM public.rec_config WHERE key = 'phase2b_chips_enabled';
  IF NOT v_enabled THEN RAISE EXCEPTION 'chips_disabled'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.posts
                 WHERE id = p_post_id AND user_id = v_user) THEN
    RAISE EXCEPTION 'post_not_found';
  END IF;
  IF COALESCE(array_length(p_keys,1),0) > 3 THEN
    RAISE EXCEPTION 'too_many_topics';
  END IF;
  DELETE FROM public.post_topics
  WHERE post_id = p_post_id AND source = 'author';
  INSERT INTO public.post_topics(post_id, topic_key, weight, source)
  SELECT p_post_id, c.key, 1.0, 'author'
  FROM (SELECT DISTINCT public.rec_canonical_interest(k) AS key
        FROM unnest(COALESCE(p_keys,'{}'::text[])) k) d
  JOIN public.interest_catalog c ON c.key = d.key AND c.status = 'active'
  ON CONFLICT (post_id, topic_key)
  DO UPDATE SET weight = 1.0, source = 'author';
  GET DIAGNOSTICS v_saved = ROW_COUNT;
  RETURN jsonb_build_object('saved', v_saved);
END $$;
REVOKE ALL ON FUNCTION public.set_my_post_topics(uuid, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_my_post_topics(uuid, text[]) TO authenticated;

-- D17 snapshot pagination (service-role shadow): materialize once,
-- pages are stable slices of the same ranked list, 30-min TTL.
CREATE OR REPLACE FUNCTION public.rec_shadow_snapshot(
  p_viewer uuid, p_surface text DEFAULT 'home', p_tab text DEFAULT '',
  p_limit int DEFAULT 100, p_source text DEFAULT 'composer',
  p_variant text DEFAULT 'candidate')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid; v_items jsonb;
BEGIN
  SELECT COALESCE(jsonb_agg(c.post_id ORDER BY c.rn), '[]'::jsonb) INTO v_items
  FROM (SELECT post_id, row_number() OVER () AS rn
        FROM public.rec_post_candidates_v2(
          p_viewer, p_surface, p_tab, p_limit, p_source, p_variant)) c;
  INSERT INTO public.feed_snapshots(user_id, surface, tab, items, expires_at)
  VALUES (p_viewer, p_surface, COALESCE(p_tab,''), v_items,
          now() + interval '30 minutes')
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
CREATE OR REPLACE FUNCTION public.rec_snapshot_page(
  p_snapshot uuid, p_offset int DEFAULT 0, p_limit int DEFAULT 20)
RETURNS TABLE(post_id uuid, pos int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT (item)::uuid, (ord - 1)::int
  FROM public.feed_snapshots s,
       jsonb_array_elements_text(s.items) WITH ORDINALITY AS t(item, ord)
  WHERE s.id = p_snapshot AND s.expires_at > now()
  ORDER BY ord
  LIMIT LEAST(GREATEST(COALESCE(p_limit,20),1),100)
  OFFSET GREATEST(COALESCE(p_offset,0),0)
$$;
REVOKE ALL ON FUNCTION public.rec_shadow_snapshot(uuid,text,text,int,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_shadow_snapshot(uuid,text,text,int,text,text)
  TO service_role;
REVOKE ALL ON FUNCTION public.rec_snapshot_page(uuid,int,int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_snapshot_page(uuid,int,int) TO service_role;

-- Fairness metrics for shadow reports (aggregate only).
CREATE OR REPLACE FUNCTION public.rec_shadow_fairness(
  p_viewer uuid, p_surface text DEFAULT 'home', p_tab text DEFAULT '',
  p_variant text DEFAULT 'candidate')
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH top10 AS (
    SELECT c.post_id, p.user_id AS author, p.created_at,
           row_number() OVER () AS rn
    FROM public.rec_post_candidates_v2(
      p_viewer, p_surface, p_tab, 10,
      CASE WHEN p_surface='video' THEN 'studio' ELSE 'composer' END,
      p_variant) c
    JOIN public.posts p ON p.id = c.post_id
  ), authors AS (
    SELECT author, count(*)::numeric AS n FROM top10 GROUP BY author
  )
  SELECT jsonb_build_object(
    'slots', (SELECT count(*) FROM top10),
    'distinct_authors', (SELECT count(*) FROM authors),
    'top_author_share', COALESCE((SELECT max(n) FROM authors),0)
      / GREATEST((SELECT count(*) FROM top10),1),
    'hhi', COALESCE((SELECT sum((n/GREATEST((SELECT count(*) FROM top10),1))^2)
                     FROM authors),0),
    'median_age_days', COALESCE((SELECT percentile_cont(0.5) WITHIN GROUP
      (ORDER BY extract(epoch FROM (now()-created_at))/86400.0) FROM top10),0),
    'old_over_90d', (SELECT count(*) FROM top10
      WHERE created_at < now() - interval '90 days'),
    'new_under_7d', (SELECT count(*) FROM top10
      WHERE created_at > now() - interval '7 days'))
$$;
REVOKE ALL ON FUNCTION public.rec_shadow_fairness(uuid,text,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_shadow_fairness(uuid,text,text,text)
  TO service_role;

-- D20 design hook only: exposure counting exists via deliveries +
-- impressions; guarantee parameters remain unapproved, no behavior.
INSERT INTO public.rec_config(key, value) VALUES
  ('phase2b_new_post_guarantee', '{"enabled":false}'::jsonb)
ON CONFLICT (key) DO NOTHING;

COMMIT;
