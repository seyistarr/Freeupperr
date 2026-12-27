-- D10: close profiles exposure (PR only; production application needs
-- Mia's separate approval). Verified live 2026-12-27 read-only:
-- authenticated held table-level SELECT on public.profiles (45 cols)
-- with qual=true policy, exposing dob/gender/phone/is_admin/
-- suspended_reason/totp_factor_id/interests of every user to every
-- signed-in user. Anon was column-restricted but could read interests.
-- profiles was in supabase_realtime with replica identity FULL, so
-- postgres_changes payloads could carry sensitive columns past column
-- grants; column restrictions cannot be proven effective there, so
-- profiles leaves the publication (Mia's decision).
--
-- Model after this migration:
-- * anon + authenticated: SELECT only on the public column list below.
-- * phone: seller contact only via get_listing_contact() (active
--   listing, authenticated, block-checked, rate-limited); own phone
--   read via get_my_private_profile(), write via update_my_phone().
-- * interests/onboarding_completed: owner-only via get_my_interests()
--   / save_my_interests(). No peer or anon read.
-- * dob/gender/is_admin/suspended_reason/totp/verification internals:
--   no client SELECT grant at all.

begin;

-- Public columns (existing 33 minus interests/onboarding_completed,
-- plus profile_country_code/profile_region used by post cards).
revoke select on public.profiles from anon, authenticated;
revoke insert, update, delete, references on public.profiles from anon;
revoke select (phone, gender, dob, verification_reason, verification_link,
  is_admin, verification_submitted_at, totp_factor_id, suspended_reason,
  suspended_at, interests, onboarding_completed)
  on public.profiles from anon, authenticated;

grant select (id, username, display_name, avatar_url, bio, country, tags,
  verified, is_private, hide_follower_count, activity_status,
  verification_status, verification_category, created_at, updated_at,
  verified_status, suspended, pinned_post_id, background_url, hidden_tabs,
  show_in_suggestions, hide_all_posts, display_username, online_status,
  is_online, last_seen_at, addable_by, cover_url, freeupper_id,
  profile_setup_completed_at, tab_audiences, profile_country_code,
  profile_region)
  on public.profiles to anon, authenticated;

-- Realtime: remove profiles from publication; replica identity default.
do $$
begin
  if exists (select 1 from pg_publication_tables
             where pubname = 'supabase_realtime'
               and schemaname = 'public' and tablename = 'profiles') then
    alter publication supabase_realtime drop table public.profiles;
  end if;
end $$;
alter table public.profiles replica identity default;

-- Contact-request log for rate limiting (RPC-only, no client grants).
create table if not exists public.listing_contact_requests (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  listing_id uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists listing_contact_requests_user_time_idx
  on public.listing_contact_requests (user_id, created_at desc);
alter table public.listing_contact_requests enable row level security;
revoke all on public.listing_contact_requests from anon, authenticated;

-- Seller contact for one active listing. Authenticated only; seller
-- must not be suspended; block in any of blocks/user_blocks/
-- blocked_users either direction denies; 30 requests/hour/user.
create or replace function public.get_listing_contact(p_listing_id uuid)
returns table (phone text, whatsapp text)
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_seller uuid;
  v_whatsapp text;
begin
  if v_uid is null then raise exception 'authentication required'; end if;
  select l.seller_id, l.whatsapp into v_seller, v_whatsapp
    from public.market_listings l
   where l.id = p_listing_id and l.status = 'active';
  if v_seller is null then return; end if;
  if exists (select 1 from public.profiles p
              where p.id = v_seller and p.suspended is true) then
    return;
  end if;
  if v_seller <> v_uid and (
       exists (select 1 from public.blocks b
                where (b.blocker_id = v_uid and b.blocked_id = v_seller)
                   or (b.blocker_id = v_seller and b.blocked_id = v_uid))
    or exists (select 1 from public.user_blocks b
                where (b.blocker_id = v_uid and b.blocked_id = v_seller)
                   or (b.blocker_id = v_seller and b.blocked_id = v_uid))
    or exists (select 1 from public.blocked_users b
                where (b.blocker_id = v_uid and b.blocked_id = v_seller)
                   or (b.blocker_id = v_seller and b.blocked_id = v_uid))
  ) then return; end if;
  perform pg_advisory_xact_lock(hashtext('listing_contact:' || v_uid::text));
  if (select count(*) from public.listing_contact_requests r
       where r.user_id = v_uid
         and r.created_at > now() - interval '1 hour') >= 30 then
    raise exception 'contact rate limit exceeded';
  end if;
  insert into public.listing_contact_requests (user_id, listing_id)
  values (v_uid, p_listing_id);
  return query
    select p.phone, v_whatsapp from public.profiles p where p.id = v_seller;
end $$;
revoke all on function public.get_listing_contact(uuid) from public, anon;
grant execute on function public.get_listing_contact(uuid) to authenticated;

-- Own phone write path (read stays get_my_private_profile()).
create or replace function public.update_my_phone(p_phone text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_phone text := nullif(btrim(coalesce(p_phone,'')), '');
begin
  if v_uid is null then raise exception 'authentication required'; end if;
  if v_phone is not null and (length(v_phone) < 7 or length(v_phone) > 20
      or v_phone !~ '^\+?[0-9 ()-]+$') then
    raise exception 'invalid phone number';
  end if;
  update public.profiles set phone = v_phone where id = v_uid;
  if not found then raise exception 'profile not found'; end if;
  return v_phone;
end $$;
revoke all on function public.update_my_phone(text) from public, anon;
grant execute on function public.update_my_phone(text) to authenticated;

-- Owner-only interests.
create or replace function public.get_my_interests()
returns table (interests jsonb, onboarding_completed boolean)
language sql stable security definer set search_path = '' as $$
  select coalesce(p.interests, '{}'::jsonb),
         coalesce(p.onboarding_completed, false)
    from public.profiles p where p.id = auth.uid()
$$;
revoke all on function public.get_my_interests() from public, anon;
grant execute on function public.get_my_interests() to authenticated;

create or replace function public.save_my_interests(
  p_interests jsonb, p_onboarding_completed boolean default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'authentication required'; end if;
  if p_interests is null or jsonb_typeof(p_interests) <> 'object'
     or pg_column_size(p_interests) > 32768 then
    raise exception 'invalid interests';
  end if;
  update public.profiles
     set interests = p_interests,
         onboarding_completed = coalesce(p_onboarding_completed, onboarding_completed)
   where id = v_uid;
  return found;
end $$;
revoke all on function public.save_my_interests(jsonb, boolean) from public, anon;
grant execute on function public.save_my_interests(jsonb, boolean) to authenticated;

commit;
