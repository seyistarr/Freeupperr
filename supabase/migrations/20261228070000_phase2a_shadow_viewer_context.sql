-- Phase 2a shadow viewer-context fix (follow-up to
-- 20261228060000, already applied; that file is immutable).
--
-- Anomaly: shadow runs returned empty in production. The shadow
-- wrapper is service-role only, so auth.uid() is NULL inside it, and
-- permanent_post_readable / verification_post_readable /
-- my_age_band all key off auth.uid() -- every candidate failed the
-- readable gates and the age band came back NULL.
--
-- Fix: viewer-scoped equivalents parameterized by the explicit
-- viewer id, with semantics identical to the live auth.uid()
-- versions evaluated for that viewer. Shadow logging remains
-- service-role controlled; no client access is widened (helpers are
-- not client-callable); live get_home_candidates / feed serving is
-- untouched -- only the shadow core and its Phase 1 replica change.
BEGIN;

-- Viewer-scoped permanent-retirement gate. Live version:
--   auth.uid() IS NOT NULL AND NOT EXISTS (permanent deletion of
--   own post by auth.uid())
CREATE OR REPLACE FUNCTION public.rec_permanent_post_readable_for(
  p_post uuid, p_owner uuid, p_viewer uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_viewer IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM privacy_v2_private.post_deletions d
    WHERE d.post_id = p_post
      AND d.owner_id = p_viewer AND p_owner = p_viewer AND d.permanent)
$$;
REVOKE ALL ON FUNCTION public.rec_permanent_post_readable_for(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Viewer-scoped verification-lifetime gate. Live version:
--   auth.uid() IS NOT NULL AND (not a verification post OR active)
CREATE OR REPLACE FUNCTION public.rec_verification_post_readable_for(
  p_post uuid, p_owner uuid, p_viewer uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_viewer IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM privacy_v2_private.verification_posts
                WHERE post_id = p_post)
    OR privacy_v2_private.verification_post_active(p_post, p_owner))
$$;
REVOKE ALL ON FUNCTION public.rec_verification_post_readable_for(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;

-- Viewer-scoped age band. Live my_age_band() reads auth.uid()'s
-- dob; this reads p_viewer's. Unknown when no dob on file (D1).
CREATE OR REPLACE FUNCTION public.rec_age_band_for(p_viewer uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN dob IS NULL THEN 'unknown'
    WHEN dob > current_date - interval '13 years' THEN 'under_13'
    WHEN dob > current_date - interval '18 years' THEN 'teen'
    ELSE 'adult' END
  FROM (SELECT COALESCE(s.date_of_birth, p.dob::date) AS dob
        FROM public.profiles p
        LEFT JOIN public.profile_setup s ON s.user_id = p.id
        WHERE p.id = p_viewer) x
$$;
REVOKE ALL ON FUNCTION public.rec_age_band_for(uuid)
  FROM PUBLIC, anon, authenticated;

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
  ORDER BY last_seen_at DESC NULLS LAST LIMIT 1;
  v_active_country := COALESCE(v_active_country, v_home_country);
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
      CASE
        WHEN v_home_city IS NOT NULL AND pls.loc_city = v_home_city
             AND pls.loc_country = v_home_country THEN 0.9
        WHEN v_home_region IS NOT NULL AND pls.loc_region = v_home_region
             AND pls.loc_country = v_home_country THEN 0.65
        WHEN v_home_country IS NOT NULL AND pls.loc_country = v_home_country THEN 0.4
        ELSE 0 END AS home_tier,
      CASE
        WHEN v_active_country IS NOT NULL AND pls.loc_country = v_active_country THEN 0.4
        WHEN v_active_country IS NOT NULL AND pls.loc_active_country = v_active_country THEN 0.28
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

CREATE OR REPLACE FUNCTION public.get_home_candidates_shadow(p_viewer_id uuid, p_limit int DEFAULT 100)
RETURNS TABLE(post_id uuid, pool text, score numeric, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := p_viewer_id;
  v_enabled boolean := false;
  v_shadow uuid[];
  v_phase1 uuid[];
  v_overlap int;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'user_required'; END IF;
  SELECT COALESCE((value)::boolean, false) INTO v_enabled
  FROM public.rec_config WHERE key = 'phase2a_shadow_enabled';
  IF NOT v_enabled THEN RAISE EXCEPTION 'shadow_disabled'; END IF;

  SELECT array_agg(c.post_id) INTO v_shadow
  FROM public.rec_post_candidates(v_user, 'home', '', p_limit, 'composer') c;
  -- Phase 1 order replicated read-only (calling get_home_candidates
  -- would record deliveries; shadow must not pollute authenticity).
  SELECT array_agg(id) INTO v_phase1 FROM (
    SELECT p.id FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    LEFT JOIN public.user_seen_posts s
      ON s.user_id = v_user AND s.post_id = p.id
    WHERE p.source = 'composer' AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.rec_permanent_post_readable_for(p.id, p.user_id, v_user)
      AND public.rec_verification_post_readable_for(p.id, p.user_id, v_user)
      AND (p.user_id = v_user
        OR (p.visibility = 'public'
              AND (author.is_private IS FALSE
                   OR public.privacy_v2_approved_edge(v_user, p.user_id)))
        OR (p.visibility = 'followers'
              AND public.privacy_v2_approved_edge(v_user, p.user_id))
        OR (p.visibility = 'friends'
              AND public.privacy_v2_approved_edge(v_user, p.user_id)
              AND public.privacy_v2_approved_edge(p.user_id, v_user)))
      AND NOT EXISTS (SELECT 1 FROM public.user_hidden_posts h
                      WHERE h.user_id = v_user AND h.post_id = p.id)
      AND NOT public.rec_blocked_between(v_user, p.user_id)
      AND (p.user_id = v_user OR s.post_id IS NULL
           OR (s.engaged = false AND s.last_seen_at < now() - interval '90 days'))
    ORDER BY CASE WHEN s.post_id IS NULL OR p.user_id = v_user THEN 0 ELSE 1 END,
             p.created_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),300)
  ) x;
  SELECT count(*) INTO v_overlap
  FROM unnest(COALESCE(v_shadow,'{}')) s(id)
  WHERE s.id = ANY(COALESCE(v_phase1,'{}'));

  INSERT INTO public.rec_shadow_runs (user_id, surface, metrics)
  VALUES (v_user, 'home', jsonb_build_object(
    'shadow_count', COALESCE(array_length(v_shadow,1),0),
    'phase1_count', COALESCE(array_length(v_phase1,1),0),
    'overlap', v_overlap,
    'shadow_top10', COALESCE(v_shadow[1:10],'{}'),
    'phase1_top10', COALESCE(v_phase1[1:10],'{}')));

  RETURN QUERY
  SELECT c.post_id, c.pool, c.score, c.created_at
  FROM public.rec_post_candidates(v_user, 'home', '', p_limit, 'composer') c;
END $$;

REVOKE ALL ON FUNCTION public.rec_post_candidates(uuid, text, text, int, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_home_candidates_shadow(uuid, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates_shadow(uuid, int)
  TO service_role;

COMMIT;
