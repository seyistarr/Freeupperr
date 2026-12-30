# FreeUpper Post System (standalone)

The Post System is an independent application component, not a Home
feature. Any page installs it; `index.html` is just another consumer.
If `index.html` were removed tomorrow, the system would still work on
every other page.

## Install (any page, root files)

```html
<link rel="stylesheet" href="/post-card.css?v=post-modal-parity-v1">
<link rel="stylesheet" href="/post-viewer.css?v=post-modal-parity-v1">
<script src="/posts.js" data-fu-quotes defer></script>
<script src="/protected-media-client.js" defer></script>
<script src="/post-media.js?v=post-modal-parity-v1" defer></script>
<script src="/post-card.js?v=post-modal-parity-v1" defer></script>
<script src="/post-data.js?v=post-modal-parity-v1" defer></script>
<script src="/post-engagement.js?v=post-modal-parity-v1" defer></script>
<script src="/post-viewer.js?v=post-modal-parity-v1" defer></script>
<script src="/post-runtime.js?v=post-modal-parity-v1" defer></script>
```

## Public API

```js
FreeUpperPostSystem.init({ surface: 'notifications' }); // options optional
const card = FreeUpperPostSystem.createCard(postOrId, { mode: 'full' });
await FreeUpperPostSystem.open(postOrId, { mediaIndex, commentId, refresh: 'if-stale' });
FreeUpperPostSystem.close();
await FreeUpperPostSystem.update(postOrId);   // refresh + sync all instances
FreeUpperPostSystem.on('fu:post-change', ({ post }) => {});
FreeUpperPostSystem.registerPosts(posts);     // seed the shared store
```

- Supplied post objects render immediately; stale objects (no
  interaction state, or `_fuStale: true`) refresh through PostsAPI and
  every mounted instance syncs counts/state.
- Engagements (like, bookmark, share, repost, follow, comment/media
  open, author, hashtag, link) are handled by the shared controller
  over PostsAPI/AuthUser/Router by default. A host may inject policy
  hooks via `init({ engagements: { share, commentOpen, ... } })` —
  optional, never required.
- Protected media never exposes raw URLs: placeholders hydrate only
  through the authorized protected-media client.
- `init` options: `surface`, `data`, `auth`, `navigation`, `notify`,
  `engagements`, `getPosts`/`getAppPosts`/`getUiPage` (host feed
  views), `relationship`. A host whose inline code runs before the
  deferred runtime may queue `window.FreeUpperPostSystemConfig`.

## Ownership

| Concern | Owner |
|---|---|
| Card / media / engagements elements | `post-card.js`, `post-media.js` |
| Fullscreen viewer + comments | `post-viewer.js` |
| Data store, resolve/refresh/sync | `post-data.js` |
| Engagement controller | `post-engagement.js` |
| Utils, scroll-lock, toast, contexts, public API | `post-runtime.js` |

Phase 4b (v2.5.5) integrates Notifications in place: post taps open
the viewer/single mode over Notifications, comment focused, exact
scroll/focus return, no Home routing. Phase 4c (v2.5.7) migrates
Search: Trending Posts and Top post results render as full
reusable fu-post-card instances inline (Home parity, v2.5.8/v2.5.9);
compact tiles remain for videos/photos. Media taps open the
shared viewer in place over Search, duplicate
lightbox/actions/comments deleted, legacy `/search?post=` opens in
place and share emits Router URLs. 4d removes the Profile Notes
iframe; 4e cleanup + grep gate.


## Completeness checklist (v2.5.11)

The standalone card carries the complete Home original; every
consumer (Home, Search, Notifications, Profile Notes, future pages)
inherits all of it by installing the system — no per-page rebuilds:

- [x] Header: avatar, name, verified badge, handle, time, follow
- [x] Text rules: Inter/Poppins typography, title/content dedupe,
      hashtags, mentions, links, quoted post, published link card
- [x] Media: single/grid/scroll-row, inline video Plyr controls +
      muted autoplay when visible / pause offscreen (one at a time)
- [x] Engagements: like, comment, repost, share, bookmark, views —
      instant optimistic counts, multi-instance sync
- [x] Comment icon / text post / notification comment: the ONE
      Home fullscreen post modal (back + title header, author/Follow,
      media grid, title/content, engagements, views, Replies +
      Top/Recent, composer, focus-comment) — identical markup,
      computed style and behavior on Home, Search, Notifications,
      Profile Notes and shared posts; no page-specific variants
      (no Replies sheet, no single sheet, no parent-detail route)
- [x] Media tap: black-background fullscreen viewer, swipe, scrubber
- [x] Share icon: FreeUpper modal sheet (Not interested / Copy Link /
      Share via device / owner Edit, Delete, Hide, Turn off comments /
      Report); native sheet only via "Share via device"
- [x] Repost icon: Repost / Quote / Cancel menu sheet
- [x] Author, hashtag and link navigation via Router defaults
- [x] Protected media: no raw URLs, authorized hydration only
- [x] Cleanup: disconnect/destroy releases video, Plyr, YouTube,
      observers and blob URLs; close restores exact scroll/focus
