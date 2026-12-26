-- WhatsApp-style E2EE device trust.
-- Restoring with the recovery kit (authority signature verified by the
-- handler) plus a recent authenticated session trusts the recovered device
-- immediately, like a WhatsApp backup PIN. Trusted-device approval remains
-- the path for linked devices without a kit. When neither is available, an
-- explicit reset trusts the current pending device, revokes every other
-- device, and destroys the old recovery material so the old kit dies.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.e2ee_device_audit
  DROP CONSTRAINT IF EXISTS e2ee_device_audit_event_check;
ALTER TABLE public.e2ee_device_audit
  ADD CONSTRAINT e2ee_device_audit_event_check
  CHECK (event IN ('registered','approved','revoked','key_rotated',
    'recovery_pending','recovery_trusted','trust_reset'));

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

  -- WhatsApp-style trust: possession of the recovery kit (proven by the
  -- authority signature the handler verified) plus a recent authenticated
  -- session trusts the recovered device immediately, like a WhatsApp backup
  -- PIN. Approval by an existing trusted device remains available for
  -- linked devices that do not restore with a kit. Existing trusted
  -- devices are not revoked here; they can revoke this device if the
  -- restore was not theirs.
  INSERT INTO public.e2ee_devices(
    account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,
    label,status,key_version,approved_at,last_seen_at
  ) VALUES (
    p_account_id,v_challenge.device_id,v_challenge.ecdh_public_key_jwk,
    v_challenge.ecdh_fingerprint,v_challenge.signing_public_key_jwk,
    v_challenge.signing_fingerprint,1,v_label,'trusted',1,
    clock_timestamp(),clock_timestamp()
  );

  INSERT INTO public.e2ee_device_audit(
    account_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,v_challenge.device_id,'recovery_trusted',v_challenge.ecdh_fingerprint
  );

  RETURN 'trusted';
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_reset_device_trust(
  p_account_id uuid,
  p_device_id text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
  v_target public.e2ee_devices%ROWTYPE;
  v_other record;
BEGIN
  IF p_account_id IS NULL OR p_device_id !~ '^[A-Za-z0-9_-]{16,128}$' THEN
    RAISE EXCEPTION 'Device trust reset rejected' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text,73191));

  SELECT * INTO v_target
  FROM public.e2ee_devices
  WHERE account_id=p_account_id AND device_id=p_device_id
  FOR UPDATE;

  IF NOT FOUND OR v_target.status<>'pending' THEN
    RAISE EXCEPTION 'Only a pending device can reset device trust'
      USING ERRCODE='42501';
  END IF;

  -- Revoke every other device first, auditing each one. Their private keys
  -- can no longer be used for new encrypted messages; peers stop encrypting
  -- to them once the directory refreshes.
  FOR v_other IN
    SELECT device_id,fingerprint FROM public.e2ee_devices
    WHERE account_id=p_account_id AND device_id<>p_device_id
      AND status IN ('trusted','pending')
    FOR UPDATE
  LOOP
    UPDATE public.e2ee_devices
    SET status='revoked',revoked_at=clock_timestamp()
    WHERE account_id=p_account_id AND device_id=v_other.device_id;
    INSERT INTO public.e2ee_device_audit(
      account_id,actor_device_id,target_device_id,event,key_fingerprint
    ) VALUES (
      p_account_id,p_device_id,v_other.device_id,'revoked',v_other.fingerprint
    );
  END LOOP;

  UPDATE public.e2ee_devices
  SET status='trusted',approved_at=clock_timestamp(),
      last_seen_at=clock_timestamp()
  WHERE account_id=p_account_id AND device_id=p_device_id;

  -- Destroy recovery material: the old kit must not restore or trust any
  -- device after a reset. Challenges/authorities reference backups, so
  -- delete them before the backups themselves.
  DELETE FROM public.e2ee_recovery_challenges WHERE account_id=p_account_id;
  DELETE FROM public.e2ee_recovery_authorities WHERE account_id=p_account_id;
  DELETE FROM public.e2ee_recovery_backups WHERE account_id=p_account_id;

  INSERT INTO public.e2ee_device_audit(
    account_id,actor_device_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,p_device_id,p_device_id,'trust_reset',v_target.fingerprint
  );

  RETURN 'trusted';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.e2ee_reset_device_trust(uuid,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_finalize_recovery(uuid,uuid,text,boolean,text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_reset_device_trust(uuid,text)
  TO service_role;

COMMIT;
