-- FreeUpper corrected three-step signup.
-- REVIEW / DEPLOY LATER: this migration was not applied by the PR that added it.
-- Rollout: set FREEUPPER_TRUSTED_GEO_SECRET in Cloudflare + Supabase Edge
-- Functions, apply this migration, deploy manage-sessions +
-- complete-profile-setup, deploy Workers, then frontend. Existing profiles are
-- grandfathered as legacy_exempt; only profiles inserted after this migration
-- get setup_required=true.
BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS profile_country_code text
    CHECK (profile_country_code IS NULL OR profile_country_code ~ '^[A-Z]{2}$'),
  ADD COLUMN IF NOT EXISTS profile_region text
    CHECK (profile_region IS NULL OR length(profile_region) <= 80);

CREATE TABLE IF NOT EXISTS public.profile_setup (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  setup_required boolean NOT NULL DEFAULT true,
  setup_status text NOT NULL DEFAULT 'pending'
    CHECK (setup_status IN ('pending','identity_done','dob_done','completed','legacy_exempt')),
  draft_display_name text CHECK (draft_display_name IS NULL OR length(trim(draft_display_name)) BETWEEN 2 AND 40),
  draft_username text CHECK (draft_username IS NULL OR draft_username ~ '^[a-z0-9_]{3,30}$'),
  date_of_birth date CHECK (date_of_birth IS NULL OR date_of_birth >= DATE '1900-01-01'),
  gender text CHECK (gender IS NULL OR gender IN ('female','male','other','prefer_not_to_say')),
  detected_country_code text CHECK (detected_country_code IS NULL OR detected_country_code ~ '^[A-Z]{2}$'),
  detected_region text CHECK (detected_region IS NULL OR length(detected_region) <= 80),
  detected_city text CHECK (detected_city IS NULL OR length(detected_city) <= 80),
  detected_at timestamptz,
  home_country_code text CHECK (home_country_code IS NULL OR home_country_code ~ '^[A-Z]{2}$'),
  home_region text CHECK (home_region IS NULL OR length(home_region) <= 80),
  signup_device_type text CHECK (signup_device_type IS NULL OR signup_device_type IN ('ios','android','desktop','other')),
  signup_device_label text CHECK (signup_device_label IS NULL OR length(signup_device_label) <= 80),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.profile_setup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.profile_setup FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  ip text,
  user_agent text,
  city text,
  country text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, session_id)
);
ALTER TABLE public.user_sessions
  ADD COLUMN IF NOT EXISTS country_code text CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
  ADD COLUMN IF NOT EXISTS region text CHECK (region IS NULL OR length(region) <= 80),
  ADD COLUMN IF NOT EXISTS device_type text CHECK (device_type IS NULL OR device_type IN ('ios','android','desktop','other')),
  ADD COLUMN IF NOT EXISTS device_label text,
  ADD COLUMN IF NOT EXISTS os_name text,
  ADD COLUMN IF NOT EXISTS browser_name text,
  ADD COLUMN IF NOT EXISTS first_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
UPDATE public.user_sessions
SET first_seen_at = COALESCE(first_seen_at, created_at),
    last_seen_at = COALESCE(last_seen_at, updated_at);
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_sessions FROM PUBLIC, anon, authenticated;
-- No direct client policies: manage-sessions uses service role and never
-- returns raw IP. This also closes any older permissive own-row read policy
-- that could expose ip/user_agent through PostgREST.
DROP POLICY IF EXISTS "users can read own sessions" ON public.user_sessions;
DROP POLICY IF EXISTS user_sessions_owner_select ON public.user_sessions;

