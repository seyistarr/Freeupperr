-- FreeUpper shadow leakage metric viewer-context fix (PR only).
--
-- Defect (first candidate_mmr shadow tick, 2026-12-31): leakage_top20
-- counted every candidate (20/20 and 50/50, 73/73 total). The metric
-- called public.rec_post_readable(post, viewer), whose permanent /
-- verification / approved-edge sub-gates key off auth.uid(). The
-- shadow runner is service-role only, so auth.uid() is NULL there and
-- every post read as unreadable -- the same privilege mismatch fixed
-- for the candidate core in 20261228070000, missed in the metric.
--
-- Fix: a viewer-parameterized readability helper with semantics
-- identical to rec_post_readable evaluated for that viewer, using the
-- existing rec_*_for gates and privacy_v2_private.approved_edge
-- directly (the public wrapper additionally requires auth.uid() to be
-- a party to the edge, which is a caller-authentication check, not a
-- readability rule). Only the shadow metric switches to it.
-- rec_post_readable and every serving path are untouched, so actual
-- serving readability security is unchanged. The helper is
-- service-role only: no client can probe readability for an arbitrary
-- viewer.
--
-- Metric semantics clarified in the same transform:
--   * engaged_seen_top20 counted the viewer's OWN engaged posts
--     (core own-exemption; engaged non-own posts never enter the
--     candidate pool). Split into engaged_seen_nonown_top20 (the
--     hard guardrail) and engaged_own_top20 (allowed, own cap).
--   * old_top10 5/8 on the first tick was the soft cap meeting thin
--     fill inventory (fill < 10, recycled old posts complete the
--     top-10 under frozen strata precedence), not a cap leak -- with
--     one real leak: own old posts beyond the old-rank window stayed
--     in fill via the own exemption. Own old posts beyond old_rn 4
--     now classify old_excess (own cap still bounds own_top10 <= 3),
--     so fill old <= 4 always. old_cap_violation_top10 counts excess
--     only when fill >= 10 (cap applicable); thin-fill excess is
--     reported as old_cap_soft_excess_top10 with fill counts.
--   * seen_repeat_top20 split: recent (<90d) preview-seen non-own
--     repeats outside the recycled stratum are the violation-shaped
--     count; own/aged preview repeats are eligibility, not leakage.
--
-- No shadow/serving/cohort/config change. Applying this migration,
-- re-enabling shadow, and any serving change remain separate Mia
-- approvals. Idempotent: marker-guarded transform; a shadow runner
-- without the expected fragments raises instead of drifting.
BEGIN;

CREATE OR REPLACE FUNCTION public.rec_post_readable_for(
  p_post_id uuid, p_viewer uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_viewer IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.posts p
    JOIN public.profiles author ON author.id = p.user_id
    WHERE p.id = p_post_id
      AND p.publishing_state = 'published'
      AND p.is_deleted IS FALSE
      AND p.is_hidden IS FALSE
      AND author.suspended IS FALSE
      AND COALESCE(author.hide_all_posts, false) = false
      AND public.rec_permanent_post_readable_for(p.id, p.user_id, p_viewer)
      AND public.rec_verification_post_readable_for(p.id, p.user_id, p_viewer)
      AND NOT public.rec_blocked_between(p_viewer, p.user_id)
      AND (
        p.user_id = p_viewer
        OR (p.visibility = 'public'
              AND (author.is_private IS FALSE
                   OR privacy_v2_private.approved_edge(p_viewer, p.user_id)))
        OR (p.visibility = 'followers'
              AND privacy_v2_private.approved_edge(p_viewer, p.user_id))
        OR (p.visibility = 'friends'
              AND privacy_v2_private.approved_edge(p_viewer, p.user_id)
              AND privacy_v2_private.approved_edge(p.user_id, p_viewer))
      )
  )
