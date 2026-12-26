-- Server-authorized, single-use E2EE recovery with independent device approval.
-- The server stores only opaque recovery-kit-encrypted material. Recovery-kit
-- secrets and private keys never leave the client.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE IF NOT EXISTS public.e2ee_recovery_authorities (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  public_key_jwk jsonb NOT NULL CHECK (
    jsonb_typeof(public_key_jwk)='object'
    AND public_key_jwk->>'kty'='EC'
    AND public_key_jwk->>'crv'='P-256'
    AND NOT (public_key_jwk ? 'd')
    AND jsonb_typeof(public_key_jwk->'x')='string'
    AND jsonb_typeof(public_key_jwk->'y')='string'
  ),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  registered_by_device_id text NOT NULL CHECK (registered_by_device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  trust_epoch bigint NOT NULL DEFAULT 1 CHECK (trust_epoch > 0),
  FOREIGN KEY (account_id,backup_id)
    REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.e2ee_recovery_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  device_id text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  ecdh_public_key_jwk jsonb NOT NULL CHECK (
    jsonb_typeof(ecdh_public_key_jwk)='object'
    AND ecdh_public_key_jwk->>'kty'='EC'
    AND ecdh_public_key_jwk->>'crv'='P-256'
    AND NOT (ecdh_public_key_jwk ? 'd')
  ),
  ecdh_fingerprint text NOT NULL CHECK (ecdh_fingerprint ~ '^[a-f0-9]{64}$'),
  signing_public_key_jwk jsonb NOT NULL CHECK (
    jsonb_typeof(signing_public_key_jwk)='object'
    AND signing_public_key_jwk->>'kty'='EC'
    AND signing_public_key_jwk->>'crv'='P-256'
    AND NOT (signing_public_key_jwk ? 'd')
  ),
  signing_fingerprint text NOT NULL CHECK (signing_fingerprint ~ '^[a-f0-9]{64}$'),
  trust_epoch bigint NOT NULL CHECK (trust_epoch > 0),
  nonce text NOT NULL UNIQUE CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (account_id,backup_id)
    REFERENCES public.e2ee_recovery_backups(account_id,backup_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_account_idx
  ON public.e2ee_recovery_challenges(account_id,created_at DESC);
CREATE INDEX IF NOT EXISTS e2ee_recovery_challenges_active_idx
  ON public.e2ee_recovery_challenges(account_id,expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE public.e2ee_recovery_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_authorities FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_challenges FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_authorities,public.e2ee_recovery_challenges
  FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.e2ee_recovery_authorities,
  public.e2ee_recovery_challenges TO service_role;

-- Extend the existing signed-device challenge to authorize recovery-authority
-- registration from a device that already has a bound signing identity.
ALTER TABLE public.e2ee_device_challenges
  DROP CONSTRAINT IF EXISTS e2ee_device_challenges_action_check;
ALTER TABLE public.e2ee_device_challenges
  ADD CONSTRAINT e2ee_device_challenges_action_check
  CHECK (action IN ('register','approve','revoke','rotate-old','rotate-new','bind-signing','recovery-authority-register')) NOT VALID;

CREATE OR REPLACE FUNCTION public.e2ee_create_device_signing_challenge(
  p_account_id uuid, p_action text, p_device_id text, p_target_device_id text,
  p_nonce text, p_server_private_jwk jsonb, p_server_public_jwk jsonb,
  p_candidate_public_key_jwk jsonb, p_candidate_fingerprint text,
  p_candidate_signing_public_key_jwk jsonb, p_candidate_signing_fingerprint text,
  p_expires_at timestamptz
) RETURNS TABLE(id uuid, account_id uuid, device_id text, action text,
  target_device_id text, nonce text, server_public_jwk jsonb,
  candidate_fingerprint text, signing_fingerprint text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_pending integer; v_actor public.e2ee_devices%ROWTYPE;
  v_signing_jwk jsonb; v_signing_fp text;
BEGIN
  IF p_account_id IS NULL OR p_action NOT IN
      ('register','approve','revoke','rotate-old','rotate-new','bind-signing','recovery-authority-register')
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}
  p_account_id uuid,
  p_actor_device_id text,
  p_actor_signing_fingerprint text,
  p_backup_id uuid,
  p_key_version integer,
  p_public_key_jwk jsonb,
  p_fingerprint text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_existing public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_key_version IS NULL OR p_key_version < 1
     OR p_actor_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_actor_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object'
     OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256'
     OR p_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery authority registration' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
      AND d.device_id=p_actor_device_id
      AND d.status='trusted'
      AND d.signing_fingerprint=p_actor_signing_fingerprint
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_recovery_backups b
    WHERE b.account_id=p_account_id
      AND b.backup_id=p_backup_id
      AND b.key_version=p_key_version
  ) THEN
    RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  IF FOUND THEN
    IF p_key_version <= v_existing.key_version THEN
      RAISE EXCEPTION 'Recovery authority version rollback or reuse rejected'
        USING ERRCODE='42501';
    END IF;
    UPDATE public.e2ee_recovery_authorities
    SET backup_id=p_backup_id,
        key_version=p_key_version,
        public_key_jwk=p_public_key_jwk,
        fingerprint=p_fingerprint,
        registered_by_device_id=p_actor_device_id,
        registered_at=clock_timestamp(),
        trust_epoch=trust_epoch+1
    WHERE account_id=p_account_id;
  ELSE
    INSERT INTO public.e2ee_recovery_authorities(
      account_id,backup_id,key_version,public_key_jwk,fingerprint,
      registered_by_device_id,trust_epoch
    ) VALUES (
      p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,
      p_actor_device_id,1
    );
  END IF;

  -- A new recovery generation supersedes older opaque envelopes. Delete the
  -- prior server copies only after the new authority is committed in this
  -- same transaction, so the account has one unambiguous current recovery kit.
  DELETE FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id<>p_backup_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
  p_account_id uuid,
  p_backup_id uuid,
  p_device_id text,
  p_ecdh_public_key_jwk jsonb,
  p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,
  p_signing_fingerprint text,
  p_nonce text,
  p_expires_at timestamptz
) RETURNS TABLE(
  challenge_id uuid,
  nonce text,
  expires_at timestamptz,
  recovery_public_key_jwk jsonb,
  recovery_fingerprint text,
  key_version integer,
  trust_epoch bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_backup public.e2ee_recovery_backups%ROWTYPE;
  v_challenge_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
  v_trust_epoch bigint;
BEGIN
  IF p_account_id IS NULL
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_expires_at IS NULL
     OR p_expires_at<=clock_timestamp()
     OR p_expires_at>clock_timestamp()+interval '2 minutes'
     OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object'
     OR p_ecdh_public_key_jwk->>'kty'<>'EC'
     OR p_ecdh_public_key_jwk->>'crv'<>'P-256'
     OR p_ecdh_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  SELECT * INTO v_backup
  FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id=p_backup_id
  FOR SHARE;

  IF v_authority.account_id IS NULL OR v_backup.account_id IS NULL
     OR v_authority.backup_id<>p_backup_id
     OR v_authority.key_version<>v_backup.key_version THEN
    RAISE EXCEPTION 'Recovery backup or authority unavailable' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id=p_device_id
  ) THEN
    RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505';
  END IF;

  IF (
    SELECT count(*) FROM public.e2ee_recovery_challenges c
    WHERE c.account_id=p_account_id
      AND c.consumed_at IS NULL
      AND c.expires_at>clock_timestamp()
  ) >= 5 THEN
    RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000';
  END IF;

  INSERT INTO public.e2ee_recovery_challenges(
    account_id,backup_id,device_id,ecdh_public_key_jwk,ecdh_fingerprint,
    signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at
  ) VALUES (
    p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,v_authority.trust_epoch,p_nonce,p_expires_at
  ) RETURNING id, e2ee_recovery_challenges.nonce,
    e2ee_recovery_challenges.expires_at,e2ee_recovery_challenges.trust_epoch
  INTO v_challenge_id,v_nonce,v_expires_at,v_trust_epoch;

  challenge_id:=v_challenge_id;
  nonce:=v_nonce;
  expires_at:=v_expires_at;
  recovery_public_key_jwk:=v_authority.public_key_jwk;
  recovery_fingerprint:=v_authority.fingerprint;
  key_version:=v_authority.key_version;
  trust_epoch:=v_trust_epoch;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
  p_account_id uuid,
  p_challenge_id uuid,
  p_nonce text,
  p_signature_verified boolean,
  p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_challenge public.e2ee_recovery_challenges%ROWTYPE;
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_label text;
BEGIN
  IF p_account_id IS NULL OR p_challenge_id IS NULL
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_signature_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_challenge
  FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at<=clock_timestamp()
     OR v_challenge.nonce<>p_nonce THEN
    RAISE EXCEPTION 'Recovery challenge expired, consumed, or invalid'
      USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=v_challenge.backup_id
  FOR UPDATE;

  IF NOT FOUND OR v_authority.trust_epoch<>v_challenge.trust_epoch
     OR v_authority.key_version IS DISTINCT FROM (
       SELECT b.key_version FROM public.e2ee_recovery_backups b
       WHERE b.account_id=p_account_id AND b.backup_id=v_challenge.backup_id
     ) THEN
    RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=v_challenge.device_id
  ) THEN
    RAISE EXCEPTION 'Recovery device identity already exists' USING ERRCODE='23505';
  END IF;

  v_label:=coalesce(nullif(left(trim(coalesce(p_label,'')),80),''),'Recovered device');

  UPDATE public.e2ee_recovery_challenges
  SET consumed_at=clock_timestamp()
  WHERE id=v_challenge.id AND consumed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery challenge already consumed' USING ERRCODE='42501';
  END IF;

  -- Do not revoke trusted devices here. A trusted device must remain available
  -- to approve this recovered device through e2ee_approve_device_bound.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'pending',1,clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_pending',v_challenge.ecdh_fingerprint
  );

  RETURN 'pending';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;

