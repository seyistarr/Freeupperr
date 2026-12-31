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
-- in fixed 100-blocks (recycled excepted: oldest-seen first is its final
-- order, MMR must not re-sort it), then concatenation. Policy divergence
-- from whole-pool client MMR is deliberate and measured in G2 shadow.
-- Pagination is S-A stateless verify-only: no stored snapshots. The
-- signed cursor carries the immutable snapshot_id + input fingerprint;
-- each page recomputes from caller-supplied entries and slices only on
-- exact fingerprint/snapshot match, otherwise it resets.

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
  n_entries int; sims double precision[]; cidx int[]; recent_counts int[];
begin
  if entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'rec_mmr_rank: entries must be a jsonb array';
  end if;
  if (select count(*) from jsonb_array_elements(entries)) <>
     (select count(distinct e->>'post_id') from jsonb_array_elements(entries) e) then
    raise exception 'rec_mmr_rank: duplicate post_id (dedupe upstream)';
  end if;
  if exists (select 1 from jsonb_array_elements(entries) e
             where e->>'post_id' is null
                or jsonb_typeof(e->'ordinal') <> 'number'
                or (e->>'ordinal')::double precision <> floor((e->>'ordinal')::double precision)
                or jsonb_typeof(e->'score') <> 'number'
                or (e ? 'exploration' and e->'exploration' <> 'null'::jsonb
                    and jsonb_typeof(e->'exploration') <> 'number')
                or (e ? 'topics' and e->'topics' <> 'null'::jsonb
                    and jsonb_typeof(e->'topics') <> 'array')) then
    raise exception 'rec_mmr_rank: post_id, integer ordinal, numeric score/exploration and array topics are required';
  end if;
  if (select count(*) from jsonb_array_elements(entries)) <>
     (select count(distinct (e->>'ordinal')::int) from jsonb_array_elements(entries) e) then
    raise exception 'rec_mmr_rank: duplicate ordinal (canonical input requires unique ordinals)';
  end if;
  options := coalesce(options, '{}'::jsonb);
  if jsonb_typeof(options) <> 'object'
     or (options ? 'mmr_lambda' and options->'mmr_lambda' <> 'null'::jsonb
         and jsonb_typeof(options->'mmr_lambda') <> 'number')
     or (options ? 'mmr_candidate_limit'
         and jsonb_typeof(options->'mmr_candidate_limit') <> 'number') then
    raise exception 'rec_mmr_rank: options must be an object with numeric mmr_lambda/mmr_candidate_limit';
  end if;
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
  n_entries := array_length(ids, 1);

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

  -- Precompute creator index per entry and the symmetric similarity
  -- matrix once (identical arithmetic to per-pair computation; this is
  -- a performance optimisation only, equivalence fixtures prove it).
  cidx := array_fill(0, array[n_entries]);
  for i in 1..n_entries loop
    cidx[i] := array_position(creator_order,
                 coalesce(nullif(users[i], ''), '__unknown__'));
  end loop;
  sims := array_fill(0::double precision, array[n_entries * n_entries]);
  for i in 1..n_entries loop
    a_topics := case when topics_csv[i] = '' then '{}'::text[]
                     else string_to_array(topics_csv[i], chr(31)) end;
    for j in i+1..n_entries loop
      sim := 0;
      if nullif(users[i],'') is not null and users[i] = users[j] then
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
      if nullif(sounds[i],'') is not null and sounds[i] = sounds[j] then
        sim := sim + 0.15; end if;
      if nullif(medias[i],'') is not null and medias[i] = medias[j] then
        sim := sim + 0.08; end if;
      sim := greatest(0, least(1, sim));
      sims[(i-1)*n_entries + j] := sim;
      sims[(j-1)*n_entries + i] := sim;
    end loop;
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
    recent_counts := array_fill(0, array[array_length(creator_order,1)]);
    foreach j in array recent loop
      recent_counts[cidx[j]] := recent_counts[cidx[j]] + 1;
    end loop;
    all_break := true;
    foreach idx in array pool loop
      if recent_counts[cidx[idx]] < 2 then all_break := false; exit; end if;
    end loop;

    best := null; best_objective := '-Infinity'::double precision;
    foreach idx in array pool loop
      breaks := recent_counts[cidx[idx]] >= 2;
      if breaks and not all_break and not urgent_dominant then continue; end if;
      max_sim := 0;
      if has_last then
        foreach j in array recent loop
          sim := sims[(idx-1)*n_entries + j];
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
  if exists (select 1 from jsonb_array_elements(entries) e
             where e->>'post_id' is null
                or jsonb_typeof(e->'ordinal') <> 'number'
                or (e->>'ordinal')::double precision <> floor((e->>'ordinal')::double precision)
                or (e ? 'score' and e->'score' <> 'null'::jsonb
                    and jsonb_typeof(e->'score') <> 'number')
                or (e ? 'exploration' and e->'exploration' <> 'null'::jsonb
                    and jsonb_typeof(e->'exploration') <> 'number')
                or (e ? 'last_seen_epoch' and e->'last_seen_epoch' <> 'null'::jsonb
                    and jsonb_typeof(e->'last_seen_epoch') <> 'number')) then
    raise exception 'rec_home_mmr_policy: post_id, integer ordinal and numeric score/exploration/last_seen_epoch are required';
  end if;
  if (select count(*) from jsonb_array_elements(entries)) <>
     (select count(distinct (e->>'ordinal')::int) from jsonb_array_elements(entries) e) then
    raise exception 'rec_home_mmr_policy: duplicate ordinal';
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

    if stratum_name = 'recycled' then
      -- Oldest-seen first is the FINAL recycled order (G0 contract);
      -- MMR must not re-sort this stratum by score.
      result := result || coalesce(
        (select jsonb_agg(e->>'post_id' order by ord)
           from jsonb_array_elements(stratum_entries) with ordinality as t(e, ord)),
        '[]'::jsonb);
      continue;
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

