-- Auto-backup empty-overwrite guard.
--
-- Production proof failure: a restored/reinstalled device snapshotted
-- zero message keys and flipped the pointer over the non-empty
-- recovery point; restore then returned the empty current version.
-- Key counts are AAD-bound envelope metadata (ciphertext length already
-- approximates them); the server still never sees plaintext or keys.
-- Legacy snapshots have NULL counts and are treated as potentially
-- non-empty: an empty snapshot may not replace them.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.e2ee_auto_backup_snapshots
  ADD COLUMN IF NOT EXISTS message_key_count integer
    CHECK (message_key_count IS NULL OR message_key_count >= 0),
  ADD COLUMN IF NOT EXISTS group_key_count integer
    CHECK (group_key_count IS NULL OR group_key_count >= 0);
ALTER TABLE public.e2ee_auto_backup_current
  ADD COLUMN IF NOT EXISTS message_key_count integer
    CHECK (message_key_count IS NULL OR message_key_count >= 0),
  ADD COLUMN IF NOT EXISTS group_key_count integer
    CHECK (group_key_count IS NULL OR group_key_count >= 0);

-- Envelope shape: counts required on new snapshots; the mirror table
-- also accepts the legacy count-less v2 envelope already stored there.
ALTER TABLE public.e2ee_auto_backup_snapshots
  DROP CONSTRAINT IF EXISTS e2ee_auto_backup_snapshot_envelope_shape;
ALTER TABLE public.e2ee_auto_backup_snapshots
  ADD CONSTRAINT e2ee_auto_backup_snapshot_envelope_shape CHECK (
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
    AND (
      (message_key_count IS NULL AND group_key_count IS NULL
       AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb)
      OR
      (message_key_count IS NOT NULL AND group_key_count IS NOT NULL
       AND (envelope->>'messageKeyCount')::integer = message_key_count
       AND (envelope->>'groupKeyCount')::integer = group_key_count
       AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','messageKeyCount','groupKeyCount','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb)
    )
  );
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
      ((envelope->>'version')::integer = 1
       AND envelope->>'kdf' = 'HKDF-SHA-256'
       AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','kdf','cipher','salt','nonce','ciphertext'] = '{}'::jsonb)
      OR
      ((envelope->>'version')::integer = 2
       AND envelope->>'kdf' = 'PBKDF2-HMAC-SHA-256'
       AND (envelope->>'kdfIterations')::integer BETWEEN 100000 AND 2000000
       AND (envelope->>'snapshotVersion')::bigint >= 1
       AND envelope->>'writerDeviceId' ~ '^[A-Za-z0-9_-]{16,128}$'
       AND (
         envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb
         OR
         ((envelope->>'messageKeyCount')::integer >= 0
          AND (envelope->>'groupKeyCount')::integer >= 0
          AND envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','messageKeyCount','groupKeyCount','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] = '{}'::jsonb)
       ))
    )
  );

DROP FUNCTION IF EXISTS public.e2ee_store_auto_backup(uuid,uuid,integer,jsonb,integer,text,boolean);

