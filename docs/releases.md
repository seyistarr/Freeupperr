## 2.4.9 — Post system Phase 1 (architectural extraction)

Post-card/media/actions/lightbox CSS and pure render builders extracted from index.html into post-card.css, post-viewer.css, post-media.js and post-card.js. No design, behaviour, data or backend change; renderer output verified byte-identical against pre-extraction fixtures.

## 2.4.8 — Notifications duplicate actor fix

Grouped like/repost notifications now name each person once per post/comment, counting unique people in the “others” total while retaining every underlying notification for mark-read.

## 2.4.7 — Seen-recycling + own-post cap

Home candidate ranking recycles preview-seen posts only when unseen inventory is thin (engaged-seen never recycles) and caps own posts in the top window. Requires the seen-recycling migration; cohort/flags unchanged.

## 2.4.6 — Notifications redesign

Bell header with unread badges, pill Activity/System tabs, Likes/Comments/Follows filters, rounded notification cards, mark-read menus, and the privacy banner in dark and light themes.

## 2.4.5 — Phase 2b Home serving integration (flags off)

Home calls the cohort-aware serving RPC; with flags off and cohort at 0% everyone stays on exact Phase 1. No user-facing ranking change until separately approved activation.

## 2.4.4 — D3 privacy-preserving recommendation signals

Raw IP and user-agent are no longer persisted; derived device attributes + approximate location signals are preserved.

## 2.4.3 — D10 profiles-exposure security fix

Seller phone via contact RPC, owner-only interests, profiles column-grant model.

# FreeUpper releases

## 2.4.2 — Recommendation Engine Phase 1 (seen-post exclusion)

Home/Explore candidates now come from the server with seen, hidden and
blocked posts excluded across devices (all three production block
tables, either direction); impression events are recorded through a
delivery-validated, rate-limited RPC with corroborated engagement.
Algorithm v6 scoring and diversity ranking are preserved. Requires
the Phase 1 Supabase migration to be applied before deploy; the client
falls back to the previous feed query until then.

## 2.4.1 — Standalone homepage header

Chat and notification header controls on the homepage are immediate links
to /messages and /notifications, usable before posts load. Delivered via
FreeUpper Smart Updates: installed apps download the new version in the
background and offer an in-app update card; no reinstall needed.

## 2.5.22 — Instant-switching Phase 1a

Optimistic pill feedback on pointerdown, idle Search pre-warm (offline/Save-Data guarded), shaped cold skeletons, tap-to-content metrics. PR #177 merged as 80f2b0f with a tree identical to the green PR head b2823272, but the main regressions run failed and deploy-production was skipped; this docs-only commit retriggers the main workflow to complete Mia's approved v2.5.22 production deploy. No shipped assets or version changed.
