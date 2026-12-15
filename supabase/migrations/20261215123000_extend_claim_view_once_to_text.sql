-- Allow the atomic view-once claim RPC to consume either media or text messages.
-- The client must never fall back to a direct insert: the RPC is the single-use gate.
create or replace function public.claim_view_once(
    p_message_id uuid,
    p_media_index integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
    v_user uuid := auth.uid();
    v_message public.messages%rowtype;
    v_inserted integer;
    v_expires_at timestamptz;
    v_conv public.conversations%rowtype;
    v_is_view_once_text boolean;
begin
    if v_user is null then
        raise exception 'Authentication required';
    end if;

    if p_message_id is null or p_media_index is null or p_media_index < 0 then
        raise exception 'Invalid view-once request';
    end if;

    select m.* into v_message
      from public.messages m
     where m.id = p_message_id
     for update;

    if not found then
        raise exception 'Message not found';
    end if;

    if v_message.sender_id = v_user then
        raise exception 'Senders cannot open their own view-once message';
    end if;

    v_is_view_once_text :=
        v_message.message_type = 'text'
        and coalesce(v_message.metadata ->> 'view_once_text', 'false') = 'true'
        and coalesce(v_message.metadata ->> 'view_once', 'false') = 'true'
        and p_media_index = 0;

    if not v_is_view_once_text then
        if v_message.message_type <> 'media'
           or coalesce(v_message.metadata ->> 'view_once', 'false') <> 'true' then
            raise exception 'This is not a view-once message';
        end if;

        if jsonb_typeof(v_message.metadata -> 'media_items') is distinct from 'array'
           or p_media_index >= jsonb_array_length(v_message.metadata -> 'media_items') then
            raise exception 'Media item not found';
        end if;
    end if;

    if v_message.expires_at is not null and v_message.expires_at <= now() then
        raise exception 'This message has expired';
    end if;

    select c.* into v_conv
      from public.conversations c
     where c.id = v_message.conversation_id;

    if not found then
        raise exception 'Conversation not found';
    end if;

    if coalesce(v_conv.is_group, false) = true
       and coalesce(v_conv.is_note, false) = false then
        if not exists (
            select 1 from public.conversation_members cm
             where cm.conversation_id = v_conv.id
               and cm.user_id = v_user
        ) then
            raise exception 'You are not a member of this conversation';
        end if;
    elsif coalesce(v_conv.is_note, false) = true then
        raise exception 'View-once messages are not available in notes';
    else
        if v_conv.user1_id is distinct from v_user
           and v_conv.user2_id is distinct from v_user then
            raise exception 'You are not a participant in this conversation';
        end if;

        if public.is_blocked_between(v_conv.user1_id, v_conv.user2_id) then
            raise exception 'This conversation is unavailable';
        end if;
    end if;

    insert into public.view_once_consumptions (message_id, viewer_id, media_index)
    values (p_message_id, v_user, p_media_index)
    on conflict (message_id, viewer_id, media_index) do nothing;

    get diagnostics v_inserted = row_count;

    if v_inserted = 0 then
        return jsonb_build_object('status', 'already_viewed');
    end if;

    select vc.expires_at into v_expires_at
      from public.view_once_consumptions vc
     where vc.message_id = p_message_id
       and vc.viewer_id = v_user
       and vc.media_index = p_media_index;

    return jsonb_build_object('status', 'opened', 'expires_at', v_expires_at);
end;
$function$;

revoke all on function public.claim_view_once(uuid, integer) from public;
grant execute on function public.claim_view_once(uuid, integer) to authenticated;
