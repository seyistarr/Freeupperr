-- Phase 2b location backfills + live triggers (SEPARATELY approvable
-- from 20261228120000 schema/security). Applying this file MUTATES
-- production data; see docs/phase2b-shadow-migrations.md for every
-- mutation, rollback limitations and recovery. Requires 120000 first
-- (rec_country_codes + rec_country_code_for_name).
BEGIN;

UPDATE public.user_sessions s
SET country_code = public.rec_country_code_for_name(s.country)
WHERE s.country_code IS NULL AND s.country IS NOT NULL
  AND public.rec_country_code_for_name(s.country) IS NOT NULL;

CREATE OR REPLACE FUNCTION public.repair_session_country_code()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.country_code IS NULL AND NEW.country IS NOT NULL THEN
    NEW.country_code := public.rec_country_code_for_name(NEW.country);
  END IF;
  IF NEW.country_code IS NOT NULL THEN
    NEW.country_code := upper(NEW.country_code);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS user_sessions_repair_country_code ON public.user_sessions;
CREATE TRIGGER user_sessions_repair_country_code
  BEFORE INSERT OR UPDATE OF country, country_code ON public.user_sessions
  FOR EACH ROW EXECUTE FUNCTION public.repair_session_country_code();
REVOKE ALL ON FUNCTION public.repair_session_country_code()
  FROM PUBLIC, anon, authenticated;

-- =====================================================================
-- B2. Session-modal legacy post mapping (separately reviewable).
-- Snapshots with no location: author modal session country
-- (>=3 sessions, >=60%) becomes loc_country with source
-- 'session_modal' -- explicitly NOT home, never editable profile
-- country. Home/active/listing signals stay distinguishable.
-- =====================================================================
ALTER TABLE public.post_location_snapshots
  DROP CONSTRAINT IF EXISTS post_location_snapshots_loc_source_check;
ALTER TABLE public.post_location_snapshots
  ADD CONSTRAINT post_location_snapshots_loc_source_check
  CHECK (loc_source IS NULL OR loc_source IN
    ('home','active','display','none','session_modal'));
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
WHERE pls.post_id = p.id AND pls.loc_country IS NULL;

-- =====================================================================
-- B3. Active-country stamping at post creation (separately
-- reviewable). Home primary; active country secondary (D11);
-- editable profile country is NEVER used. Active = latest coded
-- session (30d) else author session-modal country.
-- =====================================================================
CREATE OR REPLACE FUNCTION public.stamp_post_location()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_home record; v_active text;
BEGIN
  SELECT home_country_code, home_region, home_city INTO v_home
  FROM public.profile_setup WHERE user_id = NEW.user_id;
  SELECT country_code INTO v_active FROM public.user_sessions
  WHERE user_id = NEW.user_id AND country_code IS NOT NULL
    AND last_seen_at > now() - interval '30 days'
  ORDER BY last_seen_at DESC NULLS LAST LIMIT 1;
  IF v_active IS NULL THEN
    SELECT country_code INTO v_active FROM (
      SELECT country_code, count(*) AS n,
             sum(count(*)) OVER () AS total
      FROM public.user_sessions
      WHERE user_id = NEW.user_id AND country_code IS NOT NULL
      GROUP BY country_code) m
    WHERE total >= 3 AND n::numeric / total >= 0.6
    ORDER BY n DESC LIMIT 1;
  END IF;
  INSERT INTO public.post_location_snapshots
    (post_id, loc_country, loc_region, loc_city, loc_active_country,
     loc_source, campus_id, distribution_level, breakout_score)
  VALUES (NEW.id,
    COALESCE(v_home.home_country_code, v_active),
    CASE WHEN v_home.home_country_code IS NOT NULL THEN v_home.home_region END,
    CASE WHEN v_home.home_country_code IS NOT NULL THEN v_home.home_city END, v_active,
    CASE WHEN v_home.home_country_code IS NOT NULL THEN 'home'
         WHEN v_active IS NOT NULL THEN 'active' ELSE 'none' END,
    (SELECT campus_id FROM public.campus_members
     WHERE user_id = NEW.user_id ORDER BY joined_at LIMIT 1),
    CASE WHEN COALESCE(v_home.home_country_code, v_active) IS NULL
         THEN 3 ELSE 2 END, 0)
  ON CONFLICT (post_id) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.stamp_post_location() FROM PUBLIC, anon, authenticated;


COMMIT;
