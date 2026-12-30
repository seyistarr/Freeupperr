// FreeUpper Post System — standalone runtime (Phase 4a/4b).
//
// The Post System is an independent application component, not a Home
// feature. Any page installs it with the root post-* files and:
//
//   FreeUpperPostSystem.init({ surface: 'home' });   // all options optional
//   const handle = FreeUpperPostSystem.mount(container,
//       { posts, mode: 'full', context: 'search', scrollRoot });
//   handle.update(posts); handle.destroy();          // cleanup/remount
//   const card = FreeUpperPostSystem.createCard(postOrId);
//   const tile = FreeUpperPostSystem.createPreview(postOrId, { variant: 'video' });
//   await FreeUpperPostSystem.open(postOrId, { mediaIndex, commentId });
//   FreeUpperPostSystem.close();
//   await FreeUpperPostSystem.update(postOrId);      // refresh + sync
//   FreeUpperPostSystem.on('fu:post-change', fn);
//
// init options (every one optional; defaults wire PostsAPI / AuthUser /
// Router / protected-media when present):
//   surface      label for diagnostics ('home', 'search', ...)
//   scrollContainer  element/selector of this page's default
//                    surface scroller (scroll-lock + observer root);
//                    each mount/open carries its own surface and
//                    never mutates another consumer's target
//   data         { loadPostById } override for the data adapter
//   auth         { getCurrentUser } override
//   navigation   { openProfile, openHashtag, getPostShareUrl }
//   notify       (msg, type) => toast implementation
//   engagements  host policy hooks (share modal, comment sheet, ...)
//   getPosts / getAppPosts / getUiPage   host feed views (Home consumer)
//   relationship { getRelationshipState, isBookmarked, isShared }
//
// Removing index.html must not break this system: utils, scroll-lock,
// media pause, toast fallback, author/badge rendering and the viewer
// context are owned here, not registered by any page.
(function () {
    'use strict';
    let config = {};
    let initialized = false;
    let returnFocusEl = null;
    // Per-surface ownership: every mount/open carries its own surface
    // { context, scrollRoot }. Mounting or opening one consumer can
    // never mutate another consumer's scroll target — there is no
    // shared global scroll configuration to overwrite.
    let activeSurface = null;
    function resolveScrollRoot(declared) {
        if (!declared) return null;
        const el = typeof declared === 'string' ? document.querySelector(declared) : declared;
        return el && el !== document.body && el !== document.documentElement ? el : null;
    }
    function makeSurface(opts) {
        const options = opts || {};
        if (options.surface && typeof options.surface === 'object') {
            return {
                context: options.surface.context || options.context || config.surface || null,
                scrollRoot: resolveScrollRoot(options.surface.scrollRoot || options.surface.scrollContainer) ||
                    resolveScrollRoot(options.scrollRoot || options.scrollContainer),
                container: options.surface.container || null,
            };
        }
        return {
            context: options.context || config.surface || null,
            scrollRoot: resolveScrollRoot(options.scrollRoot || options.scrollContainer),
            container: options.container || null,
        };
    }
    function defaultSurface() {
        // Page-declared default from init() only; mount() never
        // writes here.
        return makeSurface({
            context: config.surface,
            scrollRoot: config.scrollContainer || config.scrollRoot,
        });
    }

    // ─── Owned utils (formerly Home inline module) ───────────────────
    function escapeHtml(s) {
        const d = document.createElement('div');
        d.textContent = s || '';
        return d.innerHTML;
    }
    function truncateName(str, max) {
        str = str || '';
        return str.length > max ? str.slice(0, max) + '…' : str;
    }
    function formatCount(n) {
        n = Number(n) || 0;
        if (window.FreeUpperI18n) return window.FreeUpperI18n.number(n, { notation: 'compact', maximumFractionDigits: 1 });
        if (n < 1000) return String(n);
        if (n < 1e6) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
        if (n < 1e9) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'm';
        return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'b';
    }
    function formatRelativeTime(iso) {
        const T = window.FreeUpperTime;
        const parsed = T && T.parseTimestamp ? T.parseTimestamp(iso)
            : (iso ? new Date(iso) : null);
        if (!parsed || isNaN(parsed.getTime())) return '';
        const diff = Math.floor((Date.now() - parsed.getTime()) / 1000);
        if (diff < 60) return 'Just now';
        if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
        if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
        if (T && T.localDayDifference && T.localDayDifference(parsed) === 1) return 'Yesterday';
        if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
        return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    const DEFAULT_AVATAR = 'https://ui-avatars.com/api/?name=U&background=7C3AED&color=fff';
    function getAuthorFromProfile(profile) {
        if (window.__fuHostAuthor) return window.__fuHostAuthor(profile);
        if (!profile || !profile.id) {
            return { id: '', name: 'Anonymous', username: '', avatar: DEFAULT_AVATAR,
                     verified_status: 'none', verified: false, is_private: false };
        }
        let verifiedStatus = profile.verified_status || 'none';
        if (verifiedStatus === 'none' && profile.verified === true) verifiedStatus = 'verified';
        return {
            id: profile.id,
            name: profile.display_name || 'Anonymous',
            username: profile.username || '',
            avatar: profile.avatar_url || DEFAULT_AVATAR,
            verified_status: verifiedStatus,
            verified: verifiedStatus !== 'none' && verifiedStatus !== 'pending',
            is_private: profile.is_private || false,
        };
    }
    function getVerifiedBadgeHTML(verifiedStatus, size) {
        if (!verifiedStatus || verifiedStatus === 'none' || verifiedStatus === 'pending') return '';
        const sizeClass = size === 'lg' ? 'verified-badge-lg' : size === 'std' ? 'verified-badge' : 'verified-badge-sm';
        const label = verifiedStatus === 'official' ? 'Official' : verifiedStatus === 'staff' ? 'Staff'
            : verifiedStatus === 'business' ? 'Business' : 'Verified';
        return `<span class="${sizeClass}" title="${label}"><svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></span>`;
    }
    function svgEye() {
        return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 19V10"/><path d="M12 19V5"/><path d="M20 19V14"/></svg>';
    }
    if (!window.fuT) {
        window.fuT = function (key, values) {
            return window.FreeUpperI18n ? window.FreeUpperI18n.t(key, values) : key;
        };
    }

    // ─── Owned scroll-lock / media pause / toast ─────────────────────
    // Scroll locking targets the page's ACTUAL scroller. Pages that
    // scroll inside a container (Search #mainScroll) declare it via
    // init({ scrollContainer }) / mount(..., { scrollRoot }); the
    // lock then freezes and exactly restores that container instead
    // of fighting document.body/window.scrollTo. Default (Home,
    // Notifications, blank page) is the document scroller.
    // Lock stack: each entry belongs to the originating surface.
    // Nested surfaces (explore modal -> black viewer) stack and
    // unwind in order; a surface with an explicit scrollRoot is
    // always locked by the runtime itself, never by a host hook
    // belonging to another page.
    const scrollLocks = [];
    function lockBodyScroll(surface) {
        const origin = surface || activeSurface || defaultSurface();
        const container = resolveScrollRoot(origin.scrollRoot);
        if (container) {
            scrollLocks.push({
                container, scrollTop: container.scrollTop,
                overflow: container.style.overflow, surface: origin,
            });
            container.style.overflow = 'hidden';
            return;
        }
        if (config.lockBodyScroll) {
            if (!scrollLocks.some(entry => entry.host)) config.lockBodyScroll();
            scrollLocks.push({ host: true, surface: origin });
            return;
        }
        if (scrollLocks.some(entry => entry.document)) {
            scrollLocks.push({ document: true, surface: origin });
            return;
        }
        const scrollY = window.scrollY;
        scrollLocks.push({ document: true, scrollY, surface: origin });
        document.documentElement.style.overflow = 'hidden';
        document.body.style.position = 'fixed';
        document.body.style.top = `-${scrollY}px`;
        document.body.style.left = '0';
        document.body.style.right = '0';
        document.body.style.width = '100%';
        document.body.style.overflow = 'hidden';
    }
    function unlockBodyScroll(surface) {
        // Pop the newest lock belonging to this surface when known;
        // otherwise the newest lock overall. No lock, no-op.
        let index = -1;
        for (let i = scrollLocks.length - 1; i >= 0; i--) {
            if (!surface || scrollLocks[i].surface === surface ||
                (surface.context && scrollLocks[i].surface &&
                 scrollLocks[i].surface.context === surface.context &&
                 scrollLocks[i].container === resolveScrollRoot(surface.scrollRoot))) {
                index = i; break;
            }
        }
        if (index < 0) index = scrollLocks.length - 1;
        if (index < 0) return;
        const [entry] = scrollLocks.splice(index, 1);
        if (entry.container) {
            if (!scrollLocks.some(e => e.container === entry.container)) {
                entry.container.style.overflow = entry.overflow;
                entry.container.scrollTop = entry.scrollTop;
            }
            return;
        }
        if (entry.host) {
            if (!scrollLocks.some(e => e.host) && config.unlockBodyScroll) config.unlockBodyScroll();
            return;
        }
        if (entry.document && !scrollLocks.some(e => e.document)) {
            document.documentElement.style.overflow = '';
            document.body.style.position = '';
            document.body.style.top = '';
            document.body.style.left = '';
            document.body.style.right = '';
            document.body.style.width = '';
            document.body.style.overflow = '';
            window.scrollTo(0, entry.scrollY || 0);
        }
    }
    function pauseAllVideos() {
        if (config.pauseAllVideos) return config.pauseAllVideos();
        document.querySelectorAll('video').forEach(vid => {
            if (window.FreeUpperInlineVideo) window.FreeUpperInlineVideo.pause(vid);
            else vid.pause();
            vid.dataset.shouldPlay = '0';
        });
    }
    function toast(msg, type) {
        if (!msg) return;
        if (config.notify) return config.notify(msg, type);
        let el = document.getElementById('fu-post-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'fu-post-toast';
            el.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);' +
                'background:rgba(20,20,28,.92);color:#fff;padding:10px 18px;border-radius:999px;' +
                'font-size:.85rem;z-index:30000;pointer-events:none;transition:opacity .25s;';
            document.body.appendChild(el);
        }
        el.textContent = msg;
        el.style.opacity = '1';
        clearTimeout(el._fuTimer);
        el._fuTimer = setTimeout(() => { el.style.opacity = '0'; }, 2600);
    }

    function getCurrentUser() {
        if (config.auth && config.auth.getCurrentUser) return config.auth.getCurrentUser();
        if (typeof window.getCurrentUser === 'function') return window.getCurrentUser();
        if (window.AuthUser && typeof window.AuthUser.getCurrentUser === 'function')
            return window.AuthUser.getCurrentUser();
        return { id: 'guest', isLoggedIn: false };
    }
    const rel = () => config.relationship || {};

    // Internal service context consumed by card/media/viewer modules.
    // Owned by the runtime — pages never register it.
    function buildContexts() {
        const builders = () => window.FreeUpperPostBuilders || {};
        const data = () => window.FreeUpperPostData;
        const eng = () => window.FreeUpperPostEngagement;
        const hostPosts = () => (config.getPosts ? config.getPosts() : data().all());
        const hostAppPosts = () => (config.getAppPosts ? config.getAppPosts() : hostPosts());
        window.FreeUpperPostContext = {
            escapeHtml, truncateName, formatCount, formatRelativeTime,
            getCurrentUser, getAuthorFromProfile, getVerifiedBadgeHTML,
            getRelationshipState: id => rel().getRelationshipState ? rel().getRelationshipState(id) : 'follow',
            isBookmarked: id => rel().isBookmarked ? rel().isBookmarked(id)
                : !!(data().get(id) && data().get(id).bookmarkedByMe),
            isShared: id => rel().isShared ? rel().isShared(id)
                : !!(data().get(id) && data().get(id).sharedByMe),
            getUiPage: () => config.getUiPage ? config.getUiPage() : (config.surface || 'home'),
            findPost: id => hostAppPosts().find(p => p.id === id) || data().get(id),
            showToast: toast,
        };
        window.FreeUpperPostViewerContext = Object.assign({}, window.FreeUpperPostContext, {
            lockBodyScroll, unlockBodyScroll, pauseAllVideos, svgEye,
            toggleReaction: id => eng().toggleLike(id),
            toggleBookmarkUI: article => eng().toggleBookmark(
                article && article.dataset ? article.dataset.postId : article, article),
            openShareModal: id => eng().share(id),
            triggerRepostFromFeed: (btn, id) => eng().repost(id, btn),
            buildActionsRow: post => builders().buildActionsRow ? builders().buildActionsRow(post) : '',
            buildFollowButton: (id, name) => builders().buildFollowButton ? builders().buildFollowButton(id, name) : '',
            getPosts: hostPosts,
            getAppPosts: hostAppPosts,
            onExploreBack: config.onExploreBack,
        });
    }

    function init(opts) {
        if (window.FreeUpperPostSystemConfig) {
            config = Object.assign({}, config, window.FreeUpperPostSystemConfig);
            delete window.FreeUpperPostSystemConfig;
        }
        config = Object.assign({}, config, opts || {});
        // init() declares only this page's default surface. It does
        // not retarget media observers globally; each mount/card/
        // preview/open carries its own scrollRoot.
        if (config.data && window.FreeUpperPostData) window.FreeUpperPostData._setApi(config.data);
        if (window.FreeUpperPostEngagement) {
            window.FreeUpperPostEngagement._setHooks(Object.assign(
                {}, config.engagements || {}, config.notify ? { notify: config.notify } : {}));
        }
        buildContexts();
        if (!initialized) {
            initialized = true;
            window.addEventListener('fu:viewer-overlay', event => {
                // Share/repost sheets above the viewer also signal
                // overlay changes; only restore focus once no viewer
                // surface remains open, or the row focus is consumed
                // while the viewer is still up.
                const viewerStillOpen = document.querySelector(
                    '#lightbox.show, #fuSinglePostOverlay.show, #explore-fullscreen.open, #lightboxCommentsOverlay.open');
                if (event.detail && event.detail.visible === false && !viewerStillOpen) {
                    activeSurface = null;
                    // Inline videos paused for the viewer resume if
                    // still mostly visible on their own surface.
                    if (window.FreeUpperPostMedia && window.FreeUpperPostMedia.resumeInline) {
                        window.FreeUpperPostMedia.resumeInline();
                    }
                }
                if (event.detail && event.detail.visible === false && returnFocusEl && !viewerStillOpen) {
                    const el = returnFocusEl;
                    returnFocusEl = null;
                    if (el.isConnected && typeof el.focus === 'function') {
                        try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
                    }
                }
            });
            if (window.FreeUpperPostEngagement) window.FreeUpperPostEngagement.attach(document);
        }
        return api;
    }

    function createCard(postOrId, opts) {
        init();
        const options = opts || {};
        if (options.mode === 'preview') return createPreview(postOrId, options);
        const el = document.createElement('fu-post-card');
        el._fuSurface = makeSurface(options);
        if (options.mode) el.setAttribute('mode', options.mode);
        if (options.context) el.context = options.context;
        if (postOrId && typeof postOrId === 'object') {
            el.post = window.FreeUpperPostData.register(postOrId, 'silent');
            if (options.refresh !== 'never') {
                window.FreeUpperPostData.resolve(postOrId, { refresh: options.refresh || 'if-stale' })
                    .then(() => { const cur = window.FreeUpperPostData.get(postOrId.id); if (cur && el.isConnected) el.update(cur); })
                    .catch(() => {});
            }
        } else {
            el.setAttribute('data-fu-post-id', postOrId);
            window.FreeUpperPostData.resolve(postOrId, { refresh: options.refresh || 'if-stale' })
                .then(post => { if (post) el.post = post; })
                .catch(() => {});
        }
        return el;
    }

    // ─── Compact preview (same engine, smaller presentation) ────────
    // Discovery grids (Search Videos/Photos/Trending) stay compact,
    // but the preview is owned by the Post System: canonical data,
    // shared inline-video lifecycle (muted autoplay, pause
    // offscreen, one active), protected-media placeholder/hydration,
    // count sync and tap-to-shared-viewer. Pages supply layout CSS
    // for .fu-post-preview variants; they never build a second
    // post renderer or video player.
    function previewMedia(post) {
        const builders = window.FreeUpperPostBuilders || {};
        const items = builders.getMediaItems ? builders.getMediaItems(post) : [];
        return items[0] || null;
    }
    function createPreview(postOrId, opts) {
        init();
        const options = opts || {};
        const variant = options.variant || 'photo';
        const el = document.createElement('div');
        el._fuSurface = makeSurface(options);
        el.className = 'fu-post-preview fu-post-preview--' + variant;
        el.dataset.fuPreview = variant;
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        let post = postOrId && typeof postOrId === 'object'
            ? window.FreeUpperPostData.register(postOrId, 'silent') : null;
        const render = () => {
            if (!post) { el.innerHTML = ''; return; }
            el.dataset.searchPost = post.id;
            el.dataset.fuPostId = post.id;
            const item = previewMedia(post);
            const author = getAuthorFromProfile(post.profile || post.profiles ||
                { id: post.user_id || post.userId, display_name: post.authorName, username: post.authorUsername, avatar_url: post.authorAvatar });
            const title = post.title || post.content || '';
            let mediaHtml = '';
            const isProtected = item && (item.protected || item.assetId || item.asset_id);
            if (isProtected && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.assetId || item.asset_id || '')) {
                const assetId = item.assetId || item.asset_id;
                const kind = item.type === 'video' ? 'video' : 'image';
                const poster = item.thumbnailAssetId || '';
                mediaHtml = `<div class="fu-preview-media fu-protected-media-placeholder" data-protected-asset="${escapeHtml(assetId)}" data-protected-kind="${kind}"${poster ? ` data-protected-poster="${escapeHtml(poster)}"` : ''} role="status">Loading protected ${kind}…</div>`;
            } else if (item && item.type === 'video' && item.url &&
                !(window.FreeUpperPostBuilders && window.FreeUpperPostBuilders.isYouTubeUrl(item.url))) {
                const poster = post.thumbnailUrl || post.thumbnail_url || item.thumbnailUrl || item.thumbnail_url || '';
                mediaHtml = `<div class="fu-preview-media"><video data-fu-inline-video data-fu-compact="1" src="${escapeHtml(item.url)}" muted loop playsinline preload="metadata"${poster ? ` poster="${escapeHtml(poster)}"` : ''}></video></div>`;
            } else {
                let thumb = '';
                if (item && item.url) {
                    thumb = item.type === 'video'
                        ? (post.thumbnailUrl || post.thumbnail_url || item.thumbnailUrl || item.thumbnail_url ||
                           (window.FreeUpperPostBuilders && window.FreeUpperPostBuilders.isYouTubeUrl(item.url)
                               ? `https://img.youtube.com/vi/${window.FreeUpperPostBuilders.extractYouTubeId(item.url)}/hqdefault.jpg` : ''))
                        : item.url;
                }
                mediaHtml = thumb
                    ? `<div class="fu-preview-media"><img src="${escapeHtml(thumb)}" loading="lazy" decoding="async" alt="">${item && item.type === 'video' ? '<span class="fu-preview-play" aria-hidden="true"></span>' : ''}</div>`
                    : `<div class="fu-preview-media fu-preview-text">${escapeHtml(title.slice(0, 80))}</div>`;
            }
            const views = `<span class="fu-preview-views" data-fu-preview-views>${formatCount(post.views || 0)} views</span>`;
            const likes = `<span class="fu-preview-likes" data-fu-preview-likes>${formatCount((post.reactions && post.reactions.like) ?? post.likes ?? post.like_count ?? 0)}</span>`;
            if (variant === 'video') {
                el.innerHTML = mediaHtml +
                    `<div class="fu-preview-title">${escapeHtml(post.title || '')}</div>` +
                    `<div class="fu-preview-author-row">` +
                    `<span class="fu-preview-author" data-fu-preview-author="${escapeHtml(author.id || '')}">` +
                    (author.avatar ? `<img src="${escapeHtml(author.avatar)}" alt="" onerror="this.style.display='none'">` : '') +
                    `<span class="fu-preview-author-name">${escapeHtml(author.name)}</span>${getVerifiedBadgeHTML(author.verified_status)}</span>` +
                    views + `</div>`;
            } else if (variant === 'rail') {
                el.innerHTML = mediaHtml + views;
            } else {
                const count = (window.FreeUpperPostBuilders && window.FreeUpperPostBuilders.getMediaItems(post).length) || 0;
                el.innerHTML = mediaHtml +
                    (options.pageBadge && count > 1 ? `<span class="fu-preview-page">1/${count}</span>` : '') +
                    views + likes;
            }
            if (window.FreeUpperPostMedia) window.FreeUpperPostMedia.initInline(el, {
                scrollRoot: el._fuSurface.scrollRoot,
            });
        };
        render();
        if (!post) {
            window.FreeUpperPostData.resolve(postOrId, { refresh: options.refresh || 'if-stale' })
                .then(resolved => { if (resolved) { post = resolved; render(); } })
                .catch(() => {});
        } else if (options.refresh !== 'never') {
            window.FreeUpperPostData.resolve(post, { refresh: options.refresh || 'if-stale' })
                .then(() => {
                    const cur = window.FreeUpperPostData.get(post.id);
                    if (cur && el.isConnected) { post = cur; render(); }
                }).catch(() => {});
        }
        const openPreview = () => { if (post) open(post.id, { returnFocus: el, surface: el._fuSurface }); };
        el.addEventListener('click', event => {
            const authorEl = event.target.closest && event.target.closest('[data-fu-preview-author]');
            if (authorEl && authorEl.dataset.fuPreviewAuthor) {
                event.stopPropagation();
                const nav = config.navigation || {};
                if (nav.openProfile) nav.openProfile(authorEl.dataset.fuPreviewAuthor);
                else if (window.Router && window.Router.openProfile) window.Router.openProfile(authorEl.dataset.fuPreviewAuthor);
                return;
            }
            openPreview();
        });
        el.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openPreview(); }
        });
        const unsubscribe = window.FreeUpperPostData.on(({ post: changed }) => {
            if (!post || !changed || changed.id !== post.id) return;
            post = changed;
            const viewsEl = el.querySelector('[data-fu-preview-views]');
            if (viewsEl && typeof changed.views === 'number') viewsEl.textContent = formatCount(changed.views) + ' views';
            const likesEl = el.querySelector('[data-fu-preview-likes]');
            const likeCount = (changed.reactions && changed.reactions.like) ?? changed.likes;
            if (likesEl && typeof likeCount === 'number') likesEl.textContent = formatCount(likeCount);
        });
        el._fuPreviewLive = true;
        el.destroy = () => {
            if (!el._fuPreviewLive) return;
            el._fuPreviewLive = false;
            unsubscribe();
            if (window.FreeUpperPostMedia) window.FreeUpperPostMedia.releaseInline(el);
            el.remove();
        };
        el.update = next => { if (next) { post = window.FreeUpperPostData.register(next, 'silent'); render(); } };
        Object.defineProperty(el, 'post', { get: () => post });
        return el;
    }

    // ─── Mount lifecycle (documented public API) ─────────────────────
    // FreeUpperPostSystem.mount(container, { posts, mode, context,
    // scrollRoot }) renders full cards (mode 'full', default) or
    // compact previews (mode 'preview', variant 'video'|'photo'|
    // 'rail') and returns a handle: { cards, update(posts),
    // destroy() }. destroy()/unmount releases media, observers and
    // listeners; remounting the same container is safe.
    const mounts = new WeakMap();
    function mount(container, opts) {
        init();
        const options = opts || {};
        const el = typeof container === 'string' ? document.querySelector(container) : container;
        if (!el) return null;
        // This mount's own surface. Deliberately NOT written into
        // shared config: another consumer mounting later must not
        // change where this surface locks or observes scrolling.
        const surface = makeSurface({ ...options, container: el });
        const previous = mounts.get(el);
        if (previous) previous.destroy();
        let cards = [];
        const renderPosts = posts => {
            cards.forEach(card => { if (card.destroy) card.destroy(); });
            el.innerHTML = '';
            cards = (posts || []).map(post => options.mode === 'preview'
                ? createPreview(post, { variant: options.variant, context: options.context, pageBadge: options.pageBadge, surface })
                : createCard(post, { mode: options.mode || 'full', context: options.context, surface }));
            cards.forEach(card => el.appendChild(card));
            return cards;
        };
        renderPosts(options.posts || []);
        const handle = {
            el,
            surface,
            get cards() { return cards; },
            update: posts => renderPosts(posts),
            destroy() {
                if (activeSurface === surface) close();
                cards.forEach(card => { if (card.destroy) card.destroy(); else card.remove(); });
                cards = [];
                el.innerHTML = '';
                mounts.delete(el);
            },
        };
        handle.unmount = handle.destroy;
        mounts.set(el, handle);
        return handle;
    }
    function unmount(container) {
        const el = typeof container === 'string' ? document.querySelector(container) : container;
        const handle = el && mounts.get(el);
        if (handle) handle.destroy();
        return !!handle;
    }

    async function open(postOrId, opts) {
        init();
        const options = opts || {};
        let post = null;
        try {
            post = await window.FreeUpperPostData.resolve(postOrId, {
                refresh: options.refresh || 'if-stale',
            });
        } catch (err) {
            // Failed hydration must not strand the user on a blank
            // page: drop the stale entry so the next tap retries a
            // fresh load, and stay on the originating surface.
            window.FreeUpperPostData.invalidate(postOrId);
            toast('Post not available — tap again to retry', 'o');
            return null;
        }
        if (!post && config.getPosts) {
            const host = config.getPosts().find(p => p.id === postOrId) ||
                (config.getAppPosts ? config.getAppPosts().find(p => p.id === postOrId) : null);
            if (host) post = window.FreeUpperPostData.register(host, 'silent');
        }
        if (!post) {
            window.FreeUpperPostData.invalidate(postOrId);
            toast('Post not available — tap again to retry', 'o');
            return null;
        }
        window.FreeUpperPostData.register(post, 'silent');
        if (options.returnFocus) returnFocusEl = options.returnFocus;
        // The viewer receives the originating surface: its scroll
        // lock, back behaviour and restoration belong to that
        // consumer, not to whichever page mounted last.
        const surface = (options.surface || options.scrollRoot || options.scrollContainer || options.context)
            ? makeSurface(options) : defaultSurface();
        activeSurface = surface;
        const builders = window.FreeUpperPostBuilders || {};
        const media = builders.getMediaItems ? builders.getMediaItems(post) : [];
        const viewer = window.FreeUpperPostViewer;
        if (viewer && (options.comments || options.commentId) && viewer.openPostComments) {
            // Comment tap (any consumer, incl. Notifications
            // commentId): the one fullscreen post modal, identical
            // everywhere — not black viewer, not a bare sheet.
            viewer.openPostComments(post, { focusComment: !!options.comments && !options.commentId, surface, nested: !!options.nested });
            if (options.commentId && viewer.focusComment) {
                await viewer.focusComment(options.commentId, post.id);
            }
            return { post, close };
        } else if (viewer && media.length && options.mode !== 'single') {
            viewer.open(media, options.mediaIndex || 0, post.id, null, { surface });
        } else if (viewer && viewer.openPostComments) {
            // Text post: same identical Home fullscreen post modal
            // as every other surface — no single-sheet variant.
            viewer.openPostComments(post, { surface, nested: !!options.nested });
        }
        if (viewer && options.commentId && viewer.focusComment) {
            await viewer.focusComment(options.commentId, post.id);
        }
        return { post, close };
    }
    function close() {
        // One authoritative close operation, exactly once. The
        // viewer determines its active surface and cleans up; the
        // runtime never sequences multiple close methods.
        const viewer = window.FreeUpperPostViewer;
        const result = viewer && viewer.closeViewer ? viewer.closeViewer() : null;
        if (result) activeSurface = null;
        return result;
    }
    async function update(postOrId) {
        init();
        return window.FreeUpperPostData.refresh(postOrId);
    }
    function on(eventName, fn) {
        if (eventName === 'fu:post-change' && window.FreeUpperPostData) {
            return window.FreeUpperPostData.on(fn);
        }
        document.addEventListener(eventName, fn);
        return () => document.removeEventListener(eventName, fn);
    }

    function destroy() {
        close();
        if (window.FreeUpperPostMedia) window.FreeUpperPostMedia.pauseInline(document);
        while (scrollLocks.length) unlockBodyScroll();
        activeSurface = null;
    }
    const api = {
        init, open, close, createCard, createPreview, mount, unmount, destroy, update, on,
        registerPosts: posts => window.FreeUpperPostData.register(posts, 'silent'),
        getPost: id => window.FreeUpperPostData.get(id),
        utils: { escapeHtml, truncateName, formatCount, formatRelativeTime,
                 getAuthorFromProfile, getVerifiedBadgeHTML, svgEye },
        _toast: toast,
        get initialized() { return initialized; },
        get surface() { return config.surface || null; },
    };
    window.FreeUpperPostSystem = api;

    // Host pages may queue consumer config before this file loads
    // (Home's inline module runs before deferred scripts).
    init();
})();
