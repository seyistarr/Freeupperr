# Freeupper Post Algorithm v6 — Design Specification

Status: Phase 1 client integration in this pull request
Base reviewed: commit `db587c5`
Current system: `index-algorithm.js` v5.0.0 + `index-feed.js` + `posts.js`

## 1. Recommendation in one line

Use a **hybrid two-stage ranker**:

1. **Mixed candidate retrieval** from Supabase.
2. **Normalised satisfaction scoring** in JavaScript.
3. **MMR diversity re-ranking** so the final sequence does not repeat creators/topics.
4. **Session-stable snapshots** so posts never jump around while the user scrolls.

Do not start with a machine-learning model. Freeupper does not yet record the impression-level labels a model needs: dwell time, watch completion, quick skips, hides, and follows caused by a post. v6 creates those labels while immediately improving the feed with a transparent heuristic.

## 2. What v5 does well

Keep these parts:

- The 36-topic taxonomy and keyword inference in `index-algorithm.js`.
- Interest strengths with sources (`onboarding` / `behavior`).
- Creator-affinity learning.
- Seen-post tracking.
- Cold-start handling.
- The `window.FreeUpperAlgorithm.rank(posts, profile, creatorScores)` contract used by `index-feed.js` and `foryou.js`.
- The post shape produced by `posts.js`: `views`, `likes`, `comments`, `repostCount`, `bookmarkCount`, `shareCount`, `mediaType`, `timestamp`, `tags`, `category`, `profile`, and the reserved `algorithmScore`, `recommendationReason`, and `rankingSignals` fields.

## 3. v5 failure cases v6 fixes

### 3.1 Candidate starvation

`index-feed.js` asks for a pool of 100 and `posts.js` orders candidates by `created_at DESC`. An excellent post from yesterday, a followed creator's post from last week, or a relevant older post may never enter the pool, so the ranker cannot choose it.

**v6 fix:** retrieve from several pools and merge/dedupe them before ranking.

### 3.2 Raw-count popularity bias

v5 engagement is mostly `log1p(count)`. Log scaling helps, but a post with 100,000 views and weak satisfaction can still beat a post that almost everyone finishes, shares, or bookmarks.

**v6 fix:** score **rates per impression/view** with Bayesian smoothing and saturation. One like from one view is promising, not proof.

### 3.3 Views are treated as approval

v5 adds a positive view term. A view only proves exposure; a two-second skip is negative evidence.

**v6 fix:** views/impressions are mainly the denominator. Watch completion, dwell, shares, bookmarks, comments, reposts, and likes are positive numerators. Quick skips, hides, and reports are penalties.

### 3.4 Repeat-creator penalty uses the wrong order

v5 checks neighbours in the input array, before sorting. The final ranked sequence can still cluster one creator.

**v6 fix:** MMR chooses the final sequence one post at a time and penalises similarity to posts already selected.

### 3.5 Re-ranking makes the feed feel unstable

`index-feed.js` resets pagination whenever it re-ranks. Realtime changes, likes, or loading more candidates can move content under the user.

**v6 fix:** rank once into a frozen session snapshot. Page through the snapshot by cursor. New candidates are ranked separately and appended to the unseen tail, or surfaced through a “New posts” pill. Visible posts do not move.

### 3.6 Missing signals silently become zero

A new user, a new post, or a post without watch data should not automatically lose every component.

**v6 fix:** unavailable components are removed and the remaining weights are renormalised. Cold start therefore becomes freshness + satisfaction + exploration instead of a broken personalised score.

## 4. Target architecture

```text
Supabase candidate pools
  ├─ fresh
  ├─ following / favourite creators
  ├─ interest + trending (7 days)
  └─ exploration / new creators
          │
          ▼
merge + dedupe + eligibility filters
          │
          ▼
v6 normalised score (0–100)
          │
          ▼
MMR diversity re-rank + sequence constraints
          │
          ▼
frozen session snapshot ──► cursor pagination ──► render/prefetch
          │
          ▼
impression events: dwell, watch %, skip, hide, follow, profile click
          │
          ▼
post_ranking_stats aggregates for the next session
```

### Suggested candidate mix

For a 300-post candidate pool:

| Pool | Share | Purpose |
|---|---:|---|
| Fresh | 40% | Keeps the feed alive and gives new posts a first chance |
| Following / favourite creators | 25% | Protects relationships the user explicitly chose |
| Interest + trending, last 7 days | 20% | Finds relevant posts that are no longer newest |
| Exploration / new creators | 15% | Prevents a rich-get-richer feed |

These are retrieval quotas, not final feed quotas. A post may appear in several pools; keep all of its `candidateSources` for debugging, but rank it once.

Eligibility must be enforced before ranking: published, not deleted/hidden, visible to this viewer under existing RLS/privacy rules, not blocked, and not already dismissed. Candidate SQL must use `SECURITY INVOKER` and must not become a privacy bypass. Protected-media posts keep their existing authorised media flow; ranking metadata must never expose protected URLs or asset identifiers.

