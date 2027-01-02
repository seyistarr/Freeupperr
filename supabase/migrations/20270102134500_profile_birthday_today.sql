-- FreeUpper profile birthday celebration (v2.5.24).
--
-- The React profile header must know when today is the profile owner's
-- birthday and show the celebration to the owner and to other users
-- viewing that profile. The client must never receive the date of birth:
-- D10 revoked client SELECT on profiles.dob and profile_setup is
-- RPC-only. This security-definer RPC therefore returns a boolean only —
-- no date, no age, no year ever leaves the database.
--
-- DOB source follows the existing private-profile coalesce order:
-- profile_setup.date_of_birth first, then profiles.dob.
-- "Today" is the viewer's local date (p_timezone from the viewing
-- device), validated by Postgres; an invalid timezone, a missing DOB, a
-- suspended profile, or an unknown profile all fail closed to false.
-- February 29 birthdays are celebrated on March 1 in non-leap years.
--
-- Rollout gate: this file ships in the PR only. Applying it to production
-- needs Mia's separate explicit SQL approval, before the frontend
-- merge/deploy approval. The frontend fail-closes to no celebration if
-- this RPC does not exist yet, so either order is safe.
begin;

create or replace function public.get_profile_birthday_today(
  p_profile_id uuid,
  p_timezone text
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_dob date;
  v_today date;
begin
  if p_profile_id is null
     or p_timezone is null
     or length(p_timezone) = 0
     or length(p_timezone) > 64 then
    return false;
  end if;

  begin
    v_today := (pg_catalog.now() at time zone p_timezone)::date;
  exception when invalid_parameter_value then
    return false;
  end;

  select coalesce(s.date_of_birth, p.dob::date)
    into v_dob
    from public.profiles p
    left join public.profile_setup s on s.user_id = p.id
   where p.id = p_profile_id
     and coalesce(p.suspended, false) = false;

  if v_dob is null then
    return false;
  end if;

  -- Exact month/day match; Feb 29 -> Mar 1 in non-leap years.
  if extract(month from v_dob) = 2 and extract(day from v_dob) = 29
     and not (
       extract(year from v_today)::int % 4 = 0
       and (extract(year from v_today)::int % 100 <> 0
            or extract(year from v_today)::int % 400 = 0)
     ) then
    return extract(month from v_today) = 3 and extract(day from v_today) = 1;
  end if;

  return extract(month from v_dob) = extract(month from v_today)
     and extract(day from v_dob) = extract(day from v_today);
end;
$$;

revoke all on function public.get_profile_birthday_today(uuid, text)
  from public, anon, authenticated;
grant execute on function public.get_profile_birthday_today(uuid, text)
  to anon, authenticated;

commit;
