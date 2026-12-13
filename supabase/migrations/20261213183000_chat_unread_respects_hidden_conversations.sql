-- Keep unread message totals scoped to conversations visible to the current user.
-- CREATE OR REPLACE preserves the existing function ACLs and security attributes.

CREATE OR REPLACE FUNCTION public.get_unread_message_count()
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path TO ''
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
          AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
          AND coalesce(c.is_note, false) = false
          AND NOT (auth.uid() = ANY(coalesce(c.hidden_by, ARRAY[]::uuid[])))
      )
      OR EXISTS (
        SELECT 1
        FROM public.conversation_members AS cm
        JOIN public.conversations AS c ON c.id = cm.conversation_id
        WHERE cm.conversation_id = m.conversation_id
          AND cm.user_id = auth.uid()
          AND NOT (auth.uid() = ANY(coalesce(c.hidden_by, ARRAY[]::uuid[])))
      )
    );
$function$;

CREATE OR REPLACE FUNCTION public.get_unread_message_count(p_user_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH user_conversations AS (
    SELECT c.id
    FROM public.conversations AS c
    WHERE coalesce(c.is_note, false) = false
      AND NOT (p_user_id = ANY(coalesce(c.hidden_by, ARRAY[]::uuid[])))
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
