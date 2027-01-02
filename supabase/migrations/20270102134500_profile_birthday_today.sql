-- FreeUpper profile birthday celebration (v2.5.24).
--
-- The React profile header must know when today is the profile owner's
-- birthday and show the celebration to the owner and to other users
-- viewing that profile. The client must never receive the date of birth,
-- the age, or the owner's timezone: D10 revoked client SELECT on
-- profiles.dob and profile_setup is RPC-only. The birthday RPC therefore
-- returns a boolean only and takes no viewer timezone parameter.
--
-- Birthday timezone = the birthday OWNER's timezone (Mia, locked):
--   1. owner's stored IANA timezone (profile_setup.timezone, captured
--      from the owner's own device via set_my_timezone below);
--   2. IANA zone derived from the owner's signup country (first detected
--      signup location, then home_country_code; never the editable
--      profile country), refined by stored region for multi-zone
--      countries where the region is recognisable;
--   3. UTC only if neither is available.
-- Celebration window is midnight-23:59:59 in the owner's timezone; every
-- viewer sees the same window. Actual IANA names only (never fixed UTC
-- offsets) so DST is correct. Stored values are validated against
-- pg_timezone_names; invalid falls through to the next source.
-- February 29 birthdays are celebrated on March 1 in non-leap years.
-- DOB source follows the existing private-profile coalesce order:
-- profile_setup.date_of_birth first, then profiles.dob.
--
-- Rollout gate: this file ships in the PR only. Applying it to production
-- needs Mia's separate explicit SQL approval, before the frontend
-- merge/deploy approval. The frontend fail-closes to no celebration if
-- these RPCs do not exist yet, so either order is safe.
begin;

-- Owner's stored timezone. profile_setup already revokes ALL client
-- access (20261226094500), so this column is never readable by other
-- clients, exactly like date_of_birth.
alter table public.profile_setup
  add column if not exists timezone text
  check (timezone is null or length(timezone) <= 64);
revoke all on table public.profile_setup from public, anon, authenticated;

