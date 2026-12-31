-- Narrow probe-status writer for rec-home-mmr-shadow.
--
-- Production diagnosis (2026-12-31): service_role intentionally has
-- no SELECT/INSERT/UPDATE grant on public.rec_config, so the Edge
-- probe's direct upsert failed with permission denied. Do not widen
-- that table grant. This SECURITY DEFINER RPC is the only write path
-- and can touch exactly one fixed key with typed, whitelisted fields.
-- It accepts no key name, arbitrary JSON, secret, digest, or raw
-- error. Shadow/serving/cohort configuration remains untouched.

CREATE OR REPLACE FUNCTION public.rec_record_shadow_probe_status(
  p_status text,
  p_current_key_present boolean,
  p_current_key_format_ok boolean,
  p_previous_key_present boolean,
  p_previous_key_format_ok boolean,
  p_previous_hmac_agreement boolean,
  p_trigger_secret_present boolean,
  p_trigger_secret_distinct boolean,
  p_service_role_present boolean,
  p_rfc4231_ok boolean,
  p_hmac_agreement boolean,
  p_tamper_rejected boolean,
  p_checked_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('pass', 'fail')
     OR p_current_key_present IS NULL
     OR p_current_key_format_ok IS NULL
     OR p_previous_key_present IS NULL
     OR p_previous_key_format_ok IS NULL
     OR p_trigger_secret_present IS NULL
     OR p_trigger_secret_distinct IS NULL
     OR p_service_role_present IS NULL
     OR p_rfc4231_ok IS NULL
     OR p_hmac_agreement IS NULL
     OR p_tamper_rejected IS NULL
     OR p_checked_at IS NULL
     OR p_checked_at < pg_catalog.now() - interval '1 day'
     OR p_checked_at > pg_catalog.now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'invalid_probe_status'
      USING ERRCODE = '22023';
  END IF;

  -- Cross-field consistency: a pass cannot claim a required check
  -- failed, and previous-key agreement is null only when no previous
  -- key is present. This keeps a buggy caller from recording a
  -- misleading pass while still allowing every genuine fail state.
  IF (NOT p_previous_key_present
        AND p_previous_hmac_agreement IS NOT NULL)
     OR (p_status = 'pass' AND NOT (
        p_current_key_present AND p_current_key_format_ok
        AND p_previous_key_format_ok
        AND (NOT p_previous_key_present
             OR p_previous_hmac_agreement IS TRUE)
        AND p_trigger_secret_present AND p_trigger_secret_distinct
        AND p_service_role_present AND p_rfc4231_ok
        AND p_hmac_agreement AND p_tamper_rejected)) THEN
    RAISE EXCEPTION 'invalid_probe_status'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.rec_config (key, value, updated_at)
  VALUES (
    'home_mmr_shadow_probe_status',
    pg_catalog.jsonb_build_object(
      'status', p_status,
      'current_key_present', p_current_key_present,
      'current_key_format_ok', p_current_key_format_ok,
      'previous_key_present', p_previous_key_present,
      'previous_key_format_ok', p_previous_key_format_ok,
      'previous_hmac_agreement', p_previous_hmac_agreement,
      'trigger_secret_present', p_trigger_secret_present,
      'trigger_secret_distinct', p_trigger_secret_distinct,
      'service_role_present', p_service_role_present,
      'rfc4231_ok', p_rfc4231_ok,
      'hmac_agreement', p_hmac_agreement,
      'tamper_rejected', p_tamper_rejected,
      'checked_at', pg_catalog.to_char(
        p_checked_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ),
    p_checked_at
  )
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.rec_record_shadow_probe_status(
  text, boolean, boolean, boolean, boolean, boolean, boolean,
  boolean, boolean, boolean, boolean, boolean, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_record_shadow_probe_status(
  text, boolean, boolean, boolean, boolean, boolean, boolean,
  boolean, boolean, boolean, boolean, boolean, timestamptz
) TO service_role;

COMMENT ON FUNCTION public.rec_record_shadow_probe_status(
  text, boolean, boolean, boolean, boolean, boolean, boolean,
  boolean, boolean, boolean, boolean, boolean, timestamptz
) IS 'Service-role-only writer for the fixed home_mmr_shadow_probe_status record; typed whitelist fields only.';
