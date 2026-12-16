-- Private 1:1 encrypted-message storage foundation.
-- Branch-only: review and test before any production application.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS encryption_version integer,
  ADD COLUMN IF NOT EXISTS ciphertext text,
  ADD COLUMN IF NOT EXISTS nonce text,
  ADD COLUMN IF NOT EXISTS key_envelopes jsonb,
  ADD COLUMN IF NOT EXISTS sender_device_id text,
  ADD COLUMN IF NOT EXISTS encrypted_at timestamptz;

ALTER TABLE public.messages
  ADD CONSTRAINT messages_e2ee_payload_shape CHECK (
    (encryption_version IS NULL AND ciphertext IS NULL AND nonce IS NULL
      AND key_envelopes IS NULL AND sender_device_id IS NULL AND encrypted_at IS NULL)
    OR
    (encryption_version = 1 AND text IS NULL AND ciphertext IS NOT NULL
      AND char_length(ciphertext) BETWEEN 1 AND 200000
      AND nonce IS NOT NULL AND char_length(nonce) BETWEEN 16 AND 64
      AND key_envelopes IS NOT NULL AND jsonb_typeof(key_envelopes) = 'array'
      AND jsonb_array_length(key_envelopes) BETWEEN 1 AND 100
      AND sender_device_id ~ '^[A-Za-z0-9_-]{16,128}$'
      AND encrypted_at IS NOT NULL)
  ) NOT VALID;

CREATE TABLE IF NOT EXISTS public.e2ee_conversations (
  conversation_id uuid PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  enabled_by uuid NOT NULL REFERENCES auth.users(id),
  protocol_version integer NOT NULL DEFAULT 1 CHECK (protocol_version = 1)
);
ALTER TABLE public.e2ee_conversations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.e2ee_conversations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.e2ee_conversations TO service_role;

CREATE OR REPLACE FUNCTION public.e2ee_enable_private_conversation(p_conversation_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_peer uuid;
  v_group boolean;
  v_note boolean;
BEGIN
  IF v_user IS NULL OR p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated private conversation required' USING ERRCODE='42501';
  END IF;
  SELECT c.user1_id, c.user2_id, COALESCE(c.is_group,false), COALESCE(c.is_note,false)
    INTO v_peer, v_peer, v_group, v_note
    FROM public.conversations c WHERE c.id=p_conversation_id;
  -- Resolve both participants explicitly; do not permit groups, notes or non-members.
  SELECT CASE WHEN c.user1_id=v_user THEN c.user2_id ELSE c.user1_id END,
         COALESCE(c.is_group,false), COALESCE(c.is_note,false)
    INTO v_peer, v_group, v_note
    FROM public.conversations c
   WHERE c.id=p_conversation_id AND (c.user1_id=v_user OR c.user2_id=v_user);
  IF NOT FOUND OR v_group OR v_note OR v_peer IS NULL OR v_peer=v_user
     OR public.is_blocked_between(v_user,v_peer) THEN
    RAISE EXCEPTION 'Private conversation unavailable' USING ERRCODE='42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.e2ee_conversations WHERE conversation_id=p_conversation_id) THEN
    RETURN true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=v_user AND d.status='trusted')
     OR NOT EXISTS (SELECT 1 FROM public.e2ee_devices d WHERE d.account_id=v_peer AND d.status='trusted') THEN
    RAISE EXCEPTION 'Both participants need a trusted device' USING ERRCODE='55000';
  END IF;
  INSERT INTO public.e2ee_conversations(conversation_id,enabled_by)
  VALUES(p_conversation_id,v_user);
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.e2ee_enable_private_conversation(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.e2ee_enable_private_conversation(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.e2ee_enforce_encrypted_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_group boolean; v_note boolean; v_enabled boolean;
BEGIN
  SELECT COALESCE(c.is_group,false), COALESCE(c.is_note,false),
         EXISTS (SELECT 1 FROM public.e2ee_conversations ec WHERE ec.conversation_id=c.id)
    INTO v_group,v_note,v_enabled
    FROM public.conversations c WHERE c.id=NEW.conversation_id;
  IF v_enabled AND NOT v_group AND NOT v_note THEN
    IF NEW.encryption_version IS DISTINCT FROM 1 OR NEW.text IS NOT NULL
       OR NEW.ciphertext IS NULL OR NEW.nonce IS NULL OR NEW.key_envelopes IS NULL
       OR NEW.sender_device_id IS NULL OR NEW.encrypted_at IS NULL THEN
      RAISE EXCEPTION 'This conversation requires end-to-end encrypted messages'
        USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS e2ee_enforce_encrypted_message ON public.messages;
CREATE TRIGGER e2ee_enforce_encrypted_message
  BEFORE INSERT OR UPDATE OF text,encryption_version,ciphertext,nonce,key_envelopes,sender_device_id,encrypted_at
  ON public.messages FOR EACH ROW EXECUTE FUNCTION public.e2ee_enforce_encrypted_message();

-- Push notifications must never receive plaintext or content-key envelopes for E2EE rows.
CREATE OR REPLACE FUNCTION public.notify_new_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE v_record jsonb;
BEGIN
  v_record := to_jsonb(NEW);
  IF NEW.encryption_version = 1 THEN
    v_record := v_record
      || jsonb_build_object('text', NULL, 'ciphertext', NULL, 'nonce', NULL,
           'key_envelopes', NULL, 'media_url', NULL, 'media_urls', NULL,
           'thumbnail_url', NULL, 'file_name', NULL, 'link_previews', NULL,
           'metadata', '{}'::jsonb);
    PERFORM net.http_post(
      url := 'https://jmjtqidirpmnegzvmiaq.functions.supabase.co/send-push-notification',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body := jsonb_build_object('type','INSERT','table','messages','record',
        v_record - 'text' - 'ciphertext' - 'nonce' - 'key_envelopes' - 'media_url' -
          'media_urls' - 'thumbnail_url' - 'file_name' - 'link_previews')
    );
  ELSE
    PERFORM net.http_post(
      url := 'https://jmjtqidirpmnegzvmiaq.functions.supabase.co/send-push-notification',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body := jsonb_build_object('type','INSERT','table','messages','record',row_to_json(NEW))
    );
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
