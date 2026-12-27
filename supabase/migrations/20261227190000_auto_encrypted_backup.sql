-- Automatic encrypted backup + recovery code.
--
-- The server stores only opaque AES-256-GCM snapshot envelopes encrypted
-- client-side under a PBKDF2 key derived from the user's recovery code.
-- It never receives the code, the derived key, message plaintext or
-- unwrapped private/content keys, and it cannot test code guesses.
--
-- Atomicity: every snapshot is a new immutable row; the current pointer
-- flips to it in the same transaction that inserts it and verifies the
-- ciphertext checksum, so an interrupted upload can never destroy the
-- last valid recovery point. The previous snapshot version is retained
-- (last 3 per generation) for fallback if the latest is ever corrupted.
-- A mirror row in e2ee_recovery_backups keeps the existing recovery
-- authority / challenge / finalize flow working unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Allow the v2 automatic-backup envelope in the mirror table alongside
-- the v1 recovery-kit envelope. Exact key sets only: no smuggled fields.
ALTER TABLE public.e2ee_recovery_backups
  DROP CONSTRAINT IF EXISTS e2ee_recovery_backup_envelope_shape;
ALTER TABLE public.e2ee_recovery_backups
  ADD CONSTRAINT e2ee_recovery_backup_envelope_shape CHECK (
    envelope->>'format' = 'freeupper-e2ee-backup'
    AND envelope->>'cipher' = 'AES-256-GCM'
    AND envelope->>'accountId' = account_id::text
    AND envelope->>'backupId' = backup_id::text
    AND (envelope->>'keyVersion')::integer = key_version
    AND envelope->>'salt' ~ '^[A-Za-z0-9_-]{43}$'
    AND envelope->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'
    AND envelope->>'ciphertext' ~ '^[A-Za-z0-9_-]+$'
    AND (
      (
        (envelope->>'version')::integer = 1
        AND envelope->>'kdf' = 'HKDF-SHA-256'
        AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','kdf','cipher','salt','nonce','ciphertext'] = '{}'::jsonb
      ) OR (
        (envelope->>'version')::integer = 2
        AND envelope->>'kdf' = 'PBKDF2-HMAC-SHA-256'
        AND (envelope->>'kdfIterations')::integer BETWEEN 100000 AND 2000000
        AND (envelope->>'snapshotVersion')::bigint >= 1
        AND envelope->>'writerDeviceId' ~ '^[A-Za-z0-9_-]{16,128}$'
        AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb
      )
    )
  );

