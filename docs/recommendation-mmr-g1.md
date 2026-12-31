# Recommendation Slice 0 — G1 MMR operator + snapshot pagination

Status: G1 proof artefact. The migration
`supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql`
is **unapplied**; applying it, enabling shadow, shipping a mode-aware
client, and serving are separate approvals (G2/G3/G5). Production
behaviour, flags, and cohort are unchanged by this PR. All G1 evidence
is synthetic/disposable and must not be described as production
equivalence.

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
stratum in fixed 100-blocks, and concatenates. Recycled pre-order is
oldest-seen first. Divergence from whole-pool client MMR is deliberate
policy, measured in G2 shadow — G1 claims no policy equivalence.

## P-A immutable snapshot pagination

`rec_ranking_snapshots` preserves the exact ordered candidate sequence
and exact ranking inputs. Every page cursor references the same
immutable `snapshot_id`; signing prevents tampering, snapshot identity
freezes the set. Cursors are signed `(snapshot_id, offset,
last_post_id, ranking_version, expiry)`, TTL 15 minutes, not extended
by paging. Tamper, scope/version mismatch, mutation of current inputs,
or expiry returns `snapshot_changed`/`snapshot_expired` and never a
slice of a different sequence; the client restarts at page one
replacing — never appending to — the old feed. Snapshot rows are
private (RLS on, no anon/authenticated grants, service-role only) and
page responses contain only the requested slice.

Note: stored snapshots (S-B) are used here as the G1 proof artefact.
Whether production shadow uses stored snapshots or stateless
verify-only (S-A) remains a pre-M1 confirmation; either way the
snapshot-identity contract above is frozen.

## Rollback

Nothing to roll back in production: migration unapplied, no flags or
cohort changed. If later applied under G2 approval, rollback is
flag-off → Phase 2b + client v6, kill switch → Phase 1 + client v6,
cohort untouched; snapshot table can be dropped after shadow evidence
retention (30 days) expires.
