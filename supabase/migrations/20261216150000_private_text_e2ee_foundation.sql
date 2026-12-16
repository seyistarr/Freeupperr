-- Private 1:1 text E2EE storage foundation.
-- This migration is feature-branch only. It does not enable E2EE for existing
-- conversations and must not be applied to production without explicit approval.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS e2ee_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS e2ee_enabled_at timestamptz,
  ADD COLUMN IF NOT EXISTS e2ee_enabled_by uuid REFERENCES auth.users(id);

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS encryption_version integer,
  ADD COLUMN IF NOT EXISTS encrypted_payload jsonb;

DO $constraint$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='messages_private_e2ee_payload_shape') THEN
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
       AND jsonb_array_length(encrypted_payload->'keyEnvelopes') BETWEEN 2 AND 100
       AND text IS NULL
       AND media_url IS NULL
       AND thumbnail_url IS NULL
       AND media_urls IS NULL
       AND file_name IS NULL
       AND poll_data IS NULL
       AND link_previews IS NULL)
    );
  END IF;
END
$constraint$;

CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.e2ee_enabled IS TRUE AND NEW.e2ee_enabled IS NOT TRUE THEN
    RAISE EXCEPTION 'Private messaging encryption cannot be disabled after activation'
      USING ERRCODE='42501';
  END IF;
  IF NEW.e2ee_enabled IS TRUE AND (
    COALESCE(NEW.is_group,false) OR COALESCE(NEW.is_note,false)
    OR NEW.user1_id IS NULL OR NEW.user2_id IS NULL OR NEW.user1_id=NEW.user2_id
  ) THEN
    RAISE EXCEPTION 'End-to-end encryption is supported only for private 1:1 conversations'
      USING ERRCODE='22023';
  END IF;
  IF OLD.e2ee_enabled IS DISTINCT FROM NEW.e2ee_enabled AND NEW.e2ee_enabled IS TRUE THEN
    NEW.e2ee_enabled_at := clock_timestamp();
    NEW.e2ee_enabled_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_conversation ON public.conversations;
CREATE TRIGGER guard_private_e2ee_conversation
BEFORE UPDATE OF e2ee_enabled ON public.conversations
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_conversation();

CREATE OR REPLACE FUNCTION public.guard_private_e2ee_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE v_enabled boolean; v_group boolean; v_note boolean;
BEGIN
  SELECT COALESCE(c.e2ee_enabled,false),COALESCE(c.is_group,false),COALESCE(c.is_note,false)
    INTO v_enabled,v_group,v_note
    FROM public.conversations c WHERE c.id=NEW.conversation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation unavailable' USING ERRCODE='23503';
  END IF;
  IF NEW.encryption_version IS NOT NULL THEN
    IF NEW.encryption_version <> 1 OR v_group OR v_note OR
       jsonb_typeof(NEW.encrypted_payload) <> 'object' OR
       NEW.text IS NOT NULL OR NEW.media_url IS NOT NULL OR NEW.thumbnail_url IS NOT NULL OR
       NEW.media_urls IS NOT NULL OR NEW.file_name IS NOT NULL OR NEW.poll_data IS NOT NULL OR
       NEW.link_previews IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid private encrypted message payload' USING ERRCODE='22023';
    END IF;
  END IF;
  IF v_enabled AND NEW.encryption_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'This conversation requires end-to-end encrypted messages'
      USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_message ON public.messages;
CREATE TRIGGER guard_private_e2ee_message
BEFORE INSERT OR UPDATE OF conversation_id,text,media_url,thumbnail_url,media_urls,file_name,
  poll_data,link_previews,encryption_version,encrypted_payload
ON public.messages
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_message();

-- The existing push trigger forwards the inserted row to the push function.
-- For E2EE messages send only opaque routing metadata; never forward ciphertext,
-- envelopes, plaintext, media URLs, or message metadata to notification systems.
CREATE OR REPLACE FUNCTION public.notify_new_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE v_record jsonb;
BEGIN
  IF NEW.encryption_version = 1 THEN
    v_record := jsonb_build_object(
      'id',NEW.id,
      'conversation_id',NEW.conversation_id,
      'sender_id',NEW.sender_id,
      'message_type',NEW.message_type,
      'encryption_version',NEW.encryption_version,
      'created_at',NEW.created_at
    );
  ELSE
    v_record := to_jsonb(NEW);
  END IF;
  PERFORM net.http_post(
    url := 'https://jmjtqidirpmnegzvmiaq.functions.supabase.co/send-push-notification',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object('type', 'INSERT', 'table', 'messages', 'record', v_record)
  );
  RETURN NEW;
END;
$function$;

COMMIT;
