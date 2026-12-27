-- Default end-to-end encryption, phase 2: group text.
--
-- Extends phase 1 (20261227090000) from private 1:1 text to group text.
-- Encryption is on by default for every group conversation
-- (is_group AND NOT is_note): no opt-in, consent, or allowlist, exactly as
-- for 1:1. Notes (is_note, with or without is_group) stay unencrypted and
-- keep their existing path. Media, voice, polls and documents keep their
-- existing (plaintext) paths until a later phase; this migration must not
-- break them in either 1:1 or group conversations.
--
-- Group membership lives in public.conversation_members and is deliberately
-- NOT frozen by the conversation guard: adding/removing members must stay
-- possible in an encrypted group. Only the conversation row's own shape
-- (user1_id/user2_id/is_group/is_note) is immutable once enabled. The
-- client wraps each message for the devices of the members current at send
-- time, so a removed member keeps only what was already wrapped for them
-- and a newly added member cannot read earlier ciphertext.
--
-- Internal order matters:
--   1. conversation guard (auto-enable 1:1 and group, force off note/other)
--   2. payload envelope cap 100 -> 500 (group fan-out)
--   3. message guard extended to group text
--   4. backfill e2ee_enabled for existing groups
--   5. service_role SELECT on conversation_members for the device directory
--
-- The consent RPC stub (consent_to_private_conversation_e2ee) is left
-- 1:1-only on purpose: nothing calls it for groups, and widening a
-- SECURITY DEFINER function is not needed for this phase. The e2ee-devices
-- handler's consent-conversation action does answer group members.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. Conversation guard. An encrypted shape is a 1:1 (not group, not note,
--    two distinct participants) OR a group that is not a note. Encrypted
--    shapes auto-enable on INSERT and on any guarded UPDATE that produces
--    that shape, cannot be disabled, and cannot change participants/type
--    once enabled. Note/other inserts have the flag forced off instead of
--    failing creation; enabling a note (or any non-encrypted shape) by
--    UPDATE is rejected. The column default stays false.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_private boolean; v_group boolean; v_encrypted boolean;
BEGIN
  v_private := NOT COALESCE(NEW.is_group,false) AND NOT COALESCE(NEW.is_note,false)
    AND NEW.user1_id IS NOT NULL AND NEW.user2_id IS NOT NULL
    AND NEW.user1_id <> NEW.user2_id;
  v_group := COALESCE(NEW.is_group,false) AND NOT COALESCE(NEW.is_note,false);
  v_encrypted := v_private OR v_group;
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
    RAISE EXCEPTION 'Messaging encryption cannot be disabled'
      USING ERRCODE='42501';
  END IF;
  IF v_encrypted THEN
    IF NEW.e2ee_enabled IS NOT TRUE THEN
      NEW.e2ee_enabled := true;
    END IF;
    NEW.e2ee_enabled_at := COALESCE(NEW.e2ee_enabled_at, clock_timestamp());
    NEW.e2ee_enabled_by := COALESCE(NEW.e2ee_enabled_by, auth.uid());
  ELSIF TG_OP = 'INSERT' THEN
    -- Note/other creation must never fail because of the encryption flag.
    NEW.e2ee_enabled := false;
    NEW.e2ee_enabled_at := NULL;
    NEW.e2ee_enabled_by := NULL;
  ELSIF NEW.e2ee_enabled IS TRUE THEN
    RAISE EXCEPTION 'End-to-end encryption is supported only for private 1:1 and group conversations'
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
-- 2. Payload shape: same v1 envelope as phase 1, but the keyEnvelopes cap
--    rises from 100 to 500 so a group message can be wrapped for every
--    current member's devices. The minimum stays 1 (sender-only wrap while
--    no other member has a device yet, re-wrapped later; never plaintext).
--    The e2ee-devices handler refuses directories over 500 trusted devices
--    with a clear error instead of letting the insert fail here.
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
   AND jsonb_array_length(encrypted_payload->'keyEnvelopes') BETWEEN 1 AND 500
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
-- 3. Message guard, keyed on conversation shape rather than the flag.
--    INSERT: a text message in a 1:1 or group conversation must be v1
--    encrypted. There is no is_system exemption (it is client-spoofable),
--    so system text rows are rejected in groups too; clients suppress
--    them there. View-once text (message_type 'text' with metadata) is
--    likewise rejected until a later phase; clients block it with a clear
--    message. Media/voice/poll/document rows keep their existing path.
--    UPDATE: a plaintext-text outcome in an encrypted shape is rejected
--    only for a downgrade (the old row was encrypted) or when
--    text/type/system/conversation changed. Legacy plaintext rows
--    therefore stay readable and link-preview-only updates to them still
--    work, while editing legacy plaintext in place is rejected (clients
--    re-encrypt on edit). Encrypted rows are valid in 1:1 and group
--    conversations only, never in notes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_private_e2ee_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE v_user1 uuid; v_user2 uuid; v_group boolean; v_note boolean;
        v_private boolean; v_encrypted boolean;
