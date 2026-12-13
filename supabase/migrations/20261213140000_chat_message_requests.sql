-- Secure direct-message requests. Existing conversations are preserved as accepted.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS request_status text NOT NULL DEFAULT 'accepted',
  ADD COLUMN IF NOT EXISTS initiated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.conversations'::regclass
      AND conname = 'conversations_request_status_check'
  ) THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_request_status_check
      CHECK (request_status IN ('pending', 'accepted', 'ignored'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS conversations_incoming_request_idx
  ON public.conversations (user2_id, created_at DESC)
  WHERE is_group = false AND is_note = false AND request_status = 'pending';

CREATE SCHEMA IF NOT EXISTS chat_requests_private;
REVOKE ALL ON SCHEMA chat_requests_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA chat_requests_private TO authenticated;

-- Friendship is defined consistently with the existing chat UI: reciprocal active follows.
CREATE OR REPLACE FUNCTION chat_requests_private.are_mutual_friends(p_user_a uuid, p_user_b uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p_user_a IS NOT NULL AND p_user_b IS NOT NULL AND p_user_a <> p_user_b
    AND EXISTS (
      SELECT 1 FROM public.follows f
      WHERE f.follower_id = p_user_a AND f.following_id = p_user_b
        AND f.status = 'active'
    )
    AND EXISTS (
      SELECT 1 FROM public.follows f
      WHERE f.follower_id = p_user_b AND f.following_id = p_user_a
        AND f.status = 'active'
    );
$function$;
REVOKE ALL ON FUNCTION chat_requests_private.are_mutual_friends(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- The actor is derived from the JWT. Clients cannot choose initiator or pre-accept a request.
CREATE OR REPLACE FUNCTION chat_requests_private.initialize_direct_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF coalesce(NEW.is_group, false) OR coalesce(NEW.is_note, false) THEN
    NEW.request_status := 'accepted';
    NEW.initiated_by := NULL;
    RETURN NEW;
  END IF;
  IF auth.uid() IS NULL OR NEW.user1_id IS NULL OR NEW.user2_id IS NULL
     OR NEW.user1_id = NEW.user2_id
     OR auth.uid() NOT IN (NEW.user1_id, NEW.user2_id) THEN
    RAISE EXCEPTION 'A direct conversation must be initiated by a participant'
      USING ERRCODE = '42501';
  END IF;
  NEW.initiated_by := auth.uid();
  NEW.request_status := CASE
    WHEN chat_requests_private.are_mutual_friends(NEW.user1_id, NEW.user2_id)
      THEN 'accepted'
    ELSE 'pending'
  END;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION chat_requests_private.initialize_direct_request() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS chat_requests_initialize_direct_request ON public.conversations;
CREATE TRIGGER chat_requests_initialize_direct_request
  BEFORE INSERT ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION chat_requests_private.initialize_direct_request();

-- Protect request state from direct REST updates. The narrowly scoped RPC below owns transitions.
CREATE OR REPLACE FUNCTION chat_requests_private.protect_request_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated')
    AND ROW(NEW.request_status, NEW.initiated_by)
        IS DISTINCT FROM ROW(OLD.request_status, OLD.initiated_by) THEN
    RAISE EXCEPTION 'Message request state can only be changed through chat_respond_to_request'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION chat_requests_private.protect_request_state() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS chat_requests_protect_request_state ON public.conversations;
CREATE TRIGGER chat_requests_protect_request_state
  BEFORE UPDATE OF request_status, initiated_by ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION chat_requests_private.protect_request_state();

CREATE OR REPLACE FUNCTION chat_requests_private.respond_to_request(
  p_conversation_id uuid,
  p_action text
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

  IF NOT FOUND OR v_status <> 'pending' OR v_recipient IS DISTINCT FROM auth.uid()
     OR v_initiator IS NULL THEN
    RAISE EXCEPTION 'No incoming pending message request found'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.conversations
    SET request_status = p_action, updated_at = statement_timestamp()
    WHERE id = p_conversation_id;

  RETURN p_action;
END;
$function$;
REVOKE ALL ON FUNCTION chat_requests_private.respond_to_request(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat_requests_private.respond_to_request(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.chat_respond_to_request(
  p_conversation_id uuid,
  p_action text
)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT chat_requests_private.respond_to_request(p_conversation_id, p_action);
$function$;
REVOKE ALL ON FUNCTION public.chat_respond_to_request(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chat_respond_to_request(uuid, text) TO authenticated;

-- SECURITY DEFINER is confined to this non-exposed schema and validates the
-- JWT actor. It avoids querying messages from a policy on messages (RLS recursion).
CREATE OR REPLACE FUNCTION chat_requests_private.can_send_initial_pending_message(
  p_conversation_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.conversations c
    WHERE c.id = p_conversation_id
      AND NOT coalesce(c.is_group, false)
      AND NOT coalesce(c.is_note, false)
      AND c.request_status = 'pending'
      AND c.initiated_by = auth.uid()
      AND (auth.uid() = c.user1_id OR auth.uid() = c.user2_id)
      AND NOT public.is_blocked_between(c.user1_id, c.user2_id)
      AND NOT EXISTS (
        SELECT 1
        FROM public.messages prior
        WHERE prior.conversation_id = c.id
      )
  );
$function$;
REVOKE ALL ON FUNCTION chat_requests_private.can_send_initial_pending_message(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat_requests_private.can_send_initial_pending_message(uuid)
  TO authenticated;

-- Restrictive policy composes with the existing message INSERT policy, preventing
-- direct REST inserts from bypassing the pending-request handshake. The helper
-- checks history without recursively invoking messages RLS.
DROP POLICY IF EXISTS chat_message_request_send_guard ON public.messages;
CREATE POLICY chat_message_request_send_guard
  ON public.messages
  AS RESTRICTIVE
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND (
          coalesce(c.is_group, false)
          OR coalesce(c.is_note, false)
          OR c.request_status = 'accepted'
          OR chat_requests_private.can_send_initial_pending_message(c.id)
        )
    )
  );

NOTIFY pgrst, 'reload schema';
COMMIT;
