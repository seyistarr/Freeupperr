-- Default end-to-end encryption, phase 1: private 1:1 text only.
--
-- Encryption is on by default for every 1:1 conversation. There is no opt-in,
-- consent, or rollout allowlist. Devices are trusted automatically when they
-- register with a bound signing key; the optional recovery kit in Settings is
-- the only user-facing encryption surface. Group chats, notes, media, voice,
-- polls and documents keep their existing (plaintext) paths until later
-- phases; this migration must not break them.
--
-- Internal order matters:
--   1. auto-trust register RPCs
--   2. promote pending bound devices
--   3. conversation guard (auto-enable 1:1, force off group/note)
--   4. message guard narrowed to 1:1 text + payload envelope minimum 1
--   5. backfill e2ee_enabled for existing 1:1 conversations
--   6. consent RPC becomes a compatibility stub
--   7. drop the rollout allowlist and consent tables
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. Auto-trust on registration. A newly registered device is trusted
--    immediately (approved_at set unconditionally), whether or not the
--    account already has devices, and even if every existing row is revoked.
--    Validation, the per-account advisory lock, duplicate rejection and the
--    audit row are unchanged. Trust now comes from the authenticated session
--    plus possession proofs verified by the e2ee-devices handler; approval by
--    another device is only a legacy path for unbound pending devices.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.e2ee_register_device(
  p_account_id uuid, p_device_id text, p_public_key_jwk jsonb,
  p_fingerprint text, p_label text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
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
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,label,
    status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,p_label,'trusted',
    clock_timestamp(),clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
  VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN 'trusted';
END;
$function$;

CREATE OR REPLACE FUNCTION public.e2ee_register_device_bound(
  p_account_id uuid,p_device_id text,p_public_key_jwk jsonb,p_fingerprint text,
  p_signing_public_key_jwk jsonb,p_signing_fingerprint text,p_label text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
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
  INSERT INTO public.e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
    signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at,last_seen_at)
  VALUES(p_account_id,p_device_id,p_public_key_jwk,p_fingerprint,
    p_signing_public_key_jwk,p_signing_fingerprint,1,p_label,'trusted',
    clock_timestamp(),clock_timestamp());
  INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
    VALUES(p_account_id,p_device_id,'registered',p_fingerprint);
  RETURN 'trusted';
END;
$function$;

REVOKE ALL ON FUNCTION public.e2ee_register_device(uuid,text,jsonb,text,text),
  public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.e2ee_register_device(uuid,text,jsonb,text,text),
  public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Promote devices that were left pending by the old approval model, but
--    only when they have a bound signing key. An unbound pending device stays
--    pending: promoting it would poison conversation device lookups, which
--    require a valid signing JWK on every trusted row they return.
-- ---------------------------------------------------------------------------
WITH promoted AS (
  UPDATE public.e2ee_devices
     SET status='trusted', approved_at=clock_timestamp(),
         last_seen_at=clock_timestamp()
   WHERE status='pending'
     AND signing_public_key_jwk IS NOT NULL
     AND signing_fingerprint IS NOT NULL
  RETURNING account_id, device_id, fingerprint
)
INSERT INTO public.e2ee_device_audit(account_id,target_device_id,event,key_fingerprint)
SELECT account_id, device_id, 'approved', fingerprint FROM promoted;

-- ---------------------------------------------------------------------------
-- 3. Conversation guard. A 1:1 shape (not group, not note, two distinct
--    participants) is encrypted by default: auto-enabled on INSERT and on any
--    guarded UPDATE that produces that shape. Group/note inserts have the
--    flag forced off instead of failing creation. Participants/type of an
--    encrypted conversation are immutable and encryption cannot be disabled.
--    The column default stays false so group/note creation is unaffected.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_private boolean;
BEGIN
  v_private := NOT COALESCE(NEW.is_group,false) AND NOT COALESCE(NEW.is_note,false)
    AND NEW.user1_id IS NOT NULL AND NEW.user2_id IS NOT NULL
    AND NEW.user1_id <> NEW.user2_id;
  IF TG_OP = 'UPDATE' AND OLD.e2ee_enabled IS TRUE AND (
    NEW.user1_id IS DISTINCT FROM OLD.user1_id OR
    NEW.user2_id IS DISTINCT FROM OLD.user2_id OR
    NEW.is_group IS DISTINCT FROM OLD.is_group OR
    NEW.is_note IS DISTINCT FROM OLD.is_note
  ) THEN
    RAISE EXCEPTION 'An encrypted conversation cannot change participants or type'
      USING ERRCODE='42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.e2ee_enabled IS TRUE AND NEW.e2ee_enabled IS NOT TRUE THEN
    RAISE EXCEPTION 'Private messaging encryption cannot be disabled'
      USING ERRCODE='42501';
  END IF;
  IF v_private THEN
    IF NEW.e2ee_enabled IS NOT TRUE THEN
      NEW.e2ee_enabled := true;
    END IF;
    NEW.e2ee_enabled_at := COALESCE(NEW.e2ee_enabled_at, clock_timestamp());
    NEW.e2ee_enabled_by := COALESCE(NEW.e2ee_enabled_by, auth.uid());
  ELSIF TG_OP = 'INSERT' THEN
    -- Group/note creation must never fail because of the encryption flag.
    NEW.e2ee_enabled := false;
    NEW.e2ee_enabled_at := NULL;
    NEW.e2ee_enabled_by := NULL;
  ELSIF NEW.e2ee_enabled IS TRUE THEN
    RAISE EXCEPTION 'End-to-end encryption is supported only for private 1:1 conversations'
      USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_conversation ON public.conversations;
CREATE TRIGGER guard_private_e2ee_conversation
BEFORE INSERT OR UPDATE OF e2ee_enabled,user1_id,user2_id,is_group,is_note ON public.conversations
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_conversation();

-- ---------------------------------------------------------------------------
-- 4a. Payload shape: a sender-only envelope set is valid. When the peer has
--     no device yet, the message is wrapped for the sender's devices only
--     (never plaintext) and re-wrapped for the peer later, so the minimum
--     drops from 2 envelopes to 1.
-- ---------------------------------------------------------------------------
ALTER TABLE public.messages
  DROP CONSTRAINT IF EXISTS messages_private_e2ee_payload_shape;
ALTER TABLE public.messages ADD CONSTRAINT messages_private_e2ee_payload_shape CHECK (
  (encryption_version IS NULL AND encrypted_payload IS NULL)
  OR
  (encryption_version = 1
   AND jsonb_typeof(encrypted_payload) = 'object'
   AND encrypted_payload->>'version' = '1'
   AND encrypted_payload->>'algorithm' = 'A256GCM'
   AND jsonb_typeof(encrypted_payload->'ciphertext') = 'string'
   AND jsonb_typeof(encrypted_payload->'nonce') = 'string'
   AND jsonb_typeof(encrypted_payload->'keyEnvelopes') = 'array'
   AND jsonb_array_length(encrypted_payload->'keyEnvelopes') BETWEEN 1 AND 100
   AND message_type = 'text'
   AND text IS NULL
   AND metadata = '{}'::jsonb
   AND media_url IS NULL
   AND thumbnail_url IS NULL
   AND media_urls IS NULL
   AND file_name IS NULL
   AND poll_data IS NULL
   AND link_previews IS NULL
   AND voice_duration IS NULL
   AND duration IS NULL
   AND latitude IS NULL
   AND longitude IS NULL
   AND is_system IS FALSE)
);

-- ---------------------------------------------------------------------------
-- 4b. Message guard, keyed on conversation shape rather than the flag.
--     INSERT: a text message in a 1:1 conversation must be v1 encrypted.
--     There is no is_system exemption (it is client-spoofable), so system
--     text rows are rejected in 1:1 too; clients suppress them there.
--     View-once text (message_type 'text' with metadata) is likewise
--     rejected until a later phase; clients block it with a clear message.
--     Media/voice/poll/document rows keep their existing path in phase 1.
--     UPDATE: a plaintext-text outcome in a 1:1 is rejected only for a
--     downgrade (the old row was encrypted) or when text/type/system/
--     conversation changed. Legacy plaintext rows therefore stay readable
--     and link-preview-only updates to them still work, while editing legacy
--     plaintext in place is rejected (clients re-encrypt on edit).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE v_user1 uuid; v_user2 uuid; v_group boolean; v_note boolean; v_private boolean;
BEGIN
  SELECT c.user1_id, c.user2_id, COALESCE(c.is_group,false), COALESCE(c.is_note,false)
    INTO v_user1, v_user2, v_group, v_note
    FROM public.conversations c WHERE c.id=NEW.conversation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation unavailable' USING ERRCODE='23503';
  END IF;
  v_private := NOT v_group AND NOT v_note
    AND v_user1 IS NOT NULL AND v_user2 IS NOT NULL AND v_user1 <> v_user2;
  IF NEW.encryption_version IS NOT NULL THEN
    IF NOT v_private OR NEW.encryption_version <> 1 OR
       jsonb_typeof(NEW.encrypted_payload) <> 'object' OR
       NEW.message_type IS DISTINCT FROM 'text' OR NEW.text IS NOT NULL OR
       NEW.metadata IS DISTINCT FROM '{}'::jsonb OR NEW.media_url IS NOT NULL OR
       NEW.thumbnail_url IS NOT NULL OR NEW.media_urls IS NOT NULL OR NEW.file_name IS NOT NULL OR
       NEW.poll_data IS NOT NULL OR NEW.link_previews IS NOT NULL OR NEW.voice_duration IS NOT NULL OR
       NEW.duration IS NOT NULL OR NEW.latitude IS NOT NULL OR NEW.longitude IS NOT NULL OR
       NEW.is_system IS TRUE THEN
      RAISE EXCEPTION 'Invalid private encrypted message payload' USING ERRCODE='22023';
    END IF;
  END IF;
  IF v_private AND (NEW.message_type = 'text' OR NEW.message_type IS NULL)
     AND NEW.encryption_version IS DISTINCT FROM 1 THEN
    IF TG_OP = 'INSERT'
       OR OLD.encryption_version = 1
       OR NEW.text IS DISTINCT FROM OLD.text
       OR NEW.message_type IS DISTINCT FROM OLD.message_type
       OR NEW.is_system IS DISTINCT FROM OLD.is_system
       OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN
      RAISE EXCEPTION 'Private 1:1 text messages must be end-to-end encrypted'
        USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_message ON public.messages;
CREATE TRIGGER guard_private_e2ee_message
BEFORE INSERT OR UPDATE OF conversation_id,sender_id,message_type,text,metadata,media_url,thumbnail_url,media_urls,file_name,
  poll_data,link_previews,voice_duration,duration,latitude,longitude,is_system,encryption_version,encrypted_payload
ON public.messages
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_message();

-- ---------------------------------------------------------------------------
-- 5. Backfill: every existing 1:1 conversation becomes encrypted. Legacy
--    plaintext rows inside them stay readable; only new text is encrypted.
-- ---------------------------------------------------------------------------
UPDATE public.conversations
   SET e2ee_enabled = true,
       e2ee_enabled_at = COALESCE(e2ee_enabled_at, clock_timestamp())
 WHERE COALESCE(is_group,false) = false
   AND COALESCE(is_note,false) = false
   AND user1_id IS NOT NULL AND user2_id IS NOT NULL AND user1_id <> user2_id
   AND e2ee_enabled IS NOT TRUE;

-- ---------------------------------------------------------------------------
-- 6. Consent is gone. Keep the RPC signature as a compatibility stub for
--    older clients: a valid 1:1 participant always gets true.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.consent_to_private_conversation_e2ee(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_user uuid := auth.uid(); v_user1 uuid; v_user2 uuid;
BEGIN
  IF v_user IS NULL OR p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated participant required' USING ERRCODE='42501';
  END IF;
  SELECT c.user1_id, c.user2_id INTO v_user1, v_user2
    FROM public.conversations c
   WHERE c.id=p_conversation_id AND COALESCE(c.is_group,false)=false
     AND COALESCE(c.is_note,false)=false
     AND c.user1_id IS NOT NULL AND c.user2_id IS NOT NULL
     AND c.user1_id <> c.user2_id;
  IF NOT FOUND OR v_user NOT IN (v_user1,v_user2) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. The rollout gate and consent records no longer exist.
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS public.private_e2ee_rollout_allowlist;
DROP TABLE IF EXISTS public.conversation_e2ee_consents;

COMMIT;
