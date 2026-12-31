# Recommendation Slice 0 — G1 MMR operator + snapshot pagination

Status: G1 proof artefact, merged as PR #163. The migration
`supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql`
was later applied inert in production as M1a (recorded
`20261231122800`, service-role only); enabling shadow, shipping a
mode-aware client, and serving remain separate approvals (G2/G3/G5).
All G1 evidence is synthetic/disposable and must not be described
as production equivalence.

## Layer A — operator equivalence

`public.rec_mmr_rank(entries, options)` reproduces
`index-algorithm-v6.js:mmrRank` exactly over the valid domain:
λ0.78 default (clamped; null → 0, mirroring client NaN → 0),
candidate limit 80, exploration slots at positions 6/13/20/27/34
(qualifying exploration ≥ 0.55 and score ≥ 35), dominant-creator
lookahead, adjacency guardrail (consecutive unknown authors count as
adjacent), creator window 2-in-10 vs last 9, similarity
author .55 + topic Jaccard .30 + sound .15 + media .08 clamped to 1,
adjacency penalty −0.18, objective `λ·(score/100) − (1−λ)·maxSimilarity`.

Canonical-input rule: entries carry an explicit ordinal; stable-sort
and first-in-pool tie behaviour use that ordinal. There is no post-id
tie-break inside the operator — adding one would break equivalence.
Deterministic pre-policy ordering is Layer B's job.

Invalid domain: duplicate post ids are rejected by the operator and
deduped upstream by the policy; scores must be numeric (JSON cannot
carry NaN/Infinity); missing exploration defaults to 0 in the policy.

Tests extract the actual client operator via VM (zero production-file
change) and compare exact sequences against the SQL operator in
disposable PGlite: hand fixtures plus 200 seeded fuzz cases
(seed 20261231).

## Layer B — strata policy (mechanics only in G1)

`public.rec_home_mmr_policy(entries)` segments candidates
**fill → old_excess → recycled → own_excess**, applies MMR within each
stratum in fixed 100-blocks, and concatenates — except recycled, where
**oldest-seen first is the final order** and MMR must not re-sort it
(regression-tested with increasing scores, which MMR would reverse).
Divergence from whole-pool client MMR is deliberate policy, measured in
G2 shadow — G1 claims no policy equivalence.

## P-A immutable snapshot pagination (S-A stateless verify-only)

No stored snapshots exist in this artefact: no snapshot table, no
persisted inputs or sequences. Page 1 derives an immutable
`snapshot_id` from viewer/surface/tab/ranking_version + the exact input
fingerprint (SHA-256 of the canonical candidate entries) + creation
epoch, and returns a signed cursor carrying that `snapshot_id`,
fingerprint, viewer hash, surface/tab/version binding, offset/last
binding and 15-minute expiry. Every later page re-presents the
candidate entries; the server recomputes the ranked sequence and
slices it only when fingerprint, snapshot identity, binding,
offset/last and expiry all match exactly. Signing prevents tampering;
snapshot identity + fingerprint freeze the candidate set. Mutation,
expiry, replay, cross-account use, or a cursor from a different
snapshot returns `snapshot_changed`/`snapshot_expired` and never a
slice of a different sequence; the client restarts at page one
replacing — never appending to — the old feed. Omitting the entries
cannot prove the frozen set, so it resets too.

Verify-only pagination recomputes the ranked sequence on each page
request; that cost is bounded by the candidate cap and must be measured
in G2 shadow latency evidence before any serving decision. The G1
matrix proves page-size-1 walks at n=102 (boundary positions 99–102)
and small n, with larger sets at realistic page sizes.

Cursor signing is proper **HMAC-SHA-256** (RFC 2104 over the `sha256()`
primitive, so no pgcrypto extension is required; RFC 4231 test vector
in the pagination suite) and the cursor is **base64url** without
padding or newlines. The signing key is a service-role-only function
parameter provisioned from a server secret at G2/M1 — never sent to
clients, never stored in the database. Rotation: create with the
current key, verify with current-or-previous during the 15-minute TTL
overlap (`p_previous_signing_key`), then retire the previous key; its
remaining cursors reset to page one.

## Rollback

M1a applied these functions inert in production (service-role only,
no serving path); M1b added the shadow wiring, also default-off.
Rollback is flag-off → Phase 2b + client v6, kill switch → Phase 1 +
client v6, cohort untouched; the inert functions may simply stay, or
be dropped under a separate SQL approval. S-A stores nothing, so
there is no snapshot data to prune or drop; shadow evidence
retention (30 days) applies to M1 aggregate results only.