## 5. v6 score

Every component is normalised to `0..1`, weighted, then scaled to `0..100`.

| Component | Weight | Signals |
|---|---:|---|
| Affinity | 35 | Topic interest, creator affinity, following relationship |
| Satisfaction | 25 | Watch completion, dwell, share/bookmark/comment/repost/like rates |
| Freshness + velocity | 15 | Age decay and recent engagement growth |
| Quality | 10 | Low hide/report/quick-skip rates, completion, basic trust signals |
| Exploration | 10 | Low-impression uncertainty bonus, new/small creator boost |
| Context | 5 | Session topic momentum, preferred media type, repost context |
| **Total** | **100** | Before penalties |

### 5.1 Affinity — 35

- Topic affinity uses `0.65 × strongest matching topic + 0.35 × mean matching topic`, so one strong match is not diluted by weak secondary topics.
- Creator affinity comes from the existing learned creator-score map.
- An active follow is explicit intent and receives a clear boost.
- If the user has no interest/creator/following signal, affinity is unavailable and its weight is redistributed.

### 5.2 Satisfaction — 25

Preferred order of evidence:

1. Watch completion rate and average watch ratio.
2. Dwell time, normalised by media type.
3. Share and bookmark rates — strong “this was worth keeping/sending” signals.
4. Comment and repost rates.
5. Like rate.

Each rate uses Bayesian smoothing:

```text
smoothedRate = (events + priorRate × priorStrength)
             / (impressions + priorStrength)
```

Then a saturation curve converts the rate to `0..1`:

```text
normalised = smoothedRate / (smoothedRate + saturationPoint)
```

Until impression logging ships, `posts.views` is the fallback denominator. That is an approximation and should be labelled as such in `explain()` output.

### 5.3 Freshness + velocity — 15

Freshness decays smoothly rather than falling off a cliff:

```text
freshness = 1 / (1 + ageHours / 18)^0.7
```

Velocity uses engagements in the last 1–6 hours when `rankingSignals` provides them. Without velocity data, freshness alone fills this component. This lets a post that is suddenly being shared resurface without pretending its lifetime totals are recent.

### 5.4 Quality — 10

Quality starts from a neutral prior, then moves with evidence:

- Positive: completion, dwell, low negative rate.
- Negative: hides, reports, quick skips, repeated dismissals.
- Verified status may be a very small trust signal, never a substitute for satisfaction.

Moderation remains separate from ranking. A post that violates policy is removed by moderation; ranking quality only orders eligible posts.

### 5.5 Exploration — 10

Exploration is an uncertainty bonus, highest when a post has few impressions and decaying as evidence arrives:

```text
uncertainty = 1 / sqrt(1 + impressions / 25)
```

New/small creators receive part of this component so they can earn their first real audience. Exploration is capped by the MMR stage and by a quality floor: unknown does not mean unsafe or irrelevant.

A tiny deterministic jitter, seeded by `sessionId + postId`, breaks ties differently across sessions without reshuffling inside a session.

### 5.6 Context — 5

- Topics the user is engaging with in this session.
- Preferred media type, if known.
- A repost by someone the user follows.
- Language/country only when the product already has that preference explicitly; do not infer sensitive attributes.

### 5.7 Penalties

Applied after the weighted score:

- Seen in this session: strong penalty; normally excluded from a fresh snapshot.
- Seen recently: medium penalty.
- Already liked/bookmarked/reposted: small “already consumed” penalty.
- Own post in For You: penalty and sequence cap, unless the surface is Following/Profile.
- Hidden, blocked, deleted, unpublished, or not visible: excluded, not merely penalised.

## 6. MMR diversity re-ranking

After scoring, build the final sequence greedily:

```text
next = argmax( λ × score − (1 − λ) × maxSimilarityToSelected )
λ = 0.78
```

Similarity combines:

- Same creator: strongest penalty.
- Shared topics: Jaccard similarity.
- Same sound: medium penalty.
- Same media type: small penalty.

Sequence guardrails:

- Avoid adjacent posts from the same creator when a reasonable alternative exists.
- At most 2 posts from one creator in any 10-post window, unless the pool is too small.
- Reserve roughly 1 in 7 slots for a qualifying exploration post during the first 35 positions.
- Do not let diversity push a very weak post above a clearly satisfying one; MMR operates on normalised scores.

This is what makes the feed *feel* smooth: relevance stays high, but the sequence breathes.

For phone CPU, similarity is compared only with the latest 9 picks and MMR
chooses from an 80-post score shortlist at each position. That keeps the
diversity behaviour where users notice it without cubic growth as candidate
pools get larger.

## 7. Smooth scrolling and pagination

Ranking quality is only half of “smooth”. The other half is stability and rendering:

