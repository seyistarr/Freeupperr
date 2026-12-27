-- Recommendation Engine Phase 1: seen-post exclusion + impression logging.
-- Mia approved Phase 1 development as a PR only (2026-12-27). Applying this
-- migration to production requires her separate explicit approval.
-- Apply BEFORE deploying the matching frontend (record_impressions,
-- hide_post/unhide_post, get_home_candidates). Frontend falls back to the
-- previous feed query if these RPCs are absent, so order is safe either way.
--
-- Locked decisions implemented here:
--   D1 unknown-age: adult-equivalent content eligibility (gate only restricts
--      teen band); contact defaults are handled outside ranking.
--   D4 age gate schema + hook now, enforcement flag OFF until classified
--      content is ready (rec_config.age_gate_enforced).
--   D8 seen decay: seen >90 days ago and never engaged becomes eligible
--      again as a low-priority recycling tier.
--   D9 guests: no server history; RPCs require auth, guests keep the
--      global/fresh client path.
-- Privacy: impression/seen/hidden rows are RPC-only (no client grants, no
-- policies), responses return post ids + tier only — never DOB, home/active
-- location, impression history, or private ranking signals.
-- Seen exclusion applies to recommendation candidates only; own posts,
-- Following, direct profiles, search and shared links are unaffected
-- (those paths do not call get_home_candidates).

