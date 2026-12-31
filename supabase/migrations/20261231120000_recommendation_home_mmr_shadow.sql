-- FreeUpper Slice 0 G1 / M1 artefact: server MMR operator + strata policy
-- + immutable snapshot pagination. UNAPPLIED in G1: applying this file to
-- any real database is a separate Mia approval (G2/M1). Nothing here is
-- wired into serving, flags, cohort, or client behaviour.
--
-- Layer A: public.rec_mmr_rank reproduces index-algorithm-v6.js mmrRank
-- exactly over the valid input domain (see docs/recommendation-mmr-g1.md).
-- Canonical input rule: entries carry an explicit ordinal; stable-sort and
-- first-in-pool tie behaviour use that ordinal, never post-id ordering.
-- Layer B: public.rec_home_mmr_policy applies strata segmentation
-- fill -> old_excess -> recycled -> own_excess, MMR within each stratum
-- in fixed 100-blocks, then concatenation. Policy divergence from
-- whole-pool client MMR is deliberate and measured in G2 shadow, not G1.

create or replace function public.rec_mmr_similarity(a jsonb, b jsonb)
returns double precision
language plpgsql immutable
set search_path = ''
as $$
declare
  sim double precision := 0;
  a_topics text[] := array(select distinct jsonb_array_elements_text(coalesce(a->'topics', '[]'::jsonb)));
  b_topics text[] := array(select distinct jsonb_array_elements_text(coalesce(b->'topics', '[]'::jsonb)));
  inter int;
begin
  if nullif(a->>'user_id', '') is not null and a->>'user_id' = b->>'user_id' then
    sim := sim + 0.55;
  end if;
  if coalesce(array_length(a_topics, 1), 0) > 0 and coalesce(array_length(b_topics, 1), 0) > 0 then
    select count(*) into inter from unnest(a_topics) t where t = any (b_topics);
    sim := sim + 0.30 * (inter::double precision /
      (array_length(a_topics, 1) + array_length(b_topics, 1) - inter));
  end if;
  if nullif(a->>'sound_id', '') is not null and a->>'sound_id' = b->>'sound_id' then
    sim := sim + 0.15;
  end if;
  if nullif(a->>'media_type', '') is not null and a->>'media_type' = b->>'media_type' then
    sim := sim + 0.08;
  end if;
  return greatest(0, least(1, sim));
end;
$$;

create or replace function public.rec_mmr_rank(entries jsonb, options jsonb default '{}'::jsonb)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  lambda double precision;
  candidate_limit int;
  ids text[]; users text[]; sounds text[]; medias text[];
  scores double precision[]; expls double precision[]; topics_csv text[];
  remaining int[] := '{}'; selected int[] := '{}';
  creator_order text[] := '{}'; creator_counts int[] := '{}';
  idx int; i int; j int; k int; creator text; cpos int;
  position int; exploration_slot boolean;
  dominant_creator text; dominant_count int;
  last_creator text; has_last boolean; urgent_dominant boolean;
  pool int[]; filtered int[]; recent int[];
  all_break boolean; breaks boolean; recent_count int;
  best int; best_objective double precision;
  objective double precision; max_sim double precision; sim double precision;
  a_topics text[]; b_topics text[]; inter int; t text;