COMMIT;

     OR (p_target_device_id IS NOT NULL AND p_target_device_id !~ '^[A-Za-z0-9_-]{16,128}
  p_account_id uuid,
  p_actor_device_id text,
  p_actor_signing_fingerprint text,
  p_backup_id uuid,
  p_key_version integer,
  p_public_key_jwk jsonb,
  p_fingerprint text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_existing public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_key_version IS NULL OR p_key_version < 1
     OR p_actor_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_actor_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object'
     OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256'
     OR p_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery authority registration' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
      AND d.device_id=p_actor_device_id
      AND d.status='trusted'
      AND d.signing_fingerprint=p_actor_signing_fingerprint
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_recovery_backups b
    WHERE b.account_id=p_account_id
      AND b.backup_id=p_backup_id
      AND b.key_version=p_key_version
  ) THEN
    RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  IF FOUND THEN
    IF p_key_version <= v_existing.key_version THEN
      RAISE EXCEPTION 'Recovery authority version rollback or reuse rejected'
        USING ERRCODE='42501';
    END IF;
    UPDATE public.e2ee_recovery_authorities
    SET backup_id=p_backup_id,
        key_version=p_key_version,
        public_key_jwk=p_public_key_jwk,
        fingerprint=p_fingerprint,
        registered_by_device_id=p_actor_device_id,
        registered_at=clock_timestamp(),
        trust_epoch=trust_epoch+1
    WHERE account_id=p_account_id;
  ELSE
    INSERT INTO public.e2ee_recovery_authorities(
      account_id,backup_id,key_version,public_key_jwk,fingerprint,
      registered_by_device_id,trust_epoch
    ) VALUES (
      p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,
      p_actor_device_id,1
    );
  END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
  p_account_id uuid,
  p_backup_id uuid,
  p_device_id text,
  p_ecdh_public_key_jwk jsonb,
  p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,
  p_signing_fingerprint text,
  p_nonce text,
  p_expires_at timestamptz
) RETURNS TABLE(
  challenge_id uuid,
  nonce text,
  expires_at timestamptz,
  recovery_public_key_jwk jsonb,
  recovery_fingerprint text,
  key_version integer,
  trust_epoch bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_backup public.e2ee_recovery_backups%ROWTYPE;
  v_challenge_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
  v_trust_epoch bigint;
BEGIN
  IF p_account_id IS NULL
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_expires_at IS NULL
     OR p_expires_at<=clock_timestamp()
     OR p_expires_at>clock_timestamp()+interval '2 minutes'
     OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object'
     OR p_ecdh_public_key_jwk->>'kty'<>'EC'
     OR p_ecdh_public_key_jwk->>'crv'<>'P-256'
     OR p_ecdh_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  SELECT * INTO v_backup
  FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id=p_backup_id
  FOR SHARE;

  IF v_authority.account_id IS NULL OR v_backup.account_id IS NULL
     OR v_authority.backup_id<>p_backup_id
     OR v_authority.key_version<>v_backup.key_version THEN
    RAISE EXCEPTION 'Recovery backup or authority unavailable' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id=p_device_id
  ) THEN
    RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505';
  END IF;

  IF (
    SELECT count(*) FROM public.e2ee_recovery_challenges c
    WHERE c.account_id=p_account_id
      AND c.consumed_at IS NULL
      AND c.expires_at>clock_timestamp()
  ) >= 5 THEN
    RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000';
  END IF;

  INSERT INTO public.e2ee_recovery_challenges(
    account_id,backup_id,device_id,ecdh_public_key_jwk,ecdh_fingerprint,
    signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at
  ) VALUES (
    p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,v_authority.trust_epoch,p_nonce,p_expires_at
  ) RETURNING id, e2ee_recovery_challenges.nonce,
    e2ee_recovery_challenges.expires_at,e2ee_recovery_challenges.trust_epoch
  INTO v_challenge_id,v_nonce,v_expires_at,v_trust_epoch;

  challenge_id:=v_challenge_id;
  nonce:=v_nonce;
  expires_at:=v_expires_at;
  recovery_public_key_jwk:=v_authority.public_key_jwk;
  recovery_fingerprint:=v_authority.fingerprint;
  key_version:=v_authority.key_version;
  trust_epoch:=v_trust_epoch;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
  p_account_id uuid,
  p_challenge_id uuid,
  p_nonce text,
  p_signature_verified boolean,
  p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_challenge public.e2ee_recovery_challenges%ROWTYPE;
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_label text;
BEGIN
  IF p_account_id IS NULL OR p_challenge_id IS NULL
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_signature_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_challenge
  FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at<=clock_timestamp()
     OR v_challenge.nonce<>p_nonce THEN
    RAISE EXCEPTION 'Recovery challenge expired, consumed, or invalid'
      USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=v_challenge.backup_id
  FOR UPDATE;

  IF NOT FOUND OR v_authority.trust_epoch<>v_challenge.trust_epoch
     OR v_authority.key_version IS DISTINCT FROM (
       SELECT b.key_version FROM public.e2ee_recovery_backups b
       WHERE b.account_id=p_account_id AND b.backup_id=v_challenge.backup_id
     ) THEN
    RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=v_challenge.device_id
  ) THEN
    RAISE EXCEPTION 'Recovery device identity already exists' USING ERRCODE='23505';
  END IF;

  v_label:=coalesce(nullif(left(trim(coalesce(p_label,'')),80),''),'Recovered device');

  UPDATE public.e2ee_recovery_challenges
  SET consumed_at=clock_timestamp()
  WHERE id=v_challenge.id AND consumed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery challenge already consumed' USING ERRCODE='42501';
  END IF;

  -- Do not revoke trusted devices here. A trusted device must remain available
  -- to approve this recovered device through e2ee_approve_device_bound.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'pending',1,clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_pending',v_challenge.ecdh_fingerprint
  );

  RETURN 'pending';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;

