// FreeUpper Post System — standalone runtime (Phase 4a/4b).
//
// The Post System is an independent application component, not a Home
// feature. Any page installs it with the root post-* files and:
//
//   FreeUpperPostSystem.init({ surface: 'home' });   // all options optional
//   const card = FreeUpperPostSystem.createCard(postOrId);
//   await FreeUpperPostSystem.open(postOrId, { mediaIndex, commentId });
//   FreeUpperPostSystem.close();
//   await FreeUpperPostSystem.update(postOrId);      // refresh + sync
//   FreeUpperPostSystem.on('fu:post-change', fn);
//
// init options (every one optional; defaults wire PostsAPI / AuthUser /
// Router / protected-media when present):
//   surface      label for diagnostics ('home', 'search', ...)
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
    let lockedScrollY = 0;
    let scrollLockCount = 0;
    let returnFocusEl = null;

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
    function lockBodyScroll() {
        if (config.lockBodyScroll) return config.lockBodyScroll();
        if (scrollLockCount++ > 0) return;
        lockedScrollY = window.scrollY;
        document.documentElement.style.overflow = 'hidden';
        document.body.style.position = 'fixed';
        document.body.style.top = `-${lockedScrollY}px`;
        document.body.style.left = '0';
        document.body.style.right = '0';
        document.body.style.width = '100%';
        document.body.style.overflow = 'hidden';
    }
    function unlockBodyScroll() {
        if (config.unlockBodyScroll) return config.unlockBodyScroll();
        if (--scrollLockCount > 0) return;
        scrollLockCount = 0;
        document.documentElement.style.overflow = '';
        document.body.style.position = '';
        document.body.style.top = '';
        document.body.style.left = '';
        document.body.style.right = '';
        document.body.style.width = '';
        document.body.style.overflow = '';
        window.scrollTo(0, lockedScrollY);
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
        const el = document.createElement('fu-post-card');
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

    async function open(postOrId, opts) {
        init();
        const options = opts || {};
        let post = await window.FreeUpperPostData.resolve(postOrId, {
            refresh: options.refresh || 'if-stale',
        });
        if (!post && config.getPosts) {
            const host = config.getPosts().find(p => p.id === postOrId) ||
                (config.getAppPosts ? config.getAppPosts().find(p => p.id === postOrId) : null);
            if (host) post = window.FreeUpperPostData.register(host, 'silent');
        }
        if (!post) { toast('Post not available', 'o'); return null; }
        window.FreeUpperPostData.register(post, 'silent');
        if (options.returnFocus) returnFocusEl = options.returnFocus;
        const builders = window.FreeUpperPostBuilders || {};
        const media = builders.getMediaItems ? builders.getMediaItems(post) : [];
        const viewer = window.FreeUpperPostViewer;
        if (viewer && (options.comments || options.commentId) && viewer.openPostComments) {
            // Comment tap (any consumer, incl. Notifications
            // commentId): the one fullscreen post modal, identical
            // everywhere — not black viewer, not a bare sheet.
            viewer.openPostComments(post, { focusComment: !!options.comments && !options.commentId });
            if (options.commentId && viewer.focusComment) {
                await viewer.focusComment(options.commentId, post.id);
            }
            return { post, close };
        } else if (viewer && media.length && options.mode !== 'single') {
            viewer.open(media, options.mediaIndex || 0, post.id);
        } else if (viewer && viewer.openPostComments) {
            // Text post: same identical Home fullscreen post modal
            // as every other surface — no single-sheet variant.
            viewer.openPostComments(post);
        }
        if (viewer && options.commentId && viewer.focusComment) {
            await viewer.focusComment(options.commentId, post.id);
        }
        return { post, close };
    }
    function close() {
        if (window.FreeUpperPostViewer) {
            window.FreeUpperPostViewer.close();
            if (window.FreeUpperPostViewer.closeComments) window.FreeUpperPostViewer.closeComments();
            if (window.FreeUpperPostViewer.closeSingle) window.FreeUpperPostViewer.closeSingle();
            if (window.FreeUpperPostViewer.closePostComments) window.FreeUpperPostViewer.closePostComments();
        }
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

    const api = {
        init, open, close, createCard, update, on,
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
