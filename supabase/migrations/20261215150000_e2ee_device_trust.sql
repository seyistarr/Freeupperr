-- E2EE device trust directory. This migration is intentionally feature-branch only.
-- Device private keys never enter Postgres. Only public JWKs and short-lived server
-- challenge private keys (used solely to verify possession) are stored server-side.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.e2ee_devices (
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  public_key_jwk jsonb NOT NULL CHECK (
    jsonb_typeof(public_key_jwk) = 'object'
    AND public_key_jwk->>'kty' = 'EC'
    AND public_key_jwk->>'crv' = 'P-256'
    AND jsonb_typeof(public_key_jwk->'x') = 'string'
    AND jsonb_typeof(public_key_jwk->'y') = 'string'
    AND NOT (public_key_jwk ? 'd')
  ),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  label text NOT NULL DEFAULT 'This device' CHECK (char_length(label) BETWEEN 1 AND 80),
  status text NOT NULL CHECK (status IN ('pending','trusted','revoked')),
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_at timestamptz,
  approved_by_device_id text,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (account_id, device_id),
  CHECK ((status = 'trusted' AND approved_at IS NOT NULL AND revoked_at IS NULL)
      OR (status = 'pending' AND approved_at IS NULL AND revoked_at IS NULL)
      OR (status = 'revoked' AND revoked_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS e2ee_devices_account_status_idx
  ON public.e2ee_devices(account_id, status, created_at);

-- Preserve public-key history so old media envelopes remain associated with the
-- correct device-key version after rotation.
CREATE TABLE IF NOT EXISTS public.e2ee_device_key_history (
  account_id uuid NOT NULL,
  device_id text NOT NULL,
  key_version integer NOT NULL,
  public_key_jwk jsonb NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  rotated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(account_id, device_id, key_version),
  FOREIGN KEY(account_id, device_id) REFERENCES public.e2ee_devices(account_id, device_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.e2ee_device_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new')),
  device_id text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  target_device_id text CHECK (target_device_id IS NULL OR target_device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  nonce text NOT NULL CHECK (char_length(nonce) BETWEEN 32 AND 128),
  server_private_jwk jsonb NOT NULL,
  server_public_jwk jsonb NOT NULL,
  candidate_public_jwk jsonb NOT NULL,
  candidate_fingerprint text NOT NULL CHECK (candidate_fingerprint ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '3 minutes')
);
CREATE INDEX IF NOT EXISTS e2ee_device_challenges_expiry_idx
  ON public.e2ee_device_challenges(expires_at) WHERE consumed_at IS NULL;

-- Serialize challenge creation per account so concurrent requests cannot bypass
-- the outstanding-challenge limit.
CREATE OR REPLACE FUNCTION public.e2ee_create_device_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_jwk jsonb, p_candidate_fingerprint text, p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, nonce text,
  server_public_jwk jsonb, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_pending integer;
BEGIN
  IF p_account_id IS NULL
     OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp()
     OR p_expires_at > clock_timestamp() + interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk) <> 'object'
     OR jsonb_typeof(p_server_public_jwk) <> 'object'
     OR jsonb_typeof(p_candidate_public_jwk) <> 'object' THEN
    RAISE EXCEPTION 'Invalid device challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id = p_account_id
     AND c.expires_at <= clock_timestamp();

  SELECT count(*) INTO v_pending
    FROM public.e2ee_device_challenges c
   WHERE c.account_id = p_account_id
     AND c.consumed_at IS NULL;

  IF v_pending >= 10 THEN
    RAISE EXCEPTION 'Too many pending device challenges' USING ERRCODE='54000';
  END IF;

  RETURN QUERY
  INSERT INTO public.e2ee_device_challenges AS c(
    account_id, action, device_id, target_device_id, nonce,
    server_private_jwk, server_public_jwk, candidate_public_jwk,
    candidate_fingerprint, expires_at
  )
  VALUES (
    p_account_id, p_action, p_device_id, p_target_device_id, p_nonce,
    p_server_private_jwk, p_server_public_jwk, p_candidate_public_jwk,
    p_candidate_fingerprint, p_expires_at
  )
  RETURNING c.id, c.account_id, c.device_id, c.nonce, c.server_public_jwk, c.expires_at;
END;
$function$;

CREATE TABLE IF NOT EXISTS public.e2ee_device_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  actor_device_id text,
  target_device_id text NOT NULL,
  event text NOT NULL CHECK (event IN ('registered','approved','revoked','key_rotated')),
  key_fingerprint text NOT NULL CHECK (key_fingerprint ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS e2ee_device_audit_account_time_idx
  ON public.e2ee_device_audit(account_id, created_at DESC);

ALTER TABLE public.e2ee_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_device_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_device_key_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_device_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_devices, public.e2ee_device_challenges, public.e2ee_device_audit, public.e2ee_device_key_history
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.e2ee_devices,
  public.e2ee_device_challenges, public.e2ee_device_audit, public.e2ee_device_key_history TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.e2ee_device_audit_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_register_device(
  p_account_id uuid, p_device_id text, p_public_key_jwk jsonb,
  p_fingerprint text, p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_status text;
BEGIN
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk) <> 'object'
     OR p_public_key_jwk->>'kty' <> 'EC' OR p_public_key_jwk->>'crv' <> 'P-256'
     OR p_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid device registration' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73191));
  IF EXISTS (SELECT 1 FROM public.e2ee_devices d
             WHERE d.account_id=p_account_id AND d.device_id=p_device_id) THEN
    RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505';
  END IF;
  -- The first device is the account's trust anchor; the Edge Function additionally
  -- requires a recently authenticated session before allowing this bootstrap.
  v_status := CASE WHEN EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
  ) THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,label,
    status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
  VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device(
  p_account_id uuid, p_actor_device_id text, p_target_device_id text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_fp text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73191));
  PERFORM 1 FROM public.e2ee_devices d
   WHERE d.account_id=p_account_id AND d.device_id=p_actor_device_id AND d.status='trusted'
   FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Trusted approving device required' USING ERRCODE='42501';
  END IF;
  SELECT fingerprint INTO v_fp FROM public.e2ee_devices
   WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device unavailable' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
   WHERE account_id=p_account_id AND device_id=p_target_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
   VALUES(p_account_id,p_actor_device_id,p_target_device_id,'approved',v_fp);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device(
  p_account_id uuid, p_actor_device_id text, p_target_device_id text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_fp text; v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73191));
  PERFORM 1 FROM public.e2ee_devices d
   WHERE d.account_id=p_account_id AND d.device_id=p_actor_device_id AND d.status='trusted'
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Trusted revoking device required' USING ERRCODE='42501'; END IF;
  SELECT fingerprint INTO v_fp FROM public.e2ee_devices
   WHERE account_id=p_account_id AND device_id=p_target_device_id AND status IN ('trusted','pending')
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices
   WHERE account_id=p_account_id AND status='trusted';
  IF EXISTS (SELECT 1 FROM public.e2ee_devices
             WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='trusted')
     AND v_count <= 1 THEN
    RAISE EXCEPTION 'Cannot revoke the last trusted device' USING ERRCODE='42501';
  END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
   WHERE account_id=p_account_id AND device_id=p_target_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
   VALUES(p_account_id,p_actor_device_id,p_target_device_id,'revoked',v_fp);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_key(
  p_account_id uuid, p_device_id text, p_old_fingerprint text,
  p_new_public_key_jwk jsonb, p_new_fingerprint text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices
   WHERE account_id=p_account_id AND device_id=p_device_id
     AND status='trusted' AND fingerprint=p_old_fingerprint
   FOR UPDATE;
  IF NOT FOUND OR p_new_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_new_public_key_jwk) <> 'object'
     OR p_new_public_key_jwk->>'kty' <> 'EC' OR p_new_public_key_jwk->>'crv' <> 'P-256'
     OR p_new_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Trusted device key rotation rejected' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,public_key_jwk,fingerprint)
    SELECT account_id,device_id,key_version,public_key_jwk,fingerprint
    FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_public_key_jwk,
    fingerprint=p_new_fingerprint,key_version=v_version+1,last_seen_at=clock_timestamp()
   WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
   VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_device(uuid,text,jsonb,text,text),
 public.e2ee_approve_device(uuid,text,text), public.e2ee_revoke_device(uuid,text,text),
 public.e2ee_rotate_device_key(uuid,text,text,jsonb,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_device_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device(uuid,text,jsonb,text,text),
 public.e2ee_approve_device(uuid,text,text), public.e2ee_revoke_device(uuid,text,text),
 public.e2ee_rotate_device_key(uuid,text,text,jsonb,text) TO service_role;


-- Consume a complete proof set atomically. Rotation has two challenges; neither
-- may be consumed unless every requested challenge is present, unexpired and
-- still unused. An exception rolls back every deletion in this function.
CREATE OR REPLACE FUNCTION public.e2ee_consume_device_challenges(
  p_account_id uuid, p_challenge_ids uuid[]
) RETURNS SETOF public.e2ee_device_challenges
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_row public.e2ee_device_challenges%ROWTYPE;
  v_count integer := 0;
  v_distinct integer;
BEGIN
  IF p_account_id IS NULL OR p_challenge_ids IS NULL
     OR cardinality(p_challenge_ids) NOT BETWEEN 1 AND 2 THEN
    RAISE EXCEPTION 'Invalid device challenge set' USING ERRCODE='22023';
  END IF;

  SELECT count(DISTINCT requested.challenge_id) INTO v_distinct
    FROM unnest(p_challenge_ids) AS requested(challenge_id);
  IF v_distinct <> cardinality(p_challenge_ids) THEN
    RAISE EXCEPTION 'Invalid device challenge set' USING ERRCODE='22023';
  END IF;

  FOR v_row IN
    SELECT c.*
      FROM public.e2ee_device_challenges c
     WHERE c.account_id = p_account_id
       AND c.id = ANY(p_challenge_ids)
     ORDER BY array_position(p_challenge_ids, c.id)
     FOR UPDATE
  LOOP
    IF v_row.consumed_at IS NOT NULL OR v_row.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'Device challenge unavailable' USING ERRCODE='42501';
    END IF;
    DELETE FROM public.e2ee_device_challenges c
     WHERE c.id = v_row.id AND c.account_id = p_account_id
     RETURNING c.* INTO v_row;
    v_count := v_count + 1;
    RETURN NEXT v_row;
  END LOOP;

  IF v_count <> cardinality(p_challenge_ids) THEN
    RAISE EXCEPTION 'Device challenge set unavailable' USING ERRCODE='42501';
  END IF;
  RETURN;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_consume_device_challenges(uuid,uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_consume_device_challenges(uuid,uuid[]) TO service_role;

COMMIT;