-- Normalize/backfill existing users without inventing private data.
WITH normalized AS (
  SELECT p.*,
    CASE lower(trim(COALESCE(p.gender,'')))
      WHEN 'female' THEN 'female' WHEN 'male' THEN 'male'
      WHEN 'other' THEN 'other' WHEN 'non-binary' THEN 'other'
      WHEN 'non binary' THEN 'other' WHEN 'genderfluid' THEN 'other'
      WHEN 'prefer not to say' THEN 'prefer_not_to_say' ELSE NULL END AS canonical_gender,
    CASE trim(COALESCE(p.country,''))
      WHEN 'Nigeria' THEN 'NG' WHEN 'Ghana' THEN 'GH' WHEN 'Kenya' THEN 'KE'
      WHEN 'Tanzania' THEN 'TZ' WHEN 'Uganda' THEN 'UG' WHEN 'South Africa' THEN 'ZA'
      WHEN 'Zambia' THEN 'ZM' WHEN 'Zimbabwe' THEN 'ZW' WHEN 'Malawi' THEN 'MW'
      WHEN 'Mozambique' THEN 'MZ' WHEN 'Angola' THEN 'AO' WHEN 'Cameroon' THEN 'CM'
      WHEN 'Senegal' THEN 'SN' WHEN 'Ethiopia' THEN 'ET' WHEN 'Tunisia' THEN 'TN'
      WHEN 'Morocco' THEN 'MA' WHEN 'Egypt' THEN 'EG' WHEN 'United States' THEN 'US'
      WHEN 'Canada' THEN 'CA' WHEN 'Brazil' THEN 'BR' WHEN 'Mexico' THEN 'MX'
      WHEN 'China' THEN 'CN' WHEN 'Japan' THEN 'JP' WHEN 'India' THEN 'IN'
      WHEN 'South Korea' THEN 'KR' WHEN 'United Kingdom' THEN 'GB'
      WHEN 'Germany' THEN 'DE' WHEN 'France' THEN 'FR' WHEN 'Spain' THEN 'ES'
      WHEN 'Australia' THEN 'AU' WHEN 'New Zealand' THEN 'NZ'
      ELSE CASE WHEN trim(COALESCE(p.country,'')) ~ '^[A-Z]{2}$' THEN trim(p.country) ELSE NULL END
    END AS country_code
  FROM public.profiles p
)
INSERT INTO public.profile_setup (
  user_id, setup_required, setup_status, date_of_birth, gender,
  detected_country_code, home_country_code, completed_at
)
SELECT id, false, 'legacy_exempt',
  CASE WHEN dob IS NOT NULL AND dob::date >= DATE '1900-01-01' THEN dob::date ELSE NULL END,
  canonical_gender, country_code, country_code, profile_setup_completed_at
FROM normalized
ON CONFLICT (user_id) DO NOTHING;

UPDATE public.profiles p
SET profile_country_code = COALESCE(p.profile_country_code, s.home_country_code)
FROM public.profile_setup s
WHERE s.user_id = p.id AND s.home_country_code IS NOT NULL;

-- Only profiles inserted after this migration require the three steps.
CREATE OR REPLACE FUNCTION public.create_profile_setup_for_new_profile()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.profile_setup (user_id, setup_required, setup_status)
  VALUES (NEW.id, true, 'pending')
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.create_profile_setup_for_new_profile() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS create_profile_setup_for_new_profile ON public.profiles;
CREATE TRIGGER create_profile_setup_for_new_profile
AFTER INSERT ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.create_profile_setup_for_new_profile();

