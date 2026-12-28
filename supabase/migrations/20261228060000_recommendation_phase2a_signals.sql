-- Recommendation Phase 2a: signal foundation, SHADOW mode, no UX change.
-- Mia approved Phase 2a build as a PR only (2026-12-28). Production SQL,
-- merge and deploy each require her separate explicit approval.
-- Prerequisites live: D10 (profiles exposure) + D3 (IP/UA minimization).
--
-- What this does:
--   * Interest normalization: catalog + permanent aliases + per-row
--     user_interests (FK makes drift impossible). 52 live keys reconcile
--     losslessly to 36 active catalog keys + inactive 'trending' custom
--     (Mia-approved mapping; strength=max, sources=union, provenance
--     kept). Unknown keys quarantine, never silently discard. Signup
--     strength has a permanent 0.4 floor in effective strength.
--   * Location snapshots: home/active/IP-derived/listing stay distinct.
--     profile_setup gains home_city/home_source; posts gain a
--     server-stamped location snapshot in an RPC-only side table
--     (home primary, active-country secondary, never client-claimed;
--     posts has table-level client grants + select('*') clients, so
--     snapshot columns on posts would be PostgREST-readable).
--     Legacy home backfill only from modal session evidence (D16
--     default, flagged for Mia's review).
--   * post_topics from tags/hashtags (aliases, 0.9) + keyword taxonomy
--     ported from index-algorithm.js KEYWORD_MAP (0.5-0.8).
--   * rec_post_candidates core + rec_surface_profiles config, exercised
--     ONLY through get_home_candidates_shadow(), which logs divergence
--     vs the Phase 1 order and serves nothing to the client. v6/Phase 1
--     remain the live path. No client-visible ranking change.
--   * seen_strength tiers (D12 default), surface enum extension,
--     feed_snapshots (D17 default), campuses/campus_members (pool tag
--     only, D15 default; seed list is Mia's D6 decision, table ships
--     empty rather than inventing institutions).
-- Hard rules preserved: signup untouched; interests owner-only RPCs;
-- phone contact-RPC only; profiles realtime stays disabled; no raw
-- IP/UA persistence (D3 constraints untouched); no hard-coded countries
-- or visibility restrictions — location influences relevance, never
-- restricts who can see content. Marketplace recommendation + currency
-- engines are Phase 2c; Home/video wiring is Phase 2b.
-- Age gate hook carried into the core; enforcement flag stays OFF.

BEGIN;

-- ---------------------------------------------------------------------
-- Interest catalog / aliases / per-row interests
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.interest_catalog (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]+$'),
  label text NOT NULL,
  group_name text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','deprecated')),
  replaced_by text REFERENCES public.interest_catalog(key),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Seed from the live unmanaged catalog (verified 2026-12-28: 36 keys),
-- so the repo migration becomes the catalog source of truth.
INSERT INTO public.interest_catalog (key, label, group_name, status)
SELECT key, label, group_name, CASE WHEN active THEN 'active' ELSE 'inactive' END
FROM public.freeupper_interests
ON CONFLICT (key) DO NOTHING;
-- 'trending' is a distribution surface, not a topic: preserved exactly
-- as an inactive custom interest (Mia-approved), never dropped.
INSERT INTO public.interest_catalog (key, label, group_name, status)
VALUES ('trending', 'Trending', 'custom', 'inactive')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.interest_aliases (
  alias_key text PRIMARY KEY CHECK (alias_key ~ '^[a-z0-9_]+$'),
  canonical_key text NOT NULL REFERENCES public.interest_catalog(key),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Mia-approved lossless drift mapping (AUDIT-D10-D3 §4). Permanent:
-- server canonicalizes on every write, so drift cannot re-enter.
INSERT INTO public.interest_aliases (alias_key, canonical_key) VALUES
  ('art','art_creativity'),
  ('celebrities','celebrity_pop_culture'),
  ('entertainment','celebrity_pop_culture'),
  ('entertainment_culture','celebrity_pop_culture'),
  ('faith','religion_spirituality'),
  ('football','sports'),
  ('programming','science_technology'),
  ('ai','science_technology'),
  ('technology','science_technology'),
  ('african_culture','culture_language'),
  ('business','business_finance'),
  ('entrepreneurship','business_finance'),
  ('finance','business_finance'),
  ('career','careers_jobs'),
  ('personal_dev','self_improvement')
ON CONFLICT (alias_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.user_interests (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  interest_key text NOT NULL REFERENCES public.interest_catalog(key),
  signup_strength numeric NOT NULL DEFAULT 0 CHECK (signup_strength >= 0 AND signup_strength <= 1),
  behaviour_strength numeric NOT NULL DEFAULT 0 CHECK (behaviour_strength >= 0 AND behaviour_strength <= 1),
  sources text[] NOT NULL DEFAULT '{}',
  provenance text[] NOT NULL DEFAULT '{}',
  first_selected_at timestamptz NOT NULL DEFAULT now(),
  last_signal_at timestamptz NOT NULL DEFAULT now(),
  dismissed_at timestamptz,
  PRIMARY KEY (user_id, interest_key)
);
CREATE INDEX IF NOT EXISTS user_interests_key_idx
  ON public.user_interests(interest_key, user_id);

-- Unknown keys land here with the raw value, never silently discarded.
CREATE TABLE IF NOT EXISTS public.interest_quarantine (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  raw_key text NOT NULL,
  raw_value jsonb NOT NULL,
  quarantined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, raw_key)
);

-- Restricted pre-backfill snapshot of profiles.interests (rollback /
-- audit). RPC/service only, dropped in a later release once verified.
CREATE TABLE IF NOT EXISTS public.profiles_interests_backup_2a (
  user_id uuid PRIMARY KEY,
  interests jsonb NOT NULL,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.profiles_interests_backup_2a (user_id, interests)
SELECT id, interests FROM public.profiles
WHERE interests IS NOT NULL AND interests <> '{}'::jsonb
ON CONFLICT (user_id) DO NOTHING;

-- Canonicalize one raw key: catalog key as-is, alias -> canonical,
-- anything else -> NULL (quarantine path).
CREATE OR REPLACE FUNCTION public.rec_canonical_interest(p_key text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(
    (SELECT key FROM public.interest_catalog WHERE key = lower(trim(p_key))),
    (SELECT canonical_key FROM public.interest_aliases WHERE alias_key = lower(trim(p_key)))
  )
$$;
REVOKE ALL ON FUNCTION public.rec_canonical_interest(text) FROM PUBLIC, anon, authenticated;

-- Backfill: object values {sources,strength}; legacy bare numbers and
-- booleans normalized. onboarding source -> signup_strength, behaviour
-- source -> behaviour_strength, legacy/unknown source -> signup (the
-- selection was explicit). Merge rule strength=max, sources=union,
-- provenance records every legacy alias folded in. No canonical
-- strength decreases; behaviour entries are preserved untouched.
WITH raw AS (
  SELECT p.id AS user_id, e.key AS raw_key, e.value AS raw_value,
    public.rec_canonical_interest(e.key) AS canonical_key,
    CASE
      WHEN jsonb_typeof(e.value) = 'number' THEN LEAST(GREATEST((e.value)::numeric, 0), 1)
      WHEN jsonb_typeof(e.value) = 'boolean' THEN CASE WHEN (e.value)::boolean THEN 1 ELSE 0 END
      WHEN jsonb_typeof(e.value) = 'object' THEN
        LEAST(GREATEST(COALESCE((e.value->>'strength')::numeric,
                               (e.value->>'weight')::numeric,
                               (e.value->>'score')::numeric, 1), 0), 1)
      ELSE 1
    END AS strength,
    CASE WHEN jsonb_typeof(e.value) = 'object'
              AND jsonb_typeof(e.value->'sources') = 'array'
         THEN ARRAY(SELECT jsonb_array_elements_text(e.value->'sources'))
         ELSE ARRAY['legacy'] END AS sources
  FROM public.profiles p, jsonb_each(COALESCE(p.interests, '{}'::jsonb)) e
),
known AS (SELECT * FROM raw WHERE canonical_key IS NOT NULL),
unknown AS (SELECT * FROM raw WHERE canonical_key IS NULL)
INSERT INTO public.interest_quarantine (user_id, raw_key, raw_value)
SELECT user_id, raw_key, raw_value FROM unknown
ON CONFLICT (user_id, raw_key) DO NOTHING;

WITH raw AS (
  SELECT p.id AS user_id, e.key AS raw_key, e.value AS raw_value,
    public.rec_canonical_interest(e.key) AS canonical_key,
    CASE
      WHEN jsonb_typeof(e.value) = 'number' THEN LEAST(GREATEST((e.value)::numeric, 0), 1)
      WHEN jsonb_typeof(e.value) = 'boolean' THEN CASE WHEN (e.value)::boolean THEN 1 ELSE 0 END
      WHEN jsonb_typeof(e.value) = 'object' THEN
        LEAST(GREATEST(COALESCE((e.value->>'strength')::numeric,
                               (e.value->>'weight')::numeric,
                               (e.value->>'score')::numeric, 1), 0), 1)
      ELSE 1
    END AS strength,
    CASE WHEN jsonb_typeof(e.value) = 'object'
              AND jsonb_typeof(e.value->'sources') = 'array'
         THEN ARRAY(SELECT jsonb_array_elements_text(e.value->'sources'))
         ELSE ARRAY['legacy'] END AS sources
  FROM public.profiles p, jsonb_each(COALESCE(p.interests, '{}'::jsonb)) e
)
INSERT INTO public.user_interests
  (user_id, interest_key, signup_strength, behaviour_strength, sources, provenance)
SELECT user_id, canonical_key,
  COALESCE(max(strength) FILTER (WHERE sources && ARRAY['onboarding','legacy','signup']), 0),
  COALESCE(max(strength) FILTER (WHERE sources && ARRAY['behavior','behaviour']), 0),
  ARRAY(SELECT DISTINCT unnest(array_agg(sources))),
  ARRAY(SELECT DISTINCT 'legacy_alias:' || raw_key FROM raw r2
        WHERE r2.user_id = raw.user_id AND r2.canonical_key = raw.canonical_key
          AND r2.raw_key <> r2.canonical_key)
FROM raw
WHERE canonical_key IS NOT NULL
GROUP BY user_id, canonical_key
ON CONFLICT (user_id, interest_key) DO NOTHING;

-- In-transaction verification (strengthened after review): EVERY raw
-- entry must reconcile — canonical row exists with signup/behaviour
-- strength at least the raw expected max and alias provenance kept,
-- unknown keys quarantined. Any partial loss/mismatch aborts.
DO $$
DECLARE v_bad int;
BEGIN
  WITH raw AS (
    SELECT p.id AS user_id, e.key AS raw_key,
      public.rec_canonical_interest(e.key) AS canonical_key,
      CASE
        WHEN jsonb_typeof(e.value) = 'number' THEN LEAST(GREATEST((e.value)::numeric, 0), 1)
        WHEN jsonb_typeof(e.value) = 'boolean' THEN CASE WHEN (e.value)::boolean THEN 1 ELSE 0 END
        WHEN jsonb_typeof(e.value) = 'object' THEN
          LEAST(GREATEST(COALESCE((e.value->>'strength')::numeric,
                                 (e.value->>'weight')::numeric,
                                 (e.value->>'score')::numeric, 1), 0), 1)
        ELSE 1 END AS strength,
      CASE WHEN jsonb_typeof(e.value) = 'object'
                AND jsonb_typeof(e.value->'sources') = 'array'
           THEN ARRAY(SELECT jsonb_array_elements_text(e.value->'sources'))
           ELSE ARRAY['legacy'] END AS sources
    FROM public.profiles p, jsonb_each(COALESCE(p.interests, '{}'::jsonb)) e
  ),
  expected AS (
    SELECT user_id, canonical_key,
      COALESCE(max(strength) FILTER (WHERE sources && ARRAY['onboarding','legacy','signup']),0) AS exp_signup,
      COALESCE(max(strength) FILTER (WHERE sources && ARRAY['behavior','behaviour']),0) AS exp_behaviour,
      ARRAY(SELECT DISTINCT 'legacy_alias:' || raw_key FROM raw r2
            WHERE r2.user_id=raw.user_id AND r2.canonical_key=raw.canonical_key
              AND r2.raw_key <> r2.canonical_key) AS exp_provenance
    FROM raw WHERE canonical_key IS NOT NULL
    GROUP BY user_id, canonical_key
  )
  SELECT
    (SELECT count(*) FROM expected e
     LEFT JOIN public.user_interests ui
       ON ui.user_id=e.user_id AND ui.interest_key=e.canonical_key
     WHERE ui.user_id IS NULL
        OR ui.signup_strength < e.exp_signup
        OR ui.behaviour_strength < e.exp_behaviour
        OR NOT (ui.provenance @> e.exp_provenance))
    + (SELECT count(*) FROM raw r WHERE r.canonical_key IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.interest_quarantine q
                       WHERE q.user_id=r.user_id AND q.raw_key=r.raw_key))
  INTO v_bad;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'interest backfill verification failed: % mismatches', v_bad;
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Location snapshots. Home (signup anchor) / active (current) /
-- IP-derived (fallback only) / listing stay distinct; nothing here
-- merges them. Selected location always beats IP inference (2b/2c
-- resolution); 2a only stores the signals.
-- ---------------------------------------------------------------------
ALTER TABLE public.profile_setup
  ADD COLUMN IF NOT EXISTS home_city text,
  ADD COLUMN IF NOT EXISTS home_source text
    CHECK (home_source IS NULL OR home_source IN ('signup_detected','backfill_modal','support_correction'));
UPDATE public.profile_setup
SET home_source = 'signup_detected'
WHERE home_country_code IS NOT NULL AND home_source IS NULL;

-- Legacy home backfill from modal session evidence only (D16 default):
-- >=3 coded sessions, >=60% one country, home currently unknown.
-- Flagged backfill_modal; D2 support correction covers mistakes.
-- Country codes only — session city/region text is never promoted to
-- home region/city (too noisy to lock as an anchor).
WITH modal AS (
  SELECT user_id, country_code,
         count(*) AS n,
         sum(count(*)) OVER (PARTITION BY user_id) AS total
  FROM public.user_sessions
  WHERE country_code IS NOT NULL
  GROUP BY user_id, country_code
),
winners AS (
  SELECT DISTINCT ON (user_id) user_id, country_code
  FROM modal WHERE total >= 3 AND n::numeric / total >= 0.6
  ORDER BY user_id, n DESC
)
UPDATE public.profile_setup ps
SET home_country_code = w.country_code, home_source = 'backfill_modal'
FROM winners w
WHERE ps.user_id = w.user_id AND ps.home_country_code IS NULL;

-- Campuses: pool tag only (D15 default), membership user-declared,
-- never IP-inferred. Seed list is Mia's D6 curated decision — the
-- table ships empty rather than inventing institutions.
CREATE TABLE IF NOT EXISTS public.campuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  country_code text,
  region text,
  city text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.campus_members (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  campus_id uuid NOT NULL REFERENCES public.campuses(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, campus_id)
);

-- Post location snapshot: RPC-only side table, NEVER columns on
-- posts. Production posts carries table-level SELECT/INSERT/UPDATE/
-- DELETE for anon+authenticated and shipped clients select('*'), so
-- snapshot columns there would be readable via PostgREST
-- (?select=loc_city) regardless of frontend. Side table has RLS on,
-- zero client grants; only SECURITY DEFINER core/stamp touch it.
CREATE TABLE IF NOT EXISTS public.post_location_snapshots (
  post_id uuid PRIMARY KEY REFERENCES public.posts(id) ON DELETE CASCADE,
  loc_country text,
  loc_region text,
  loc_city text,
  loc_active_country text,
  loc_source text CHECK (loc_source IS NULL OR loc_source IN ('home','active','display','none')),
  campus_id uuid REFERENCES public.campuses(id),
  distribution_level int NOT NULL DEFAULT 2 CHECK (distribution_level BETWEEN 0 AND 3),
  breakout_score numeric NOT NULL DEFAULT 0,
  stamped_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS post_loc_snap_country_idx
  ON public.post_location_snapshots(loc_country, post_id) WHERE loc_country IS NOT NULL;
CREATE INDEX IF NOT EXISTS posts_source_state_created_idx
  ON public.posts(source, publishing_state, created_at DESC);

-- Legacy snapshot backfill: author home, else display country, else
-- 'none'. Unlocated distribution 3 (global); located 2 (country).
INSERT INTO public.post_location_snapshots
  (post_id, loc_country, loc_region, loc_city, loc_source, distribution_level)
SELECT p.id,
  COALESCE(ps.home_country_code, pr.profile_country_code),
  CASE WHEN ps.home_country_code IS NOT NULL THEN ps.home_region ELSE pr.profile_region END,
  ps.home_city,
  CASE WHEN ps.home_country_code IS NOT NULL THEN 'home'
       WHEN pr.profile_country_code IS NOT NULL THEN 'display' ELSE 'none' END,
  CASE WHEN COALESCE(ps.home_country_code, pr.profile_country_code) IS NULL THEN 3 ELSE 2 END
FROM public.posts p
JOIN public.profiles pr ON pr.id = p.user_id
LEFT JOIN public.profile_setup ps ON ps.user_id = pr.id
ON CONFLICT (post_id) DO NOTHING;

-- Stamp on insert (AFTER, so FK target exists): server derives from
-- home/active/display; client values impossible (no columns/grants).
CREATE OR REPLACE FUNCTION public.stamp_post_location()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_home record; v_display record; v_active text;
BEGIN
  SELECT home_country_code, home_region, home_city INTO v_home
  FROM public.profile_setup WHERE user_id = NEW.user_id;
  SELECT profile_country_code, profile_region INTO v_display
  FROM public.profiles WHERE id = NEW.user_id;
  SELECT country_code INTO v_active FROM public.user_sessions
  WHERE user_id = NEW.user_id AND country_code IS NOT NULL
  ORDER BY last_seen_at DESC NULLS LAST LIMIT 1;
  INSERT INTO public.post_location_snapshots
    (post_id, loc_country, loc_region, loc_city, loc_active_country,
     loc_source, campus_id, distribution_level, breakout_score)
  VALUES (NEW.id,
    COALESCE(v_home.home_country_code, v_display.profile_country_code),
    CASE WHEN v_home.home_country_code IS NOT NULL THEN v_home.home_region
         ELSE v_display.profile_region END,
    v_home.home_city, v_active,
    CASE WHEN v_home.home_country_code IS NOT NULL THEN 'home'
         WHEN v_display.profile_country_code IS NOT NULL THEN 'display'
         ELSE 'none' END,
    (SELECT campus_id FROM public.campus_members
     WHERE user_id = NEW.user_id ORDER BY joined_at LIMIT 1),
    CASE WHEN COALESCE(v_home.home_country_code, v_display.profile_country_code) IS NULL
         THEN 3 ELSE 2 END, 0)
  ON CONFLICT (post_id) DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS posts_stamp_location ON public.posts;
CREATE TRIGGER posts_stamp_location
  AFTER INSERT ON public.posts
  FOR EACH ROW EXECUTE FUNCTION public.stamp_post_location();
REVOKE ALL ON FUNCTION public.stamp_post_location() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- post_topics: replaces dead posts.category ('General' everywhere).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.post_topics (
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  topic_key text NOT NULL REFERENCES public.interest_catalog(key),
  weight numeric NOT NULL CHECK (weight > 0 AND weight <= 1),
  source text NOT NULL CHECK (source IN ('author','hashtag','keyword','category')),
  PRIMARY KEY (post_id, topic_key)
);
CREATE INDEX IF NOT EXISTS post_topics_topic_idx
  ON public.post_topics(topic_key, post_id);

-- Keyword taxonomy ported from index-algorithm.js KEYWORD_MAP.
CREATE TABLE IF NOT EXISTS public.rec_topic_keywords (
  topic_key text NOT NULL REFERENCES public.interest_catalog(key),
  keyword text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('strong','phrase')),
  PRIMARY KEY (topic_key, keyword)
);
INSERT INTO public.rec_topic_keywords (topic_key, keyword, tier) VALUES
  ('comedy','comedy','strong'),
  ('comedy','skit','strong'),
  ('comedy','funny','strong'),
  ('comedy','lol','strong'),
  ('comedy','meme','strong'),
  ('comedy','joke','strong'),
  ('comedy','prank','strong'),
  ('comedy','hilarious','strong'),
  ('comedy','standup','strong'),
  ('comedy','satire','strong'),
  ('comedy','parody','strong'),
  ('comedy','roast','strong'),
  ('music','music','strong'),
  ('music','song','strong'),
  ('music','album','strong'),
  ('music','singer','strong'),
  ('music','rapper','strong'),
  ('music','producer','strong'),
  ('music','afrobeats','strong'),
  ('music','amapiano','strong'),
  ('music','hip hop','strong'),
  ('music','r&b','strong'),
  ('music','reggae','strong'),
  ('music','dancehall','strong'),
  ('music','gospel music','strong'),
  ('music','k pop','strong'),
  ('music','jazz','strong'),
  ('music','lyrics','strong'),
  ('music','remix','strong'),
  ('music','concert','strong'),
  ('music','dj','strong'),
  ('dance','dance','strong'),
  ('dance','dancing','strong'),
  ('dance','choreography','strong'),
  ('dance','dancer','strong'),
  ('dance','dance challenge','strong'),
  ('movies_tv','movie','strong'),
  ('movies_tv','film','strong'),
  ('movies_tv','cinema','strong'),
  ('movies_tv','netflix','strong'),
  ('movies_tv','trailer','strong'),
  ('movies_tv','actor','strong'),
  ('movies_tv','actress','strong'),
  ('movies_tv','nollywood','strong'),
  ('movies_tv','hollywood','strong'),
  ('movies_tv','bollywood','strong'),
  ('movies_tv','anime','strong'),
  ('movies_tv','manga','strong'),
  ('movies_tv','documentary','strong'),
  ('movies_tv','tv series','strong'),
  ('movies_tv','tv show','phrase'),
  ('gaming','gaming','strong'),
  ('gaming','gamer','strong'),
  ('gaming','ps5','strong'),
  ('gaming','ps4','strong'),
  ('gaming','xbox','strong'),
  ('gaming','playstation','strong'),
  ('gaming','nintendo','strong'),
  ('gaming','fortnite','strong'),
  ('gaming','valorant','strong'),
  ('gaming','minecraft','strong'),
  ('gaming','roblox','strong'),
  ('gaming','fifa','strong'),
  ('gaming','efootball','strong'),
  ('gaming','call of duty','phrase'),
  ('esports','esports','strong'),
  ('esports','esport','strong'),
  ('esports','pro gamer','strong'),
  ('esports','gaming tournament','phrase'),
  ('sports','football','strong'),
  ('sports','soccer','strong'),
  ('sports','messi','strong'),
  ('sports','ronaldo','strong'),
  ('sports','arsenal','strong'),
  ('sports','chelsea','strong'),
  ('sports','liverpool','strong'),
  ('sports','basketball','strong'),
  ('sports','nba','strong'),
  ('sports','wnba','strong'),
  ('sports','lebron','strong'),
  ('sports','tennis','strong'),
  ('sports','wimbledon','strong'),
  ('sports','boxing','strong'),
  ('sports','mma','strong'),
  ('sports','ufc','strong'),
  ('sports','athletics','strong'),
  ('sports','cricket','strong'),
  ('sports','rugby','strong'),
  ('sports','golf','strong'),
  ('sports','volleyball','strong'),
  ('sports','baseball','strong'),
  ('sports','premier league','phrase'),
  ('sports','la liga','phrase'),
  ('sports','champions league','phrase'),
  ('sports','formula 1','phrase'),
  ('politics','politics','strong'),
  ('politics','political','strong'),
  ('politics','election','strong'),
  ('politics','elections','strong'),
  ('politics','president','strong'),
  ('politics','presidential','strong'),
  ('politics','parliament','strong'),
  ('politics','senate','strong'),
  ('politics','senator','strong'),
  ('politics','congress','strong'),
  ('politics','government','strong'),
  ('politics','democracy','strong'),
  ('politics','politician','strong'),
  ('politics','campaign','strong'),
  ('politics','ballot','strong'),
  ('politics','voting','strong'),
  ('politics','legislation','strong'),
  ('politics','governor','strong'),
  ('politics','mayor','strong'),
  ('politics','minister','strong'),
  ('politics','prime minister','strong'),
  ('politics','candidate','strong'),
  ('politics','opposition','strong'),
  ('politics','general election','phrase'),
  ('politics','political debate','phrase'),
  ('politics','voter registration','phrase'),
  ('news_current_events','headline','strong'),
  ('news_current_events','headlines','strong'),
  ('news_current_events','breaking news','phrase'),
  ('news_current_events','current events','phrase'),
  ('news_current_events','news update','phrase'),
  ('fashion_beauty','fashion','strong'),
  ('fashion_beauty','outfit','strong'),
  ('fashion_beauty','style','strong'),
  ('fashion_beauty','makeup','strong'),
  ('fashion_beauty','skincare','strong'),
  ('fashion_beauty','beauty','strong'),
  ('fashion_beauty','ankara','strong'),
  ('fashion_beauty','hairstyle','strong'),
  ('fashion_beauty','nails','strong'),
  ('fashion_beauty','haircare','strong'),
  ('fashion_beauty','fit check','phrase'),
  ('food_drink','food','strong'),
  ('food_drink','recipe','strong'),
  ('food_drink','cooking','strong'),
  ('food_drink','chef','strong'),
  ('food_drink','jollof','strong'),
  ('food_drink','amala','strong'),
  ('food_drink','restaurant','strong'),
  ('food_drink','cocktail','strong'),
  ('food_drink','coffee','strong'),
  ('food_drink','wine','strong'),
  ('food_drink','baking','strong'),
  ('food_culture','street food','strong'),
  ('food_culture','food culture','phrase'),
  ('food_culture','traditional cuisine','phrase'),
  ('food_culture','food history','phrase'),
  ('food_culture','tea ceremony','phrase'),
  ('travel','travel','strong'),
  ('travel','trip','strong'),
  ('travel','vacation','strong'),
  ('travel','flight','strong'),
  ('travel','tourist','strong'),
  ('travel','destination','strong'),
  ('travel','backpacking','strong'),
  ('travel','places to visit','phrase'),
  ('lifestyle','lifestyle','strong'),
  ('lifestyle','vlog','strong'),
  ('lifestyle','routine','strong'),
  ('lifestyle','storytime','strong'),
  ('lifestyle','daily life','phrase'),
  ('lifestyle','my story','phrase'),
  ('lifestyle','get ready with me','phrase'),
  ('relationships','relationship','strong'),
  ('relationships','dating','strong'),
  ('relationships','boyfriend','strong'),
  ('relationships','girlfriend','strong'),
  ('relationships','breakup','strong'),
  ('relationships','situationship','strong'),
  ('relationships','my partner','phrase'),
  ('family_parenting','parenting','strong'),
  ('family_parenting','toddler','strong'),
  ('family_parenting','newborn','strong'),
  ('family_parenting','mom life','strong'),
  ('family_parenting','dad life','strong'),
  ('family_parenting','my kids','phrase'),
  ('family_parenting','my family','phrase'),
  ('health_fitness','gym','strong'),
  ('health_fitness','workout','strong'),
  ('health_fitness','fitness','strong'),
  ('health_fitness','training','strong'),
  ('health_fitness','cardio','strong'),
  ('health_fitness','wellness','strong'),
  ('health_fitness','nutrition','strong'),
  ('health_fitness','mental health','strong'),
  ('education','school','strong'),
  ('education','university','strong'),
  ('education','exam','strong'),
  ('education','lecture','strong'),
  ('education','jamb','strong'),
  ('education','waec','strong'),
  ('education','student','strong'),
  ('education','campus','strong'),
  ('education','scholarship','strong'),
  ('education','tutorial','strong'),
  ('science_technology','science','strong'),
  ('science_technology','technology','strong'),
  ('science_technology','gadget','strong'),
  ('science_technology','chatgpt','strong'),
  ('science_technology','programming','strong'),
  ('science_technology','coding','strong'),
  ('science_technology','developer','strong'),
  ('science_technology','software','strong'),
  ('science_technology','space','strong'),
  ('science_technology','physics','strong'),
  ('science_technology','artificial intelligence','phrase'),
  ('business_finance','business','strong'),
  ('business_finance','finance','strong'),
  ('business_finance','investing','strong'),
  ('business_finance','entrepreneur','strong'),
  ('business_finance','startup','strong'),
  ('business_finance','stocks','strong'),
  ('business_finance','crypto','strong'),
  ('business_finance','side hustle','strong'),
  ('business_finance','personal finance','phrase'),
  ('careers_jobs','job','strong'),
  ('careers_jobs','jobs','strong'),
  ('careers_jobs','resume','strong'),
  ('careers_jobs','hiring','strong'),
  ('careers_jobs','job search','phrase'),
  ('careers_jobs','interview tips','phrase'),
  ('art_creativity','art','strong'),
  ('art_creativity','painting','strong'),
  ('art_creativity','drawing','strong'),
  ('art_creativity','illustration','strong'),
  ('art_creativity','sketch','strong'),
  ('art_creativity','sculpture','strong'),
  ('art_creativity','design','strong'),
  ('diy_crafts','diy','strong'),
  ('diy_crafts','craft','strong'),
  ('diy_crafts','handmade','strong'),
  ('diy_crafts','woodworking','strong'),
  ('diy_crafts','how to make','phrase'),
  ('automotive','car','strong'),
  ('automotive','cars','strong'),
  ('automotive','engine','strong'),
  ('automotive','suv','strong'),
  ('automotive','motorbike','strong'),
  ('automotive','motorcycle','strong'),
  ('automotive','test drive','phrase'),
  ('pets_animals','dog','strong'),
  ('pets_animals','cat','strong'),
  ('pets_animals','puppy','strong'),
  ('pets_animals','kitten','strong'),
  ('pets_animals','pet','strong'),
  ('pets_animals','animal','strong'),
  ('pets_animals','wildlife','strong'),
  ('pets_animals','vet','strong'),
  ('religion_spirituality','church','strong'),
  ('religion_spirituality','sermon','strong'),
  ('religion_spirituality','prayer','strong'),
  ('religion_spirituality','faith','strong'),
  ('religion_spirituality','quran','strong'),
  ('religion_spirituality','bible','strong'),
  ('religion_spirituality','mosque','strong'),
  ('religion_spirituality','meditation','strong'),
  ('religion_spirituality','spirituality','strong'),
  ('religion_spirituality','diwali','strong'),
  ('religion_spirituality','eid','strong'),
  ('religion_spirituality','hanukkah','strong'),
  ('religion_spirituality','kwanzaa','strong'),
  ('self_improvement','motivation','strong'),
  ('self_improvement','discipline','strong'),
  ('self_improvement','mindset','strong'),
  ('self_improvement','productivity','strong'),
  ('self_improvement','habits','strong'),
  ('self_improvement','goals','strong'),
  ('self_improvement','self improvement','phrase'),
  ('self_improvement','success story','phrase'),
  ('culture_language','yoruba','strong'),
  ('culture_language','igbo','strong'),
  ('culture_language','hausa','strong'),
  ('culture_language','swahili','strong'),
  ('culture_language','mandarin','strong'),
  ('culture_language','owambe','strong'),
  ('culture_language','heritage','strong'),
  ('culture_language','folklore','strong'),
  ('culture_language','diaspora','strong'),
  ('culture_language','indigenous','strong'),
  ('culture_language','ancestral','strong'),
  ('culture_language','nigerian culture','phrase'),
  ('culture_language','african culture','phrase'),
  ('culture_language','american culture','phrase'),
  ('culture_language','european culture','phrase'),
  ('culture_language','asian culture','phrase'),
  ('culture_language','latin culture','phrase'),
  ('culture_language','indian culture','phrase'),
  ('culture_language','korean culture','phrase'),
  ('culture_language','japanese culture','phrase'),
  ('culture_language','chinese culture','phrase'),
  ('culture_language','arab culture','phrase'),
  ('culture_language','cultural heritage','phrase'),
  ('culture_language','traditional attire','phrase'),
  ('culture_language','cultural festival','phrase'),
  ('history','history','strong'),
  ('history','historical','strong'),
  ('history','archaeology','strong'),
  ('history','historic','strong'),
  ('history','world war','phrase'),
  ('books_writing','book','strong'),
  ('books_writing','books','strong'),
  ('books_writing','novel','strong'),
  ('books_writing','author','strong'),
  ('books_writing','writing','strong'),
  ('books_writing','poetry','strong'),
  ('books_writing','poem','strong'),
  ('books_writing','book review','phrase'),
  ('books_writing','book club','phrase'),
  ('photography','photography','strong'),
  ('photography','photographer','strong'),
  ('photography','photoshoot','strong'),
  ('photography','camera gear','phrase'),
  ('nature_outdoors','hiking','strong'),
  ('nature_outdoors','camping','strong'),
  ('nature_outdoors','nature','strong'),
  ('nature_outdoors','outdoors','strong'),
  ('nature_outdoors','forest','strong'),
  ('nature_outdoors','mountains','strong'),
  ('nature_outdoors','national park','phrase'),
  ('home_garden','gardening','strong'),
  ('home_garden','garden','strong'),
  ('home_garden','houseplants','strong'),
  ('home_garden','home decor','phrase'),
  ('home_garden','interior design','phrase'),
  ('shopping_products','unboxing','strong'),
  ('shopping_products','haul','strong'),
  ('shopping_products','shopping','strong'),
  ('shopping_products','product review','phrase'),
  ('celebrity_pop_culture','celebrity','strong'),
  ('celebrity_pop_culture','celeb','strong'),
  ('celebrity_pop_culture','influencer','strong'),
  ('celebrity_pop_culture','paparazzi','strong'),
  ('celebrity_pop_culture','pop culture','phrase'),
  ('celebrity_pop_culture','red carpet','phrase'),
  ('celebrity_pop_culture','award show','phrase'),
  ('celebrity_pop_culture','celebrity news','phrase'),
  ('celebrity_pop_culture','celebrity gossip','phrase'),
  ('podcasts','podcast','strong'),
  ('podcasts','podcaster','strong'),
  ('podcasts','podcast episode','phrase')
ON CONFLICT (topic_key, keyword) DO NOTHING;

-- Topic backfill: tags/hashtags via aliases (0.9), category if it is a
-- catalog key (1.0), keyword matches over title+content (strong 0.65,
-- phrase 0.8; top-5 per post, weight >= 0.35 floor by construction).
INSERT INTO public.post_topics (post_id, topic_key, weight, source)
SELECT p.id, public.rec_canonical_interest(lower(trim(tag))), 0.9, 'hashtag'
FROM public.posts p, unnest(COALESCE(p.tags, '{}'::text[])) AS tag
WHERE public.rec_canonical_interest(lower(trim(tag))) IS NOT NULL
ON CONFLICT (post_id, topic_key) DO UPDATE
  SET weight = GREATEST(public.post_topics.weight, EXCLUDED.weight);

INSERT INTO public.post_topics (post_id, topic_key, weight, source)
SELECT id, public.rec_canonical_interest(lower(trim(category))), 1.0, 'category'
FROM public.posts
WHERE public.rec_canonical_interest(lower(trim(category))) IS NOT NULL
ON CONFLICT (post_id, topic_key) DO UPDATE
  SET weight = GREATEST(public.post_topics.weight, EXCLUDED.weight);

WITH scored AS (
  SELECT p.id AS post_id, k.topic_key,
         LEAST(0.8, 0.5 + 0.15 * count(*) FILTER (WHERE k.tier = 'strong')
                         + 0.3 * count(*) FILTER (WHERE k.tier = 'phrase')) AS weight,
         row_number() OVER (PARTITION BY p.id
           ORDER BY LEAST(0.8, 0.5 + 0.15 * count(*) FILTER (WHERE k.tier = 'strong')
                              + 0.3 * count(*) FILTER (WHERE k.tier = 'phrase')) DESC) AS rn
  FROM public.posts p
  JOIN public.rec_topic_keywords k
    ON lower(COALESCE(p.title,'') || ' ' || COALESCE(p.content,''))
       ~ ('\m' || replace(k.keyword, ' ', '\s+') || '\M')
  GROUP BY p.id, k.topic_key
)
INSERT INTO public.post_topics (post_id, topic_key, weight, source)
SELECT post_id, topic_key, weight, 'keyword' FROM scored WHERE rn <= 5
ON CONFLICT (post_id, topic_key) DO UPDATE
  SET weight = GREATEST(public.post_topics.weight, EXCLUDED.weight);

-- ---------------------------------------------------------------------
-- Seen strength tiers (D12 default): preview deprioritizes in video,
-- watched/engaged exclude everywhere. Existing engaged rows upgrade;
-- the rest start as preview (Phase 1 seen was meaningful-view based).
-- ---------------------------------------------------------------------
ALTER TABLE public.user_seen_posts
  ADD COLUMN IF NOT EXISTS seen_strength text NOT NULL DEFAULT 'preview'
    CHECK (seen_strength IN ('preview','watched','engaged'));
UPDATE public.user_seen_posts SET seen_strength = 'engaged'
WHERE engaged = true AND seen_strength <> 'engaged';

-- Surface enum extension for 2b (record_impressions validation list is
-- extended in 2b when the reporter ships those surfaces).
DO $$
DECLARE v_name text;
BEGIN
  SELECT conname INTO v_name FROM pg_constraint
  WHERE conrelid = 'public.post_impressions'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%surface%';
  IF v_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.post_impressions DROP CONSTRAINT %I', v_name);
  END IF;
END $$;
ALTER TABLE public.post_impressions
  ADD CONSTRAINT post_impressions_surface_check
  CHECK (surface IN ('home','explore','gallery','trending','search','market',
                     'profile','shared','video_foryou','video_following','campus'));

CREATE INDEX IF NOT EXISTS user_sessions_user_seen_idx
  ON public.user_sessions(user_id, last_seen_at DESC);

-- ---------------------------------------------------------------------
-- Surface profiles: quotas/weights/seen policy are config, not code.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rec_surface_profiles (
  surface text NOT NULL,
  tab text NOT NULL DEFAULT '',
  quotas jsonb NOT NULL DEFAULT '{}'::jsonb,
  weights jsonb NOT NULL DEFAULT '{}'::jsonb,
  seen_policy text NOT NULL DEFAULT 'exclude'
    CHECK (seen_policy IN ('exclude','deprioritize_preview','demote')),
  age_policy text NOT NULL DEFAULT 'gate_hook',
  enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (surface, tab)
);
INSERT INTO public.rec_surface_profiles (surface, tab, quotas, weights, seen_policy, enabled) VALUES
  ('home','',
   '{"campus":10,"home":25,"active":15,"interest":20,"following":15,"exploration":10,"global":5}'::jsonb,
   '{"affinity":25,"satisfaction":25,"freshness":15,"location":15,"social":10,"quality":5,"exploration":5}'::jsonb,
   'exclude', false),
  ('video','foryou',
   '{"campus":5,"home":15,"active":10,"interest":35,"following":10,"exploration":15,"global":10}'::jsonb,
   '{"affinity":25,"satisfaction":35,"freshness":10,"location":8,"social":7,"quality":5,"exploration":10}'::jsonb,
   'deprioritize_preview', false),
  ('video','following','{}'::jsonb,'{}'::jsonb,'demote', false),
  ('market','',
   '{"active":50,"home":10,"interest":25,"fresh":15}'::jsonb,
   '{"location":40,"affinity":25,"freshness":15,"quality":20}'::jsonb,
   'deprioritize_preview', false),
  ('search','',
   '{}'::jsonb,
   '{"relevance":60,"location":15,"interest":15,"quality":10}'::jsonb,
   'deprioritize_preview', false),
  ('campus','',
   '{"campus":70,"active":15,"interest":15}'::jsonb,
   '{"affinity":25,"satisfaction":25,"freshness":15,"location":20,"social":10,"quality":5}'::jsonb,
   'exclude', false)
ON CONFLICT (surface, tab) DO NOTHING;

-- Materialized ranked snapshots (D17 default, 30-min TTL). 2a creates
-- the store; 2b wires client pagination + delivery validation to it.
CREATE TABLE IF NOT EXISTS public.feed_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  surface text NOT NULL,
  tab text NOT NULL DEFAULT '',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);
CREATE INDEX IF NOT EXISTS feed_snapshots_user_idx
  ON public.feed_snapshots(user_id, surface, created_at DESC);

-- Shadow divergence log: what the new core would have served vs the
-- Phase 1 order, for Mia's review before 2b. No client access.
CREATE TABLE IF NOT EXISTS public.rec_shadow_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  surface text NOT NULL DEFAULT 'home',
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Behaviour-delta daily ledger: server-enforced anti-inflation bound.
CREATE TABLE IF NOT EXISTS public.interest_delta_log (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  interest_key text NOT NULL REFERENCES public.interest_catalog(key),
  day date NOT NULL DEFAULT CURRENT_DATE,
  positive_total numeric NOT NULL DEFAULT 0,
  calls int NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, interest_key, day)
);

INSERT INTO public.rec_config(key, value) VALUES
  ('phase2a_shadow_enabled', 'true'::jsonb),
  ('phase2_ranking_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- RLS-locked, RPC-only (Phase 1 pattern). Catalog/aliases/keywords are
-- also locked: clients keep reading freeupper_interests until 2b.
ALTER TABLE public.interest_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.interest_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_interests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.interest_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles_interests_backup_2a ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campuses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campus_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.post_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rec_topic_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rec_surface_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feed_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rec_shadow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.post_location_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.interest_delta_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.interest_catalog FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.interest_aliases FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_interests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.interest_quarantine FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.profiles_interests_backup_2a FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.campuses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.campus_members FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.post_topics FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_topic_keywords FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_surface_profiles FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.feed_snapshots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rec_shadow_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.post_location_snapshots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.interest_delta_log FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- Interest writers: per-row merge, never wholesale replace. The JSONB
-- column becomes a read-cache synced from user_interests (canonical
-- keys only); dual-read transition ends in a later release.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rec_sync_interests_cache(p_user uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.profiles p
  SET interests = COALESCE((
    SELECT jsonb_object_agg(ui.interest_key, jsonb_build_object(
      'sources', to_jsonb(ui.sources),
      'strength', LEAST(1, GREATEST(CASE WHEN ui.signup_strength > 0 THEN 0.4 ELSE 0 END, ui.behaviour_strength))))
    FROM public.user_interests ui
    WHERE ui.user_id = p_user AND ui.dismissed_at IS NULL
  ), '{}'::jsonb)
  WHERE p.id = p_user
$$;
REVOKE ALL ON FUNCTION public.rec_sync_interests_cache(uuid) FROM PUBLIC, anon, authenticated;

-- Signup/settings selection: merge-never-replace. Selecting a key sets
-- signup_strength (genuine permanent 0.4 floor: effective =
-- max(0.4 if signup-selected, behaviour_strength)); keys not
-- mentioned are untouched, so skip/re-onboarding can never wipe
-- learned interests. Unknown keys quarantine.
CREATE OR REPLACE FUNCTION public.set_my_interests(p_keys text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_key text;
  v_canonical text;
  v_saved int := 0;
  v_quarantined int := 0;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_keys IS NULL OR cardinality(p_keys) > 64 THEN
    RAISE EXCEPTION 'invalid_keys';
  END IF;
  FOREACH v_key IN ARRAY p_keys LOOP
    v_canonical := public.rec_canonical_interest(v_key);
    IF v_canonical IS NULL THEN
      INSERT INTO public.interest_quarantine (user_id, raw_key, raw_value)
      VALUES (v_user, lower(trim(v_key)), to_jsonb(v_key))
      ON CONFLICT (user_id, raw_key) DO NOTHING;
      v_quarantined := v_quarantined + 1;
      CONTINUE;
    END IF;
    INSERT INTO public.user_interests
      (user_id, interest_key, signup_strength, sources)
    VALUES (v_user, v_canonical, 0.5, ARRAY['onboarding'])
    ON CONFLICT (user_id, interest_key) DO UPDATE SET
      signup_strength = GREATEST(public.user_interests.signup_strength, 0.5),
      sources = ARRAY(SELECT DISTINCT unnest(public.user_interests.sources || ARRAY['onboarding'])),
      dismissed_at = NULL,
      last_signal_at = now();
    v_saved := v_saved + 1;
  END LOOP;
  PERFORM public.rec_sync_interests_cache(v_user);
  RETURN jsonb_build_object('saved', v_saved, 'quarantined', v_quarantined);
END $$;

-- Behaviour learning delta: SERVER-CONTROLLED ONLY (service_role).
-- Authenticated clients cannot call this; behaviour_strength is never
-- client-settable. Per-call clamp +-0.25 AND server-enforced daily
-- positive bound 0.25 per (user, interest) via interest_delta_log.
CREATE OR REPLACE FUNCTION public.apply_interest_delta(
  p_user uuid, p_key text, p_delta numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_canonical text := public.rec_canonical_interest(p_key);
  v_want numeric := LEAST(0.25, GREATEST(-0.25, COALESCE(p_delta, 0)));
  v_used numeric := 0;
  v_apply numeric;
BEGIN
  IF p_user IS NULL THEN RAISE EXCEPTION 'user_required'; END IF;
  IF v_canonical IS NULL THEN
    INSERT INTO public.interest_quarantine (user_id, raw_key, raw_value)
    VALUES (p_user, lower(trim(p_key)), jsonb_build_object('delta', p_delta))
    ON CONFLICT (user_id, raw_key) DO NOTHING;
    RETURN jsonb_build_object('status', 'quarantined');
  END IF;
  INSERT INTO public.interest_delta_log (user_id, interest_key)
  VALUES (p_user, v_canonical)
  ON CONFLICT (user_id, interest_key, day) DO NOTHING;
  SELECT positive_total INTO v_used FROM public.interest_delta_log
  WHERE user_id = p_user AND interest_key = v_canonical AND day = CURRENT_DATE
  FOR UPDATE;
  v_apply := CASE WHEN v_want > 0
                  THEN LEAST(v_want, GREATEST(0, 0.25 - v_used))
                  ELSE v_want END;
  UPDATE public.interest_delta_log
  SET positive_total = positive_total + GREATEST(v_apply, 0), calls = calls + 1
  WHERE user_id = p_user AND interest_key = v_canonical AND day = CURRENT_DATE;
  INSERT INTO public.user_interests
    (user_id, interest_key, behaviour_strength, sources)
  VALUES (p_user, v_canonical, LEAST(1, GREATEST(0, v_apply)), ARRAY['behavior'])
  ON CONFLICT (user_id, interest_key) DO UPDATE SET
    behaviour_strength = LEAST(1, GREATEST(0,
      public.user_interests.behaviour_strength + v_apply)),
    sources = ARRAY(SELECT DISTINCT unnest(public.user_interests.sources || ARRAY['behavior'])),
    last_signal_at = now()
  WHERE public.user_interests.dismissed_at IS NULL;
  PERFORM public.rec_sync_interests_cache(p_user);
  RETURN jsonb_build_object('status', 'applied', 'interest_key', v_canonical,
                            'applied_delta', v_apply);
END $$;

-- D10 owner-only RPCs rewired onto normalized rows. Signatures and
-- response shapes unchanged, so shipped clients keep working.
-- get_my_interests reconstructs canonical JSONB from user_interests;
-- save_my_interests canonicalizes + merges per row (an empty object
-- no longer wipes learned interests) and syncs the cache.
CREATE OR REPLACE FUNCTION public.get_my_interests()
RETURNS TABLE (interests jsonb, onboarding_completed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((
           SELECT jsonb_object_agg(ui.interest_key, jsonb_build_object(
             'sources', to_jsonb(ui.sources),
             'strength', LEAST(1, GREATEST(CASE WHEN ui.signup_strength > 0 THEN 0.4 ELSE 0 END, ui.behaviour_strength))))
           FROM public.user_interests ui
           WHERE ui.user_id = auth.uid() AND ui.dismissed_at IS NULL
         ), '{}'::jsonb),
         COALESCE(p.onboarding_completed, false)
  FROM public.profiles p WHERE p.id = auth.uid()
$$;

CREATE OR REPLACE FUNCTION public.save_my_interests(
  p_interests jsonb, p_onboarding_completed boolean DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := auth.uid();
  v_entry record;
  v_canonical text;
  v_strength numeric;
  v_sources text[];
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'authentication required'; END IF;
  IF p_interests IS NULL OR jsonb_typeof(p_interests) <> 'object'
     OR pg_column_size(p_interests) > 32768 THEN
    RAISE EXCEPTION 'invalid interests';
  END IF;
  FOR v_entry IN SELECT key, value FROM jsonb_each(p_interests) LOOP
    v_canonical := public.rec_canonical_interest(v_entry.key);
    IF v_canonical IS NULL THEN
      INSERT INTO public.interest_quarantine (user_id, raw_key, raw_value)
      VALUES (v_user, lower(trim(v_entry.key)), v_entry.value)
      ON CONFLICT (user_id, raw_key) DO NOTHING;
      CONTINUE;
    END IF;
    v_strength := CASE
      WHEN jsonb_typeof(v_entry.value) = 'number'
        THEN LEAST(GREATEST((v_entry.value)::numeric, 0), 1)
      WHEN jsonb_typeof(v_entry.value) = 'object'
        THEN LEAST(GREATEST(COALESCE((v_entry.value->>'strength')::numeric, 0.5), 0), 1)
      ELSE 0.5 END;
    -- Behaviour server-controlled: strip client behavior sources.
    v_sources := CASE WHEN jsonb_typeof(v_entry.value) = 'object'
                           AND jsonb_typeof(v_entry.value->'sources') = 'array'
                      THEN ARRAY(SELECT x FROM jsonb_array_elements_text(v_entry.value->'sources') x
                                 WHERE x NOT IN ('behavior','behaviour'))
                      ELSE ARRAY['legacy'] END;
    IF cardinality(v_sources) = 0 THEN v_sources := ARRAY['legacy']; END IF;
    v_strength := LEAST(v_strength, 0.5); -- client signup cap
    INSERT INTO public.user_interests
      (user_id, interest_key, signup_strength, behaviour_strength, sources, provenance)
    VALUES (v_user, v_canonical,
      CASE WHEN v_sources && ARRAY['onboarding','legacy','signup'] THEN v_strength ELSE 0 END,
      0,
      v_sources,
      CASE WHEN v_entry.key <> v_canonical
           THEN ARRAY['legacy_alias:' || v_entry.key] ELSE '{}' END)
    ON CONFLICT (user_id, interest_key) DO UPDATE SET
      signup_strength = GREATEST(public.user_interests.signup_strength, EXCLUDED.signup_strength),
      dismissed_at = NULL,
      sources = ARRAY(SELECT DISTINCT unnest(public.user_interests.sources || EXCLUDED.sources)),
      provenance = ARRAY(SELECT DISTINCT unnest(public.user_interests.provenance || EXCLUDED.provenance)),
      last_signal_at = now();
  END LOOP;
  UPDATE public.profiles
  SET onboarding_completed = COALESCE(p_onboarding_completed, onboarding_completed)
  WHERE id = v_user;
  PERFORM public.rec_sync_interests_cache(v_user);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.set_my_interests(text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_interest_delta(uuid, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_my_interests(text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_interest_delta(uuid, text, numeric) TO service_role;
-- get/save_my_interests grants from D10 persist across CREATE OR REPLACE.

-- ---------------------------------------------------------------------
-- rec_post_candidates: internal core (not client-callable). Hard gates
-- identical to Phase 1 get_home_candidates (visibility, block union,
-- hidden, age hook, own-post exception scope) — keep in sync.
-- Scoring uses all match signals; pool attribution is mutually
-- exclusive for quota accounting (campus > following > home > active
-- > interest > exploration > global). Location sub-score by tier,
-- home/active combined by max, never sum. Quotas are targets with
-- waterfall fill; inventory is small, quotas never guarantee.
-- Output carries no private signal: ids, pool, score, created_at.
-- ---------------------------------------------------------------------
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
  IF v_age_enforced THEN v_band := public.my_age_band(); END IF;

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
      AND public.permanent_post_readable(p.id, p.user_id)
      AND public.verification_post_readable(p.id, p.user_id)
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

-- Shadow wrapper: SERVICE-ROLE ONLY (authenticated users must not
-- execute it, generate shadow logs, or infer signals). Logs
-- divergence vs Phase 1 order; v6/Phase 1 live until Mia approves 2b.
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
      AND public.permanent_post_readable(p.id, p.user_id)
      AND public.verification_post_readable(p.id, p.user_id)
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
REVOKE ALL ON FUNCTION public.get_home_candidates_shadow(uuid, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_home_candidates_shadow(uuid, int) TO service_role;

COMMIT;