COMMIT;
)
     OR char_length(coalesce(p_nonce,'')) NOT BETWEEN 32 AND 128
     OR p_candidate_fingerprint !~ '^[a-f0-9]{64}
  p_account_id uuid,
  p_actor_device_id text,
  p_actor_signing_fingerprint text,
  p_backup_id uuid,
  p_key_version integer,
  p_public_key_jwk jsonb,
  p_fingerprint text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_existing public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_key_version IS NULL OR p_key_version < 1
     OR p_actor_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_actor_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object'
     OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256'
     OR p_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery authority registration' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
      AND d.device_id=p_actor_device_id
      AND d.status='trusted'
      AND d.signing_fingerprint=p_actor_signing_fingerprint
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_recovery_backups b
    WHERE b.account_id=p_account_id
      AND b.backup_id=p_backup_id
      AND b.key_version=p_key_version
  ) THEN
    RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  IF FOUND THEN
    IF p_key_version <= v_existing.key_version THEN
      RAISE EXCEPTION 'Recovery authority version rollback or reuse rejected'
        USING ERRCODE='42501';
    END IF;
    UPDATE public.e2ee_recovery_authorities
    SET backup_id=p_backup_id,
        key_version=p_key_version,
        public_key_jwk=p_public_key_jwk,
        fingerprint=p_fingerprint,
        registered_by_device_id=p_actor_device_id,
        registered_at=clock_timestamp(),
        trust_epoch=trust_epoch+1
    WHERE account_id=p_account_id;
  ELSE
    INSERT INTO public.e2ee_recovery_authorities(
      account_id,backup_id,key_version,public_key_jwk,fingerprint,
      registered_by_device_id,trust_epoch
    ) VALUES (
      p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,
      p_actor_device_id,1
    );
  END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
  p_account_id uuid,
  p_backup_id uuid,
  p_device_id text,
  p_ecdh_public_key_jwk jsonb,
  p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,
  p_signing_fingerprint text,
  p_nonce text,
  p_expires_at timestamptz
) RETURNS TABLE(
  challenge_id uuid,
  nonce text,
  expires_at timestamptz,
  recovery_public_key_jwk jsonb,
  recovery_fingerprint text,
  key_version integer,
  trust_epoch bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_backup public.e2ee_recovery_backups%ROWTYPE;
  v_challenge_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
  v_trust_epoch bigint;
BEGIN
  IF p_account_id IS NULL
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_expires_at IS NULL
     OR p_expires_at<=clock_timestamp()
     OR p_expires_at>clock_timestamp()+interval '2 minutes'
     OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object'
     OR p_ecdh_public_key_jwk->>'kty'<>'EC'
     OR p_ecdh_public_key_jwk->>'crv'<>'P-256'
     OR p_ecdh_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  SELECT * INTO v_backup
  FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id=p_backup_id
  FOR SHARE;

  IF v_authority.account_id IS NULL OR v_backup.account_id IS NULL
     OR v_authority.backup_id<>p_backup_id
     OR v_authority.key_version<>v_backup.key_version THEN
    RAISE EXCEPTION 'Recovery backup or authority unavailable' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id=p_device_id
  ) THEN
    RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505';
  END IF;

  IF (
    SELECT count(*) FROM public.e2ee_recovery_challenges c
    WHERE c.account_id=p_account_id
      AND c.consumed_at IS NULL
      AND c.expires_at>clock_timestamp()
  ) >= 5 THEN
    RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000';
  END IF;

  INSERT INTO public.e2ee_recovery_challenges(
    account_id,backup_id,device_id,ecdh_public_key_jwk,ecdh_fingerprint,
    signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at
  ) VALUES (
    p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,v_authority.trust_epoch,p_nonce,p_expires_at
  ) RETURNING id, e2ee_recovery_challenges.nonce,
    e2ee_recovery_challenges.expires_at,e2ee_recovery_challenges.trust_epoch
  INTO v_challenge_id,v_nonce,v_expires_at,v_trust_epoch;

  challenge_id:=v_challenge_id;
  nonce:=v_nonce;
  expires_at:=v_expires_at;
  recovery_public_key_jwk:=v_authority.public_key_jwk;
  recovery_fingerprint:=v_authority.fingerprint;
  key_version:=v_authority.key_version;
  trust_epoch:=v_trust_epoch;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
  p_account_id uuid,
  p_challenge_id uuid,
  p_nonce text,
  p_signature_verified boolean,
  p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_challenge public.e2ee_recovery_challenges%ROWTYPE;
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_label text;
BEGIN
  IF p_account_id IS NULL OR p_challenge_id IS NULL
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_signature_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_challenge
  FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at<=clock_timestamp()
     OR v_challenge.nonce<>p_nonce THEN
    RAISE EXCEPTION 'Recovery challenge expired, consumed, or invalid'
      USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=v_challenge.backup_id
  FOR UPDATE;

  IF NOT FOUND OR v_authority.trust_epoch<>v_challenge.trust_epoch
     OR v_authority.key_version IS DISTINCT FROM (
       SELECT b.key_version FROM public.e2ee_recovery_backups b
       WHERE b.account_id=p_account_id AND b.backup_id=v_challenge.backup_id
     ) THEN
    RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=v_challenge.device_id
  ) THEN
    RAISE EXCEPTION 'Recovery device identity already exists' USING ERRCODE='23505';
  END IF;

  v_label:=coalesce(nullif(left(trim(coalesce(p_label,'')),80),''),'Recovered device');

  UPDATE public.e2ee_recovery_challenges
  SET consumed_at=clock_timestamp()
  WHERE id=v_challenge.id AND consumed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery challenge already consumed' USING ERRCODE='42501';
  END IF;

  -- Do not revoke trusted devices here. A trusted device must remain available
  -- to approve this recovered device through e2ee_approve_device_bound.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'pending',1,clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_pending',v_challenge.ecdh_fingerprint
  );

  RETURN 'pending';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;