-- Owner-only capture from the owner's own device. Validated server-side
-- against pg_timezone_names; returns false (never raises) on any problem
-- so capture can never break signup/login/profile.
create or replace function public.set_my_timezone(p_timezone text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null or p_timezone is null or length(p_timezone) > 64 then
    return false;
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    return false;
  end if;
  insert into public.profile_setup (user_id, setup_required, setup_status, timezone)
  values (v_user, false, 'legacy_exempt', p_timezone)
  on conflict (user_id) do update
    set timezone = excluded.timezone, updated_at = pg_catalog.now();
  return true;
exception when others then
  return false;
end;
$$;

revoke all on function public.set_my_timezone(text)
  from public, anon, authenticated;
grant execute on function public.set_my_timezone(text)
  to authenticated;

-- Deterministic signup-country -> IANA mapping. Region refinement covers
-- the common multi-zone countries; otherwise a documented primary zone
-- per country. Unknown country returns null (caller falls back to UTC).
create or replace function public.birthday_timezone_for_country(
  p_country text,
  p_region text
)
returns text
language sql
immutable
set search_path = ''
as $$
  select case upper(coalesce(p_country, ''))
    when 'NG' then 'Africa/Lagos'
    when 'GH' then 'Africa/Accra'
    when 'KE' then 'Africa/Nairobi'
    when 'ZA' then 'Africa/Johannesburg'
    when 'EG' then 'Africa/Cairo'
    when 'MA' then 'Africa/Casablanca'
    when 'DZ' then 'Africa/Algiers'
    when 'TN' then 'Africa/Tunis'
    when 'ET' then 'Africa/Addis_Ababa'
    when 'TZ' then 'Africa/Dar_es_Salaam'
    when 'UG' then 'Africa/Kampala'
    when 'CM' then 'Africa/Douala'
    when 'CI' then 'Africa/Abidjan'
    when 'SN' then 'Africa/Dakar'
    when 'AO' then 'Africa/Luanda'
    when 'ZM' then 'Africa/Lusaka'
    when 'ZW' then 'Africa/Harare'
    when 'MZ' then 'Africa/Maputo'
    when 'GB' then 'Europe/London'
    when 'IE' then 'Europe/Dublin'
    when 'FR' then 'Europe/Paris'
    when 'DE' then 'Europe/Berlin'
    when 'ES' then 'Europe/Madrid'
    when 'PT' then 'Europe/Lisbon'
    when 'IT' then 'Europe/Rome'
    when 'NL' then 'Europe/Amsterdam'
    when 'BE' then 'Europe/Brussels'
    when 'CH' then 'Europe/Zurich'
    when 'AT' then 'Europe/Vienna'
    when 'SE' then 'Europe/Stockholm'
    when 'NO' then 'Europe/Oslo'
    when 'DK' then 'Europe/Copenhagen'
    when 'FI' then 'Europe/Helsinki'
    when 'PL' then 'Europe/Warsaw'
    when 'CZ' then 'Europe/Prague'
    when 'GR' then 'Europe/Athens'
    when 'TR' then 'Europe/Istanbul'
    when 'UA' then 'Europe/Kyiv'
    when 'RO' then 'Europe/Bucharest'
    when 'HU' then 'Europe/Budapest'
    when 'AE' then 'Asia/Dubai'
    when 'SA' then 'Asia/Riyadh'
    when 'QA' then 'Asia/Qatar'
    when 'KW' then 'Asia/Kuwait'
    when 'IL' then 'Asia/Jerusalem'
    when 'IN' then 'Asia/Kolkata'
    when 'PK' then 'Asia/Karachi'
    when 'BD' then 'Asia/Dhaka'
    when 'LK' then 'Asia/Colombo'
    when 'NP' then 'Asia/Kathmandu'
    when 'SG' then 'Asia/Singapore'
    when 'MY' then 'Asia/Kuala_Lumpur'
    when 'TH' then 'Asia/Bangkok'
    when 'VN' then 'Asia/Ho_Chi_Minh'
    when 'PH' then 'Asia/Manila'
    when 'HK' then 'Asia/Hong_Kong'
    when 'TW' then 'Asia/Taipei'
    when 'CN' then 'Asia/Shanghai'
    when 'JP' then 'Asia/Tokyo'
    when 'KR' then 'Asia/Seoul'
    when 'ID' then case
      when lower(coalesce(p_region, '')) ~ '(papua|maluku)' then 'Asia/Jayapura'
      when lower(coalesce(p_region, '')) ~ '(sulawesi|bali|nusa|kalimantan timur|kalimantan selatan)' then 'Asia/Makassar'
      else 'Asia/Jakarta' end
    when 'AU' then case
      when lower(coalesce(p_region, '')) ~ '(western australia|perth)' then 'Australia/Perth'
      when lower(coalesce(p_region, '')) ~ '(queensland|brisbane)' then 'Australia/Brisbane'
      when lower(coalesce(p_region, '')) ~ '(south australia|adelaide)' then 'Australia/Adelaide'
      when lower(coalesce(p_region, '')) ~ '(tasmania|hobart)' then 'Australia/Hobart'
      else 'Australia/Sydney' end
    when 'NZ' then 'Pacific/Auckland'
    when 'US' then case
      when lower(coalesce(p_region, '')) ~ '(california|washington|oregon|nevada|los angeles|san francisco|seattle)' then 'America/Los_Angeles'
      when lower(coalesce(p_region, '')) ~ '(arizona|phoenix)' then 'America/Phoenix'
      when lower(coalesce(p_region, '')) ~ '(colorado|utah|montana|new mexico|wyoming|denver)' then 'America/Denver'
      when lower(coalesce(p_region, '')) ~ '(texas|illinois|minnesota|wisconsin|missouri|louisiana|houston|chicago|dallas)' then 'America/Chicago'
      when lower(coalesce(p_region, '')) ~ '(hawaii|honolulu)' then 'Pacific/Honolulu'
      when lower(coalesce(p_region, '')) ~ '(alaska|anchorage)' then 'America/Anchorage'
      else 'America/New_York' end
    when 'CA' then case
      when lower(coalesce(p_region, '')) ~ '(british columbia|vancouver)' then 'America/Vancouver'
      when lower(coalesce(p_region, '')) ~ '(alberta|calgary|edmonton)' then 'America/Edmonton'
      when lower(coalesce(p_region, '')) ~ '(manitoba|winnipeg)' then 'America/Winnipeg'
      when lower(coalesce(p_region, '')) ~ '(atlantic|halifax|new brunswick|nova scotia)' then 'America/Halifax'
      else 'America/Toronto' end
    when 'MX' then case
      when lower(coalesce(p_region, '')) ~ '(baja california|tijuana)' then 'America/Tijuana'
      else 'America/Mexico_City' end
    when 'BR' then case
      when lower(coalesce(p_region, '')) ~ '(amazonas|manaus)' then 'America/Manaus'
      when lower(coalesce(p_region, '')) ~ '(acre|rio branco)' then 'America/Rio_Branco'
      else 'America/Sao_Paulo' end
    when 'AR' then 'America/Argentina/Buenos_Aires'
    when 'CL' then 'America/Santiago'
    when 'CO' then 'America/Bogota'
    when 'PE' then 'America/Lima'
    when 'VE' then 'America/Caracas'
    when 'RU' then case
      when lower(coalesce(p_region, '')) ~ '(siberia|novosibirsk)' then 'Asia/Novosibirsk'
      when lower(coalesce(p_region, '')) ~ '(vladivostok|primorsky)' then 'Asia/Vladivostok'
      when lower(coalesce(p_region, '')) ~ '(yekaterinburg|sverdlovsk)' then 'Asia/Yekaterinburg'
      else 'Europe/Moscow' end
    else null
  end;
$$;

revoke all on function public.birthday_timezone_for_country(text, text)
  from public, anon, authenticated;

-- Pure birthday-window check at an instant, in the owner's timezone.
create or replace function public.birthday_is_today(
  p_dob date,
  p_timezone text,
  p_at timestamptz
)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_today date;
begin
  if p_dob is null or p_timezone is null or p_at is null then
    return false;
  end if;
  v_today := (p_at at time zone p_timezone)::date;
  if extract(month from p_dob) = 2 and extract(day from p_dob) = 29
     and not (
       extract(year from v_today)::int % 4 = 0
       and (extract(year from v_today)::int % 100 <> 0
            or extract(year from v_today)::int % 400 = 0)
     ) then
    return extract(month from v_today) = 3 and extract(day from v_today) = 1;
  end if;
  return extract(month from p_dob) = extract(month from v_today)
     and extract(day from p_dob) = extract(day from v_today);
end;
$$;

revoke all on function public.birthday_is_today(date, text, timestamptz)
  from public, anon, authenticated;

-- Boolean only. No viewer timezone parameter: the owner's timezone
-- decides, so every viewer sees the same celebration window.
drop function if exists public.get_profile_birthday_today(uuid, text);
create or replace function public.get_profile_birthday_today(
  p_profile_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_dob date;
  v_stored_tz text;
  v_country text;
  v_region text;
  v_tz text;
begin
  if p_profile_id is null then
    return false;
  end if;

  select coalesce(s.date_of_birth, p.dob::date),
         s.timezone,
         coalesce(s.detected_country_code, s.home_country_code),
         case when s.detected_country_code is not null
              then s.detected_region else s.home_region end
    into v_dob, v_stored_tz, v_country, v_region
    from public.profiles p
    left join public.profile_setup s on s.user_id = p.id
   where p.id = p_profile_id
     and coalesce(p.suspended, false) = false;

  if v_dob is null then
    return false;
  end if;

  -- 1. Owner's stored timezone (validated IANA name).
  if v_stored_tz is not null
     and exists (select 1 from pg_catalog.pg_timezone_names where name = v_stored_tz) then
    v_tz := v_stored_tz;
  else
    -- 2. Signup-country-derived IANA zone.
    v_tz := public.birthday_timezone_for_country(v_country, v_region);
    if v_tz is null
       or not exists (select 1 from pg_catalog.pg_timezone_names where name = v_tz) then
      -- 3. UTC last resort.
      v_tz := 'UTC';
    end if;
  end if;

  return public.birthday_is_today(v_dob, v_tz, pg_catalog.now());
end;
$$;

revoke all on function public.get_profile_birthday_today(uuid)
  from public, anon, authenticated;
grant execute on function public.get_profile_birthday_today(uuid)
  to anon, authenticated;

commit;
