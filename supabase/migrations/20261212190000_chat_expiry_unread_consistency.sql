-- Align authenticated unread totals with the currently eligible message timeline.
BEGIN;
CREATE OR REPLACE FUNCTION public.get_unread_message_count()
RETURNS bigint LANGUAGE sql STABLE SET search_path = ''
AS $function$
 SELECT count(*)::bigint
 FROM public.messages m
 WHERE auth.uid() IS NOT NULL
   AND m.sender_id <> auth.uid()
   AND coalesce(m.is_system,false)=false
   AND m.deleted_at IS NULL
   AND (m.expires_at IS NULL OR m.expires_at > statement_timestamp())
   AND NOT EXISTS (SELECT 1 FROM public.message_reads mr
     WHERE mr.message_id=m.id AND mr.user_id=auth.uid())
   AND EXISTS (
     SELECT 1 FROM public.conversations c
     WHERE c.id=m.conversation_id AND coalesce(c.is_note,false)=false
       AND ((coalesce(c.is_group,false)=false AND
             (c.user1_id=auth.uid() OR c.user2_id=auth.uid()))
         OR EXISTS (SELECT 1 FROM public.conversation_members cm
           WHERE cm.conversation_id=c.id AND cm.user_id=auth.uid()))
   );
$function$;
NOTIFY pgrst,'reload schema';
COMMIT;