begin
  if entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'rec_mmr_rank: entries must be a jsonb array';
  end if;
  if (select count(*) from jsonb_array_elements(entries)) <>
     (select count(distinct e->>'post_id') from jsonb_array_elements(entries) e) then
    raise exception 'rec_mmr_rank: duplicate post_id (dedupe upstream)';
  end if;
  if exists (select 1 from jsonb_array_elements(entries) e
             where e->>'post_id' is null or e->>'ordinal' is null
                or jsonb_typeof(e->'score') <> 'number') then
    raise exception 'rec_mmr_rank: post_id, ordinal and numeric score are required';
  end if;
  options := coalesce(options, '{}'::jsonb);
  if options ? 'mmr_lambda' then
    lambda := case when jsonb_typeof(options->'mmr_lambda') = 'number'
                   then greatest(0, least(1, (options->>'mmr_lambda')::double precision))
                   else 0 end;
  else lambda := 0.78; end if;
  if options ? 'mmr_candidate_limit' and jsonb_typeof(options->'mmr_candidate_limit') = 'number' then
    candidate_limit := greatest(1, floor((options->>'mmr_candidate_limit')::double precision)::int);
  else candidate_limit := 80; end if;

  select array_agg(e->>'post_id' order by (e->>'ordinal')::int),
         array_agg(e->>'user_id' order by (e->>'ordinal')::int),
         array_agg(e->>'sound_id' order by (e->>'ordinal')::int),
         array_agg(e->>'media_type' order by (e->>'ordinal')::int),
         array_agg((e->>'score')::double precision order by (e->>'ordinal')::int),
         array_agg(coalesce((e->>'exploration')::double precision, 0) order by (e->>'ordinal')::int),
         array_agg(coalesce((select string_agg(distinct x, chr(31))
                               from jsonb_array_elements_text(coalesce(e->'topics','[]'::jsonb)) x), '')
                   order by (e->>'ordinal')::int)
    into ids, users, sounds, medias, scores, expls, topics_csv
    from jsonb_array_elements(entries) e;
  if ids is null then return '[]'::jsonb; end if;

  -- Stable score-descending shortlist order via explicit ordinal.
  select array_agg(g order by scores[g] desc, g asc) into remaining
    from generate_series(1, array_length(ids,1)) g;
  foreach idx in array remaining loop
    creator := coalesce(nullif(users[idx], ''), '__unknown__');
    cpos := array_position(creator_order, creator);
    if cpos is null then
      creator_order := creator_order || creator;
      creator_counts := creator_counts || 1;
    else creator_counts[cpos] := creator_counts[cpos] + 1; end if;
  end loop;

  while coalesce(array_length(remaining,1),0) > 0 loop
    position := coalesce(array_length(selected,1),0);
    exploration_slot := position > 0 and position < 35 and (position + 1) % 7 = 0;
    dominant_creator := null; dominant_count := 0;
    for i in 1..coalesce(array_length(creator_order,1),0) loop
      if creator_counts[i] > dominant_count then
        dominant_count := creator_counts[i]; dominant_creator := creator_order[i];
      end if;
    end loop;
    has_last := position > 0;
    last_creator := case when has_last then users[selected[position]] end;
    -- JS: dominantCreator (unknown-normalised) !== lastCreator (raw).
    urgent_dominant := dominant_creator is not null
      and dominant_creator is distinct from last_creator
      and dominant_count >= (array_length(remaining,1) - dominant_count) + 1;

    pool := remaining[1:least(candidate_limit, array_length(remaining,1))];
    if urgent_dominant then
      pool := '{}';
      foreach idx in array remaining loop
        if coalesce(nullif(users[idx],''),'__unknown__') = dominant_creator then
          pool := pool || idx;
          exit when array_length(pool,1) >= candidate_limit;
        end if;
      end loop;
    elsif exploration_slot then
      filtered := '{}';
      foreach idx in array remaining loop
        if expls[idx] >= 0.55 and scores[idx] >= 35 then
          filtered := filtered || idx;
          exit when array_length(filtered,1) >= candidate_limit;
        end if;
      end loop;
      if coalesce(array_length(filtered,1),0) > 0 then pool := filtered; end if;
    end if;

    if has_last then
      filtered := '{}';
      foreach idx in array pool loop
        if users[idx] is distinct from last_creator then filtered := filtered || idx; end if;
      end loop;
      if coalesce(array_length(filtered,1),0) > 0 then
        pool := filtered;
      else
        filtered := '{}';
        foreach idx in array remaining loop
          if users[idx] is distinct from last_creator then
            filtered := filtered || idx;
            exit when array_length(filtered,1) >= candidate_limit;
          end if;
        end loop;
        if coalesce(array_length(filtered,1),0) > 0 then pool := filtered; end if;
      end if;
    end if;

    recent := case when position = 0 then '{}'::int[]
                   else selected[greatest(1, position-8):position] end;
    all_break := true;
    foreach idx in array pool loop
      recent_count := 0;
      foreach j in array recent loop
        if coalesce(nullif(users[j],''),'__unknown__') =
           coalesce(nullif(users[idx],''),'__unknown__') then
          recent_count := recent_count + 1;
        end if;
      end loop;
      if recent_count < 2 then all_break := false; exit; end if;
    end loop;

    best := null; best_objective := '-Infinity'::double precision;
    foreach idx in array pool loop
      recent_count := 0;
      foreach j in array recent loop
        if coalesce(nullif(users[j],''),'__unknown__') =
           coalesce(nullif(users[idx],''),'__unknown__') then
          recent_count := recent_count + 1;
        end if;
      end loop;
      breaks := recent_count >= 2;
      if breaks and not all_break and not urgent_dominant then continue; end if;
      max_sim := 0;
      if has_last then
        a_topics := case when topics_csv[idx] = '' then '{}'::text[]
                         else string_to_array(topics_csv[idx], chr(31)) end;
        foreach j in array recent loop
          sim := 0;
          if nullif(users[idx],'') is not null and users[idx] = users[j] then
            sim := sim + 0.55; end if;
          b_topics := case when topics_csv[j] = '' then '{}'::text[]
                           else string_to_array(topics_csv[j], chr(31)) end;
          if coalesce(array_length(a_topics,1),0) > 0
             and coalesce(array_length(b_topics,1),0) > 0 then
            inter := 0;
            foreach t in array a_topics loop
              if t = any (b_topics) then inter := inter + 1; end if;
            end loop;
            sim := sim + 0.30 * (inter::double precision /
              (array_length(a_topics,1) + array_length(b_topics,1) - inter));
          end if;
          if nullif(sounds[idx],'') is not null and sounds[idx] = sounds[j] then
            sim := sim + 0.15; end if;
          if nullif(medias[idx],'') is not null and medias[idx] = medias[j] then
            sim := sim + 0.08; end if;
          sim := greatest(0, least(1, sim));
          if sim > max_sim then max_sim := sim; end if;
        end loop;
      end if;
      objective := lambda * (scores[idx] / 100) - (1 - lambda) * max_sim;
      if has_last and users[idx] is not distinct from last_creator then
        objective := objective - 0.18;
      end if;
      if objective > best_objective
         or (objective = best_objective and best is not null
             and scores[idx] > scores[best]) then
        best := idx; best_objective := objective;
      end if;
    end loop;

    if best is null then best := remaining[1]; end if;
    selected := selected || best;
    remaining := array_remove(remaining, best);
    creator := coalesce(nullif(users[best],''), '__unknown__');
    cpos := array_position(creator_order, creator);
    creator_counts[cpos] := greatest(0, creator_counts[cpos] - 1);
  end loop;

  return (select coalesce(jsonb_agg(ids[g] order by ord), '[]'::jsonb)
            from unnest(selected) with ordinality as u(g, ord));
