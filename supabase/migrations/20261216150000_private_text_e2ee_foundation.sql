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

-- E2EE activation is mutual: each participant must explicitly consent, and
-- both accounts must have at least one trusted device before encryption starts.
CREATE TABLE IF NOT EXISTS public.conversation_e2ee_consents (
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  consented_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (conversation_id,user_id)
);
ALTER TABLE public.conversation_e2ee_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.conversation_e2ee_consents FROM PUBLIC,anon,authenticated;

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
  END IF;
END
$constraint$;

CREATE OR REPLACE FUNCTION public.guard_private_e2ee_conversation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.e2ee_enabled IS TRUE AND (
    NEW.user1_id IS DISTINCT FROM OLD.user1_id OR
    NEW.user2_id IS DISTINCT FROM OLD.user2_id OR
    NEW.is_group IS DISTINCT FROM OLD.is_group OR
    NEW.is_note IS DISTINCT FROM OLD.is_note
  ) THEN
    RAISE EXCEPTION 'An encrypted conversation cannot change participants or type'
      USING ERRCODE='42501';
  END IF;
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
    IF NOT EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=NEW.id AND x.user_id=NEW.user1_id)
       OR NOT EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=NEW.id AND x.user_id=NEW.user2_id)
       OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=NEW.user1_id AND d.status='trusted')
       OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=NEW.user2_id AND d.status='trusted')
       OR public.is_blocked_between(NEW.user1_id,NEW.user2_id) THEN
      RAISE EXCEPTION 'Both participants must consent and have trusted devices'
        USING ERRCODE='42501';
    END IF;
    NEW.e2ee_enabled_at := clock_timestamp();
    NEW.e2ee_enabled_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_private_e2ee_conversation ON public.conversations;
CREATE TRIGGER guard_private_e2ee_conversation
BEFORE UPDATE OF e2ee_enabled,user1_id,user2_id,is_group,is_note ON public.conversations
FOR EACH ROW EXECUTE FUNCTION public.guard_private_e2ee_conversation();

CREATE OR REPLACE FUNCTION public.consent_to_private_conversation_e2ee(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_user uuid := auth.uid(); v_user1 uuid; v_user2 uuid; v_enabled boolean;
BEGIN
  IF v_user IS NULL OR p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated participant required' USING ERRCODE='42501';
  END IF;
  SELECT c.user1_id,c.user2_id,c.e2ee_enabled INTO v_user1,v_user2,v_enabled
    FROM public.conversations c
   WHERE c.id=p_conversation_id AND COALESCE(c.is_group,false)=false
     AND COALESCE(c.is_note,false)=false
   FOR UPDATE;
  IF NOT FOUND OR v_user NOT IN (v_user1,v_user2) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  IF public.is_blocked_between(v_user1,v_user2) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  IF v_enabled THEN RETURN true; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.e2ee_devices d
    WHERE d.account_id=v_user AND d.status='trusted') THEN
    RAISE EXCEPTION 'Register and approve a trusted device first' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.conversation_e2ee_consents(conversation_id,user_id)
    VALUES(p_conversation_id,v_user) ON CONFLICT(conversation_id,user_id) DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=p_conversation_id AND x.user_id=v_user1)
     AND EXISTS (SELECT 1 FROM public.conversation_e2ee_consents x
      WHERE x.conversation_id=p_conversation_id AND x.user_id=v_user2)
     AND EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=v_user1 AND d.status='trusted')
     AND EXISTS (SELECT 1 FROM public.e2ee_devices d
      WHERE d.account_id=v_user2 AND d.status='trusted') THEN
    UPDATE public.conversations SET e2ee_enabled=true WHERE id=p_conversation_id;
  END IF;
  SELECT c.e2ee_enabled INTO v_enabled FROM public.conversations c WHERE c.id=p_conversation_id;
  RETURN COALESCE(v_enabled,false);
END;
$function$;
REVOKE ALL ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consent_to_private_conversation_e2ee(uuid) TO authenticated;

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
    IF NOT v_enabled OR NEW.encryption_version <> 1 OR v_group OR v_note OR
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
  IF v_enabled AND NEW.encryption_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'This conversation requires end-to-end encrypted messages'
      USING ERRCODE='42501';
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