COMMIT;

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
     OR p_candidate_signing_fingerprint !~ '^[a-f0-9]{64}
  p_account_id uuid,
  p_actor_device_id text,
  p_actor_signing_fingerprint text,
  p_backup_id uuid,
  p_key_version integer,
  p_public_key_jwk jsonb,
  p_fingerprint text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_existing public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_key_version IS NULL OR p_key_version < 1
     OR p_actor_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_actor_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object'
     OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256'
     OR p_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery authority registration' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
      AND d.device_id=p_actor_device_id
      AND d.status='trusted'
      AND d.signing_fingerprint=p_actor_signing_fingerprint
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_recovery_backups b
    WHERE b.account_id=p_account_id
      AND b.backup_id=p_backup_id
      AND b.key_version=p_key_version
  ) THEN
    RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  IF FOUND THEN
    IF p_key_version <= v_existing.key_version THEN
      RAISE EXCEPTION 'Recovery authority version rollback or reuse rejected'
        USING ERRCODE='42501';
    END IF;
    UPDATE public.e2ee_recovery_authorities
    SET backup_id=p_backup_id,
        key_version=p_key_version,
        public_key_jwk=p_public_key_jwk,
        fingerprint=p_fingerprint,
        registered_by_device_id=p_actor_device_id,
        registered_at=clock_timestamp(),
        trust_epoch=trust_epoch+1
    WHERE account_id=p_account_id;
  ELSE
    INSERT INTO public.e2ee_recovery_authorities(
      account_id,backup_id,key_version,public_key_jwk,fingerprint,
      registered_by_device_id,trust_epoch
    ) VALUES (
      p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,
      p_actor_device_id,1
    );
  END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
  p_account_id uuid,
  p_backup_id uuid,
  p_device_id text,
  p_ecdh_public_key_jwk jsonb,
  p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,
  p_signing_fingerprint text,
  p_nonce text,
  p_expires_at timestamptz
) RETURNS TABLE(
  challenge_id uuid,
  nonce text,
  expires_at timestamptz,
  recovery_public_key_jwk jsonb,
  recovery_fingerprint text,
  key_version integer,
  trust_epoch bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_backup public.e2ee_recovery_backups%ROWTYPE;
  v_challenge_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
  v_trust_epoch bigint;
BEGIN
  IF p_account_id IS NULL
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_expires_at IS NULL
     OR p_expires_at<=clock_timestamp()
     OR p_expires_at>clock_timestamp()+interval '2 minutes'
     OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object'
     OR p_ecdh_public_key_jwk->>'kty'<>'EC'
     OR p_ecdh_public_key_jwk->>'crv'<>'P-256'
     OR p_ecdh_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  SELECT * INTO v_backup
  FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id=p_backup_id
  FOR SHARE;

  IF v_authority.account_id IS NULL OR v_backup.account_id IS NULL
     OR v_authority.backup_id<>p_backup_id
     OR v_authority.key_version<>v_backup.key_version THEN
    RAISE EXCEPTION 'Recovery backup or authority unavailable' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id=p_device_id
  ) THEN
    RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505';
  END IF;

  IF (
    SELECT count(*) FROM public.e2ee_recovery_challenges c
    WHERE c.account_id=p_account_id
      AND c.consumed_at IS NULL
      AND c.expires_at>clock_timestamp()
  ) >= 5 THEN
    RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000';
  END IF;

  INSERT INTO public.e2ee_recovery_challenges(
    account_id,backup_id,device_id,ecdh_public_key_jwk,ecdh_fingerprint,
    signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at
  ) VALUES (
    p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,v_authority.trust_epoch,p_nonce,p_expires_at
  ) RETURNING id, e2ee_recovery_challenges.nonce,
    e2ee_recovery_challenges.expires_at,e2ee_recovery_challenges.trust_epoch
  INTO v_challenge_id,v_nonce,v_expires_at,v_trust_epoch;

  challenge_id:=v_challenge_id;
  nonce:=v_nonce;
  expires_at:=v_expires_at;
  recovery_public_key_jwk:=v_authority.public_key_jwk;
  recovery_fingerprint:=v_authority.fingerprint;
  key_version:=v_authority.key_version;
  trust_epoch:=v_trust_epoch;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
  p_account_id uuid,
  p_challenge_id uuid,
  p_nonce text,
  p_signature_verified boolean,
  p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_challenge public.e2ee_recovery_challenges%ROWTYPE;
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_label text;
BEGIN
  IF p_account_id IS NULL OR p_challenge_id IS NULL
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_signature_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_challenge
  FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at<=clock_timestamp()
     OR v_challenge.nonce<>p_nonce THEN
    RAISE EXCEPTION 'Recovery challenge expired, consumed, or invalid'
      USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=v_challenge.backup_id
  FOR UPDATE;

  IF NOT FOUND OR v_authority.trust_epoch<>v_challenge.trust_epoch
     OR v_authority.key_version IS DISTINCT FROM (
       SELECT b.key_version FROM public.e2ee_recovery_backups b
       WHERE b.account_id=p_account_id AND b.backup_id=v_challenge.backup_id
     ) THEN
    RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=v_challenge.device_id
  ) THEN
    RAISE EXCEPTION 'Recovery device identity already exists' USING ERRCODE='23505';
  END IF;

  v_label:=coalesce(nullif(left(trim(coalesce(p_label,'')),80),''),'Recovered device');

  UPDATE public.e2ee_recovery_challenges
  SET consumed_at=clock_timestamp()
  WHERE id=v_challenge.id AND consumed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery challenge already consumed' USING ERRCODE='42501';
  END IF;

  -- Do not revoke trusted devices here. A trusted device must remain available
  -- to approve this recovered device through e2ee_approve_device_bound.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'pending',1,clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_pending',v_challenge.ecdh_fingerprint
  );

  RETURN 'pending';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;