CREATE OR REPLACE FUNCTION public.e2ee_store_auto_backup(
  p_account_id uuid, p_backup_id uuid, p_key_version integer,
  p_envelope jsonb, p_envelope_bytes integer, p_checksum text,
  p_flip_pointer boolean, p_message_key_count integer,
  p_group_key_count integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_snapshot_version bigint;
  v_writer text;
  v_current public.e2ee_auto_backup_current%ROWTYPE;
  v_identical boolean := false;
  v_current_total integer;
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
     OR p_message_key_count IS NULL OR p_message_key_count < 0
     OR p_group_key_count IS NULL OR p_group_key_count < 0
     OR (p_envelope->>'messageKeyCount')::integer IS DISTINCT FROM p_message_key_count
     OR (p_envelope->>'groupKeyCount')::integer IS DISTINCT FROM p_group_key_count
     OR p_envelope - ARRAY['format','version','accountId','backupId','keyVersion','snapshotVersion','writerDeviceId','messageKeyCount','groupKeyCount','kdf','kdfIterations','cipher','salt','nonce','ciphertext'] <> '{}'::jsonb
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

  -- Empty never replaces non-empty (or unknown-count legacy): a fresh
  -- or unrestored device snapshot with zero keys must not flip over,
  -- or be stored where retention could evict, the recovery point.
  IF p_message_key_count + p_group_key_count = 0
     AND v_current.account_id IS NOT NULL
     AND NOT (v_current.backup_id = p_backup_id
              AND v_current.snapshot_version = v_snapshot_version)
     AND (v_current.message_key_count IS NULL
          OR v_current.group_key_count IS NULL
          OR v_current.message_key_count + v_current.group_key_count > 0) THEN
    RAISE EXCEPTION 'auto_backup_empty: empty snapshot cannot replace the existing encrypted backup'
      USING ERRCODE='42501';
  END IF;

  INSERT INTO public.e2ee_auto_backup_snapshots(
    account_id, backup_id, key_version, snapshot_version, writer_device_id,
    envelope, envelope_bytes, ciphertext_checksum,
    message_key_count, group_key_count
  ) VALUES (
    p_account_id, p_backup_id, p_key_version, v_snapshot_version, v_writer,
    p_envelope, p_envelope_bytes, p_checksum,
    p_message_key_count, p_group_key_count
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
      account_id, backup_id, key_version, snapshot_version, writer_device_id,
      message_key_count, group_key_count, updated_at
    ) VALUES (
      p_account_id, p_backup_id, p_key_version, v_snapshot_version, v_writer,
      p_message_key_count, p_group_key_count, clock_timestamp()
    )
    ON CONFLICT (account_id) DO UPDATE SET
      backup_id = EXCLUDED.backup_id,
      key_version = EXCLUDED.key_version,
      snapshot_version = EXCLUDED.snapshot_version,
      writer_device_id = EXCLUDED.writer_device_id,
      message_key_count = EXCLUDED.message_key_count,
      group_key_count = EXCLUDED.group_key_count,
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
    )
    AND s.snapshot_version IS DISTINCT FROM (
      SELECT s3.snapshot_version FROM public.e2ee_auto_backup_snapshots s3
      WHERE s3.account_id = p_account_id AND s3.backup_id = p_backup_id
        AND COALESCE(s3.message_key_count, 0) + COALESCE(s3.group_key_count, 0) > 0
      ORDER BY s3.snapshot_version DESC LIMIT 1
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
  v_current public.e2ee_auto_backup_current%ROWTYPE;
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
  SELECT * INTO v_current FROM public.e2ee_auto_backup_current
  WHERE account_id = p_account_id FOR UPDATE;
  IF COALESCE(v_snapshot.message_key_count, 0)
       + COALESCE(v_snapshot.group_key_count, 0) = 0
     AND v_current.account_id IS NOT NULL
     AND NOT (v_current.backup_id = p_backup_id
              AND v_current.snapshot_version = p_snapshot_version)
     AND (v_current.message_key_count IS NULL
          OR v_current.group_key_count IS NULL
          OR v_current.message_key_count + v_current.group_key_count > 0) THEN
    RAISE EXCEPTION 'auto_backup_empty: empty snapshot cannot replace the existing encrypted backup'
      USING ERRCODE='42501';
  END IF;
  INSERT INTO public.e2ee_auto_backup_current(
    account_id, backup_id, key_version, snapshot_version, writer_device_id,
    message_key_count, group_key_count, updated_at
  ) VALUES (
    p_account_id, p_backup_id, v_snapshot.key_version, p_snapshot_version,
    v_snapshot.writer_device_id, v_snapshot.message_key_count,
    v_snapshot.group_key_count, clock_timestamp()
  )
  ON CONFLICT (account_id) DO UPDATE SET
    backup_id = EXCLUDED.backup_id,
    key_version = EXCLUDED.key_version,
    snapshot_version = EXCLUDED.snapshot_version,
    writer_device_id = EXCLUDED.writer_device_id,
    message_key_count = EXCLUDED.message_key_count,
    group_key_count = EXCLUDED.group_key_count,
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

REVOKE ALL ON FUNCTION public.e2ee_store_auto_backup(uuid,uuid,integer,jsonb,integer,text,boolean,integer,integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.e2ee_flip_auto_backup_pointer(uuid,uuid,bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_store_auto_backup(uuid,uuid,integer,jsonb,integer,text,boolean,integer,integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.e2ee_flip_auto_backup_pointer(uuid,uuid,bigint)
  TO service_role;

COMMIT;