end;
$$;

-- Layer B policy: strata segmentation + MMR within stratum 100-blocks.
-- Input entries additionally carry: stratum
-- ('fill'|'old_excess'|'recycled'|'own_excess'), last_seen_epoch
-- (recycled pre-order, oldest first). Policy normalises upstream:
-- dedupe first occurrence by ordinal, clamp score 0..100, exploration
-- default 0, deterministic pre-policy order per stratum.
create or replace function public.rec_home_mmr_policy(entries jsonb)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  result jsonb := '[]'::jsonb;
  stratum_name text;
  stratum_entries jsonb;
  block_entries jsonb;
  block_start int;
  normalised jsonb;
begin
  if entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'rec_home_mmr_policy: entries must be a jsonb array';
  end if;
  if exists (select 1 from jsonb_array_elements(entries) e
             where coalesce(e->>'stratum', 'fill') not in
               ('fill', 'old_excess', 'recycled', 'own_excess')) then
    raise exception 'rec_home_mmr_policy: unknown stratum';
  end if;

  -- Dedupe first occurrence (lowest ordinal), clamp, default exploration.
  select coalesce(jsonb_agg(e order by (e->>'ordinal')::int), '[]'::jsonb)
    into normalised
    from (select distinct on (value->>'post_id')
            jsonb_set(jsonb_set(value, '{score}',
              to_jsonb(greatest(0, least(100,
                coalesce((value->>'score')::double precision, 0))))),
              '{exploration}',
              to_jsonb(coalesce((value->>'exploration')::double precision, 0))) e
            from jsonb_array_elements(entries)
           order by value->>'post_id', (value->>'ordinal')::int) d;

  foreach stratum_name in array array['fill', 'old_excess', 'recycled', 'own_excess'] loop
    if stratum_name = 'recycled' then
      select coalesce(jsonb_agg(e order by
               coalesce((e->>'last_seen_epoch')::double precision, 0) asc,
               (e->>'score')::double precision desc, e->>'post_id' asc), '[]'::jsonb)
        into stratum_entries
        from jsonb_array_elements(normalised) e
       where coalesce(e->>'stratum', 'fill') = stratum_name;
    else
      select coalesce(jsonb_agg(e order by
               (e->>'score')::double precision desc, e->>'post_id' asc), '[]'::jsonb)
        into stratum_entries
        from jsonb_array_elements(normalised) e
       where coalesce(e->>'stratum', 'fill') = stratum_name;
    end if;

    block_start := 0;
    while block_start < jsonb_array_length(stratum_entries) loop
      select coalesce(jsonb_agg(
               jsonb_set(e, '{ordinal}', to_jsonb(ord - 1)) order by ord), '[]'::jsonb)
        into block_entries
        from jsonb_array_elements(stratum_entries) with ordinality as t(e, ord)
       where ord > block_start and ord <= block_start + 100;
      result := result || public.rec_mmr_rank(block_entries, '{}'::jsonb);
      block_start := block_start + 100;
    end loop;
  end loop;
  return result;