$$;
REVOKE ALL ON FUNCTION public.rec_post_readable_for(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_post_readable_for(uuid, uuid)
  TO service_role;

DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_home_mmr_shadow_run'
    AND pg_get_function_identity_arguments(p.oid) =
        'p_viewer uuid, p_hmac_key text';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'rec_home_mmr_shadow_run not found; apply 20261231130000 first';
  END IF;
  IF v_def LIKE '%shadow_leakage_viewer_context_v1%' THEN
    RETURN; -- already applied
  END IF;

  v_new := v_def;

  -- Marker + leakage metric: viewer-parameterized readability.
  v_new := replace(v_new,
    'WHERE NOT public.rec_post_readable(t.post_id::uuid, p_viewer))',
    'WHERE NOT public.rec_post_readable_for(t.post_id::uuid, p_viewer))');
  -- replace() above rewrites both leakage counts (top20 and total).

  -- Own old posts beyond the old-rank window are old_excess, not fill:
  -- the own exemption waives visibility/seen, not the old-post cap.
  v_new := replace(v_new,
    'WHEN age_days > 90 AND old_rn > 4 AND NOT own THEN ''old_excess''',
    'WHEN age_days > 90 AND old_rn > 4 THEN ''old_excess''');

  -- Engaged/seen/old metric splits (measured, guardrail-shaped).
  v_new := replace(v_new,
    '(SELECT count(*) FROM top20 WHERE engaged) AS engaged_seen_top20,',
    '(SELECT count(*) FROM top20 WHERE engaged) AS engaged_seen_top20,' || chr(10)
    || '        (SELECT count(*) FROM top20 WHERE engaged AND NOT own)' || chr(10)
    || '          AS engaged_seen_nonown_top20,' || chr(10)
    || '        (SELECT count(*) FROM top20 WHERE engaged AND own)' || chr(10)
    || '          AS engaged_own_top20,' || chr(10)
    || '        (SELECT count(*) FROM top20 WHERE is_seen AND NOT engaged' || chr(10)
    || '           AND NOT own AND stratum <> ''recycled''' || chr(10)
    || '           AND last_seen_epoch > extract(epoch FROM now() - interval ''90 days''))' || chr(10)
    || '          AS seen_repeat_nonown_recent_top20,');

  v_new := replace(v_new,
    '(SELECT count(*) FROM mmr_ent WHERE ord<=10 AND age_days > 90)' || chr(10)
    || '          AS old_top10,',
    '(SELECT count(*) FROM mmr_ent WHERE ord<=10 AND age_days > 90)' || chr(10)
    || '          AS old_top10,' || chr(10)
    || '        (SELECT count(*) FROM mmr_ent WHERE ord<=10 AND age_days > 90 AND own)' || chr(10)
    || '          AS old_own_top10,' || chr(10)
    || '        (SELECT count(*) FROM mmr_ent WHERE ord<=10 AND age_days > 90' || chr(10)
    || '           AND stratum = ''recycled'') AS old_recycled_top10,' || chr(10)
    || '        (SELECT count(*) FROM ent WHERE stratum = ''fill'') AS fill_count,' || chr(10)
    || '        (SELECT count(*) FROM ent WHERE stratum = ''fill'' AND age_days <= 90)' || chr(10)
    || '          AS fill_nonold_count,');

  -- JSON fields for the splits + cap applicability. Violation counts
  -- excess only when fill could have filled the top-10 (soft cap);
  -- thin-fill excess stays visible as soft excess, never hidden.
  v_new := replace(v_new,
    '''engaged_seen_top20'', engaged_seen_top20,',
    '''engaged_seen_top20'', engaged_seen_top20,' || chr(10)
    || '      ''engaged_seen_nonown_top20'', engaged_seen_nonown_top20,' || chr(10)
    || '      ''engaged_own_top20'', engaged_own_top20,' || chr(10)
    || '      ''seen_repeat_nonown_recent_top20'', seen_repeat_nonown_recent_top20,');

  v_new := replace(v_new,
    '''old_top10'', old_top10,',
    '''old_top10'', old_top10,' || chr(10)
    || '      ''old_own_top10'', old_own_top10,' || chr(10)
    || '      ''old_recycled_top10'', old_recycled_top10,' || chr(10)
    || '      ''fill_count'', fill_count,' || chr(10)
    || '      ''fill_nonold_count'', fill_nonold_count,' || chr(10)
    || '      ''old_cap_soft_excess_top10'', GREATEST(old_top10 - 4, 0),' || chr(10)
    || '      ''old_cap_violation_top10'',' || chr(10)
    || '        CASE WHEN fill_count >= 10 THEN GREATEST(old_top10 - 4, 0) ELSE 0 END,');

  -- Added metric fields push jsonb_build_object past the 100-argument
  -- function limit (54023); split it into two merged objects.
  v_new := replace(v_new,
    'END,' || chr(10) || '      ''recycled_count'', recycled_count,',
    'END) || jsonb_build_object(''recycled_count'', recycled_count,');

  v_new := replace(v_new,
    'BEGIN' || chr(10) || '    WITH cand AS (',
    'BEGIN' || chr(10)
    || '    -- shadow_leakage_viewer_context_v1: leakage via' || chr(10)
    || '    -- rec_post_readable_for (no auth.uid under service-role).' || chr(10)
    || '    WITH cand AS (');

  -- Fragment-specific guards: each replace must prove its own output,
  -- not a string a different replace introduces (drift must raise at
  -- apply time, never install a runner that errors at runtime).
  IF v_new NOT LIKE '%shadow_leakage_viewer_context_v1%'
     OR (length(v_new) - length(replace(v_new,
          'rec_post_readable_for(t.post_id::uuid, p_viewer)', '')))
        / length('rec_post_readable_for(t.post_id::uuid, p_viewer)') <> 2
     OR v_new LIKE '%NOT public.rec_post_readable(t.post_id%'
     OR v_new NOT LIKE '%AS engaged_seen_nonown_top20,%'
     OR v_new NOT LIKE '%AS engaged_own_top20,%'
     OR v_new NOT LIKE '%AS seen_repeat_nonown_recent_top20,%'
     OR v_new NOT LIKE '%AS old_own_top10,%'
     OR v_new NOT LIKE '%AS old_recycled_top10,%'
     OR v_new NOT LIKE '%AS fill_count,%'
     OR v_new NOT LIKE '%AS fill_nonold_count,%'
     OR v_new NOT LIKE '%WHEN age_days > 90 AND old_rn > 4 THEN ''old_excess''%'
     OR v_new NOT LIKE '%''engaged_seen_nonown_top20'', engaged_seen_nonown_top20,%'
     OR v_new NOT LIKE '%''engaged_own_top20'', engaged_own_top20,%'
     OR v_new NOT LIKE '%''seen_repeat_nonown_recent_top20'', seen_repeat_nonown_recent_top20,%'
     OR v_new NOT LIKE '%''old_own_top10'', old_own_top10,%'
     OR v_new NOT LIKE '%''old_recycled_top10'', old_recycled_top10,%'
     OR v_new NOT LIKE '%''fill_count'', fill_count,%'
     OR v_new NOT LIKE '%''fill_nonold_count'', fill_nonold_count,%'
     OR v_new NOT LIKE '%''old_cap_soft_excess_top10'', GREATEST(old_top10 - 4, 0),%'
     OR v_new NOT LIKE '%''old_cap_violation_top10'',%'
     OR v_new NOT LIKE '%|| jsonb_build_object(''recycled_count''%'
     OR v_new LIKE '%old_rn > 4 AND NOT own%' THEN
    RAISE EXCEPTION 'shadow leakage transform drift: expected runner fragments not found';
  END IF;
  EXECUTE v_new;
END $$;

REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_run(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_run(uuid, text)
  TO service_role;

-- Health: guardrail totals for the split metrics. Pre-fix rows lack
-- the new fields; their leakage totals are the known false counts and
-- must not be mixed into a post-fix evidence window.
DO $$
DECLARE
  v_def text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rec_home_mmr_shadow_health'
    AND pg_get_function_identity_arguments(p.oid) = 'p_days integer';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'rec_home_mmr_shadow_health not found; apply 20261231130000 first';
  END IF;
  IF v_def LIKE '%engaged_seen_nonown_total%' THEN
    RETURN; -- already applied
  END IF;

  v_new := replace(v_def,
    'COALESCE(sum((metrics->>''leakage_top20'')::int)' || chr(10)
    || '        FILTER (WHERE metrics->>''status''=''ok''),0) AS leakage_total,',
    'COALESCE(sum((metrics->>''leakage_top20'')::int)' || chr(10)
    || '        FILTER (WHERE metrics->>''status''=''ok''),0) AS leakage_total,' || chr(10)
    || '      COALESCE(sum((metrics->>''engaged_seen_nonown_top20'')::int)' || chr(10)
    || '        FILTER (WHERE metrics->>''status''=''ok''),0) AS engaged_nonown_total,' || chr(10)
    || '      COALESCE(sum((metrics->>''old_cap_violation_top10'')::int)' || chr(10)
    || '        FILTER (WHERE metrics->>''status''=''ok''),0) AS old_cap_violation_total,');

  v_new := replace(v_new,
    '''leakage_top20_total'', leakage_total,',
    '''leakage_top20_total'', leakage_total,' || chr(10)
    || '    ''engaged_seen_nonown_total'', engaged_nonown_total,' || chr(10)
    || '    ''old_cap_violation_total'', old_cap_violation_total,');

  IF v_new NOT LIKE '%AS engaged_nonown_total,%'
     OR v_new NOT LIKE '%AS old_cap_violation_total,%'
     OR v_new NOT LIKE '%''engaged_seen_nonown_total'', engaged_nonown_total,%'
     OR v_new NOT LIKE '%''old_cap_violation_total'', old_cap_violation_total,%' THEN
    RAISE EXCEPTION 'shadow health transform drift: expected fragments not found';
  END IF;
  EXECUTE v_new;
END $$;

REVOKE ALL ON FUNCTION public.rec_home_mmr_shadow_health(int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rec_home_mmr_shadow_health(int)
  TO service_role;

COMMIT;