CREATE OR REPLACE FUNCTION public.country_display_name(p_code text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE upper(COALESCE(p_code,''))
    WHEN 'NG' THEN 'Nigeria' WHEN 'GH' THEN 'Ghana' WHEN 'KE' THEN 'Kenya'
    WHEN 'ZA' THEN 'South Africa' WHEN 'ZM' THEN 'Zambia' WHEN 'CM' THEN 'Cameroon'
    WHEN 'US' THEN 'United States' WHEN 'GB' THEN 'United Kingdom'
    WHEN 'CA' THEN 'Canada' WHEN 'MX' THEN 'Mexico' ELSE upper(COALESCE(p_code,'')) END
$$;
REVOKE ALL ON FUNCTION public.country_display_name(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_onboarding_state()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_setup public.profile_setup%ROWTYPE; v_profile public.profiles%ROWTYPE; v_next text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user;
  SELECT * INTO v_setup FROM public.profile_setup WHERE user_id = v_user;
  IF NOT FOUND THEN
    -- Pre-migration/race account: grandfather rather than block.
    RETURN jsonb_build_object('setup_required', false, 'setup_status', 'legacy_exempt',
      'next_step', CASE WHEN COALESCE(v_profile.onboarding_completed,false) THEN 'done' ELSE 'interests' END,
      'profile', jsonb_build_object('display_name', v_profile.display_name, 'username', v_profile.username,
        'display_username', v_profile.display_username, 'avatar_url', v_profile.avatar_url,
        'onboarding_completed', COALESCE(v_profile.onboarding_completed,false)));
  END IF;
  v_next := CASE
    WHEN NOT v_setup.setup_required OR v_setup.setup_status IN ('completed','legacy_exempt')
      THEN CASE WHEN COALESCE(v_profile.onboarding_completed,false) THEN 'done' ELSE 'interests' END
    WHEN v_setup.setup_status = 'pending' THEN 'identity'
    WHEN v_setup.setup_status = 'identity_done' THEN 'dob'
    WHEN v_setup.setup_status = 'dob_done' THEN 'gender'
    ELSE 'identity' END;
  RETURN jsonb_build_object(
    'setup_required', v_setup.setup_required, 'setup_status', v_setup.setup_status, 'next_step', v_next,
    'draft_display_name', v_setup.draft_display_name, 'draft_username', v_setup.draft_username,
    'date_of_birth', v_setup.date_of_birth, 'gender', v_setup.gender,
    'detected_country_code', v_setup.detected_country_code, 'detected_region', v_setup.detected_region,
    'detected_city', v_setup.detected_city, 'home_country_code', v_setup.home_country_code,
    'home_region', v_setup.home_region,
    'profile', jsonb_build_object('display_name', v_profile.display_name, 'username', v_profile.username,
      'display_username', v_profile.display_username, 'avatar_url', v_profile.avatar_url,
      'onboarding_completed', COALESCE(v_profile.onboarding_completed,false),
      'profile_setup_completed_at', v_profile.profile_setup_completed_at));
END $$;

CREATE OR REPLACE FUNCTION public.save_onboarding_identity(p_display_name text, p_username text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_name text := trim(COALESCE(p_display_name,'')); v_username text := lower(trim(COALESCE(p_username,'')));
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF length(v_name) NOT BETWEEN 2 AND 40 OR v_name ~* '[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}' THEN RAISE EXCEPTION 'invalid_display_name'; END IF;
  IF v_username !~ '^[a-z0-9_]{3,30}$' THEN RAISE EXCEPTION 'invalid_username'; END IF;
  INSERT INTO public.profile_setup(user_id, setup_required, setup_status) VALUES (v_user,true,'pending')
  ON CONFLICT (user_id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.profile_setup WHERE user_id=v_user AND setup_status='completed') THEN
    RETURN jsonb_build_object('status','already_completed');
  END IF;
  UPDATE public.profiles SET display_name=v_name, username=v_username, display_username=v_username WHERE id=v_user;
  UPDATE public.profile_setup SET draft_display_name=v_name, draft_username=v_username,
    setup_status=CASE WHEN setup_status='dob_done' THEN setup_status ELSE 'identity_done' END,
    updated_at=now() WHERE user_id=v_user;
  RETURN jsonb_build_object('status','identity_done','next_step','dob');
END $$;

CREATE OR REPLACE FUNCTION public.save_onboarding_dob(p_dob date, p_home_country_code text, p_home_region text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_country text := upper(trim(COALESCE(p_home_country_code,''))); v_region text := trim(COALESCE(p_home_region,''));
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_dob IS NULL OR p_dob < DATE '1900-01-01' THEN RAISE EXCEPTION 'invalid_dob'; END IF;
  IF p_dob > current_date - interval '13 years' THEN RAISE EXCEPTION 'under_13'; END IF;
  IF v_country !~ '^[A-Z]{2}$' OR length(v_region) NOT BETWEEN 1 AND 80 THEN RAISE EXCEPTION 'invalid_home_location'; END IF;
  INSERT INTO public.profile_setup(user_id, setup_required, setup_status) VALUES (v_user,true,'pending')
  ON CONFLICT (user_id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.profile_setup WHERE user_id=v_user AND setup_status='completed') THEN
    RETURN jsonb_build_object('status','already_completed_conflict');
  END IF;
  UPDATE public.profile_setup SET date_of_birth=p_dob, home_country_code=v_country, home_region=v_region,
    setup_status='dob_done', updated_at=now() WHERE user_id=v_user;
  RETURN jsonb_build_object('status','dob_done','next_step','gender');
END $$;

CREATE OR REPLACE FUNCTION public.update_my_gender(p_gender text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_gender text := lower(trim(COALESCE(p_gender,'')));
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF v_gender NOT IN ('female','male','other','prefer_not_to_say') THEN RAISE EXCEPTION 'invalid_gender'; END IF;
  INSERT INTO public.profile_setup(user_id, setup_required, setup_status, gender)
  VALUES (v_user,false,'legacy_exempt',v_gender)
  ON CONFLICT (user_id) DO UPDATE SET gender=EXCLUDED.gender, updated_at=now();
  -- Legacy mirror only inside this trusted RPC during transition.
  UPDATE public.profiles SET gender=v_gender WHERE id=v_user;
  RETURN jsonb_build_object('status','updated','gender',v_gender);
END $$;

DROP FUNCTION IF EXISTS public.get_my_private_profile();
CREATE FUNCTION public.get_my_private_profile()
RETURNS TABLE(phone text, dob date, gender text, home_country_code text, home_region text,
  detected_country_code text, detected_region text, profile_country_code text, profile_region text,
  setup_required boolean, setup_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.phone, COALESCE(s.date_of_birth, p.dob::date), COALESCE(s.gender, lower(p.gender)),
    s.home_country_code, s.home_region, s.detected_country_code, s.detected_region,
    p.profile_country_code, p.profile_region, COALESCE(s.setup_required,false),
    COALESCE(s.setup_status,'legacy_exempt')
  FROM public.profiles p LEFT JOIN public.profile_setup s ON s.user_id=p.id
  WHERE p.id = auth.uid() LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.my_age_band()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN dob IS NULL THEN 'unknown'
    WHEN dob > current_date - interval '13 years' THEN 'under_13'
    WHEN dob > current_date - interval '18 years' THEN 'teen'
    ELSE 'adult' END
  FROM (SELECT COALESCE(s.date_of_birth, p.dob::date) AS dob
        FROM public.profiles p LEFT JOIN public.profile_setup s ON s.user_id=p.id
        WHERE p.id=auth.uid()) x
$$;
CREATE OR REPLACE FUNCTION public.is_adult()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(public.my_age_band() = 'adult', false)
$$;

-- Trusted completion: Edge Function verifies JWT + Worker secret, then calls
-- this with service role. Browser clients cannot execute it or spoof geo/device.
CREATE OR REPLACE FUNCTION public.complete_profile_setup_trusted(
  p_user_id uuid, p_gender text, p_detected_country_code text, p_detected_region text,
  p_detected_city text, p_device_type text, p_device_label text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_setup public.profile_setup%ROWTYPE; v_gender text := lower(trim(COALESCE(p_gender,'')));
  v_country text := upper(trim(COALESCE(p_detected_country_code,'')));
  v_region text := NULLIF(trim(COALESCE(p_detected_region,'')),'');
  v_city text := NULLIF(trim(COALESCE(p_detected_city,'')),'');
  v_home_country text; v_home_region text;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'missing_user'; END IF;
  IF v_gender NOT IN ('female','male','other','prefer_not_to_say') THEN RAISE EXCEPTION 'invalid_gender'; END IF;
  IF v_country <> '' AND v_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'invalid_detected_country'; END IF;
  SELECT * INTO v_setup FROM public.profile_setup WHERE user_id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'setup_not_started'; END IF;
  IF v_setup.setup_status='completed' THEN
    IF v_setup.gender=v_gender AND COALESCE(v_setup.detected_country_code,'')=COALESCE(NULLIF(v_country,''),v_setup.detected_country_code,'') THEN
      RETURN jsonb_build_object('status','already_completed_same','next_step','interests');
    END IF;
    RETURN jsonb_build_object('status','already_completed_conflict');
  END IF;
  IF v_setup.date_of_birth IS NULL OR v_setup.draft_username IS NULL THEN RAISE EXCEPTION 'setup_incomplete'; END IF;
  IF v_setup.date_of_birth > current_date - interval '13 years' THEN RAISE EXCEPTION 'under_13'; END IF;
  v_home_country := COALESCE(v_setup.home_country_code, NULLIF(v_country,''));
  v_home_region := COALESCE(v_setup.home_region, v_region);
  IF v_home_country IS NULL OR v_home_region IS NULL THEN RAISE EXCEPTION 'invalid_home_location'; END IF;
  UPDATE public.profile_setup SET
    gender=v_gender, setup_status='completed', completed_at=now(), updated_at=now(),
    detected_country_code=COALESCE(detected_country_code,NULLIF(v_country,'')),
    detected_region=COALESCE(detected_region,v_region),
    detected_city=COALESCE(detected_city,v_city),
    detected_at=COALESCE(detected_at,now()),
    home_country_code=v_home_country, home_region=v_home_region,
    signup_device_type=CASE WHEN p_device_type IN ('ios','android','desktop','other') THEN p_device_type ELSE 'other' END,
    signup_device_label=NULLIF(left(trim(COALESCE(p_device_label,'')),80),'')
  WHERE user_id=p_user_id;
  UPDATE public.profiles SET
    profile_setup_completed_at=now(),
    profile_country_code=COALESCE(profile_country_code,v_home_country),
    profile_region=COALESCE(profile_region,v_home_region),
    country=COALESCE(NULLIF(country,''), public.country_display_name(v_home_country)),
    dob=v_setup.date_of_birth, gender=v_gender
  WHERE id=p_user_id;
  RETURN jsonb_build_object('status','completed','next_step','interests',
    'home_country_code',v_home_country,'home_region',v_home_region);
END $$;

-- Trusted session registration: service-role only, atomic compare + upsert.
CREATE OR REPLACE FUNCTION public.register_trusted_session(
  p_user_id uuid, p_session_id text, p_ip text, p_user_agent text, p_city text,
  p_country text, p_country_code text, p_region text, p_device_type text,
  p_device_label text, p_os_name text, p_browser_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_old public.user_sessions%ROWTYPE; v_changed boolean := false; v_code text := upper(trim(COALESCE(p_country_code,'')));
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_session_id),'')='' THEN RAISE EXCEPTION 'missing_session'; END IF;
  IF v_code <> '' AND v_code !~ '^[A-Z]{2}$' THEN v_code := ''; END IF;
  SELECT * INTO v_old FROM public.user_sessions WHERE user_id=p_user_id AND session_id=p_session_id FOR UPDATE;
  IF FOUND THEN
    v_changed := COALESCE(v_old.country_code,'') <> COALESCE(NULLIF(v_code,''),v_old.country_code,'')
      OR COALESCE(v_old.region,'') <> COALESCE(NULLIF(trim(COALESCE(p_region,'')),''),v_old.region,'');
  END IF;
  INSERT INTO public.user_sessions(user_id,session_id,ip,user_agent,city,country,country_code,region,
    device_type,device_label,os_name,browser_name,first_seen_at,last_seen_at,updated_at)
  VALUES(p_user_id,p_session_id,NULLIF(p_ip,''),NULLIF(p_user_agent,''),NULLIF(p_city,''),
    NULLIF(p_country,''),NULLIF(v_code,''),NULLIF(trim(COALESCE(p_region,'')),''),
    CASE WHEN p_device_type IN ('ios','android','desktop','other') THEN p_device_type ELSE 'other' END,
    NULLIF(p_device_label,''),NULLIF(p_os_name,''),NULLIF(p_browser_name,''),now(),now(),now())
  ON CONFLICT(user_id,session_id) DO UPDATE SET
    ip=EXCLUDED.ip,user_agent=EXCLUDED.user_agent,city=EXCLUDED.city,country=EXCLUDED.country,
    country_code=EXCLUDED.country_code,region=EXCLUDED.region,device_type=EXCLUDED.device_type,
    device_label=EXCLUDED.device_label,os_name=EXCLUDED.os_name,browser_name=EXCLUDED.browser_name,
    last_seen_at=now(),updated_at=now();
  -- First detected signup location is captured once for pending setup.
  UPDATE public.profile_setup SET
    detected_country_code=COALESCE(detected_country_code,NULLIF(v_code,'')),
    detected_region=COALESCE(detected_region,NULLIF(trim(COALESCE(p_region,'')),'')),
    detected_city=COALESCE(detected_city,NULLIF(p_city,'')),
    detected_at=COALESCE(detected_at,now()), updated_at=now()
  WHERE user_id=p_user_id AND setup_required=true AND setup_status<>'completed'
    AND detected_country_code IS NULL;
  RETURN jsonb_build_object('ok',true,'location_changed',v_changed,
    'country_code',NULLIF(v_code,''),'region',NULLIF(trim(COALESCE(p_region,'')),''),'city',NULLIF(p_city,''),
    'device_type',p_device_type,'device_label',p_device_label,'browser_name',p_browser_name);
END $$;

REVOKE ALL ON FUNCTION public.get_onboarding_state(), public.save_onboarding_identity(text,text),
  public.save_onboarding_dob(date,text,text), public.update_my_gender(text),
  public.get_my_private_profile(), public.my_age_band(), public.is_adult(),
  public.complete_profile_setup_trusted(uuid,text,text,text,text,text,text),
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_onboarding_state(), public.save_onboarding_identity(text,text),
  public.save_onboarding_dob(date,text,text), public.update_my_gender(text),
  public.get_my_private_profile(), public.my_age_band(), public.is_adult() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_adult(), public.my_age_band() TO anon;
GRANT EXECUTE ON FUNCTION public.complete_profile_setup_trusted(uuid,text,text,text,text,text,text),
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text,text,text) TO service_role;

-- Private legacy columns are no longer directly readable/writable by clients.
REVOKE SELECT (dob, gender, phone), UPDATE (dob, gender, phone), INSERT (dob, gender, phone)
  ON public.profiles FROM anon, authenticated;

COMMIT;
