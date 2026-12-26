-- Opaque, owner-scoped E2EE recovery envelopes.
-- The server stores only the recovery-kit-encrypted envelope. It never receives
-- the recovery kit, plaintext messages, or unwrapped content/private keys.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.e2ee_recovery_backups (
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
  envelope_bytes integer NOT NULL CHECK (envelope_bytes BETWEEN 1 AND 6000000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, backup_id),
  CONSTRAINT e2ee_recovery_backup_envelope_shape CHECK (
    envelope->>'format' = 'freeupper-e2ee-backup'
    AND (envelope->>'version')::integer = 1
    AND envelope->>'kdf' = 'HKDF-SHA-256'
    AND envelope->>'cipher' = 'AES-256-GCM'
    AND envelope->>'accountId' = account_id::text
    AND envelope->>'backupId' = backup_id::text
    AND (envelope->>'keyVersion')::integer = key_version
    AND envelope->>'salt' ~ '^[A-Za-z0-9_-]{43}$'
    AND envelope->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'
    AND envelope->>'ciphertext' ~ '^[A-Za-z0-9_-]+$'
    AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','kdf','cipher','salt','nonce','ciphertext'] = '{}'::jsonb
  )
);

ALTER TABLE public.e2ee_recovery_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_backups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_recovery_backups FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.e2ee_recovery_backups TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_store_recovery_backup(
  p_account_id uuid, p_backup_id uuid, p_key_version integer,
  p_envelope jsonb, p_envelope_bytes integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_existing integer; v_existing_envelope jsonb; v_existing_bytes integer;
BEGIN
  IF p_account_id IS NULL OR p_backup_id IS NULL OR p_key_version < 1
     OR p_envelope_bytes NOT BETWEEN 1 AND 6000000
     OR jsonb_typeof(p_envelope) <> 'object'
     OR p_envelope->>'format' <> 'freeupper-e2ee-backup'
     OR p_envelope->>'accountId' <> p_account_id::text
     OR p_envelope->>'backupId' <> p_backup_id::text
     OR (p_envelope->>'keyVersion')::integer IS DISTINCT FROM p_key_version
     OR p_envelope->>'kdf' <> 'HKDF-SHA-256'
     OR p_envelope->>'cipher' <> 'AES-256-GCM'
     OR p_envelope->>'salt' !~ '^[A-Za-z0-9_-]{43}$'
     OR p_envelope->>'nonce' !~ '^[A-Za-z0-9_-]{16}$'
     OR p_envelope->>'ciphertext' !~ '^[A-Za-z0-9_-]+$'
     OR p_envelope - ARRAY['format','version','accountId','backupId','keyVersion','kdf','cipher','salt','nonce','ciphertext'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Invalid encrypted recovery envelope' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text || ':' || p_backup_id::text, 73193));
  SELECT key_version,envelope,envelope_bytes
    INTO v_existing,v_existing_envelope,v_existing_bytes
    FROM public.e2ee_recovery_backups
    WHERE account_id=p_account_id AND backup_id=p_backup_id
    FOR UPDATE;
  IF FOUND THEN
    IF p_key_version < v_existing THEN
      RAISE EXCEPTION 'Recovery backup version rollback rejected' USING ERRCODE='42501';
    END IF;
    IF p_key_version = v_existing THEN
      IF p_envelope IS DISTINCT FROM v_existing_envelope OR
         p_envelope_bytes IS DISTINCT FROM v_existing_bytes THEN
        RAISE EXCEPTION 'Recovery backup version is immutable' USING ERRCODE='42501';
      END IF;
      RETURN true;
    END IF;
  END IF;

  INSERT INTO public.e2ee_recovery_backups(
    account_id, backup_id, key_version, envelope, envelope_bytes, updated_at
  ) VALUES (
    p_account_id, p_backup_id, p_key_version, p_envelope, p_envelope_bytes, clock_timestamp()
  )
  ON CONFLICT (account_id, backup_id) DO UPDATE SET
    key_version=EXCLUDED.key_version,
    envelope=EXCLUDED.envelope,
    envelope_bytes=EXCLUDED.envelope_bytes,
    updated_at=clock_timestamp();
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_store_recovery_backup(uuid,uuid,integer,jsonb,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_store_recovery_backup(uuid,uuid,integer,jsonb,integer) TO service_role;

COMMIT;
