# FreeUpper Post System (standalone)

The Post System is an independent application component, not a Home
feature. Any page installs it; `index.html` is just another consumer.
If `index.html` were removed tomorrow, the system would still work on
every other page.

## Install (any page — ONE entry point)

```html
<link rel="stylesheet" href="/post-system.css?v=post-show-more-v1">
<script src="/post-system.js?v=post-show-more-v1" defer></script>
```

That is the whole install. The entry owns Plyr JS/CSS, Inter/Poppins
fonts, card/viewer styles and the internal modules
(`post-media/card/data/engagement/viewer/runtime.js`) in the correct
order — generated into `post-system.js/css` by
`scripts/build-post-system.mjs` (edit modules, rerun it; a drift test
fails otherwise). Consumers never load Plyr, fonts, styles or modules
themselves, so a consumer can never again ship Plyr JS without its
CSS (the Profile Notes oversized-controls defect). Home, Search,
Notifications and Profile Notes each load only this entry, then
`init` with their surface context/scroll container, supply data and
`mount`.

Explicit adapters (app infrastructure shared beyond the Post System,
not Post System internals): `PostsAPI` (`posts.js`) and the
protected-media client. Pages that already load them for other
features keep doing so; a page that has not gets them loaded by the
entry itself, and `window.FreeUpperPostSystemReady` resolves when
Plyr + adapters are in. A blank page with only the entry works with
no `index.html`, Home globals, CSS or DOM.

## Public API

```js
FreeUpperPostSystem.init({ surface: 'search', scrollContainer: '#mainScroll' });
const handle = FreeUpperPostSystem.mount(container, {
  posts, mode: 'full', context: 'search', scrollRoot: '#mainScroll'
});
handle.update(nextPosts);   // replace mounted posts
handle.destroy();           // release media/observers/listeners
FreeUpperPostSystem.unmount(container);
const card = FreeUpperPostSystem.createCard(postOrId, { mode: 'full' });
const tile = FreeUpperPostSystem.createPreview(postOrId, { variant: 'video' });
await FreeUpperPostSystem.open(postOrId, { mediaIndex, commentId, refresh: 'if-stale' });
FreeUpperPostSystem.close();
await FreeUpperPostSystem.update(postOrId);   // refresh + sync all instances
FreeUpperPostSystem.on('fu:post-change', ({ post }) => {});
FreeUpperPostSystem.registerPosts(posts);     // seed the shared store
FreeUpperPostSystem.destroy();                // close viewer, pause media, unlock scroll
```

- `mount(container, { posts, mode, context, scrollRoot })` is the one
  documented entry point for a feed/grid. `mode: 'full'` renders the
  canonical card; `mode: 'preview'` with `variant: 'video' | 'photo'
  | 'rail'` renders the compact discovery presentation on the SAME
  engine (canonical data, inline-video lifecycle, protected-media
  hydration, count sync, tap to the shared viewer). Different
  presentation, never a second implementation. The returned handle
  owns cleanup: `destroy()`/`unmount()` releases video/Plyr,
  observers and listeners; remounting the same container is safe.
- `scrollContainer`/`scrollRoot` declares a surface's actual
  scroller. Ownership is per-surface: each `mount()` creates its own
  surface `{ context, scrollRoot }`, cards/previews carry it, and
  `open()` receives the originating surface (from the card/preview
  intent, or explicit `open(id, { context, scrollRoot })`).
  Scroll-lock freezes/restores that surface's container exactly and
  its inline-video IntersectionObserver uses it as root. Mounting or
  opening one consumer never mutates another consumer's scroll
  target — there is no shared global scroll configuration.
  `init({ scrollContainer })` only declares the page's default
  surface for opens without an originating mount. Pages that scroll
  the document omit it.
- `close()` is one authoritative operation: the viewer determines
  its active surface (fullscreen post modal, black viewer, single,
  comments sheet) and cleans up exactly once, emitting exactly one
  `fu:viewer-overlay` close transition. Back closes in place on the
  originating surface; a host back-navigation hook applies only to
  the Home surface.
- Preview/card disposal is retained: `createPreview` elements and
  mount handles expose idempotent `destroy()`; consumers that
  replace result DOM (Search) destroy tracked previews and unmount
  card slots before replacement, so subscriptions, observers and
  players never outlive the visible result.
- Video visibility policy: inline video autoplays muted at ≥60%
  visible and pauses once mostly offscreen (<40% visible), one
  active at a time, per-surface observer root.
- Supplied post objects render immediately; stale objects (no
  interaction state, or `_fuStale: true`) refresh through PostsAPI and
  every mounted instance syncs counts/state.
- Engagements (like, bookmark, share, repost, follow, comment/media
  open, author, hashtag, link) are handled by the shared controller
  over PostsAPI/AuthUser/Router by default. A host may inject policy
  hooks via `init({ engagements: { commentOpen, notInterested, ... } })` —
  optional, never required. Share presentation is never host-injected:
  one canonical sheet serves every consumer.
