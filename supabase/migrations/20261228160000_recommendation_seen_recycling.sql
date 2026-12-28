-- Seen-recycling + own-post cap fix (PR only; NOT applied by this PR).
-- Defect (2026-12-28, allowlist evidence): on a thin corpus, strict
-- seen-exclusion starves active Home candidate users (one viewer had
-- 9 candidates: 8 own + 1 other after seeing 93 other posts), and the
-- own-post seen exemption backfills the feed with the viewer's own
-- posts. Phase 1 masked this by repeating seen posts.
-- Fix, Home candidate variant only (baseline/video/Phase 1 untouched):
--   1. Seen-recycling fallback: when unseen other-author candidates
--      fall below 20, preview-seen non-engaged posts (seen within
--      90 days; older non-engaged seen already recycle under the
--      existing rule) re-enter demoted below every unseen post,
--      oldest-seen first, with the existing 0.5 seen score penalty.
--      Engaged-seen posts are NEVER recycled. When unseen inventory
--      is healthy (>= 20) recycled posts stay excluded, preserving
--      the validated candidate behaviour.
--   2. Own-post cap: at most 3 own posts rank in the top window;
--      further own posts demote below every non-excess post
--      (including recycled fill), never excluded, so deep pagination
--      still reaches them when eligible fill exists.
-- Studio-source eligibility is a separate product decision: untouched.
-- All privacy/block/hidden/visibility/age/location-source gates,
-- freshness 22 + soft cap 4, quota basis and pagination stability
-- are preserved verbatim. No flag/cohort/config changes.
-- Idempotent: re-apply skips when the marker is present; a core
-- without the expected fragments raises instead of silently drifting.
BEGIN;

DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_post_candidates_core'
    AND pg_get_function_identity_arguments(p.oid) =
        'p_viewer uuid, p_surface text, p_tab text, p_limit integer, p_source text, p_variant text, p_quota_basis integer';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'rec_post_candidates_core not found; apply 20261228150000 first';
  END IF;
  IF v_def LIKE '%seen_recycling_v1%' THEN
    RETURN; -- already applied
  END IF;

  v_new := v_def;

  -- Carry engaged flag out of cand.
  v_new := replace(v_new,
    's.last_seen_at AS last_seen',
    's.last_seen_at AS last_seen,' || chr(10)
    || '      COALESCE(s.engaged, false) AS engaged');

  -- Admit preview-seen non-engaged posts as recycling candidates
  -- (Home candidate exclude-policy only). Engaged-seen and
  -- watched-seen stay excluded here exactly as before.
  v_new := replace(v_new,
    '        OR (s.engaged = false AND s.last_seen_at < now() - interval ''90 days'')',
    '        OR (s.engaged = false AND s.last_seen_at < now() - interval ''90 days'')'
    || chr(10)
    || '        OR (p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '              AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '              AND v_seen_policy = ''exclude'''
    || chr(10)
    || '              AND s.seen_strength = ''preview'' AND s.engaged = false)');

  -- Flag newly-recycled preview posts (seen within 90 days; older
  -- non-engaged seen already eligible under the pre-existing rule)
  -- and count unseen other-author inventory for the <20 trigger.
  v_new := replace(v_new,
    '    SELECT cid, ccreated, age_days, is_seen, own,',
    '    SELECT cid, ccreated, age_days, is_seen, own, last_seen,'
    || chr(10)
    || '      -- seen_recycling_v1: preview-only, engaged never recycled.'
    || chr(10)
    || '      (p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '        AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '        AND v_seen_policy = ''exclude'''
    || chr(10)
    || '        AND is_seen AND NOT own AND seen_strength = ''preview'''
    || chr(10)
    || '        AND NOT engaged'
    || chr(10)
    || '        AND last_seen >= now() - interval ''90 days'') AS recycled_preview,'
    || chr(10)
    || '      count(*) FILTER (WHERE NOT own AND NOT is_seen) OVER ()'
    || ' AS unseen_other_count,');

  -- Recycled and own posts must not consume unseen quota slots on
  -- Home candidate: partition pool rank by own/recycled ONLY there.
  -- The own key is constant-false on baseline/video/other surfaces,
  -- so their pool composition and ordering are exactly pre-fix.
  v_new := replace(v_new,
    '        PARTITION BY CASE',
    '        PARTITION BY (p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '            AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '            AND v_seen_policy = ''exclude'' AND own),'
    || chr(10)
    || '          (p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '            AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '            AND v_seen_policy = ''exclude'''
    || chr(10)
    || '            AND is_seen AND NOT own AND seen_strength = ''preview'''
    || chr(10)
    || '            AND NOT engaged'
    || chr(10)
    || '            AND last_seen >= now() - interval ''90 days''),'
    || chr(10)
    || '          CASE');

  -- Carry recycling fields through quota pick / fill.
  v_new := replace(v_new,
    'SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own, 0 AS fill FROM quota_pick',
    'SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own,'
    || ' last_seen, recycled_preview, unseen_other_count, 0 AS fill FROM quota_pick');
  v_new := replace(v_new,
    'SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own, 1 AS fill FROM scored',
    'SELECT cid, pool_name, total_score, ccreated, age_days, is_seen, own,'
    || ' last_seen, recycled_preview, unseen_other_count, 1 AS fill FROM scored');

  -- Recycled/own old posts must not consume the soft-cap window
  -- for unseen other-author old posts (Home candidate only;
  -- recycled_preview is false elsewhere and the own key is
  -- constant-false elsewhere, preserving baseline/video order).
  v_new := replace(v_new,
    'row_number() OVER (PARTITION BY (age_days > 90)',
    'row_number() OVER (PARTITION BY (recycled_preview,'
    || chr(10)
    || '          (p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '            AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '            AND v_seen_policy = ''exclude'' AND own),'
    || chr(10)
    || '          age_days > 90)');

  -- Own-post rank for the top-window cap (max 3 own before demotion).
  v_new := replace(v_new,
    '        ORDER BY fill, total_score DESC, ccreated DESC, cid ASC) AS old_rank',
    '        ORDER BY fill, total_score DESC, ccreated DESC, cid ASC) AS old_rank,'
    || chr(10)
    || '      row_number() OVER (PARTITION BY own'
    || chr(10)
    || '        ORDER BY fill, total_score DESC, ccreated DESC, cid ASC) AS own_rank');

  -- Healthy inventory: recycled posts stay excluded. Starved
  -- inventory: they fill below unseen, oldest-seen first. Excess own
  -- posts demote below all non-excess fill, never excluded.
  v_new := replace(v_new,
    '  SELECT cid, pool_name, round(total_score, 4), ccreated' || chr(10)
    || '  FROM capped',
    '  SELECT cid, pool_name, round(total_score, 4), ccreated' || chr(10)
    || '  FROM capped' || chr(10)
    || '  WHERE NOT (recycled_preview AND unseen_other_count >= 20)');
  v_new := replace(v_new,
    '    CASE WHEN NOT v_following AND v_old_cap > 0 AND age_days > 90',
    '    CASE WHEN p_surface = ''home'' AND COALESCE(p_tab, '''') = '''''
    || chr(10)
    || '              AND COALESCE(p_variant, ''candidate'') = ''candidate'''
    || chr(10)
    || '              AND own AND own_rank > 3 THEN 1 ELSE 0 END,'
    || chr(10)
    || '    CASE WHEN recycled_preview THEN 1 ELSE 0 END,'
    || chr(10)
    || '    CASE WHEN NOT v_following AND v_old_cap > 0 AND age_days > 90');
  v_new := replace(v_new,
    '    fill, total_score DESC, ccreated DESC, cid ASC' || chr(10)
    || '  LIMIT v_limit;',
    '    CASE WHEN recycled_preview'
    || ' THEN extract(epoch FROM last_seen) ELSE 0 END,'
    || chr(10)
    || '    fill, total_score DESC, ccreated DESC, cid ASC' || chr(10)
    || '  LIMIT v_limit;');

  IF v_new NOT LIKE '%seen_recycling_v1%'
     OR v_new NOT LIKE '%recycled_preview%'
     OR v_new NOT LIKE '%unseen_other_count >= 20%'
     OR v_new NOT LIKE '%own_rank > 3%'
     OR v_new NOT LIKE '%s.seen_strength = ''preview'' AND s.engaged = false%'
     OR v_new NOT LIKE '%PARTITION BY own%'
     OR v_new NOT LIKE '%PARTITION BY (p_surface = ''home''%'
     OR v_new NOT LIKE '%(recycled_preview,%'
     OR v_new NOT LIKE '%extract(epoch FROM last_seen)%'
     OR v_new NOT LIKE '%round(v_quota_basis%'
     OR v_new LIKE '%round(v_limit%' THEN
    RAISE EXCEPTION 'seen-recycling transform drift: expected core fragments not found';
  END IF;
  EXECUTE v_new;
END $$;

REVOKE ALL ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_candidates_core(uuid, text, text, int, text, text, int)
  TO service_role;

COMMIT;
