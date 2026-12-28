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

## Pagination

Candidate pagination reaches Phase 1 depth: offset up to 10000, page
up to 150. The extracted core's limit ceiling is 10150 (the shadow
wrapper re-clamps to 300, preserving its contract). Ordering is
limit-invariant: quota fill keys off `p_quota_basis`, which serving
pins to 100 — exactly the shadow-validated top-100 composition —
regardless of page depth (a basis scaling with the requested limit
reshuffled ordering between pages, duplicating/dropping posts on
heterogeneous corpora). Deterministic post-id tiebreakers cover tied
scores. The shadow wrapper passes its own clamped limit as the basis,
preserving its prior composition at every limit. Regressions: 401
posts paginate 100/100/100/100/1 unique; 600 heterogeneous posts
(mixed authors/countries/topics/ages/engagement) paginate with
unique = total, page 1 identical to the shadow candidate top-100,
and one 600-row core request equals the paginated union in order.

## Observability

`rec_serving_daily(day, mode, requests, results)` — aggregate counts
only, no user/post ids. RLS on, zero client grants. Candidate
requests are counted exactly (cohort volume only); Phase 1 requests
are sampled at 1% and stored as ×100 estimates, so the default path
takes no hot-row write per request — expected observability writes =
candidate requests + ~1% of Phase 1 requests. Both writes are wrapped:
an observability failure can never fail serving or roll back delivery
recording. Cohort thresholds (seen-repeat, author concentration,
median age, interest match, error rate) are monitored from
shadow/impression aggregates per the release gate; any privacy-gate
leakage is an immediate kill.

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
shadow-profile-enabled checks (callers enforce their own gates),
raising the limit ceiling for pagination, appending deterministic
tiebreakers, and decoupling quota composition from the requested
limit (`p_quota_basis`, default 100); it fails loudly if that text
has drifted. A 6-arg core from an earlier revision of this migration
is re-extracted from itself in the same transaction. All
privacy/block/hidden/visibility/age/seen/location-source gates are
preserved verbatim. The shadow wrapper keeps its exact prior contract
(including the 300-row cap). The migration is idempotent: re-applying
it skips extraction when the core already exists with the expected
contract (a mismatched core raises), and every other statement is
create-or-replace / on-conflict-do-nothing, so an uncertain apply
outcome can be safely retried. Double-apply is regression-tested.

## Seen-recycling + own-post cap (v2.4.7, migration 20261228160000)

Allowlist evidence (2026-12-28) showed strict seen-exclusion starves
active viewers on a thin corpus (9 candidates: 8 own + 1 other) and
the own-post seen exemption backfills with the viewer's own posts.
The fix migration transforms `rec_post_candidates_core` in place
(idempotent, drift-guarded, Home candidate variant only; baseline,
video and Phase 1 untouched):

- When unseen other-author candidates fall below 20, preview-seen
  non-engaged posts seen within 90 days recycle demoted below every
  unseen post, oldest-seen first, with the existing 0.5 seen score
  penalty. Engaged-seen posts never recycle; watched-seen do not
  recycle either. At >= 20 unseen, preview-seen stays excluded
  exactly as before (older non-engaged seen already recycled under
  the pre-existing 90-day rule).
- At most 3 own posts rank in the top window; further own posts
  demote below all non-excess fill (including recycled posts),
  never excluded, so deep pagination still reaches them.
- Recycled/own posts do not consume unseen quota slots or the
  soft >90d cap window. Studio-source Home eligibility is a
  separate product decision and is unchanged.
- Rollback: kill-switch flip restores exact Phase 1 immediately.
  Full rollback restores the core by re-applying the extraction in
  `20261228150000` from `20261228120000` (drop core + wrapper first,
  same transaction), or fix-forward. No config/cohort/flag changes
  in the migration; rollout stays at its approved percent/allowlist
  until separately approved expansion after fresh evidence.
