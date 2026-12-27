-- D3 data minimization: stop persisting raw IP + user_agent.
-- Verified live 2026-12-27: user_sessions.ip/user_agent populated on all
-- rows, no readers; location derived at the Cloudflare edge from
-- request.cf, never from stored IP; audit_logs empty with client-supplied
-- log_audit(p_ip, p_user_agent).
--
-- Strategy: null existing values now and add CHECK constraints proving
-- they can never be written again; columns are dropped in the next
-- release once the new gateway/Edge code is verified live (rollback
-- window). New register_trusted_session signature has no ip/user_agent
-- params; the old 12-arg overload remains as a compat wrapper that
-- ignores those params so the old Edge Function keeps working during
-- the deploy window without persisting identifiers.
BEGIN;

-- 1. Remove existing raw identifiers.
UPDATE public.user_sessions SET ip = NULL, user_agent = NULL
WHERE ip IS NOT NULL OR user_agent IS NOT NULL;

-- Coarsen any exact Android model labels retained from UA parsing.
UPDATE public.user_sessions
SET device_label = 'Android phone'
WHERE device_type = 'android'
  AND device_label IS NOT NULL
  AND device_label NOT IN ('Android phone', 'Android tablet');
UPDATE public.profile_setup
SET signup_device_label = 'Android phone'
WHERE signup_device_type = 'android'
  AND signup_device_label IS NOT NULL
  AND signup_device_label NOT IN ('Android phone', 'Android tablet');

-- 2. Prove new writes cannot persist them, even via service role.
ALTER TABLE public.user_sessions
  DROP CONSTRAINT IF EXISTS user_sessions_no_raw_ip,
  DROP CONSTRAINT IF EXISTS user_sessions_no_raw_user_agent;
ALTER TABLE public.user_sessions
  ADD CONSTRAINT user_sessions_no_raw_ip CHECK (ip IS NULL),
  ADD CONSTRAINT user_sessions_no_raw_user_agent CHECK (user_agent IS NULL);

-- 3. New registration RPC without identifier params.
CREATE OR REPLACE FUNCTION public.register_trusted_session(
  p_user_id uuid, p_session_id text, p_city text,
  p_country text, p_country_code text, p_region text, p_device_type text,
  p_device_label text, p_os_name text, p_browser_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_old public.user_sessions%ROWTYPE;
  v_changed boolean := false;
  v_code text := upper(trim(COALESCE(p_country_code, '')));
  v_device_type text := CASE WHEN p_device_type IN ('ios','android','desktop','other')
                             THEN p_device_type ELSE 'other' END;
  v_device_label text := NULLIF(trim(COALESCE(p_device_label, '')), '');
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_session_id), '') = '' THEN
    RAISE EXCEPTION 'missing_session';
  END IF;
  IF v_code <> '' AND v_code !~ '^[A-Z]{2}$' THEN v_code := ''; END IF;
  -- Coarse labels only: exact Android model strings are not retained.
  IF v_device_type = 'android'
     AND v_device_label IS NOT NULL
     AND v_device_label NOT IN ('Android phone', 'Android tablet') THEN
    v_device_label := 'Android phone';
  END IF;
  SELECT * INTO v_old FROM public.user_sessions
   WHERE user_id = p_user_id AND session_id = p_session_id FOR UPDATE;
  IF FOUND THEN
    v_changed := COALESCE(v_old.country_code, '') <> COALESCE(NULLIF(v_code, ''), v_old.country_code, '')
      OR COALESCE(v_old.region, '') <> COALESCE(NULLIF(trim(COALESCE(p_region, '')), ''), v_old.region, '');
  END IF;
  INSERT INTO public.user_sessions(user_id, session_id, city, country, country_code, region,
    device_type, device_label, os_name, browser_name, first_seen_at, last_seen_at, updated_at)
  VALUES(p_user_id, p_session_id, NULLIF(p_city, ''),
    NULLIF(p_country, ''), NULLIF(v_code, ''), NULLIF(trim(COALESCE(p_region, '')), ''),
    v_device_type, v_device_label, NULLIF(p_os_name, ''), NULLIF(p_browser_name, ''),
    now(), now(), now())
  ON CONFLICT(user_id, session_id) DO UPDATE SET
    city = EXCLUDED.city, country = EXCLUDED.country,
    country_code = EXCLUDED.country_code, region = EXCLUDED.region,
    device_type = EXCLUDED.device_type, device_label = EXCLUDED.device_label,
    os_name = EXCLUDED.os_name, browser_name = EXCLUDED.browser_name,
    ip = NULL, user_agent = NULL,
    last_seen_at = now(), updated_at = now();
  -- First detected signup location is captured once for pending setup.
  UPDATE public.profile_setup SET
    detected_country_code = COALESCE(detected_country_code, NULLIF(v_code, '')),
    detected_region = COALESCE(detected_region, NULLIF(trim(COALESCE(p_region, '')), '')),
    detected_city = COALESCE(detected_city, NULLIF(p_city, '')),
    detected_at = COALESCE(detected_at, now()), updated_at = now()
  WHERE user_id = p_user_id AND setup_required = true AND setup_status <> 'completed'
    AND detected_country_code IS NULL;
  RETURN jsonb_build_object('ok', true, 'location_changed', v_changed,
    'country_code', NULLIF(v_code, ''), 'region', NULLIF(trim(COALESCE(p_region, '')), ''),
    'city', NULLIF(p_city, ''), 'device_type', v_device_type,
    'device_label', v_device_label, 'browser_name', p_browser_name);