BEGIN
  SELECT c.user1_id, c.user2_id, COALESCE(c.is_group,false), COALESCE(c.is_note,false)
    INTO v_user1, v_user2, v_group, v_note
    FROM public.conversations c WHERE c.id=NEW.conversation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation unavailable' USING ERRCODE='23503';
  END IF;
  v_private := NOT v_group AND NOT v_note
    AND v_user1 IS NOT NULL AND v_user2 IS NOT NULL AND v_user1 <> v_user2;
  v_encrypted := v_private OR (v_group AND NOT v_note);
  IF NEW.encryption_version IS NOT NULL THEN
    IF NOT v_encrypted OR NEW.encryption_version <> 1 OR
       jsonb_typeof(NEW.encrypted_payload) <> 'object' OR
       NEW.message_type IS DISTINCT FROM 'text' OR NEW.text IS NOT NULL OR
       NEW.metadata IS DISTINCT FROM '{}'::jsonb OR NEW.media_url IS NOT NULL OR
       NEW.thumbnail_url IS NOT NULL OR NEW.media_urls IS NOT NULL OR NEW.file_name IS NOT NULL OR
       NEW.poll_data IS NOT NULL OR NEW.link_previews IS NOT NULL OR NEW.voice_duration IS NOT NULL OR
       NEW.duration IS NOT NULL OR NEW.latitude IS NOT NULL OR NEW.longitude IS NOT NULL OR
       NEW.is_system IS TRUE THEN
      RAISE EXCEPTION 'Invalid encrypted message payload' USING ERRCODE='22023';
    END IF;
  END IF;
  IF v_encrypted AND (NEW.message_type = 'text' OR NEW.message_type IS NULL)
     AND NEW.encryption_version IS DISTINCT FROM 1 THEN
    IF TG_OP = 'INSERT'
       OR OLD.encryption_version = 1
       OR NEW.text IS DISTINCT FROM OLD.text
       OR NEW.message_type IS DISTINCT FROM OLD.message_type
       OR NEW.is_system IS DISTINCT FROM OLD.is_system
       OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN
      RAISE EXCEPTION 'Text messages in this conversation must be end-to-end encrypted'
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
-- 4. Backfill: every existing group becomes encrypted. Legacy plaintext
--    rows inside them stay readable; only new text is encrypted. Notes
--    (including is_group + is_note rows) are untouched.
-- ---------------------------------------------------------------------------
UPDATE public.conversations
   SET e2ee_enabled = true,
       e2ee_enabled_at = COALESCE(e2ee_enabled_at, clock_timestamp())
 WHERE COALESCE(is_group,false) = true
   AND COALESCE(is_note,false) = false
   AND e2ee_enabled IS NOT TRUE;

-- ---------------------------------------------------------------------------
-- 5. The e2ee-devices handler reads current group membership as
--    service_role to build the group device directory. No migration in
--    this repo grants that (the table predates the tracked migrations and
--    the blocks table needed the same fix in 20261227020000), so grant
--    SELECT explicitly; it is a no-op if already granted.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE public.conversation_members TO service_role;

COMMIT;