COMMIT;
 THEN
    RAISE EXCEPTION 'Invalid signing challenge' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));
  DELETE FROM public.e2ee_device_challenges c
    WHERE c.account_id=p_account_id AND c.expires_at<=clock_timestamp();
  SELECT count(*) INTO v_pending FROM public.e2ee_device_challenges c
    WHERE c.account_id=p_account_id AND c.consumed_at IS NULL;
  IF v_pending>=10 THEN RAISE EXCEPTION 'Too many pending challenges' USING ERRCODE='54000'; END IF;

  IF p_action IN ('approve','revoke','rotate-old','recovery-authority-register') THEN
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

CREATE OR REPLACE FUNCTION public.e2ee_register_recovery_authority(
  p_account_id uuid,
  p_actor_device_id text,
  p_actor_signing_fingerprint text,
  p_backup_id uuid,
  p_key_version integer,
  p_public_key_jwk jsonb,
  p_fingerprint text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_existing public.e2ee_recovery_authorities%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_key_version IS NULL OR p_key_version < 1
     OR p_actor_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_actor_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_public_key_jwk)<>'object'
     OR p_public_key_jwk->>'kty'<>'EC'
     OR p_public_key_jwk->>'crv'<>'P-256'
     OR p_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery authority registration' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id
      AND d.device_id=p_actor_device_id
      AND d.status='trusted'
      AND d.signing_fingerprint=p_actor_signing_fingerprint
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_recovery_backups b
    WHERE b.account_id=p_account_id
      AND b.backup_id=p_backup_id
      AND b.key_version=p_key_version
  ) THEN
    RAISE EXCEPTION 'Matching encrypted backup required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  IF FOUND THEN
    IF p_key_version <= v_existing.key_version THEN
      RAISE EXCEPTION 'Recovery authority version rollback or reuse rejected'
        USING ERRCODE='42501';
    END IF;
    UPDATE public.e2ee_recovery_authorities
    SET backup_id=p_backup_id,
        key_version=p_key_version,
        public_key_jwk=p_public_key_jwk,
        fingerprint=p_fingerprint,
        registered_by_device_id=p_actor_device_id,
        registered_at=clock_timestamp(),
        trust_epoch=trust_epoch+1
    WHERE account_id=p_account_id;
  ELSE
    INSERT INTO public.e2ee_recovery_authorities(
      account_id,backup_id,key_version,public_key_jwk,fingerprint,
      registered_by_device_id,trust_epoch
    ) VALUES (
      p_account_id,p_backup_id,p_key_version,p_public_key_jwk,p_fingerprint,
      p_actor_device_id,1
    );
  END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_create_recovery_challenge(
  p_account_id uuid,
  p_backup_id uuid,
  p_device_id text,
  p_ecdh_public_key_jwk jsonb,
  p_ecdh_fingerprint text,
  p_signing_public_key_jwk jsonb,
  p_signing_fingerprint text,
  p_nonce text,
  p_expires_at timestamptz
) RETURNS TABLE(
  challenge_id uuid,
  nonce text,
  expires_at timestamptz,
  recovery_public_key_jwk jsonb,
  recovery_fingerprint text,
  key_version integer,
  trust_epoch bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_backup public.e2ee_recovery_backups%ROWTYPE;
  v_challenge_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
  v_trust_epoch bigint;
BEGIN
  IF p_account_id IS NULL
     OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_ecdh_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_signing_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_expires_at IS NULL
     OR p_expires_at<=clock_timestamp()
     OR p_expires_at>clock_timestamp()+interval '2 minutes'
     OR jsonb_typeof(p_ecdh_public_key_jwk)<>'object'
     OR p_ecdh_public_key_jwk->>'kty'<>'EC'
     OR p_ecdh_public_key_jwk->>'crv'<>'P-256'
     OR p_ecdh_public_key_jwk ? 'd'
     OR jsonb_typeof(p_signing_public_key_jwk)<>'object'
     OR p_signing_public_key_jwk->>'kty'<>'EC'
     OR p_signing_public_key_jwk->>'crv'<>'P-256'
     OR p_signing_public_key_jwk ? 'd' THEN
    RAISE EXCEPTION 'Invalid recovery challenge' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73192));

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id
  FOR UPDATE;

  SELECT * INTO v_backup
  FROM public.e2ee_recovery_backups
  WHERE account_id=p_account_id AND backup_id=p_backup_id
  FOR SHARE;

  IF v_authority.account_id IS NULL OR v_backup.account_id IS NULL
     OR v_authority.backup_id<>p_backup_id
     OR v_authority.key_version<>v_backup.key_version THEN
    RAISE EXCEPTION 'Recovery backup or authority unavailable' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id=p_device_id
  ) THEN
    RAISE EXCEPTION 'Device already exists' USING ERRCODE='23505';
  END IF;

  IF (
    SELECT count(*) FROM public.e2ee_recovery_challenges c
    WHERE c.account_id=p_account_id
      AND c.consumed_at IS NULL
      AND c.expires_at>clock_timestamp()
  ) >= 5 THEN
    RAISE EXCEPTION 'Too many active recovery challenges' USING ERRCODE='54000';
  END IF;

  INSERT INTO public.e2ee_recovery_challenges(
    account_id,backup_id,device_id,ecdh_public_key_jwk,ecdh_fingerprint,
    signing_public_key_jwk,signing_fingerprint,trust_epoch,nonce,expires_at
  ) VALUES (
    p_account_id,p_backup_id,p_device_id,p_ecdh_public_key_jwk,p_ecdh_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,v_authority.trust_epoch,p_nonce,p_expires_at
  ) RETURNING id, e2ee_recovery_challenges.nonce,
    e2ee_recovery_challenges.expires_at,e2ee_recovery_challenges.trust_epoch
  INTO v_challenge_id,v_nonce,v_expires_at,v_trust_epoch;

  challenge_id:=v_challenge_id;
  nonce:=v_nonce;
  expires_at:=v_expires_at;
  recovery_public_key_jwk:=v_authority.public_key_jwk;
  recovery_fingerprint:=v_authority.fingerprint;
  key_version:=v_authority.key_version;
  trust_epoch:=v_trust_epoch;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_finalize_recovery(
  p_account_id uuid,
  p_challenge_id uuid,
  p_nonce text,
  p_signature_verified boolean,
  p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_challenge public.e2ee_recovery_challenges%ROWTYPE;
  v_authority public.e2ee_recovery_authorities%ROWTYPE;
  v_label text;
BEGIN
  IF p_account_id IS NULL OR p_challenge_id IS NULL
     OR p_nonce !~ '^[A-Za-z0-9_-]{43}$'
     OR p_signature_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Recovery authorization rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_challenge
  FROM public.e2ee_recovery_challenges
  WHERE id=p_challenge_id AND account_id=p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at<=clock_timestamp()
     OR v_challenge.nonce<>p_nonce THEN
    RAISE EXCEPTION 'Recovery challenge expired, consumed, or invalid'
      USING ERRCODE='42501';
  END IF;

  SELECT * INTO v_authority
  FROM public.e2ee_recovery_authorities
  WHERE account_id=p_account_id AND backup_id=v_challenge.backup_id
  FOR UPDATE;

  IF NOT FOUND OR v_authority.trust_epoch<>v_challenge.trust_epoch
     OR v_authority.key_version IS DISTINCT FROM (
       SELECT b.key_version FROM public.e2ee_recovery_backups b
       WHERE b.account_id=p_account_id AND b.backup_id=v_challenge.backup_id
     ) THEN
    RAISE EXCEPTION 'Recovery authority changed; restart recovery' USING ERRCODE='42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=p_account_id AND d.device_id=v_challenge.device_id
  ) THEN
    RAISE EXCEPTION 'Recovery device identity already exists' USING ERRCODE='23505';
  END IF;

  v_label:=coalesce(nullif(left(trim(coalesce(p_label,'')),80),''),'Recovered device');

  UPDATE public.e2ee_recovery_challenges
  SET consumed_at=clock_timestamp()
  WHERE id=v_challenge.id AND consumed_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery challenge already consumed' USING ERRCODE='42501';
  END IF;

  -- Do not revoke trusted devices here. A trusted device must remain available
  -- to approve this recovered device through e2ee_approve_device_bound.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'pending',1,clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_pending',v_challenge.ecdh_fingerprint
  );

  RETURN 'pending';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_recovery_authority(uuid,text,text,uuid,integer,jsonb,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_create_recovery_challenge(uuid,uuid,text,jsonb,text,jsonb,text,text,timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;

COMMIT;
