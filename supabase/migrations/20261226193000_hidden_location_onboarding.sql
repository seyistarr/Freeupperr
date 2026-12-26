-- Hidden-location onboarding (mock-up redo).
-- Detected country/state/IP are never shown to or supplied by the client:
-- DOB is saved alone, home location is set server-side from trusted
-- gateway detection at completion, and onboarding state no longer
-- returns detected/home location to the browser.
-- Apply BEFORE deploying the matching frontend (save_onboarding_dob(date)).

BEGIN;

-- DOB draft without any client-supplied location.
CREATE OR REPLACE FUNCTION public.save_onboarding_dob(p_dob date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  IF p_dob IS NULL OR p_dob < DATE '1900-01-01' THEN RAISE EXCEPTION 'invalid_dob'; END IF;
  IF p_dob > current_date - interval '13 years' THEN RAISE EXCEPTION 'under_13'; END IF;
  INSERT INTO public.profile_setup(user_id, setup_required, setup_status) VALUES (v_user,true,'pending')
  ON CONFLICT (user_id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.profile_setup WHERE user_id=v_user AND setup_status='completed') THEN
    RETURN jsonb_build_object('status','already_completed_conflict');
  END IF;
  -- Home location intentionally untouched: trusted completion sets it
  -- from detected signup location, locked from then on.
  UPDATE public.profile_setup SET date_of_birth=p_dob,
    setup_status='dob_done', updated_at=now() WHERE user_id=v_user;
  RETURN jsonb_build_object('status','dob_done','next_step','gender');
END $$;
REVOKE ALL ON FUNCTION public.save_onboarding_dob(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_onboarding_dob(date) TO authenticated;

-- Clients can no longer set home location through the old signature.
REVOKE EXECUTE ON FUNCTION public.save_onboarding_dob(date,text,text) FROM authenticated;

-- Onboarding state without detected/home location fields.
CREATE OR REPLACE FUNCTION public.get_onboarding_state()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_setup public.profile_setup%ROWTYPE; v_profile public.profiles%ROWTYPE; v_next text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'not_signed_in'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user;
  SELECT * INTO v_setup FROM public.profile_setup WHERE user_id = v_user;
  IF NOT FOUND THEN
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
    'profile', jsonb_build_object('display_name', v_profile.display_name, 'username', v_profile.username,
      'display_username', v_profile.display_username, 'avatar_url', v_profile.avatar_url,
      'onboarding_completed', COALESCE(v_profile.onboarding_completed,false),
      'profile_setup_completed_at', v_profile.profile_setup_completed_at));
END $$;

-- Trusted completion: home = first detected signup location (locked).
-- Region may be absent for some countries; country alone is enough.
-- Response no longer echoes home location to the client.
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
    IF v_setup.gender=v_gender THEN
      RETURN jsonb_build_object('status','already_completed_same','next_step','interests');
    END IF;
    RETURN jsonb_build_object('status','already_completed_conflict');
  END IF;
  IF v_setup.date_of_birth IS NULL OR v_setup.draft_username IS NULL THEN RAISE EXCEPTION 'setup_incomplete'; END IF;
  IF v_setup.date_of_birth > current_date - interval '13 years' THEN RAISE EXCEPTION 'under_13'; END IF;
  -- First detected signup location wins; never client/profile-settings input.
  v_home_country := COALESCE(v_setup.detected_country_code, NULLIF(v_country,''), v_setup.home_country_code);
  v_home_region := COALESCE(v_setup.detected_region, v_region, v_setup.home_region);
  IF v_home_country IS NULL THEN RAISE EXCEPTION 'invalid_home_location'; END IF;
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
  RETURN jsonb_build_object('status','completed','next_step','interests');
END $$;

COMMIT;
