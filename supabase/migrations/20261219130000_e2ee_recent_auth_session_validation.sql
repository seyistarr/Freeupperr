-- Validate a freshly-created Supabase Auth session when JWT auth_time is absent.
-- The Edge Function first verifies the JWT with auth.getUser(), then supplies
-- the verified sub and session_id to this service-role-only lookup.
create or replace function public.e2ee_is_recent_auth_session(
  p_user_id uuid,
  p_session_id uuid,
  p_max_age_seconds integer default 600
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select
    p_user_id is not null
    and p_session_id is not null
    and p_max_age_seconds between 60 and 600
    and exists (
      select 1
      from auth.sessions s
      where s.id = p_session_id
        and s.user_id = p_user_id
        and s.created_at >= now() - make_interval(secs => p_max_age_seconds)
        and s.created_at <= now() + interval '30 seconds'
        and (s.not_after is null or s.not_after > now())
    );
$$;

revoke all on function public.e2ee_is_recent_auth_session(uuid, uuid, integer) from public;
revoke all on function public.e2ee_is_recent_auth_session(uuid, uuid, integer) from anon;
revoke all on function public.e2ee_is_recent_auth_session(uuid, uuid, integer) from authenticated;
grant execute on function public.e2ee_is_recent_auth_session(uuid, uuid, integer) to service_role;

comment on function public.e2ee_is_recent_auth_session(uuid, uuid, integer)
is 'Service-role-only check for a recently created Supabase Auth session belonging to a JWT-verified user; used when auth_time is not present in the access token.';
