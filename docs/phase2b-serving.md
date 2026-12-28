# Phase 2b Home serving integration

Status: PR only. Migration `20261228150000_recommendation_phase2b_serving.sql`
is **not applied** by this PR. No cohort is active; Phase 1 serves everyone.

## Serving decision (server-side, strict)

`get_home_candidates_serving(limit, cursor, source)` returns candidate
(Phase 2b) ranking only when **all** hold:

1. `rec_config.phase2_ranking_enabled = true`
2. `rec_surface_profiles` home row `enabled = true`
3. `rec_home_cohort_config.kill_switch_engaged = false`
4. User is on the allowlist **or** deterministic bucket < `percent`

Otherwise it delegates to `get_home_candidates` verbatim (exact Phase 1,
including delivery recording). Guests never reach the RPC (client keeps
the existing guest path). Non-`composer` sources always use Phase 1.
Video personalization and video-watch collection are untouched.

Candidate configuration: freshness **22** + soft cap **4** posts older
than 90 days per top-10 (persisted by the migration into the home
candidate profile; profile `enabled` is not refreshed). Cohort seeds at
`percent = 0`, empty allowlist, kill switch **engaged**.

Bucket: `md5(user_id)` first 32 bits → [0,100). Stable across sessions
and devices; no device/IP/location input.

## Observability

`rec_serving_daily(day, mode, requests, results)` — aggregate counts
only, no user/post ids. RLS on, zero client grants. Cohort thresholds
(seen-repeat, author concentration, median age, interest match, error
rate) are monitored from shadow/impression aggregates per the release
gate; any privacy-gate leakage is an immediate kill.

## Activation procedure (each step separately approved)

1. Apply migration (separate production SQL approval). Verify: percent
   0, allowlist empty, kill switch engaged, flags/surfaces unchanged,
   freshness 22/cap 4 persisted, grants locked, live still Phase 1.
2. Merge + deploy v2.4.5/cache v62 (separate approval). Client falls
   back to the Phase 1 RPC if the serving RPC is absent, so deploy
   order is safe either way. Mia iPhone/PWA update proof.
3. Internal cohort: add Mia/test accounts to allowlist, enable home
   surface + ranking flag, disengage kill switch (separate approval).
4. Public cohort: set `percent` (e.g. 10) only after internal gates
   pass; expansion 10→50→100 each separately approved.

## Kill switch / rollback

- **Immediate (no deploy):** set `kill_switch_engaged = true` (or
  `phase2_ranking_enabled = false`, or `percent = 0` + clear allowlist).
  Next Home load is exact Phase 1. Shadow collection unaffected.
- **Migration rollback:** drop `get_home_candidates_serving`,
  `rec_post_candidates_core`, `rec_home_cohort_bucket`,
  `rec_home_cohort_config`, `rec_serving_daily`; restore
  `rec_post_candidates_v2` from `20261228120000`; restore candidate
  freshness to its prior value if required. Client fallback keeps Home
  working throughout.

## Core extraction note

The migration generates `rec_post_candidates_core` from the live
`rec_post_candidates_v2` definition, removing only the shadow-flag and
shadow-profile-enabled checks (callers enforce their own gates) and
fails loudly if that text has drifted. All privacy/block/hidden/
visibility/age/seen/location-source gates are preserved verbatim. The
shadow wrapper keeps its exact prior contract.
