-- Allow only the recipient to accept a previously ignored direct-message request.
-- Ignored conversations remain read-only until this explicit transition succeeds.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION chat_requests_private.respond_to_request(
  p_conversation_id uuid, p_action text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_status text;
  v_initiator uuid;
  v_recipient uuid;
BEGIN
  IF auth.uid() IS NULL OR p_action NOT IN ('accepted', 'ignored') THEN
    RAISE EXCEPTION 'Invalid message request action' USING ERRCODE = '42501';
  END IF;
  SELECT c.request_status, c.initiated_by,
         CASE WHEN c.user1_id = c.initiated_by THEN c.user2_id ELSE c.user1_id END
    INTO v_status, v_initiator, v_recipient
  FROM public.conversations c
  WHERE c.id = p_conversation_id
    AND NOT coalesce(c.is_group, false)
    AND NOT coalesce(c.is_note, false)
  FOR UPDATE;
  IF NOT FOUND OR v_status NOT IN ('pending', 'ignored')
     OR (v_status = 'ignored' AND p_action <> 'accepted')
     OR v_recipient IS DISTINCT FROM auth.uid()
     OR v_initiator IS NULL THEN
    RAISE EXCEPTION 'No incoming message request available for this action'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.conversations
    SET request_status = p_action, updated_at = statement_timestamp()
    WHERE id = p_conversation_id;
  RETURN p_action;
END;
$function$;
NOTIFY pgrst, 'reload schema';
COMMIT;
