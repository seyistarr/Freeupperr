-- Recommendation Engine Phase 1: seen-post exclusion + impression logging.
-- Mia approved Phase 1 development as a PR only (2026-12-27). Applying this
-- migration to production requires her separate explicit approval.
-- Apply BEFORE deploying the matching frontend (record_impressions,
-- import_local_seen, hide_post/unhide_post, get_home_candidates).
-- Frontend falls back to the previous feed query if these RPCs are
-- absent, so order is safe either way.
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
-- Privacy: impression/seen/hidden/delivery rows are RPC-only (no client
-- grants, no policies), responses return post ids + tier only — never
-- DOB, home/active location, impression history, or private signals.
-- Seen exclusion applies to recommendation candidates only; own posts,
-- Following, direct profiles, search and shared links are unaffected
-- (those paths do not call get_home_candidates).
--
-- Canonical blocking rule (verified against production 2026-12-27):
-- production has THREE block tables, all (blocker_id, blocked_id):
--   * public.blocks        — canonical account block. Written only via
--     block_user()/unblock_user() RPCs (settings/profile surfaces),
--     read by profile + E2EE device checks. 2 rows at verification.
--   * public.user_blocks   — chat-surface block. chat.js inserts/deletes
--     and reads it directly. 0 rows at verification (RLS enabled with
--     no client policy, so direct client writes are currently denied;
--     the table is still part of the rule so any row that lands there
--     by another path is honoured).
--   * public.blocked_users — legacy orphan: no code reads or writes it,
--     no client grants, 0 rows at verification. Included defensively.
-- Rule: a block in ANY of the three tables, in EITHER direction,
-- excludes the author's posts from recommendation candidates and
-- rejects impression events for them. See rec_blocked_between().
--
-- Impression authenticity:
--   * get_home_candidates records every delivered (user, post) pair in
--     rec_candidate_deliveries (7-day expiry, refreshed on re-delivery).
--   * rendered/seen on recommendation surfaces (home/explore/gallery/
--     trending/market) are accepted ONLY for delivered posts.
--   * rendered/seen on non-feed surfaces (profile/search/shared) and
--     opened anywhere require the post to be readable by the viewer
--     under the production visibility gates (rec_post_readable) and
--     not blocked in either direction.
--   * engaged requires an action (like/comment/share/bookmark/repost)
--     corroborated by the viewer's own interaction row
--     (post_likes/comments/shares/bookmarks/reposts).
--   * seen requires dwell_ms >= 500 and a prior rendered event for the
--     same post+surface within 7 days (meaningful-view ordering);
--     dwell is clamped to what is plausible since first delivery/render.
--   * post_impressions.delivered flags delivery-backed events so
--     Phase 4 denominators can use only server-delivered impressions.
--   * Pre-Phase-1 local seen/hidden state enters through the one-time,
--     capped import_local_seen() RPC, never as fabricated impressions.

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
  action text CHECK (action IS NULL OR action IN ('like','comment','share','bookmark','repost')),
  delivered boolean NOT NULL DEFAULT false,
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