1. Create one ranked snapshot per feed session.
2. Paginate by cursor/index into that snapshot; never re-sort visible items.
3. Prefetch the next page before the sentinel is reached.
4. When realtime announces a new post, show a “New posts” pill or append to the unseen tail. Do not insert above the user's current position. The viewer's own newly published post is the exception: it goes on top so publishing gives immediate confirmation.
5. When more candidates load, rank only the new candidates and merge them into the unseen tail.
6. A deliberate Home refresh/shuffle creates a new frozen order; the next render must keep that order instead of ranking again. A changed feed `sessionId` also starts a new snapshot.
7. Reserve media aspect-ratio space before images/videos load to prevent layout shift.
8. Preload only the next video/poster, not the whole page.
9. Keep the current page size if rendering is heavy; increase candidate pool size, not DOM size.

The implementation exposes `createSnapshot()`, `getSnapshotPage()`, and `appendToSnapshot()` for this contract.

## 8. Data to start recording now

Create an append-only `post_feed_events` table, or an equivalent analytics pipeline, with one row per meaningful event:

- `impression` — post entered the viewport and stayed long enough to count.
- `dwell` — milliseconds visible, sent once when it leaves.
- `watch` — watched milliseconds, duration, completion ratio.
- `quick_skip` — left in under roughly 2 seconds.
- `hide`, `report`, `profile_click`, `follow_from_post`.
- Existing like/comment/share/bookmark/repost events can be joined from their tables.

Each event needs: viewer id or guest session id, post id, session id, position in feed, candidate sources, algorithm version, score components or score bucket, and timestamp. Position and algorithm version matter: without them, later analysis cannot tell whether a post performed well or was merely shown first.

Aggregate into `post_ranking_stats` for fast reads:

- impressions, dwell total, watch total, completions, quick skips, hides, profile clicks, follows from post, last aggregated time.

Privacy rules:

- Clients may insert only their own events.
- Clients should not read other users' raw events.
- Aggregates exposed to ranking contain counts/ratios only.
- Set a retention period for raw events and honour account deletion.
- Do not put private-chat content, protected-media identifiers, or precise location into ranking events.

`supabase-v6-review.sql` is a review draft for this layer. It is intentionally not named as a production migration: table/column types, existing RLS policies, guest identity, and retention must be checked against the live schema before applying anything.

## 9. Integration plan

### Phase 1 — client-only v6, no schema change

1. Load `index-algorithm-v6.js` after `index-algorithm.js`. It wraps v5, preserves the old API, and replaces `rank()` with v6.
2. Pass `followingIds`, `blockedIds`, `hiddenIds`, `seenIds`, `viewerId`, and a stable `sessionId` into `rank()`.
3. Change `index-feed.js` to keep a snapshot and append new candidates to the tail instead of resetting pagination on every re-rank.
4. Use `explain()` in a debug view to inspect component scores and reasons.

This phase already fixes raw-count bias, final-sequence diversity, deterministic exploration, and feed stability for whatever candidates are loaded.

### Phase 2 — mixed retrieval

1. Add a `SECURITY INVOKER` candidate RPC returning post ids, candidate sources, and ranking signals.
2. Hydrate ids through the existing `PostsAPI.loadPostIds()` path so post mapping and interaction state stay consistent. Note its current 200-id cap: either raise it deliberately or hydrate in chunks.
3. Merge repost context without duplicating the original post.
4. Fall back to the current latest-posts query if the RPC is unavailable.

### Phase 3 — impression learning

1. Ship event logging and aggregation.
2. Feed `rankingSignals` into posts before ranking.
3. Compare v5 vs v6 on: watch completion, dwell per session, share/bookmark rate, quick-skip rate, hide rate, follows from feed, new-creator reach, and repeat-creator concentration.
4. Tune one weight family at a time. Keep a holdout so “engagement went up” is not confused with “we showed more of what was already popular”.

### Phase 4 — only when data earns it

With enough labelled impressions, train a learning-to-rank model or two-tower retrieval. Keep v6 as the fallback and as the feature/safety layer. A model should predict satisfaction and negative outcomes separately, not maximise raw watch time alone.

## 10. Files in this pull request

- `index-algorithm-v6.js` — backward-compatible v6 wrapper loaded after v5.
- `index-feed.js` — session snapshot pagination and ranking context.
- `foryou.js` — visible For You snapshot, following/blocked/hidden context.
- `tests/index-algorithm-v6.test.js` — Node tests for the v5 failure cases and wiring.

The Supabase candidate-retrieval and event-logging layers are deliberately not in this PR. They need live-schema and RLS review before any migration is proposed.

## 11. Decisions still needed before merging

1. Should For You exclude the viewer's own posts, or merely cap them?
2. How long should raw feed events be retained?
3. Are guest impressions ranked with the same exploration rules as signed-in users?
4. What is the first success metric: watch completion, shares/bookmarks, follows, or session dwell?

My default answers: cap rather than fully exclude own posts; retain raw events 90 days; rank guests with freshness/satisfaction/exploration only; optimise first for watch completion + share/bookmark rate while watching quick skips and hides as guardrails.