BEGIN;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.post_impressions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  surface text NOT NULL CHECK (surface IN ('home','explore','gallery','trending','search','market','profile','shared')),
  kind text NOT NULL CHECK (kind IN ('rendered','seen','opened','engaged')),
  dwell_ms int CHECK (dwell_ms IS NULL OR (dwell_ms >= 0 AND dwell_ms <= 3600000)),
  position int CHECK (position IS NULL OR (position >= 0 AND position <= 1000)),
  session_id text CHECK (session_id IS NULL OR char_length(session_id) <= 128),
  client_event_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_event_id)
);
CREATE INDEX IF NOT EXISTS post_impressions_user_post_idx
  ON public.post_impressions(user_id, post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS post_impressions_post_time_idx
  ON public.post_impressions(post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS post_impressions_time_idx
  ON public.post_impressions(created_at);
CREATE INDEX IF NOT EXISTS post_impressions_user_time_idx
  ON public.post_impressions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.user_seen_posts (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  seen_count int NOT NULL DEFAULT 1 CHECK (seen_count >= 1),
  max_dwell_ms int NOT NULL DEFAULT 0 CHECK (max_dwell_ms >= 0),
  engaged boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS user_seen_posts_user_time_idx
  ON public.user_seen_posts(user_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS public.user_hidden_posts (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);

-- Recommendation config flags (age-gate enforcement etc.). RPC/service only.
CREATE TABLE IF NOT EXISTS public.rec_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.rec_config(key, value)
VALUES ('age_gate_enforced', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Age-rating foundation (D4): schema now, classifier in Phase 5.
ALTER TABLE public.posts
  ADD COLUMN IF NOT EXISTS age_rating text NOT NULL DEFAULT 'unclassified'
    CHECK (age_rating IN ('general','teen','adult','unclassified')),
  ADD COLUMN IF NOT EXISTS age_rating_source text
    CHECK (age_rating_source IS NULL OR age_rating_source IN ('author','classifier','moderator','default')),
  ADD COLUMN IF NOT EXISTS age_rated_at timestamptz;

-- Age rating is not author-writable in Phase 1 (table-level grants +
-- own-row UPDATE would otherwise let authors self-declare). Client roles
-- cannot set/change age_rating*; classifier/moderator paths (service
-- role) and the Phase 5 author-declaration RPC will own writes.
CREATE OR REPLACE FUNCTION public.guard_post_age_rating()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.age_rating := 'unclassified';
      NEW.age_rating_source := NULL;
      NEW.age_rated_at := NULL;
    ELSIF NEW.age_rating IS DISTINCT FROM OLD.age_rating
       OR NEW.age_rating_source IS DISTINCT FROM OLD.age_rating_source
       OR NEW.age_rated_at IS DISTINCT FROM OLD.age_rated_at THEN
      RAISE EXCEPTION 'age_rating_read_only';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS posts_guard_age_rating ON public.posts;
CREATE TRIGGER posts_guard_age_rating
  BEFORE INSERT OR UPDATE ON public.posts
  FOR EACH ROW EXECUTE FUNCTION public.guard_post_age_rating();
REVOKE ALL ON FUNCTION public.guard_post_age_rating() FROM PUBLIC, anon, authenticated;

-- RLS-locked, RPC-only (profile_setup pattern): no policies, no client grants.
ALTER TABLE public.post_impressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_seen_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_hidden_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rec_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.post_impressions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_seen_posts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_hidden_posts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_config FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- record_impressions: validated, deduplicated, rate-limited.
-- A client can only write its own rows (auth.uid()), only for existing
-- published posts, in batches of <=50, <=600 events/hour. Meaningful
-- kinds (seen/opened/engaged) materialize user_seen_posts; seen_count
-- increments at most once per hour per post so fabricated repeats cannot
-- inflate ranking signals. Server timestamps only.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_impressions(p_events jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_accepted int := 0;
  v_recent int;
  v_event jsonb;
  v_post uuid;
  v_kind text;
  v_surface text;
  v_dwell int;
  v_position int;
  v_client_event uuid;
  v_inserted int;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'invalid_events';
  END IF;
  IF jsonb_array_length(p_events) > 50 THEN RAISE EXCEPTION 'batch_too_large'; END IF;

  SELECT count(*) INTO v_recent
  FROM public.post_impressions
  WHERE user_id = v_user AND created_at > now() - interval '1 hour';
  IF v_recent >= 600 THEN
    RETURN jsonb_build_object('accepted', 0, 'rate_limited', true);
  END IF;

  FOR v_event IN SELECT value FROM jsonb_array_elements(p_events) LOOP
    BEGIN
      v_post := (v_event->>'post_id')::uuid;
      v_client_event := (v_event->>'client_event_id')::uuid;
    EXCEPTION WHEN OTHERS THEN
      CONTINUE; -- malformed id: drop the event, never fail the batch
    END;
    v_kind := v_event->>'kind';
    v_surface := v_event->>'surface';
    IF v_kind NOT IN ('rendered','seen','opened','engaged') THEN CONTINUE; END IF;
    IF v_surface NOT IN ('home','explore','gallery','trending','search','market','profile','shared') THEN CONTINUE; END IF;
    v_dwell := CASE WHEN (v_event->>'dwell_ms') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'dwell_ms')::int, 3600000) ELSE NULL END;
    v_position := CASE WHEN (v_event->>'position') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'position')::int, 1000) ELSE NULL END;

    -- Only real, published, non-hidden posts can accrue impressions.
    IF NOT EXISTS (
      SELECT 1 FROM public.posts p
      WHERE p.id = v_post
        AND p.publishing_state = 'published'
        AND p.is_hidden IS FALSE
        AND p.is_deleted IS FALSE
    ) THEN CONTINUE; END IF;

    INSERT INTO public.post_impressions
      (user_id, post_id, surface, kind, dwell_ms, position, session_id, client_event_id)
    VALUES
      (v_user, v_post, v_surface, v_kind, v_dwell, v_position,
       LEFT(NULLIF(v_event->>'session_id', ''), 128), v_client_event)
    ON CONFLICT (user_id, client_event_id) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted = 0 THEN CONTINUE; END IF; -- duplicate retry: idempotent
    v_accepted := v_accepted + 1;

    IF v_kind IN ('seen','opened','engaged') THEN
      INSERT INTO public.user_seen_posts
        (user_id, post_id, first_seen_at, last_seen_at, seen_count, max_dwell_ms, engaged)
      VALUES
        (v_user, v_post, now(), now(), 1, COALESCE(v_dwell, 0), v_kind = 'engaged')
      ON CONFLICT (user_id, post_id) DO UPDATE SET
        last_seen_at = now(),
        seen_count = public.user_seen_posts.seen_count
          + CASE WHEN public.user_seen_posts.last_seen_at < now() - interval '1 hour' THEN 1 ELSE 0 END,
        max_dwell_ms = GREATEST(public.user_seen_posts.max_dwell_ms, COALESCE(EXCLUDED.max_dwell_ms, 0)),
        engaged = public.user_seen_posts.engaged OR EXCLUDED.engaged;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('accepted', v_accepted, 'rate_limited', false);
END $$;

CREATE OR REPLACE FUNCTION public.hide_post(p_post_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_post_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.posts WHERE id = p_post_id) THEN
    RAISE EXCEPTION 'post_not_found';
  END IF;
  INSERT INTO public.user_hidden_posts(user_id, post_id)
  VALUES (v_user, p_post_id)
  ON CONFLICT (user_id, post_id) DO NOTHING;
  RETURN jsonb_build_object('status', 'hidden');
END $$;

CREATE OR REPLACE FUNCTION public.unhide_post(p_post_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  DELETE FROM public.user_hidden_posts WHERE user_id = v_user AND post_id = p_post_id;
  RETURN jsonb_build_object('status', 'unhidden');
END $$;

-- ---------------------------------------------------------------------
-- get_home_candidates: server-side exclusion for recommendation feeds.
-- Returns post ids + tier only. Tier 0 = unseen, tier 1 = recycling
-- (seen >90 days ago, never engaged; D8). Engaged-seen, recently-seen,
-- hidden and blocked-author posts are excluded. Own posts are always
-- eligible. Age gate hook: when rec_config.age_gate_enforced is true,
-- teen band only receives general/teen-rated posts; unknown-age keeps
-- adult-equivalent content eligibility (D1) — contact privileges are
-- enforced separately, never by ranking.
-- Visibility gates are replicated in this RPC because SECURITY DEFINER
-- bypasses posts RLS; hydration through the RLS select is a second check.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_home_candidates(
  p_limit int DEFAULT 100,
  p_cursor text DEFAULT NULL,
  p_source text DEFAULT 'composer'
)
RETURNS TABLE(post_id uuid, tier int, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 150);
  v_offset int := 0;
  v_age_enforced boolean := false;
  v_band text := 'unknown';
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_cursor IS NOT NULL AND p_cursor ~ '^[0-9]+$' THEN
    v_offset := LEAST(p_cursor::int, 10000);
  END IF;
  SELECT COALESCE((value)::boolean, false) INTO v_age_enforced
  FROM public.rec_config WHERE key = 'age_gate_enforced';
  IF v_age_enforced THEN
    v_band := public.my_age_band();
  END IF;

  RETURN QUERY
  SELECT p.id,
         CASE WHEN s.post_id IS NULL THEN 0 ELSE 1 END,
         p.created_at
  FROM public.posts p
  JOIN public.profiles author ON author.id = p.user_id
  LEFT JOIN public.user_seen_posts s
    ON s.user_id = v_user AND s.post_id = p.id
  WHERE (p_source IS NULL OR p.source = p_source)
    -- SECURITY DEFINER bypasses posts RLS, so the restrictive SELECT
    -- policies are replicated explicitly here. Own posts keep the
    -- policy owner exception; everyone else must pass every gate.
    AND (
      p.user_id = v_user
      OR (
        p.publishing_state = 'published'
        AND p.is_deleted IS FALSE
        AND p.is_hidden IS FALSE
        AND author.suspended IS FALSE
        AND author.hide_all_posts IS FALSE
        AND public.permanent_post_readable(p.id, p.user_id)
        AND public.verification_post_readable(p.id, p.user_id)
        AND (
          (p.visibility = 'public'
            AND (author.is_private IS FALSE
                 OR public.privacy_v2_approved_edge(v_user, p.user_id)))
          OR (p.visibility = 'followers'
            AND public.privacy_v2_approved_edge(v_user, p.user_id))
          OR (p.visibility = 'friends'
            AND public.privacy_v2_approved_edge(v_user, p.user_id)
            AND public.privacy_v2_approved_edge(p.user_id, v_user))
        )
      )
    )
    -- Hidden by viewer: never recommended again.
    AND NOT EXISTS (
      SELECT 1 FROM public.user_hidden_posts h
      WHERE h.user_id = v_user AND h.post_id = p.id
    )
    -- Blocks in either direction (fixes client blockedSet no-op).
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
      WHERE (b.blocker_id = v_user AND b.blocked_id = p.user_id)
         OR (b.blocker_id = p.user_id AND b.blocked_id = v_user)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.user_blocks ub
      WHERE (ub.blocker_id = v_user AND ub.blocked_id = p.user_id)
         OR (ub.blocker_id = p.user_id AND ub.blocked_id = v_user)
    )
    -- Seen exclusion with own-post exception and 90-day recycling (D8).
    AND (
      p.user_id = v_user
      OR s.post_id IS NULL
      OR (s.engaged = false AND s.last_seen_at < now() - interval '90 days')
    )
    -- Age gate hook (D4): enforced only when the flag is on; teen band
    -- only. Unknown/adult keep full content eligibility (D1).
    AND (
      NOT v_age_enforced
      OR v_band <> 'teen'
      OR p.age_rating IN ('general', 'teen')
      OR p.user_id = v_user
    )
  ORDER BY
    CASE WHEN s.post_id IS NULL OR p.user_id = v_user THEN 0 ELSE 1 END,
    CASE WHEN s.post_id IS NOT NULL AND p.user_id <> v_user THEN s.last_seen_at END ASC NULLS FIRST,
    p.created_at DESC
  LIMIT v_limit OFFSET v_offset;
END $$;

-- Retention (service-role cron): raw impressions 180 days; seen rows
-- pruned after 365 days without a view. Account deletion cascades.
CREATE OR REPLACE FUNCTION public.prune_impressions()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_events int; v_seen int;
BEGIN
  DELETE FROM public.post_impressions WHERE created_at < now() - interval '180 days';
  GET DIAGNOSTICS v_events = ROW_COUNT;
  DELETE FROM public.user_seen_posts WHERE last_seen_at < now() - interval '365 days';
  GET DIAGNOSTICS v_seen = ROW_COUNT;
  RETURN jsonb_build_object('impressions_deleted', v_events, 'seen_deleted', v_seen);
END $$;

-- Backfill seed (runs once with this migration; idempotent):
-- distinct post_views pairs become weak seen state so day-one feeds do
-- not repeat already-opened posts. Client localStorage seen/hidden is
-- uploaded once by impression-reporter.js via the RPCs above.
INSERT INTO public.user_seen_posts (user_id, post_id, first_seen_at, last_seen_at, seen_count, engaged)
SELECT pv.user_id, pv.post_id, min(pv.viewed_at), max(pv.viewed_at), 1, false
FROM public.post_views pv
JOIN public.posts p ON p.id = pv.post_id
WHERE pv.user_id IS NOT NULL
GROUP BY pv.user_id, pv.post_id
ON CONFLICT (user_id, post_id) DO NOTHING;

REVOKE ALL ON FUNCTION public.record_impressions(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hide_post(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unhide_post(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_home_candidates(int, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prune_impressions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_impressions(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.hide_post(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.unhide_post(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates(int, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prune_impressions() TO service_role;

COMMIT;
