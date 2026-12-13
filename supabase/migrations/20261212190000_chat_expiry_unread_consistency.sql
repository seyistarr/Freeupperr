-- Align both unread-count overloads with message visibility and expiry rules.
-- CREATE OR REPLACE preserves existing ownership and ACLs; no GRANT/REVOKE changes.
BEGIN;

-- Authenticated callers may use this overload. Keep auth.uid()-scoped access.
CREATE OR REPLACE FUNCTION public.get_unread_message_count()
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
  SELECT count(*)::bigint
  FROM public.messages AS m
  WHERE auth.uid() IS NOT NULL
    AND m.sender_id <> auth.uid()
    AND coalesce(m.is_system, false) = false
    AND m.deleted_at IS NULL
    AND (m.expires_at IS NULL OR m.expires_at > statement_timestamp())
    AND NOT (auth.uid()::text = ANY(coalesce(m.deleted_for, ARRAY[]::text[])))
    AND NOT EXISTS (
      SELECT 1
      FROM public.message_reads AS mr
      WHERE mr.message_id = m.id
        AND mr.user_id = auth.uid()
    )
    AND (
      EXISTS (
        SELECT 1
        FROM public.conversations AS c
        WHERE c.id = m.conversation_id
          AND (
            c.user1_id = auth.uid()
            OR c.user2_id = auth.uid()
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.conversation_members AS cm
        WHERE cm.conversation_id = m.conversation_id
          AND cm.user_id = auth.uid()
      )
    );
$function$;

-- Service-role-only overload used by the authenticated wrapper with auth.uid().
-- Preserve SECURITY DEFINER and the locked-down search_path.
CREATE OR REPLACE FUNCTION public.get_unread_message_count(p_user_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH user_conversations AS (
    SELECT c.id
    FROM public.conversations AS c
    WHERE coalesce(c.is_note, false) = false
      AND (
        (
          coalesce(c.is_group, false) = false
          AND (c.user1_id = p_user_id OR c.user2_id = p_user_id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.conversation_members AS cm
          WHERE cm.conversation_id = c.id
            AND cm.user_id = p_user_id
        )
      )
  )
  SELECT count(*)::bigint
  FROM public.messages AS m
  WHERE m.conversation_id IN (SELECT id FROM user_conversations)
    AND m.sender_id <> p_user_id
    AND coalesce(m.is_system, false) = false
    AND m.deleted_at IS NULL
    AND (m.expires_at IS NULL OR m.expires_at > statement_timestamp())
    AND NOT (p_user_id::text = ANY(coalesce(m.deleted_for, ARRAY[]::text[])))
    AND NOT EXISTS (
      SELECT 1
      FROM public.message_reads AS mr
      WHERE mr.message_id = m.id
        AND mr.user_id = p_user_id
    );
$function$;

-- Wrapper remains unchanged: it always supplies the authenticated identity.
NOTIFY pgrst, 'reload schema';
COMMIT;