end;
$$;

-- Immutable snapshot pagination (P-A). A snapshot preserves the exact
-- ordered candidate sequence and the exact ranking inputs that produced
-- it. Every page cursor references the same immutable snapshot_id;
-- signing prevents tampering, snapshot identity freezes the set.
-- Stored-snapshot rows are private: RLS on, no client policies/grants.
create table if not exists public.rec_ranking_snapshots (
  snapshot_id uuid primary key,
  viewer_id uuid not null,
  surface text not null,
  tab text not null default '',
  ranking_version text not null,
  sequence jsonb not null,
  inputs jsonb not null,
  inputs_hash text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null
);
alter table public.rec_ranking_snapshots enable row level security;
revoke all on public.rec_ranking_snapshots from public, anon, authenticated;
grant select, insert, delete on public.rec_ranking_snapshots to service_role;

create or replace function public.rec_snapshot_cursor(
  p_snapshot_id uuid, p_offset int, p_last_post_id text,
  p_ranking_version text, p_expires_at timestamptz, p_signing_key text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  payload jsonb := jsonb_build_object(
    'sid', p_snapshot_id, 'off', p_offset, 'last', p_last_post_id,
    'rv', p_ranking_version, 'exp', extract(epoch from p_expires_at)::bigint);
  sig text := encode(sha256(convert_to(p_signing_key || '.' || payload::text, 'UTF8')), 'hex');
begin
  return encode(convert_to((payload || jsonb_build_object('sig', sig))::text, 'UTF8'), 'base64');
end;
$$;

create or replace function public.rec_snapshot_create(
  p_viewer_id uuid, p_surface text, p_tab text, p_ranking_version text,
  p_entries jsonb, p_signing_key text, p_now timestamptz default now(),
  p_page_size int default 20)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid := gen_random_uuid();
  v_sequence jsonb := public.rec_home_mmr_policy(p_entries);
  v_expires timestamptz := p_now + interval '15 minutes';
  v_page jsonb;
begin
  insert into public.rec_ranking_snapshots
    (snapshot_id, viewer_id, surface, tab, ranking_version, sequence,
     inputs, inputs_hash, created_at, expires_at)
  values (v_id, p_viewer_id, p_surface, coalesce(p_tab, ''), p_ranking_version,
     v_sequence, p_entries,
     encode(sha256(convert_to(p_entries::text, 'UTF8')), 'hex'),
     p_now, v_expires);
  select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into v_page
    from jsonb_array_elements(v_sequence) with ordinality as t(e, ord)
   where ord <= greatest(1, p_page_size);
  return jsonb_build_object(
    'status', 'ok', 'snapshot_id', v_id, 'ranking_version', p_ranking_version,
    'expires_at', v_expires, 'page', v_page,
    'total', jsonb_array_length(v_sequence),
    'next_cursor', case when jsonb_array_length(v_sequence) > greatest(1, p_page_size)
      then public.rec_snapshot_cursor(v_id, greatest(1, p_page_size),
             v_sequence->>(greatest(1, p_page_size) - 1),
             p_ranking_version, v_expires, p_signing_key) end);
end;
$$;

-- Page fetch: verifies signature, snapshot identity, viewer/surface/tab/
-- version scope, expiry, offset/last binding, and (when supplied) that
-- current inputs still hash to the frozen inputs. Any mismatch returns a
-- reset status and never a slice of a different sequence.
create or replace function public.rec_snapshot_page(
  p_cursor text, p_viewer_id uuid, p_surface text, p_tab text,
  p_ranking_version text, p_signing_key text,
  p_now timestamptz default now(), p_page_size int default 20,
  p_current_entries jsonb default null)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  payload jsonb;
  snap public.rec_ranking_snapshots%rowtype;
  v_offset int;
  v_page jsonb;
  expected_sig text;
begin
  begin
    payload := convert_from(decode(p_cursor, 'base64'), 'UTF8')::jsonb;
  exception when others then
    return jsonb_build_object('status', 'snapshot_changed');
  end;
  expected_sig := encode(sha256(convert_to(p_signing_key || '.' ||
    (payload - 'sig')::text, 'UTF8')), 'hex');
  if payload->>'sig' is distinct from expected_sig
     or payload->>'rv' is distinct from p_ranking_version then
    return jsonb_build_object('status', 'snapshot_changed');
  end if;
  select * into snap from public.rec_ranking_snapshots
   where snapshot_id = (payload->>'sid')::uuid;
  if not found or snap.viewer_id <> p_viewer_id
     or snap.surface <> p_surface or snap.tab <> coalesce(p_tab, '')
     or snap.ranking_version <> p_ranking_version then
    return jsonb_build_object('status', 'snapshot_changed');
  end if;
  if p_now >= snap.expires_at
     or extract(epoch from p_now)::bigint >= (payload->>'exp')::bigint then
    return jsonb_build_object('status', 'snapshot_expired',
                              'snapshot_id', snap.snapshot_id);
  end if;
  if p_current_entries is not null
     and encode(sha256(convert_to(p_current_entries::text, 'UTF8')), 'hex')
         <> snap.inputs_hash then
    return jsonb_build_object('status', 'snapshot_changed',
                              'snapshot_id', snap.snapshot_id);
  end if;
  v_offset := (payload->>'off')::int;
  if v_offset < 0 or v_offset > jsonb_array_length(snap.sequence)
     or (v_offset > 0 and snap.sequence->>(v_offset - 1) is distinct from payload->>'last') then
    return jsonb_build_object('status', 'snapshot_changed',
                              'snapshot_id', snap.snapshot_id);
  end if;
  select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into v_page
    from jsonb_array_elements(snap.sequence) with ordinality as t(e, ord)
   where ord > v_offset and ord <= v_offset + greatest(1, p_page_size);
  return jsonb_build_object(
    'status', 'ok', 'snapshot_id', snap.snapshot_id,
    'ranking_version', snap.ranking_version, 'expires_at', snap.expires_at,
    'page', v_page, 'total', jsonb_array_length(snap.sequence),
    'next_cursor', case
      when v_offset + greatest(1, p_page_size) < jsonb_array_length(snap.sequence)
      then public.rec_snapshot_cursor(snap.snapshot_id,
             v_offset + greatest(1, p_page_size),
             snap.sequence->>(v_offset + greatest(1, p_page_size) - 1),
             snap.ranking_version, snap.expires_at, p_signing_key) end);
end;
$$;

revoke all on function public.rec_mmr_similarity(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.rec_mmr_rank(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.rec_home_mmr_policy(jsonb) from public, anon, authenticated;
revoke all on function public.rec_snapshot_cursor(uuid, int, text, text, timestamptz, text)
  from public, anon, authenticated;
revoke all on function public.rec_snapshot_create(uuid, text, text, text, jsonb, text, timestamptz, int)
  from public, anon, authenticated;
revoke all on function public.rec_snapshot_page(text, uuid, text, text, text, text, timestamptz, int, jsonb)
  from public, anon, authenticated;
grant execute on function public.rec_mmr_similarity(jsonb, jsonb) to service_role;
grant execute on function public.rec_mmr_rank(jsonb, jsonb) to service_role;
grant execute on function public.rec_home_mmr_policy(jsonb) to service_role;
grant execute on function public.rec_snapshot_cursor(uuid, int, text, text, timestamptz, text)
  to service_role;
grant execute on function public.rec_snapshot_create(uuid, text, text, text, jsonb, text, timestamptz, int)
  to service_role;
grant execute on function public.rec_snapshot_page(text, uuid, text, text, text, text, timestamptz, int, jsonb)
  to service_role;
