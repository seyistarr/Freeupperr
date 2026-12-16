-- Cryptographic binding of each ECDH device identity to an independent ECDSA signing identity.
-- Feature branch only. Never apply this migration to production without separate approval.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.e2ee_devices
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;
ALTER TABLE public.e2ee_devices
  ADD CONSTRAINT e2ee_devices_signing_binding_shape CHECK (
    (signing_public_key_jwk IS NULL AND signing_fingerprint IS NULL AND signing_key_version IS NULL)
    OR
    (signing_public_key_jwk IS NOT NULL
     AND signing_fingerprint IS NOT NULL
     AND signing_key_version IS NOT NULL
     AND jsonb_typeof(signing_public_key_jwk)='object'
     AND signing_public_key_jwk->>'kty'='EC'
     AND signing_public_key_jwk->>'crv'='P-256'
     AND jsonb_typeof(signing_public_key_jwk->'x')='string'
     AND jsonb_typeof(signing_public_key_jwk->'y')='string'
     AND NOT (signing_public_key_jwk ? 'd')
     AND signing_fingerprint ~ '^[a-f0-9]{64}
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;

     AND signing_key_version > 0)
  ) NOT VALID;

ALTER TABLE public.e2ee_device_challenges
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS candidate_signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS candidate_signing_fingerprint text;
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')) NOT VALID;

