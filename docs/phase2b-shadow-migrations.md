# Phase 2b shadow migrations — effects, mutations, rollback

Two separately approvable files. Neither is applied by PR #100; each
needs Mia's explicit production SQL approval. Flags stay disabled;
no surface activation; live v2.4.4 / Phase 1 serving unchanged.

## 20261228120000 schema/security/shadow core
Creates rec_shadow_profiles (4 disabled rows) + rec_country_codes
(current ISO 3166-1 alpha-2 only; obsolete DD/RH/VD/YD etc purged),
rec_post_candidates_v2 + shadow/snapshot/fairness RPCs (service-role
only; execution raises unless phase2b_shadow_enabled=true AND the
requested rec_shadow_profiles row is enabled — no fallback profile),
legacy rec_post_candidates replaced source-aware (home tier only
loc_source='home'; session_modal/active feed active tier only;
viewer active recency-bounded, never conflated with home) so
get_home_candidates_shadow evidence continuity cannot rank inferred
location as home,
video watch columns + kind constraint, record_impressions
replacement (watched/skipped fail closed while
phase2b_video_signals_enabled=false, video surfaces only, validated
AFTER anchor-elapsed clamp +1s slack: completion-only earns nothing,
completion credit needs >=2s clamped watch, replays bounded by
clamped watch, watch metrics stripped on non-video kinds; opened
keeps Phase 1 preview semantics), chips RPCs (flag-gated,
readability-checked).
Live-data mutation: none except rec_config flag rows (all false) and
config/reference rows above. record_impressions replacement is a
live behavior surface: with video flag off it must be behaviorally
identical to Phase 1 for rendered/seen/opened/engaged.
Rollback: drop new tables/functions/columns, restore prior
record_impressions and legacy rec_post_candidates from
20261228070000 definition, delete
flag rows. Watch columns droppable (no data while flag off).

## 20261228121000 location backfills + triggers (live-data mutation)
Requires 120000. Mutations on apply:
1. user_sessions: country_code backfilled from country name where
   null (~179 rows at review); repair trigger on future writes.
2. post_location_snapshots: loc_source constraint widened;
   null-location snapshots get modal country (>=3 sessions, >=60%)
   with loc_source='session_modal' (subset of 52 null at review).
3. stamp_post_location() replaced: new posts stamped home-primary,
   active secondary, source-aware; city only with home country.
Rollback limitations: backfilled codes/modal values are not
distinguishable from organically-written values after the fact —
snapshot counts/ids before apply if exact reversal is required;
otherwise reversal = null country_code where country name maps to it
and it was null pre-apply (unknowable post-hoc), clear
session_modal snapshots, drop repair trigger, restore prior
stamp_post_location from 20261228060000. Single transaction: a
failure mid-apply rolls back fully; post-apply rollback is manual.
Recovery: re-running either file is idempotent (config refresh
never touches enabled; backfills only fill nulls).