-- Server-side record of which candidate posts were delivered to which
-- user by get_home_candidates. The authenticity anchor for feed
-- rendered/seen events; expires 7 days after last delivery.
CREATE TABLE IF NOT EXISTS public.rec_candidate_deliveries (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  first_delivered_at timestamptz NOT NULL DEFAULT now(),
  last_delivered_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS rec_candidate_deliveries_expiry_idx
  ON public.rec_candidate_deliveries(expires_at);

-- One-time marker for the pre-Phase-1 local seen/hidden import.
CREATE TABLE IF NOT EXISTS public.rec_local_seen_imports (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  seen_imported int NOT NULL DEFAULT 0,
  hidden_imported int NOT NULL DEFAULT 0,
  imported_at timestamptz NOT NULL DEFAULT now()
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
ALTER TABLE public.rec_candidate_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rec_local_seen_imports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.post_impressions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_seen_posts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_hidden_posts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_config FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_candidate_deliveries FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_local_seen_imports FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- Internal helpers (not client-callable).
-- ---------------------------------------------------------------------

-- Canonical blocking rule: union of blocks + user_blocks +
-- blocked_users, either direction. See header for provenance.
CREATE OR REPLACE FUNCTION public.rec_blocked_between(p_a uuid, p_b uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_a IS NOT NULL AND p_b IS NOT NULL AND p_a <> p_b AND (
    EXISTS (SELECT 1 FROM public.blocks b
      WHERE (b.blocker_id = p_a AND b.blocked_id = p_b)
         OR (b.blocker_id = p_b AND b.blocked_id = p_a))
    OR EXISTS (SELECT 1 FROM public.user_blocks ub
      WHERE (ub.blocker_id = p_a AND ub.blocked_id = p_b)
         OR (ub.blocker_id = p_b AND ub.blocked_id = p_a))
    OR EXISTS (SELECT 1 FROM public.blocked_users bu
      WHERE (bu.blocker_id = p_a AND bu.blocked_id = p_b)
         OR (bu.blocker_id = p_b AND bu.blocked_id = p_a))
  )
$$;

-- Production post-readability for one viewer, mirroring the restrictive
-- SELECT policies (privacy_v2_restricted_post_read_boundary,
-- hide_all_posts_owner_visibility_gate, permanent/verification
-- boundaries) plus the canonical block rule. Hard conditions —
-- published, not deleted, not hidden, author not suspended, author not
-- hide-all, permanent/verification readable — apply to EVERYONE,
-- including the author. The own-post exception waives only the
-- visibility/approved-edge conditions.
-- get_home_candidates inlines the same gates for the candidate pool;
-- keep the two in sync.
CREATE OR REPLACE FUNCTION public.rec_post_readable(p_post_id uuid, p_viewer uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    WHERE p.id = p_post_id
      AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE
      AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.permanent_post_readable(p.id, p.user_id)
      AND public.verification_post_readable(p.id, p.user_id)
      AND NOT public.rec_blocked_between(p_viewer, p.user_id)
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
  )
$$;

REVOKE ALL ON FUNCTION public.rec_blocked_between(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rec_post_readable(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- record_impressions: validated, deduplicated, rate-limited.
-- A client can only write its own rows (auth.uid()), in batches of
-- <=50, <=600 accepted events/hour. The per-user advisory transaction
-- lock serializes concurrent batches so the hourly cap cannot be
-- raced; a batch that would cross the cap is truncated at the cap.
-- Authenticity rules are in the header. Meaningful kinds
-- (seen/opened/engaged) materialize user_seen_posts; seen_count
-- increments at most once per hour per post. Server timestamps only.
-- ---------------------------------------------------------------------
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
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'invalid_events';
  END IF;
  IF jsonb_array_length(p_events) > 50 THEN RAISE EXCEPTION 'batch_too_large'; END IF;

  -- Serialize this user's batches: count + insert below are atomic
  -- against concurrent calls, so the 600/hour cap cannot be bypassed
  -- by racing parallel requests.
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
    IF v_kind NOT IN ('rendered','seen','opened','engaged') THEN CONTINUE; END IF;
    IF v_surface NOT IN ('home','explore','gallery','trending','search','market','profile','shared') THEN CONTINUE; END IF;
    IF v_action IS NOT NULL AND v_action NOT IN ('like','comment','share','bookmark','repost') THEN CONTINUE; END IF;
    v_dwell := CASE WHEN (v_event->>'dwell_ms') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'dwell_ms')::int, 3600000) ELSE NULL END;
    v_position := CASE WHEN (v_event->>'position') ~ '^[0-9]+$'
      THEN LEAST((v_event->>'position')::int, 1000) ELSE NULL END;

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

    IF v_kind IN ('rendered','seen')
       AND v_surface IN ('home','explore','gallery','trending','market') THEN
      -- Recommendation surfaces: only server-delivered posts count.
      IF NOT v_delivered THEN CONTINUE; END IF;
    ELSIF v_kind <> 'engaged' THEN
      -- Non-feed rendered/seen and opened anywhere: the post must be
      -- readable by this viewer under production visibility gates.
      IF NOT public.rec_post_readable(v_post, v_user) THEN CONTINUE; END IF;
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
      (user_id, post_id, surface, kind, action, delivered, dwell_ms, position, session_id, client_event_id)
    VALUES
      (v_user, v_post, v_surface, v_kind, v_action, v_delivered, v_dwell, v_position,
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

  RETURN jsonb_build_object('accepted', v_accepted, 'rate_limited', v_rate_limited);
END $$;

-- One-time import of pre-Phase-1 browser-local seen/hidden ids. Bounded
-- (<=500 each), published posts only, never the viewer's own posts,
-- blocked authors skipped, and recorded so it can run only once per
-- account — it is a migration path, not an impression forgery path.
CREATE OR REPLACE FUNCTION public.import_local_seen(
  p_seen_ids uuid[] DEFAULT '{}',
  p_hidden_ids uuid[] DEFAULT '{}'
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_seen int := 0;
  v_hidden int := 0;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF EXISTS (SELECT 1 FROM public.rec_local_seen_imports WHERE user_id = v_user) THEN
    RETURN jsonb_build_object('status', 'already_imported', 'seen_imported', 0, 'hidden_imported', 0);
  END IF;

  INSERT INTO public.user_seen_posts (user_id, post_id)
  SELECT v_user, p.id
  FROM (SELECT DISTINCT unnest(COALESCE(p_seen_ids, '{}'::uuid[])) AS id LIMIT 500) ids
  JOIN public.posts p ON p.id = ids.id
  WHERE p.user_id <> v_user
    AND p.publishing_state = 'published'
    AND p.is_deleted IS FALSE
    AND p.is_hidden IS FALSE
    AND NOT public.rec_blocked_between(v_user, p.user_id)
  ON CONFLICT (user_id, post_id) DO NOTHING;
  GET DIAGNOSTICS v_seen = ROW_COUNT;

  INSERT INTO public.user_hidden_posts (user_id, post_id)
  SELECT v_user, p.id
  FROM (SELECT DISTINCT unnest(COALESCE(p_hidden_ids, '{}'::uuid[])) AS id LIMIT 500) ids
  JOIN public.posts p ON p.id = ids.id
  WHERE p.user_id <> v_user
    AND p.publishing_state = 'published'
    AND p.is_deleted IS FALSE
    AND p.is_hidden IS FALSE
  ON CONFLICT (user_id, post_id) DO NOTHING;
  GET DIAGNOSTICS v_hidden = ROW_COUNT;

  INSERT INTO public.rec_local_seen_imports (user_id, seen_imported, hidden_imported)
  VALUES (v_user, v_seen, v_hidden)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN jsonb_build_object('status', 'imported',
    'seen_imported', v_seen, 'hidden_imported', v_hidden);
END $$;

CREATE OR REPLACE FUNCTION public.hide_post(p_post_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  -- Published posts only: drafts/deleted/hidden ids get the same
  -- response as nonexistent ids (no existence oracle).
  IF p_post_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.posts
    WHERE id = p_post_id
      AND publishing_state = 'published'
      AND is_deleted IS FALSE
      AND is_hidden IS FALSE
  ) THEN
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
-- Returns post ids + tier only, and records the returned ids as
-- delivered to this user (authenticity anchor for record_impressions).
-- Tier 0 = unseen, tier 1 = recycling (seen >90 days ago, never
-- engaged; D8). Engaged-seen, recently-seen, hidden and
-- blocked-author posts are excluded.
-- Hard conditions apply to EVERYONE including the author: published,
-- not deleted, not hidden, author not suspended, author not hide-all,
-- permanent/verification readable, and the age gate when enforced —
-- drafts/unpublished/deleted/hidden own posts NEVER enter the pool.
-- The own-post exception waives only visibility/approved-edge and
-- seen-exclusion (an explicit user hide still wins).
-- Age gate hook: when rec_config.age_gate_enforced is true, teen band
-- only receives general/teen-rated posts; unknown-age keeps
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
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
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
  WITH cand AS (
    SELECT p.id AS cid,
           CASE WHEN s.post_id IS NULL OR p.user_id = v_user THEN 0 ELSE 1 END AS ctier,
           p.created_at AS ccreated,
           s.last_seen_at AS clast_seen,
           (p.user_id = v_user) AS cown
    FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    LEFT JOIN public.user_seen_posts s
      ON s.user_id = v_user AND s.post_id = p.id
    WHERE (p_source IS NULL OR p.source = p_source)
      -- Hard conditions: everyone, including the author.
      AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE
      AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.permanent_post_readable(p.id, p.user_id)
      AND public.verification_post_readable(p.id, p.user_id)
      -- Visibility: own-post exception waives only this block.
      AND (
        p.user_id = v_user
        OR (p.visibility = 'public'
              AND (author.is_private IS FALSE
                   OR public.privacy_v2_approved_edge(v_user, p.user_id)))
        OR (p.visibility = 'followers'
              AND public.privacy_v2_approved_edge(v_user, p.user_id))
        OR (p.visibility = 'friends'
              AND public.privacy_v2_approved_edge(v_user, p.user_id)
              AND public.privacy_v2_approved_edge(p.user_id, v_user))
      )
      -- Hidden by viewer: never recommended again (explicit hide wins,
      -- including over the own-post exception).
      AND NOT EXISTS (
        SELECT 1 FROM public.user_hidden_posts h
        WHERE h.user_id = v_user AND h.post_id = p.id
      )
      -- Canonical blocking rule: blocks + user_blocks + blocked_users,
      -- either direction (see header).
      AND NOT public.rec_blocked_between(v_user, p.user_id)
      -- Seen exclusion with own-post exception and 90-day recycling (D8).
      AND (
        p.user_id = v_user
        OR s.post_id IS NULL
        OR (s.engaged = false AND s.last_seen_at < now() - interval '90 days')
      )
      -- Age gate hook (D4): enforced only when the flag is on; teen
      -- band only, no own-post waiver. Unknown/adult keep full
      -- content eligibility (D1).
      AND (
        NOT v_age_enforced
        OR v_band <> 'teen'
        OR p.age_rating IN ('general', 'teen')
      )
    ORDER BY
      CASE WHEN s.post_id IS NULL OR p.user_id = v_user THEN 0 ELSE 1 END,
      CASE WHEN s.post_id IS NOT NULL AND p.user_id <> v_user THEN s.last_seen_at END ASC NULLS FIRST,
      p.created_at DESC
    LIMIT v_limit OFFSET v_offset
  ),
  delivered AS (
    INSERT INTO public.rec_candidate_deliveries (user_id, post_id)
    SELECT v_user, cid FROM cand
    ON CONFLICT (user_id, post_id) DO UPDATE SET
      last_delivered_at = now(),
      expires_at = now() + interval '7 days'
    RETURNING post_id
  )
  SELECT cand.cid, cand.ctier, cand.ccreated
  FROM cand
  ORDER BY
    cand.ctier,
    CASE WHEN cand.clast_seen IS NOT NULL AND NOT cand.cown THEN cand.clast_seen END ASC NULLS FIRST,
    cand.ccreated DESC;
END $$;

-- Retention (service-role cron): raw impressions 180 days; seen rows
-- pruned after 365 days without a view; expired deliveries deleted.
-- Account deletion cascades.
CREATE OR REPLACE FUNCTION public.prune_impressions()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_events int; v_seen int; v_deliveries int;
BEGIN
  DELETE FROM public.post_impressions WHERE created_at < now() - interval '180 days';
  GET DIAGNOSTICS v_events = ROW_COUNT;
  DELETE FROM public.user_seen_posts WHERE last_seen_at < now() - interval '365 days';
  GET DIAGNOSTICS v_seen = ROW_COUNT;
  DELETE FROM public.rec_candidate_deliveries WHERE expires_at <= now();
  GET DIAGNOSTICS v_deliveries = ROW_COUNT;
  RETURN jsonb_build_object('impressions_deleted', v_events,
    'seen_deleted', v_seen, 'deliveries_deleted', v_deliveries);
END $$;

-- Backfill seed (runs once with this migration; idempotent):
-- distinct post_views pairs become weak seen state so day-one feeds do
-- not repeat already-opened posts. Client localStorage seen/hidden is
-- uploaded once by impression-reporter.js via import_local_seen().
INSERT INTO public.user_seen_posts (user_id, post_id, first_seen_at, last_seen_at, seen_count, engaged)
SELECT pv.user_id, pv.post_id, min(pv.viewed_at), max(pv.viewed_at), 1, false
FROM public.post_views pv
JOIN public.posts p ON p.id = pv.post_id
WHERE pv.user_id IS NOT NULL
GROUP BY pv.user_id, pv.post_id
ON CONFLICT (user_id, post_id) DO NOTHING;

REVOKE ALL ON FUNCTION public.record_impressions(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_local_seen(uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hide_post(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unhide_post(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_home_candidates(int, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prune_impressions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_impressions(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.import_local_seen(uuid[], uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.hide_post(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.unhide_post(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates(int, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.prune_impressions() TO service_role;

COMMIT;