CREATE TABLE IF NOT EXISTS public.e2ee_auto_backup_snapshots (
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  snapshot_version bigint NOT NULL CHECK (snapshot_version > 0),
  writer_device_id text NOT NULL CHECK (writer_device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
  envelope_bytes integer NOT NULL CHECK (envelope_bytes BETWEEN 1 AND 6000000),
  ciphertext_checksum text NOT NULL CHECK (ciphertext_checksum ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, backup_id, snapshot_version),
  CONSTRAINT e2ee_auto_backup_snapshot_envelope_shape CHECK (
    envelope->>'format' = 'freeupper-e2ee-backup'
    AND (envelope->>'version')::integer = 2
    AND envelope->>'kdf' = 'PBKDF2-HMAC-SHA-256'
    AND (envelope->>'kdfIterations')::integer BETWEEN 100000 AND 2000000
    AND envelope->>'cipher' = 'AES-256-GCM'
    AND envelope->>'accountId' = account_id::text
    AND envelope->>'backupId' = backup_id::text
    AND (envelope->>'keyVersion')::integer = key_version
    AND (envelope->>'snapshotVersion')::bigint = snapshot_version
    AND envelope->>'writerDeviceId' = writer_device_id
    AND envelope->>'salt' ~ '^[A-Za-z0-9_-]{43}$'
    AND envelope->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'
    AND envelope->>'ciphertext' ~ '^[A-Za-z0-9_-]+$'
    AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb
  )
);

CREATE TABLE IF NOT EXISTS public.e2ee_auto_backup_current (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  backup_id uuid NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  snapshot_version bigint NOT NULL CHECK (snapshot_version > 0),
  writer_device_id text NOT NULL CHECK (writer_device_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS public.e2ee_recovery_restore_attempts (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  window_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.e2ee_auto_backup_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_auto_backup_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_auto_backup_current ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_auto_backup_current FORCE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_restore_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.e2ee_recovery_restore_attempts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_auto_backup_snapshots,
  public.e2ee_auto_backup_current,
  public.e2ee_recovery_restore_attempts
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.e2ee_auto_backup_snapshots,
  public.e2ee_auto_backup_current,
  public.e2ee_recovery_restore_attempts
  TO service_role;

-- Store one immutable snapshot and, when p_flip_pointer, flip the current
-- pointer to it in the same transaction after checksum verification.
-- Setup/regenerate stores with p_flip_pointer=false first, registers the
-- recovery authority, then flips via e2ee_flip_auto_backup_pointer, so an
-- interruption never leaves pointer and authority pointing at different
-- generations as the only recovery point.
CREATE OR REPLACE FUNCTION public.e2ee_store_auto_backup(
  p_account_id uuid, p_backup_id uuid, p_key_version integer,
  p_envelope jsonb, p_envelope_bytes integer, p_checksum text,
  p_flip_pointer boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_snapshot_version bigint;
  v_writer text;
  v_current public.e2ee_auto_backup_current%ROWTYPE;
  v_identical boolean := false;
BEGIN
  IF p_account_id IS NULL OR p_backup_id IS NULL OR p_key_version < 1
     OR p_envelope_bytes NOT BETWEEN 1 AND 6000000
     OR jsonb_typeof(p_envelope) <> 'object'
     OR p_envelope->>'format' <> 'freeupper-e2ee-backup'
     OR (p_envelope->>'version')::integer IS DISTINCT FROM 2
     OR p_envelope->>'accountId' <> p_account_id::text
     OR p_envelope->>'backupId' <> p_backup_id::text
     OR (p_envelope->>'keyVersion')::integer IS DISTINCT FROM p_key_version
     OR p_envelope->>'kdf' <> 'PBKDF2-HMAC-SHA-256'
     OR (p_envelope->>'kdfIterations')::integer NOT BETWEEN 100000 AND 2000000
     OR p_envelope->>'cipher' <> 'AES-256-GCM'
     OR p_envelope->>'salt' !~ '^[A-Za-z0-9_-]{43}$'
     OR p_envelope->>'nonce' !~ '^[A-Za-z0-9_-]{16}$'
     OR p_envelope->>'ciphertext' !~ '^[A-Za-z0-9_-]+$'
     OR p_envelope->>'writerDeviceId' !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] <> '{}'::jsonb
     OR p_checksum !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid automatic encrypted backup envelope' USING ERRCODE='22023';
  END IF;
  v_snapshot_version := (p_envelope->>'snapshotVersion')::bigint;
  v_writer := p_envelope->>'writerDeviceId';
  IF v_snapshot_version < 1 THEN
    RAISE EXCEPTION 'Invalid automatic encrypted backup envelope' USING ERRCODE='22023';
  END IF;
  -- Integrity: the checksum must match the ciphertext actually received.
  IF encode(sha256(convert_to(p_envelope->>'ciphertext', 'UTF8')), 'hex') <> p_checksum THEN
    RAISE EXCEPTION 'Automatic encrypted backup checksum mismatch' USING ERRCODE='22023';
  END IF;
  -- The writer must be a currently trusted device of this account; a
  -- revoked or pending device cannot write or overwrite a backup.
  IF NOT EXISTS (
    SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id = p_account_id
      AND d.device_id = v_writer
      AND d.status = 'trusted'
  ) THEN
    RAISE EXCEPTION 'Trusted device authorization required' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73194));

  SELECT * INTO v_current FROM public.e2ee_auto_backup_current
  WHERE account_id = p_account_id FOR UPDATE;

  -- Exact retry of an already-stored snapshot (lost response) is
  -- idempotent even when it is the current version.
  SELECT EXISTS (
    SELECT 1 FROM public.e2ee_auto_backup_snapshots s
    WHERE s.account_id = p_account_id AND s.backup_id = p_backup_id
      AND s.snapshot_version = v_snapshot_version
      AND s.envelope = p_envelope AND s.ciphertext_checksum = p_checksum
  ) INTO v_identical;

  IF p_flip_pointer AND NOT v_identical AND v_current.account_id IS NOT NULL
     AND v_current.backup_id = p_backup_id
     AND v_snapshot_version <= v_current.snapshot_version THEN
    RAISE EXCEPTION 'auto_backup_stale: snapshot version is not newer than the current backup'
      USING ERRCODE='42501';
  END IF;
  IF p_flip_pointer AND NOT v_identical AND v_current.account_id IS NOT NULL
     AND v_current.backup_id <> p_backup_id THEN
    -- A generation change must go through setup (store, register
    -- authority, flip); an automatic snapshot from a stale generation
    -- must never silently replace the current recovery point.
    RAISE EXCEPTION 'auto_backup_stale: backup generation changed; enter the new recovery code'
      USING ERRCODE='42501';
  END IF;

  INSERT INTO public.e2ee_auto_backup_snapshots(
    account_id, backup_id, key_version, snapshot_version, writer_device_id,
    envelope, envelope_bytes, ciphertext_checksum
  ) VALUES (
    p_account_id, p_backup_id, p_key_version, v_snapshot_version, v_writer,
    p_envelope, p_envelope_bytes, p_checksum
  )
  ON CONFLICT (account_id, backup_id, snapshot_version) DO NOTHING;
  IF NOT FOUND THEN
    -- Idempotent retry only when the stored snapshot is identical.
    IF NOT EXISTS (
      SELECT 1 FROM public.e2ee_auto_backup_snapshots s
      WHERE s.account_id = p_account_id AND s.backup_id = p_backup_id
        AND s.snapshot_version = v_snapshot_version
        AND s.envelope = p_envelope AND s.ciphertext_checksum = p_checksum
    ) THEN
      RAISE EXCEPTION 'auto_backup_stale: snapshot version already exists with different content'
        USING ERRCODE='42501';
    END IF;
  END IF;

  -- Mirror for the existing authority/challenge/finalize flow.
  INSERT INTO public.e2ee_recovery_backups(
    account_id, backup_id, key_version, envelope, envelope_bytes, updated_at
  ) VALUES (
    p_account_id, p_backup_id, p_key_version, p_envelope, p_envelope_bytes,
    clock_timestamp()
  )
  ON CONFLICT (account_id, backup_id) DO UPDATE SET
    key_version = EXCLUDED.key_version,
    envelope = EXCLUDED.envelope,
    envelope_bytes = EXCLUDED.envelope_bytes,
    updated_at = clock_timestamp()
  WHERE p_flip_pointer
     OR public.e2ee_recovery_backups.key_version < EXCLUDED.key_version;

  IF p_flip_pointer THEN
    INSERT INTO public.e2ee_auto_backup_current(
      account_id, backup_id, key_version, snapshot_version, writer_device_id, updated_at
    ) VALUES (
      p_account_id, p_backup_id, p_key_version, v_snapshot_version, v_writer,
      clock_timestamp()
    )
    ON CONFLICT (account_id) DO UPDATE SET
      backup_id = EXCLUDED.backup_id,
      key_version = EXCLUDED.key_version,
      snapshot_version = EXCLUDED.snapshot_version,
      writer_device_id = EXCLUDED.writer_device_id,
      updated_at = clock_timestamp();
  END IF;

  -- Retain the last 3 snapshots of this generation; never delete the
  -- snapshot the pointer currently references.
  DELETE FROM public.e2ee_auto_backup_snapshots s
  WHERE s.account_id = p_account_id AND s.backup_id = p_backup_id
    AND s.snapshot_version NOT IN (
      SELECT s2.snapshot_version FROM public.e2ee_auto_backup_snapshots s2
      WHERE s2.account_id = p_account_id AND s2.backup_id = p_backup_id
      ORDER BY s2.snapshot_version DESC LIMIT 3
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.e2ee_auto_backup_current c
      WHERE c.account_id = p_account_id AND c.backup_id = s.backup_id
        AND c.snapshot_version = s.snapshot_version
    );
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_flip_auto_backup_pointer(
  p_account_id uuid, p_backup_id uuid, p_snapshot_version bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_snapshot public.e2ee_auto_backup_snapshots%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73194));
  SELECT * INTO v_snapshot FROM public.e2ee_auto_backup_snapshots
  WHERE account_id = p_account_id AND backup_id = p_backup_id
    AND snapshot_version = p_snapshot_version
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Automatic encrypted backup snapshot not found' USING ERRCODE='42501';
  END IF;
  IF encode(sha256(convert_to(v_snapshot.envelope->>'ciphertext', 'UTF8')), 'hex')
       <> v_snapshot.ciphertext_checksum THEN
    RAISE EXCEPTION 'Automatic encrypted backup checksum mismatch' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.e2ee_auto_backup_current(
    account_id, backup_id, key_version, snapshot_version, writer_device_id, updated_at
  ) VALUES (
    p_account_id, p_backup_id, v_snapshot.key_version, p_snapshot_version,
    v_snapshot.writer_device_id, clock_timestamp()
  )
  ON CONFLICT (account_id) DO UPDATE SET
    backup_id = EXCLUDED.backup_id,
    key_version = EXCLUDED.key_version,
    snapshot_version = EXCLUDED.snapshot_version,
    writer_device_id = EXCLUDED.writer_device_id,
    updated_at = clock_timestamp();
  -- Mirror the flipped envelope for authority/challenge/finalize.
  INSERT INTO public.e2ee_recovery_backups(
    account_id, backup_id, key_version, envelope, envelope_bytes, updated_at
  ) VALUES (
    p_account_id, p_backup_id, v_snapshot.key_version, v_snapshot.envelope,
    v_snapshot.envelope_bytes, clock_timestamp()
  )
  ON CONFLICT (account_id, backup_id) DO UPDATE SET
    key_version = EXCLUDED.key_version,
    envelope = EXCLUDED.envelope,
    envelope_bytes = EXCLUDED.envelope_bytes,
    updated_at = clock_timestamp();
  RETURN true;
END;
$function$;

-- Server-side restore-attempt rate limit. The recovery code is never
-- sent to the server, so this bounds online abuse/DoS around restore;
-- offline guessing is bounded by the 160-bit code + PBKDF2.
CREATE OR REPLACE FUNCTION public.e2ee_record_recovery_restore_attempt(
  p_account_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_row public.e2ee_recovery_restore_attempts%ROWTYPE;
  v_max integer := 10;
  v_window interval := interval '1 hour';
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'Invalid restore attempt' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 73195));
  SELECT * INTO v_row FROM public.e2ee_recovery_restore_attempts
  WHERE account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_row.window_started_at <= clock_timestamp() - v_window THEN
    INSERT INTO public.e2ee_recovery_restore_attempts(
      account_id, window_started_at, attempt_count, last_attempt_at
    ) VALUES (p_account_id, clock_timestamp(), 1, clock_timestamp())
    ON CONFLICT (account_id) DO UPDATE SET
      window_started_at = clock_timestamp(), attempt_count = 1,
      last_attempt_at = clock_timestamp();
    RETURN jsonb_build_object('allowed', true, 'attempts', 1,
      'retry_after_seconds', 0);
  END IF;
  IF v_row.attempt_count >= v_max THEN
    RETURN jsonb_build_object('allowed', false,
      'attempts', v_row.attempt_count,
      'retry_after_seconds',
        GREATEST(1, ceil(extract(epoch FROM
          (v_row.window_started_at + v_window - clock_timestamp())))::integer));
  END IF;
  UPDATE public.e2ee_recovery_restore_attempts
  SET attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp()
  WHERE account_id = p_account_id;
  RETURN jsonb_build_object('allowed', true,
    'attempts', v_row.attempt_count + 1, 'retry_after_seconds', 0);
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_store_auto_backup(uuid,uuid,integer,jsonb,integer,text,boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.e2ee_flip_auto_backup_pointer(uuid,uuid,bigint)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.e2ee_record_recovery_restore_attempt(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_store_auto_backup(uuid,uuid,integer,jsonb,integer,text,boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_flip_auto_backup_pointer(uuid,uuid,bigint)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_record_recovery_restore_attempt(uuid)
  TO service_role;

-- Trust reset must also destroy automatic-backup material so the old
-- recovery code stops working (same function as the WhatsApp-style trust
-- migration, plus the three deletes above the audit insert).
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
  DELETE FROM public.e2ee_auto_backup_current WHERE account_id=p_account_id;
  DELETE FROM public.e2ee_auto_backup_snapshots WHERE account_id=p_account_id;
  DELETE FROM public.e2ee_recovery_restore_attempts WHERE account_id=p_account_id;

  INSERT INTO public.e2ee_device_audit(
    account_id,actor_device_id,target_device_id,event,key_fingerprint
  ) VALUES (
    p_account_id,p_device_id,p_device_id,'trust_reset',v_target.fingerprint
  );

  RETURN 'trusted';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_reset_device_trust(uuid,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_reset_device_trust(uuid,text)
  TO service_role;

COMMIT;