-- Immutable snapshot pagination (P-A, S-A stateless verify-only).
-- No stored snapshots: nothing is persisted. Page 1 derives an immutable
-- snapshot_id from viewer/surface/tab/ranking_version + the exact input
-- fingerprint + creation epoch, and returns a signed cursor carrying
-- that snapshot_id and fingerprint. Every later page must present the
-- same cursor AND the same candidate entries; the server recomputes the
-- ranked sequence and slices it only when fingerprint, snapshot_id,
-- viewer/surface/tab/version binding, offset/last binding and expiry all
-- match exactly. Any mutation, expiry, replay or mismatch returns a
-- reset status and never a slice of a different sequence; the client
-- restarts at page one replacing -- never appending to -- the old feed.
-- Signing prevents tampering; snapshot identity + fingerprint freeze
-- the candidate set. Signing is proper HMAC-SHA-256 (RFC 2104, built on
-- the sha256() primitive so no pgcrypto extension is required) and the
-- cursor is base64url without padding/newlines.
-- Key handling: the signing key is a service-role-only function
-- parameter, provisioned from a server secret at G2/M1, never sent to
-- clients and never stored in the database. Rotation: create cursors
-- with the current key; page verification also accepts one previous key
-- (p_previous_signing_key) during the 15-minute TTL overlap, then the
-- previous key is retired and its cursors reset to page one.