END $$;

-- 4. Compat wrapper: old Edge Function signature. Identifier params are
-- accepted for deploy-window compatibility and deliberately ignored.
CREATE OR REPLACE FUNCTION public.register_trusted_session(
  p_user_id uuid, p_session_id text, p_ip text, p_user_agent text, p_city text,
  p_country text, p_country_code text, p_region text, p_device_type text,
  p_device_label text, p_os_name text, p_browser_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  RETURN public.register_trusted_session(
    p_user_id, p_session_id, p_city, p_country, p_country_code, p_region,
    p_device_type, p_device_label, p_os_name, p_browser_name);
END $$;

REVOKE ALL ON FUNCTION
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text),
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text),
  public.register_trusted_session(uuid,text,text,text,text,text,text,text,text,text,text,text)
  TO service_role;

-- 5. audit_logs / log_audit: client-supplied identifiers are spoofable and
-- must not persist. Table verified live: 0 rows, ip + user_agent columns.
DO $$
BEGIN
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    UPDATE public.audit_logs SET ip = NULL, user_agent = NULL
    WHERE ip IS NOT NULL OR user_agent IS NOT NULL;
    ALTER TABLE public.audit_logs
      DROP CONSTRAINT IF EXISTS audit_logs_no_raw_ip,
      DROP CONSTRAINT IF EXISTS audit_logs_no_raw_user_agent;
    ALTER TABLE public.audit_logs
      ADD CONSTRAINT audit_logs_no_raw_ip CHECK (ip IS NULL),
      ADD CONSTRAINT audit_logs_no_raw_user_agent CHECK (user_agent IS NULL);
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.log_audit(text, text, uuid, text, text);
CREATE OR REPLACE FUNCTION public.log_audit(
  p_action text, p_target_type text DEFAULT NULL, p_target_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = 'public', 'pg_temp' AS $$
BEGIN
  INSERT INTO public.audit_logs (actor_id, action, target_type, target_id)
  VALUES (auth.uid(), p_action, p_target_type, p_target_id);
END $$;
REVOKE ALL ON FUNCTION public.log_audit(text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.log_audit(text, text, uuid) TO authenticated;

-- 6. Remove the unused service-role reader of Supabase-managed
-- auth.sessions ip/user_agent (no app/Edge caller in repo). Platform
-- auth records themselves are outside app control.
DROP FUNCTION IF EXISTS public.list_my_sessions_admin(uuid);

COMMIT;
