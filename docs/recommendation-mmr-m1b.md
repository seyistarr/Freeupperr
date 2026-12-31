# FreeUpper M1b — Home MMR shadow wiring (installed, default OFF)

Status: merged as PR #164; migration
`20261231130000_recommendation_home_mmr_shadow_wiring.sql` applied
in production (recorded `20261231132054`) with shadow/serving OFF,
`candidate_mmr` disabled, and no HMAC secret provisioned. M1a
functions are live inert (migration `20261231120000`, recorded
`20261231122800`). Provisioning the HMAC secret and enabling shadow
remain separate Mia approvals; see
`recommendation-mmr-secret-architecture.md`.

## What M1b adds (all default OFF)

- Config: `home_mmr_shadow_enabled=false`,
  `home_mmr_serving_enabled=false` (stays false through G2–G4),
  `home_mmr_allowlist_only=true`,
  `home_mmr_shadow_sample_rate=1.0` (100% of allowlist sessions),
  latency p95 bound 250 ms, snapshot reset-rate bound 5% — bounds
  recorded before the evidence window starts.
- Profile `candidate_mmr` cloned from settled Home candidate
  (freshness 22, soft cap 4), MMR λ0.78 / limit 80 /
  `ranking_version=home-mmr-v1`, **enabled=false** (never refreshed
  by re-apply).
- `rec_home_mmr_shadow_run(viewer, hmac_key)` — service-role only,
  off the user path. Gates in order: shadow flag, profile enabled,
  allowlist membership, HMAC key present (≥32 chars, fail-closed
  `secret_unconfigured`). Captures one frozen candidate set from
  existing `rec_post_candidates_core`, derives strata
  fill → old_excess → recycled (oldest-seen final) → own_excess,
  runs `rec_home_mmr_policy`, simulated whole-pool v6
  (`rec_mmr_rank`, labelled simulated — client-local signals
  unavailable), and an S-A snapshot create/page probe. Stores
  aggregate metrics only in existing `rec_shadow_runs`: counts,
  top-10/20 overlap, own/old top-10, recycled/engaged-recycled,
  snapshot reset, latency. No post ids, text, location, IP, DOB.
  Errors are caught, recorded aggregate-only with SQLSTATE, and
  returned as status — fail-open for serving (never in serving
  path), fail-visible in monitoring.
- `rec_home_mmr_shadow_sample(hmac_key)` — off-path sampler:
  allowlist viewers with Home deliveries in last 24h, at most one
  comparison per viewer per 30 minutes (session proxy). Viewer
  identity comes from recorded deliveries/cohort config server-side,
  never client input. Host (scheduled service-role job) is chosen
  at shadow-activation approval; nothing schedules it yet.
- `rec_home_mmr_shadow_health(days)` — aggregate window health:
  runs/ok/error/secret-unconfigured, sessions, engaged-recycled
  total, snapshot resets, latency p95. No ids in output.
- `rec_home_mmr_shadow_prune()` — deletes `candidate_mmr` runs
  older than 30 days only.

All four functions: service-role execute only, `search_path=''`,
SECURITY DEFINER (need core/profile/cohort reads), no client grants.

## HMAC secret (unconfigured)

Shadow cannot run until Mia sets `REC_CURSOR_HMAC_KEY` in the
Supabase Edge Function secrets for the `rec-home-mmr-shadow` owner
(see `recommendation-mmr-secret-architecture.md`) — never in
chat/DB/repo/client. Runner receives it as a service-role
parameter; rotation uses previous-key verification during the
15-minute cursor TTL (G1-proven).

## Evidence bar (frozen, G0)

Beyond allowlist requires, over one window: 7 consecutive days
shadow, ≥100 eligible sessions, hard guardrails daily (leakage 0,
engaged-recycled 0, strata violations 0, own top-10 ≤3, >90d
top-10 ≤4, interest/location drop ≤5pp), zero pagination
duplicates/gaps, RPC errors <1%, latency/reset within bounds
above, separate Mia approval. Evidence classes labelled synthetic /
frozen-snapshot / real allowlist; "equivalence" is Layer A only.

## Rollback

Shadow flag off stops all shadow work; serving/cohort untouched.
SQL rollback = drop the four `rec_home_mmr_shadow_*` functions;
config keys/profile row additive and harmless off. Aggregates
expire via prune or separate deletion approval.

## Tests

`tests/recommendation-mmr-shadow-wiring.test.js` (disposable
PGlite, stub core): defaults OFF/no writes, secret fail-closed,
non-allowlist skip, allowlist aggregate guardrails + no post ids in
metrics, sampler dedupe, service-role grants, 30d prune scope,
idempotent re-apply. Synthetic evidence only.

## HOLD corrections (review at a9bbbd5)

- Guardrails measured, never hardcoded: strata/recycled-order
  violations counted from the output sequence; leakage via
  `rec_post_readable`; interest/location shares + drop (pp) with
  explicit `*_available=false` and null shares when viewer
  interests/home country or post location are missing;
  seen-repeat (preview), engaged-seen, top-author share,
  author/topic/media diversity, median age, pool shares,
  smaller-creator share (author ≤5 posts), Kendall tau and
  truncated RBO (p=0.9, depth 20) vs pre-MMR and simulated v6.
- Snapshot probe asserts page 1 = ranked[1..20] and cursor page =
  ranked[21..40]; duplicates/gaps measured.
- Sample rate honoured deterministically per viewer per Lagos day
  (0 = nobody, 1 = all eligible, partial = stable subset).
  Changing the rate resets the evidence window.
- Health sessions count ok (eligible) runs only; error rate,
  strata/leakage totals, reset rate and latency p95 are compared
  against recorded bounds with breach flags.
- Simulated v6 uses identical frozen inputs with genuine
  media_type/sound_id from posts and exploration derived by the
  client formula from real impressions/age/creator count;
  client-local signals reported `unavailable`, never fabricated.
- Error/secret recording can never raise; sampler serializes per
  viewer with an advisory lock and re-checks dedupe under it.
- Re-applying the migration preserves enabled config/profile: it
  is not a kill switch. Shadow flag off is.

## Leakage metric viewer-context fix (2026-12-31 first tick)

First shadow tick reported leakage 20/20 top-20 (50/50, 73/73 total):
the metric called `rec_post_readable`, whose permanent/verification/
approved-edge sub-gates key off `auth.uid()` — NULL under the
service-role shadow runner, so every post read unreadable. Migration
`20261231210000` adds viewer-parameterized `rec_post_readable_for`
(service-role only, existing `rec_*_for` gates +
`privacy_v2_private.approved_edge` directly) and points only the
shadow metric at it; `rec_post_readable` and serving are untouched.
Pre-fix leakage rows are false counts and must not enter a post-fix
evidence window. Residual: the candidate core itself still calls the
auth-gated approved-edge wrapper, so approved private/followers/
friends posts are absent from the shadow pool under service-role —
pool bias, separate core gate, not a leakage false-negative.

Same fix, metric semantics: `engaged_seen_nonown_top20` is the hard
guardrail (own engaged posts are core-exempt and split out as
`engaged_own_top20`); own old posts beyond the old-rank window now
classify `old_excess` so fill old ≤ 4, with
`old_cap_violation_top10` counted only when fill ≥ 10 and thin-fill
excess reported as `old_cap_soft_excess_top10` plus fill counts
(first-tick old_top10 5/8 was thin fill + recycled completion under
frozen strata precedence). Health totals added for both guardrails.