ALTER TABLE public.e2ee_device_key_history
  ADD COLUMN IF NOT EXISTS signing_public_key_jwk jsonb,
  ADD COLUMN IF NOT EXISTS signing_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_key_version integer;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}$')
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expires_at <= clock_timestamp() OR p_expires_at > clock_timestamp()+interval '3 minutes'
     OR jsonb_typeof(p_server_private_jwk)<>'object'
     OR jsonb_typeof(p_server_public_jwk)<>'object'
     OR jsonb_typeof(p_candidate_public_key_jwk)<>'object'
     OR p_candidate_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_public_key_jwk ? 'd'
     OR jsonb_typeof(p_candidate_signing_public_key_jwk)<>'object'
     OR p_candidate_signing_public_key_jwk->>'kty'<>'EC'
     OR p_candidate_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_candidate_signing_public_key_jwk ? 'd'
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
   WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old') THEN
    SELECT * INTO v_actor FROM public.e2ee_devices d
     WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
     FOR UPDATE;
    IF NOT FOUND OR v_actor.signing_public_key_jwk IS NULL
       OR v_actor.signing_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Trusted device must have a bound signing key' USING ERRCODE='42501';
    END IF;
    v_signing_jwk:=v_actor.signing_public_key_jwk;
    v_signing_fp:=v_actor.signing_fingerprint;
    IF p_candidate_signing_fingerprint<>v_signing_fp
       OR p_candidate_signing_public_key_jwk<>v_signing_jwk
       OR p_candidate_fingerprint<>v_actor.fingerprint
       OR p_candidate_public_key_jwk<>v_actor.public_key_jwk THEN
      RAISE EXCEPTION 'Actor key snapshot mismatch' USING ERRCODE='42501';
    END IF;
  ELSE
    v_signing_jwk:=p_candidate_signing_public_key_jwk;
    v_signing_fp:=p_candidate_signing_fingerprint;
    IF p_action='register' AND EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
    ) THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
    IF p_action='bind-signing' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id
        AND d.status IN ('trusted','pending') AND d.fingerprint=p_candidate_fingerprint
        AND d.signing_public_key_jwk IS NULL AND d.signing_fingerprint IS NULL
    ) THEN RAISE EXCEPTION 'Legacy device is not eligible for one-time binding' USING ERRCODE='42501'; END IF;
    IF p_action='rotate-new' AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
        AND d.signing_public_key_jwk IS NOT NULL
    ) THEN RAISE EXCEPTION 'Trusted device required for rotation' USING ERRCODE='42501'; END IF;
  END IF;

  RETURN QUERY INSERT INTO public.e2ee_device_challenges(
    account_id,action,device_id,target_device_id,nonce,server_private_jwk,
    server_public_jwk,candidate_public_jwk,candidate_fingerprint,
    signing_public_key_jwk,signing_fingerprint,
    candidate_signing_public_key_jwk,candidate_signing_fingerprint,expires_at
  ) VALUES (
    p_account_id,p_action,p_device_id,p_target_device_id,p_nonce,p_server_private_jwk,
    p_server_public_jwk,p_candidate_public_key_jwk,p_candidate_fingerprint,
    v_signing_jwk,v_signing_fp,p_candidate_signing_public_key_jwk,
    p_candidate_signing_fingerprint,p_expires_at
  ) RETURNING e2ee_device_challenges.id,e2ee_device_challenges.account_id,
    e2ee_device_challenges.device_id,e2ee_device_challenges.action,
    e2ee_device_challenges.target_device_id,e2ee_device_challenges.nonce,
    e2ee_device_challenges.server_public_jwk,e2ee_device_challenges.candidate_fingerprint,
    e2ee_device_challenges.signing_fingerprint,e2ee_device_challenges.expires_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object' OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256' OR p_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256' OR p_signing_public_key_jwk ? 'd'
     OR char_length(coalesce(p_label,'')) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Invalid bound registration' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id AND d.device_id=p_device_id)
    THEN RAISE EXCEPTION 'Device ID already registered' USING ERRCODE='23505'; END IF;
  v_status:=CASE WHEN EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id)
    THEN 'pending' ELSE 'trusted' END;
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,v_status,
    CASE WHEN v_status='trusted' THEN clock_timestamp() END,clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_bind_device_signing_key(
  p_account_id uuid,p_device_id text,p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  UPDATE public.e2ee_devices SET signing_public_key_jwk=p_signing_public_key_jwk,
    signing_fingerprint=p_signing_fingerprint,signing_key_version=1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id AND status='trusted'
    AND fingerprint=p_ecdh_fingerprint AND signing_public_key_jwk IS NULL
    AND signing_fingerprint IS NULL AND signing_key_version IS NULL
    AND jsonb_typeof(p_signing_public_key_jwk)='object'
    AND p_signing_public_key_jwk->>'kty'='EC'
    AND p_signing_public_key_jwk->>'crv'='P-256'
    AND NOT (p_signing_public_key_jwk ? 'd')
    AND p_signing_fingerprint ~ '^[a-f0-9]{64}$';
  IF NOT FOUND THEN RAISE EXCEPTION 'One-time signing binding rejected' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_approve_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND OR p_actor_device_id=p_target_device_id THEN
    RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='trusted',approved_at=clock_timestamp(),
    approved_by_device_id=p_actor_device_id,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_target_device_id AND status='pending'
    AND signing_public_key_jwk IS NOT NULL AND signing_fingerprint IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending device must have a signing binding' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_revoke_device_bound(
  p_account_id uuid,p_actor_device_id text,p_actor_signing_fingerprint text,p_target_device_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  PERFORM 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_actor_device_id AND d.status='trusted'
    AND d.signing_fingerprint=p_actor_signing_fingerprint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bound trusted actor required' USING ERRCODE='42501'; END IF;
  SELECT count(*) INTO v_count FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.status='trusted';
  IF EXISTS(SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=p_account_id
    AND d.device_id=p_target_device_id AND d.status='trusted') AND v_count<=1 THEN
    RAISE EXCEPTION 'Cannot revoke last trusted device' USING ERRCODE='42501'; END IF;
  UPDATE public.e2ee_devices SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=p_target_device_id
      AND status IN ('trusted','pending');
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE='42501'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_rotate_device_keys_bound(
  p_account_id uuid,p_device_id text,p_old_ecdh_fingerprint text,
  p_old_signing_fingerprint text,p_new_ecdh_public_key_jwk jsonb,
  p_new_ecdh_fingerprint text,p_new_signing_public_key_jwk jsonb,
  p_new_signing_fingerprint text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));
  SELECT key_version INTO v_version FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=p_device_id AND d.status='trusted'
      AND d.fingerprint=p_old_ecdh_fingerprint
      AND d.signing_fingerprint=p_old_signing_fingerprint
    FOR UPDATE;
  IF NOT FOUND OR p_new_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_new_signing_fingerprint !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_new_ecdh_public_key_jwk)<>'object'
    OR p_new_ecdh_public_key_jwk->>'kty'<>'EC' OR p_new_ecdh_public_key_jwk->>'crv'<>'P-256'
    OR p_new_ecdh_public_key_jwk ? 'd'
    OR jsonb_typeof(p_new_signing_public_key_jwk)<>'object'
    OR p_new_signing_public_key_jwk->>'kty'<>'EC' OR p_new_signing_public_key_jwk->>'crv'<>'P-256'
    OR p_new_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Bound key rotation rejected' USING ERRCODE='42501'; END IF;
  INSERT INTO public.e2ee_device_key_history(account_id,device_id,key_version,
    public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,signing_key_version)
  SELECT account_id,device_id,key_version,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version
  FROM public.e2ee_devices WHERE account_id=p_account_id AND device_id=p_device_id;
  UPDATE public.e2ee_devices SET public_key_jwk=p_new_ecdh_public_key_jwk,
    fingerprint=p_new_ecdh_fingerprint,signing_public_key_jwk=p_new_signing_public_key_jwk,
    signing_fingerprint=p_new_signing_fingerprint,key_version=v_version+1,
    signing_key_version=coalesce(signing_key_version,1)+1,last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;
  INSERT INTO public.e2ee_device_audit(account_id,actor_device_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,p_device_id,'key_rotated',p_new_ecdh_fingerprint);
  RETURN v_version+1;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_create_device_signing_challenge(uuid,text,text,text,text,jsonb,jsonb,jsonb,text,jsonb,text,timestamptz)
  TO service_role;
REVOKE ALL ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text),
  public.e2ee_bind_device_signing_key(uuid,text,text,jsonb,text),
  public.e2ee_approve_device_bound(uuid,text,text,text),
  public.e2ee_revoke_device_bound(uuid,text,text,text),
  public.e2ee_rotate_device_keys_bound(uuid,text,text,text,jsonb,text,jsonb,text)
  TO service_role;

COMMIT;