create or replace function public.rec_hmac_sha256_hex(p_key text, p_message text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  k bytea := convert_to(p_key, 'UTF8');
  ipad bytea := ''::bytea;
  opad bytea := ''::bytea;
  i int;
begin
  if p_key is null or p_key = '' then
    raise exception 'rec_hmac_sha256_hex: signing key required';
  end if;
  if length(k) > 64 then k := sha256(k); end if;
  if length(k) < 64 then
    k := k || decode(repeat('00', 64 - length(k)), 'hex');
  end if;
  for i in 0..63 loop
    ipad := ipad || decode(lpad(to_hex(get_byte(k, i) # 54), 2, '0'), 'hex');
    opad := opad || decode(lpad(to_hex(get_byte(k, i) # 92), 2, '0'), 'hex');
  end loop;
  return encode(sha256(opad || sha256(ipad || convert_to(p_message, 'UTF8'))), 'hex');
end;
$$;

create or replace function public.rec_b64url_encode(p_data bytea)
returns text
language sql immutable
set search_path = ''
as $$
  select translate(encode(p_data, 'base64'), '+/' || chr(10) || '=', '-_');
$$;

create or replace function public.rec_b64url_decode(p_text text)
returns bytea
language plpgsql immutable
set search_path = ''
as $$
declare
  s text := translate(p_text, '-_', '+/');
begin
  if p_text is null or p_text !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'rec_b64url_decode: invalid base64url';
  end if;
  s := s || repeat('=', (4 - length(s) % 4) % 4);
  return decode(s, 'base64');
end;
$$;

create or replace function public.rec_snapshot_inputs_hash(p_entries jsonb)
returns text
language sql immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(p_entries::text, 'UTF8')), 'hex');
$$;

create or replace function public.rec_snapshot_id(
  p_viewer_id uuid, p_surface text, p_tab text, p_ranking_version text,
  p_inputs_hash text, p_created_epoch bigint)
returns uuid
language plpgsql immutable
set search_path = ''
as $$
declare
  h text := encode(sha256(convert_to(
    p_viewer_id::text || '|' || p_surface || '|' || coalesce(p_tab, '') || '|' ||
    p_ranking_version || '|' || p_inputs_hash || '|' || p_created_epoch::text,
    'UTF8')), 'hex');
begin
  return (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) ||
          '-a' || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid;
end;
$$;

create or replace function public.rec_snapshot_cursor(
  p_payload jsonb, p_signing_key text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  sig text := public.rec_hmac_sha256_hex(p_signing_key, p_payload::text);
begin
  return public.rec_b64url_encode(
    convert_to((p_payload || jsonb_build_object('sig', sig))::text, 'UTF8'));
end;
$$;

create or replace function public.rec_snapshot_create(
  p_viewer_id uuid, p_surface text, p_tab text, p_ranking_version text,
  p_entries jsonb, p_signing_key text, p_now timestamptz default now(),
  p_page_size int default 20)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_sequence jsonb := public.rec_home_mmr_policy(p_entries);
  v_hash text := public.rec_snapshot_inputs_hash(p_entries);
  v_iat bigint := extract(epoch from p_now)::bigint;
  v_expires timestamptz := p_now + interval '15 minutes';
  v_id uuid := public.rec_snapshot_id(p_viewer_id, p_surface, p_tab,
                 p_ranking_version, v_hash, v_iat);
  v_size int := greatest(1, p_page_size);
  v_page jsonb;
  v_payload jsonb;
begin
  select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into v_page
    from jsonb_array_elements(v_sequence) with ordinality as t(e, ord)
   where ord <= v_size;
  v_payload := jsonb_build_object(
    'sid', v_id, 'ih', v_hash,
    'vh', substr(encode(sha256(convert_to(p_viewer_id::text, 'UTF8')), 'hex'), 1, 32),
    'surf', p_surface, 'tab', coalesce(p_tab, ''), 'rv', p_ranking_version,
    'iat', v_iat, 'exp', extract(epoch from v_expires)::bigint,
    'off', v_size, 'last', v_sequence->>(v_size - 1));
  return jsonb_build_object(
    'status', 'ok', 'snapshot_id', v_id, 'inputs_hash', v_hash,
    'ranking_version', p_ranking_version, 'expires_at', v_expires,
    'page', v_page, 'total', jsonb_array_length(v_sequence),
    'next_cursor', case when jsonb_array_length(v_sequence) > v_size
      then public.rec_snapshot_cursor(v_payload, p_signing_key) end);
end;
$$;

-- Page fetch (verify-only): caller re-presents the candidate entries;
-- recomputation must reproduce the exact frozen fingerprint, snapshot
-- identity and sequence, otherwise reset. p_current_entries is therefore
-- required in effect: omitting it cannot prove the frozen set, so it
-- resets rather than slicing unverified content.
create or replace function public.rec_snapshot_page(
  p_cursor text, p_viewer_id uuid, p_surface text, p_tab text,
  p_ranking_version text, p_signing_key text,
  p_now timestamptz default now(), p_page_size int default 20,
  p_current_entries jsonb default null,
  p_previous_signing_key text default null)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  payload jsonb;
  v_sequence jsonb;
  v_hash text;
  v_offset int;
  v_size int := greatest(1, p_page_size);
  v_page jsonb;
  v_payload jsonb;
begin
  begin
    payload := convert_from(public.rec_b64url_decode(p_cursor), 'UTF8')::jsonb;
  exception when others then
    return jsonb_build_object('status', 'snapshot_changed');
  end;
  if payload->>'sig' is distinct from
       public.rec_hmac_sha256_hex(p_signing_key, (payload - 'sig')::text)
     and (p_previous_signing_key is null or payload->>'sig' is distinct from
       public.rec_hmac_sha256_hex(p_previous_signing_key, (payload - 'sig')::text)) then
    return jsonb_build_object('status', 'snapshot_changed');
  end if;
  if payload->>'rv' is distinct from p_ranking_version
     or payload->>'surf' is distinct from p_surface
     or payload->>'tab' is distinct from coalesce(p_tab, '')
     or payload->>'vh' is distinct from
        substr(encode(sha256(convert_to(p_viewer_id::text, 'UTF8')), 'hex'), 1, 32) then
    return jsonb_build_object('status', 'snapshot_changed');
  end if;
  if extract(epoch from p_now)::bigint >= (payload->>'exp')::bigint then
    return jsonb_build_object('status', 'snapshot_expired',
                              'snapshot_id', payload->>'sid');
  end if;
  if p_current_entries is null then
    return jsonb_build_object('status', 'snapshot_changed',
                              'snapshot_id', payload->>'sid');
  end if;
  v_hash := public.rec_snapshot_inputs_hash(p_current_entries);
  if v_hash is distinct from payload->>'ih'
     or public.rec_snapshot_id(p_viewer_id, p_surface, p_tab, p_ranking_version,
          v_hash, (payload->>'iat')::bigint)::text is distinct from payload->>'sid' then
    return jsonb_build_object('status', 'snapshot_changed',
                              'snapshot_id', payload->>'sid');
  end if;
  v_sequence := public.rec_home_mmr_policy(p_current_entries);
  v_offset := (payload->>'off')::int;
  if v_offset < 0 or v_offset > jsonb_array_length(v_sequence)
     or (v_offset > 0 and v_sequence->>(v_offset - 1) is distinct from payload->>'last') then
    return jsonb_build_object('status', 'snapshot_changed',
                              'snapshot_id', payload->>'sid');
  end if;
  select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into v_page
    from jsonb_array_elements(v_sequence) with ordinality as t(e, ord)
   where ord > v_offset and ord <= v_offset + v_size;
  v_payload := (payload - 'sig') || jsonb_build_object(
    'off', v_offset + v_size,
    'last', v_sequence->>(v_offset + v_size - 1));
  return jsonb_build_object(
    'status', 'ok', 'snapshot_id', payload->>'sid', 'inputs_hash', v_hash,
    'ranking_version', p_ranking_version,
    'expires_at', to_timestamp((payload->>'exp')::bigint),
    'page', v_page, 'total', jsonb_array_length(v_sequence),
    'next_cursor', case
      when v_offset + v_size < jsonb_array_length(v_sequence)
      then public.rec_snapshot_cursor(v_payload, p_signing_key) end);
end;
$$;

revoke all on function public.rec_mmr_similarity(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.rec_mmr_rank(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.rec_home_mmr_policy(jsonb) from public, anon, authenticated;
revoke all on function public.rec_hmac_sha256_hex(text, text) from public, anon, authenticated;
revoke all on function public.rec_b64url_encode(bytea) from public, anon, authenticated;
revoke all on function public.rec_b64url_decode(text) from public, anon, authenticated;
revoke all on function public.rec_snapshot_inputs_hash(jsonb) from public, anon, authenticated;
revoke all on function public.rec_snapshot_id(uuid, text, text, text, text, bigint)
  from public, anon, authenticated;
revoke all on function public.rec_snapshot_cursor(jsonb, text) from public, anon, authenticated;
revoke all on function public.rec_snapshot_create(uuid, text, text, text, jsonb, text, timestamptz, int)
  from public, anon, authenticated;
revoke all on function public.rec_snapshot_page(text, uuid, text, text, text, text, timestamptz, int, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.rec_mmr_similarity(jsonb, jsonb) to service_role;
grant execute on function public.rec_mmr_rank(jsonb, jsonb) to service_role;
grant execute on function public.rec_home_mmr_policy(jsonb) to service_role;
grant execute on function public.rec_hmac_sha256_hex(text, text) to service_role;
grant execute on function public.rec_b64url_encode(bytea) to service_role;
grant execute on function public.rec_b64url_decode(text) to service_role;
grant execute on function public.rec_snapshot_inputs_hash(jsonb) to service_role;
grant execute on function public.rec_snapshot_id(uuid, text, text, text, text, bigint)
  to service_role;
grant execute on function public.rec_snapshot_cursor(jsonb, text) to service_role;
grant execute on function public.rec_snapshot_create(uuid, text, text, text, jsonb, text, timestamptz, int)
  to service_role;
grant execute on function public.rec_snapshot_page(text, uuid, text, text, text, text, timestamptz, int, jsonb, text)
  to service_role;