- Protected media never exposes raw URLs: placeholders hydrate only
  through the authorized protected-media client, and hydrated videos
  join the same inline lifecycle (`fu:protected-media-loaded`).
- Failure isolation: a failed comments request renders an inline
  error inside the modal, a failed video hides its spinner and
  pauses — neither breaks the card, engagements or close/back.
- `init` options: `surface`, `scrollContainer`, `data`, `auth`,
  `navigation`, `notify`, `engagements`, `getPosts`/`getAppPosts`/
  `getUiPage` (host feed views), `relationship`. A host whose inline
  code runs before the deferred runtime may queue
  `window.FreeUpperPostSystemConfig`.

## External adapters (the complete dependency list)

The Post System owns rendering, media, engagements, viewer,
navigation/back, scroll-lock/restoration, data normalization and
cleanup. Everything external arrives through these explicit
adapters — no Home globals, Home CSS or Home DOM are required:

| Adapter | Default | Purpose |
|---|---|---|
| `PostsAPI` (`posts.js`) | required for data/engagements | load/refresh posts, comments, like/bookmark/repost/share/follow |
| `AuthUser` | guest fallback | current user for ownership/auth gates |
| `Router` | optional | profile/hashtag navigation, share URLs |
| Protected-media client | optional | authorized `/api/post-media` hydration, no raw URLs |
| Plyr (CDN) | optional | full-card inline video controls; native fallback |
| Inter/Poppins (font link) | page `<link>` | standalone typography tokens in `post-card.css` |
| `init` hooks | optional | toast, relationship state, host feed views, policy overrides |

## Ownership

| Concern | Owner |
|---|---|
| Card / media / engagements elements | `post-card.js`, `post-media.js` |
| Fullscreen viewer + comments | `post-viewer.js` |
| Data store, resolve/refresh/sync | `post-data.js` |
| Engagement controller | `post-engagement.js` |
| Utils, scroll-lock (container-aware), toast, contexts, public API, mount/preview | `post-runtime.js` |
| Inline video engine + observer root + protected registration | `post-media.js` |

Phase 4b (v2.5.5) integrates Notifications in place: post taps open
the viewer/single mode over Notifications, comment focused, exact
scroll/focus return, no Home routing. Phase 4c (v2.5.7) migrates
Search: Trending Posts and Top post results render as full
reusable fu-post-card instances inline (Home parity, v2.5.8/v2.5.9);
compact tiles remain for videos/photos. Media taps open the
shared viewer in place over Search, duplicate
lightbox/actions/comments deleted, legacy `/search?post=` opens in
place and share emits Router URLs.

Consumers are equal and direct — Home, Search, Notifications and
Profile Notes each install the Post System and mount/open through
the same documented API. Notes (v2.5.12) mounts directly in the
Profile document:

```js
FreeUpperPostSystem.mount(notesContainer, {
  posts, mode: 'full', context: 'notes',
  scrollRoot: document.getElementById('mainScroll')
});
```

There is no Notes iframe, no `index.html` boot for Notes, no
`ProfileNotesRenderer` and no Home bridge; the viewer opens in the
Profile/Notes context and back/close restores Profile's exact
scroll and tabs. Removing `index.html` does not break Notes,
Search or Notifications. 4e cleanup + grep gate remains.


## Completeness checklist (v2.5.16)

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

- [x] Independence (v2.5.12): documented mount/open/unmount API,
      compact previews on the shared engine (no Search duplicate
      renderers), per-surface scroll ownership (mount/open carry
      their own scrollRoot; no global mutation), one authoritative
      close exactly once, retained Search preview disposal,
      mostly-offscreen video pause, protected inline video
      registration, Notes direct mount in Profile (no iframe/Home
      bridge) with back/close restoring exact scroll/tabs, Search
      focus never rebuilds Discovery, blank-page proof without
      index.html
- [x] Ownership leaks closed (v2.5.14): quoted posts open through
      `FreeUpperPostSystem.open()` in place on the originating
      surface (no Home post-link navigation anywhere in the Post
      System or Home; nested quote back returns to the outer post;
      failed hydration leaves the origin untouched and the next
      tap retries); the fullscreen viewer owns its layout/typography
      tokens and explicit avatar sizing, isolated from host-page
      CSS; ONE canonical share sheet (`post-engagement.js`) on
      every consumer including Home — no host share modal or
      presentation hook, explicit Inter/Poppins typography
- [x] Show more ownership (v2.5.16): shared runtime expands/collapses on every consumer with Home/Tailwind absent; button presentation owned; fullscreen modal media has no black lining.
- [x] Interaction ownership (v2.5.15): video loader lifecycle owned
      by the shared media controller (waiting/stall shows, playing/
      recovery hides, pause/end/error/unmount cleans up; no inline
      handlers); ONE delegated binding owns comment Top/Recent
      sorting, comment/reply three-dot menus and comment media on
      every surface (fullscreen modal and lightbox sheet alike;
      permissions derived at tap time, pin top-level only, refresh
      targets the actually-open comment surface); current user
      resolves through the AuthUser adapter when no page global
      exists
