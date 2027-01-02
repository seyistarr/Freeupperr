// FreeUpper post viewer + comments — extracted from index.html
// (post system Phase 3). One lazily-created singleton overlay per page:
// <fu-post-viewer> (full-screen gallery) + <fu-post-comments> (sheet,
// list and composer), light DOM so existing classes/CSS keep working.
// Logic is unchanged from the inline originals; services arrive via
// window.FreeUpperPostViewerContext, owned by post-runtime.js (Phase 4a)
// — no page registers it and no Home globals are required.
// Components never call Supabase directly: comment/view actions go
// through the existing PostsAPI/AuthUser, protected media only through
// the authorized /api/post-media client.
(function () {
    'use strict';
    const ctx = () => window.FreeUpperPostViewerContext || window.FreeUpperPostContext || {};
    const builders = () => window.FreeUpperPostBuilders || {};
    function escapeHtml(s) { return ctx().escapeHtml ? ctx().escapeHtml(s)
        : String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function truncateName(s, m) { return ctx().truncateName ? ctx().truncateName(s, m) : (s || ''); }
    function formatCount(n) { return ctx().formatCount ? ctx().formatCount(n) : String(Number(n) || 0); }
    function formatRelativeTime(iso) { return ctx().formatRelativeTime ? ctx().formatRelativeTime(iso) : ''; }
    function getCurrentUser() { return ctx().getCurrentUser ? ctx().getCurrentUser() : { id: 'guest', isLoggedIn: false }; }
    function showToast(...args) { if (ctx().showToast) return ctx().showToast(...args); }
    function lockBodyScroll() { if (ctx().lockBodyScroll) ctx().lockBodyScroll(S._surface || null); }
    function unlockBodyScroll() { if (ctx().unlockBodyScroll) ctx().unlockBodyScroll(S._surface || null); }
    // Exactly-one overlay signalling: open/close transitions emit
    // once, however many internal surfaces compose the viewer.
    function emitOverlay(visible) {
        visible = !!visible;
        if (S._overlayVisible === visible) return;
        S._overlayVisible = visible;
        window.dispatchEvent(new CustomEvent('fu:viewer-overlay', { detail: { visible } }));
    }
    function pauseAllVideos() { if (ctx().pauseAllVideos) ctx().pauseAllVideos(); }
    function toggleReaction(id) { if (ctx().toggleReaction) return ctx().toggleReaction(id); }
    function toggleBookmarkUI(article) { if (ctx().toggleBookmarkUI) return ctx().toggleBookmarkUI(article); }
    function openShareModal(id) { if (ctx().openShareModal) return ctx().openShareModal(id); }
    function triggerRepostFromFeed(btn, id) { if (ctx().triggerRepostFromFeed) return ctx().triggerRepostFromFeed(btn, id); }
    function buildActionsRow(post) { return ctx().buildActionsRow ? ctx().buildActionsRow(post) : ''; }
    function buildFollowButton(id, name) { return ctx().buildFollowButton ? ctx().buildFollowButton(id, name) : ''; }
    function linkifyContent(text, mentions) { return builders().linkifyContent ? builders().linkifyContent(text, mentions) : escapeHtml(text); }
    function getMediaItems(post) { return builders().getMediaItems ? builders().getMediaItems(post) : []; }
    function isYouTubeUrl(url) { return builders().isYouTubeUrl ? builders().isYouTubeUrl(url) : false; }
    function extractYouTubeId(url) { return builders().extractYouTubeId ? builders().extractYouTubeId(url) : null; }
    function svgEye() { return ctx().svgEye ? ctx().svgEye() : ''; }
    function svgChevronDown() { return builders().svgChevronDown ? builders().svgChevronDown() : ''; }
    function svgChevronUp() { return builders().svgChevronUp ? builders().svgChevronUp() : ''; }
    const ytState = new Proxy({}, {
        get: (_, k) => (builders().ytState || {})[k],
        set: (_, k, v) => { if (builders().ytState) builders().ytState[k] = v; return true; },
        has: (_, k) => k in (builders().ytState || {})
    });
    function ctxPosts() { return ctx().getPosts ? ctx().getPosts() : (window.FreeUpperPostData ? window.FreeUpperPostData.all() : []); }
    function ctxAppPosts() { return ctx().getAppPosts ? ctx().getAppPosts() : ctxPosts(); }
    function ctxUiPage() { return ctx().getUiPage ? ctx().getUiPage() : 'home'; }
    function fuT(key, values) {
        if (window.fuT) return window.fuT(key, values);
        return window.FreeUpperI18n ? window.FreeUpperI18n.t(key, values) : key;
    }
    function getAuthorFromProfile(profile) {
        if (ctx().getAuthorFromProfile) return ctx().getAuthorFromProfile(profile);
        if (window.getAuthorFromProfile) return window.getAuthorFromProfile(profile);
        return { id: (profile && profile.id) || '', name: (profile && profile.display_name) || 'Anonymous',
                 username: (profile && profile.username) || '', avatar: (profile && profile.avatar_url) || '',
                 verified_status: 'none', verified: false, is_private: false };
    }
    function openProfile(uid) {
        if (uid && window.Router && window.Router.openProfile) window.Router.openProfile(uid);
    }
    function findPost(postId) {
        return ctxAppPosts().find(p => p.id === postId) ||
            (window.FreeUpperPostData ? window.FreeUpperPostData.get(postId) : null);
    }

    // Engagement parity: the fullscreen footer must reflect count/state
    // patches immediately (like/bookmark/share/repost/comment), the
    // same readings Home shows — not stale zeros until reopen/swipe.
    if (typeof document !== 'undefined') {
        document.addEventListener('fu:post-change', event => {
            const post = event.detail && event.detail.post;
            if (!post || !post.id) return;
            const footer = document.getElementById('galleryLightboxFooter');
            if (!footer || footer.style.display === 'none') return;
            const row = footer.querySelector('.post-actions-row');
            if (!row || row.dataset.postReactions !== post.id) return;
            const fresh = buildActionsRow(post);
            if (fresh) row.outerHTML = fresh;
        });
    }

    const CVK = 'freeupper_comments_visible';
    const REPLY_BATCH = 3;
    const INITIAL_COMMENT_DISPLAY = 10;
    const COMMENT_LOAD_MORE = 10;
    const COMMENT_MEDIA_MAX_BYTES = 10 * 1024 * 1024; // 10MB

    // Viewer/comments state (formerly index.html module state).
    const S = {
        currentPostId: null,
        replyTarget: null,
        exploreReplyTarget: null,
        expandedThreads: new Map(),
        globalCommentMedia: null,
        exploreCommentMedia: null,
        lightboxCommentMedia: null,
        _galleryState: { items: [], index: 0, postId: null, resumeState: null },
        _lightboxScrollLocked: false,
        _lightboxCommentsPostId: null,
        _lightboxReplyTarget: null,
        currentCommentSort: {},
        locallyLikedComments: new Map(),
        _commentsFetchToken: {},
        _commentsCache: {},
        _lbPanelDismissed: false,
        _singlePostId: null,
        _singleScrollLocked: false,
        _surface: null,
        _overlayVisible: false,
        _exploreStack: [],
    };

    const VIEWER_TEMPLATE = `
    <fu-post-viewer>
    <!-- ===== LIGHTBOX ===== -->
    <div class="lightbox-modal" id="lightbox">
        <div class="gallery-lightbox-header">
            <button class="lightbox-close" id="galleryLightboxClose">&times;</button>
            <span class="gallery-lightbox-counter" id="galleryLightboxCounter"></span>
            <span style="width:34px;"></span>
        </div>
        <div class="lightbox-media-area" id="lightboxMediaArea">
            <div class="gallery-lightbox-track" id="galleryLightboxTrack"></div>
            <div class="gallery-lightbox-dots" id="galleryLightboxDots"></div>
        </div>
    </div>

    <!-- ===== EXPLORE FULLSCREEN (identical Home post modal) ===== -->
    <div id="explore-fullscreen" class="explore-fullscreen">
        <div class="explore-fullscreen-header">
            <button id="explore-back-btn" style="background:none;border:none;cursor:pointer;display:flex;align-items:center;padding:8px;border-radius:8px;flex-shrink:0;">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#7C3AED" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>
            </button>
            <span class="explore-category-name" id="explore-category-name">Post</span>
        </div>
        <div id="explore-fullscreen-content"></div>
        <div id="explore-comment-bar" style="display:none;padding:8px 14px;padding-bottom:max(8px,var(--safe-bottom));background:var(--bg2);border-top:1px solid var(--brd);flex-shrink:0;">
            <div id="explore-reply-banner" style="display:none;align-items:center;gap:6px;margin-bottom:6px;font-size:.8rem;color:var(--muted);padding:4px 0;">
                <span>Replying to</span><span id="explore-reply-username" style="font-weight:700;color:var(--p);"></span>
                <button id="explore-reply-cancel-btn" style="margin-left:auto;cursor:pointer;background:none;border:none;font-size:1rem;color:var(--muted);padding:2px 6px;border-radius:4px;line-height:1;">&#10005;</button>
            </div>
            <div id="explore-comment-media-preview" class="comment-media-preview" style="display:none;">
                <img id="explore-comment-media-preview-img" src="" alt="">
                <button type="button" id="explore-comment-media-remove-btn" aria-label="Remove media">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
            <div style="display:flex;">
                <input type="file" id="explore-comment-media-input" accept="image/jpeg,image/png,image/webp" hidden>
                <div class="comment-pill">
                    <div class="comment-textarea-wrap">
                        <textarea id="explore-comment-textarea" placeholder="Got something to comment?" rows="1"></textarea>
                    </div>
                    <button type="button" id="explore-comment-expand-btn" class="comment-icon-btn" aria-label="Expand">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
                    </button>
                    <button type="button" id="explore-comment-media-btn" class="comment-icon-btn" aria-label="Add image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                    </button>
                    <button type="button" id="explore-comment-submit-btn" class="comment-icon-btn comment-send-btn" aria-label="Send" disabled>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4z"/></svg>
                    </button>
                </div>
            </div>
        </div>
    </div>
    <div class="fu-single-post-overlay" id="fuSinglePostOverlay" role="dialog" aria-modal="true" aria-label="Post">
        <div class="fu-single-post-sheet">
            <div class="fu-single-post-header">
                <button type="button" class="lightbox-close" id="fuSinglePostClose" aria-label="Close">&times;</button>
            </div>
            <div class="fu-single-post-body" id="fuSinglePostBody"></div>
        </div>
    </div>
    </fu-post-viewer>
    <fu-post-comments>
    <!-- ===== LIGHTBOX COMMENTS SHEET ===== -->
    <div class="lightbox-comments-overlay" id="lightboxCommentsOverlay">
        <div class="lightbox-comments-sheet">
            <div class="lightbox-comments-header">
                <h3>Replies <span id="lightboxCommentsCount"></span></h3>
                <button id="lightboxCommentsCloseBtn" aria-label="Close" data-i18n="Close" data-i18n-attr="aria-label">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
            <div class="lightbox-comments-body">
                <div id="lightbox-comments-post-header"></div>
                <div id="lightbox-comments-list"></div>
            </div>
            <div class="lightbox-comments-inputbar">
                <div id="lightbox-comment-media-preview" class="comment-media-preview" style="display:none;">
                    <img id="lightbox-comment-media-preview-img" src="" alt="">
                    <button type="button" id="lightbox-comment-media-remove-btn" aria-label="Remove media">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                </div>
                <input type="file" id="lightbox-comment-media-input" accept="image/jpeg,image/png,image/webp" hidden>
                <div class="comment-pill">
                    <div class="comment-textarea-wrap">
                        <textarea id="lightbox-comment-textarea" placeholder="Got something to comment?" rows="1"></textarea>
                    </div>
                    <button type="button" id="lightbox-comment-expand-btn" class="comment-icon-btn" aria-label="Expand">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
                    </button>
                    <button type="button" id="lightbox-comment-media-btn" class="comment-icon-btn" aria-label="Add image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                    </button>
                    <button type="button" id="lightbox-comment-submit-btn" class="comment-icon-btn comment-send-btn" aria-label="Send" disabled data-i18n="Send" data-i18n-attr="aria-label">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4z"/></svg>
                    </button>
                </div>
            </div>
        </div>
    </div>

    <!-- ===== COMMENT IMAGE VIEWER ===== -->
    <div id="commentImageViewer" class="cimg-viewer">
        <button type="button" class="cimg-close" aria-label="Close" data-i18n="Close" data-i18n-attr="aria-label">&times;</button>
        <img id="cimgImg" src="" alt="">
    </div>
    </fu-post-comments>`;

    // ─── GALLERY LIGHTBOX ───────────────────────────────────────────
    const _viewedPostsSession = new Set();

    function registerPostView(postId) {
        if (!postId || _viewedPostsSession.has(postId)) return;
        if (!(window.PostsAPI && window.PostsAPI.incrementView)) return;
        window._viewInFlight = window._viewInFlight || new Set();
        if (window._viewInFlight.has(postId)) return;
        window._viewInFlight.add(postId);
        const post = ctxPosts().find(p => p.id === postId);
        window.PostsAPI.incrementView(postId).then(result => {
            if (!result || !result.success) return;
            _viewedPostsSession.add(postId);
            if (!post) return;
            if (typeof result.views === 'number') post.views = result.views;
            else if (result.counted) post.views = (post.views || 0) + 1;
            if (S.currentPostId === postId) {
                document.querySelectorAll('.replies-views-line span').forEach(el => el.textContent = formatCount(post.views) + ' views');
            }
        }).catch(() => {}).finally(() => {
            window._viewInFlight.delete(postId);
        });
    }

    function openGalleryLightbox(mediaItems, startIndex, postId, resumeState, opts) {
        ensureViewer();
        if (opts && opts.surface) S._surface = opts.surface;
        S._galleryState = { items: mediaItems || [], index: startIndex || 0, postId: postId || null, resumeState: resumeState || null };
        renderGalleryTrack();
        document.documentElement.style.background = '#000';
        document.body.style.background = '#000';
        document.getElementById('lightbox').classList.add('show');
        emitOverlay(true);
        if (!S._lightboxScrollLocked) {
            lockBodyScroll();
            S._lightboxScrollLocked = true;
        }
        pauseAllVideos();
        setupLightboxNextPostSwipe(postId);
        if (postId) registerPostView(postId);
        if (isLbSplit()) {
            if (postId && !S._lbPanelDismissed) openLightboxCommentsSheet(postId);
            else closeLightboxCommentsSheet();
        }
    }

    // ─── LIGHTBOX VIDEO CONTROLS (scrubber with inline mute/play) ───
    function lbMuteIconSVG(muted) {
        return muted
            ? '<svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
            : '<svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    }

    function getActiveLightboxVideo() {
        const track = document.getElementById('galleryLightboxTrack');
        if (!track) return null;
        return track.querySelector(`[data-lb-index="${S._galleryState.index}"] [data-lb-video]`);
    }

    function updateLbScrubberUI(vid) {
        const wrap = document.getElementById('lbScrubberWrap');
        const fill = document.getElementById('lbScrubberFill');
        const thumb = document.getElementById('lbScrubberThumb');
        if (!wrap) return;
        if (!vid || !vid.duration) { wrap.classList.remove('active'); return; }
        wrap.classList.add('active');
        const pct = Math.min(100, (vid.currentTime / vid.duration) * 100);
        if (fill) fill.style.width = pct + '%';
        if (thumb) thumb.style.left = pct + '%';
    }

    function updateLbPlayPauseIcon(vid) {
        const btn = document.getElementById('lbPlayPauseBtn');
        if (!btn || !vid) return;
        btn.innerHTML = vid.paused
            ? '<svg viewBox="0 0 24 24" fill="#fff"><polygon points="5 3 19 12 5 21 5 3"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="#fff"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
    }

    function updateLbMuteIcon(vid) {
        const btn = document.getElementById('lbMuteBtn');
        if (!btn || !vid) return;
        btn.innerHTML = lbMuteIconSVG(vid.muted);
    }

    function toggleActiveLightboxPlayback() {
        const vid = getActiveLightboxVideo();
        if (!vid) return;
        if (vid.paused) vid.play().catch(() => {}); else vid.pause();
        updateLbPlayPauseIcon(vid);
    }

    function setupLightboxVideoControls(vid, i) {
        if (vid._lbInit) return;
        vid._lbInit = true;
        vid.addEventListener('timeupdate', () => { if (i === S._galleryState.index) updateLbScrubberUI(vid); });
        vid.addEventListener('loadedmetadata', () => { if (i === S._galleryState.index) updateLbScrubberUI(vid); });
        vid.addEventListener('play', () => { if (i === S._galleryState.index) updateLbPlayPauseIcon(vid); });
        vid.addEventListener('pause', () => { if (i === S._galleryState.index) updateLbPlayPauseIcon(vid); });
    }

    function seekLbVideo(e) {
        const vid = getActiveLightboxVideo();
        const track = document.getElementById('lbScrubberTrack');
        if (!vid || !vid.duration || !track) return;
        const rect = track.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        vid.currentTime = pct * vid.duration;
        updateLbScrubberUI(vid);
    }

    function buildLbScrubberHTML() {
        return `<div class="lb-scrubber-wrap" id="lbScrubberWrap">
                <div class="lb-scrubber-track" id="lbScrubberTrack">
                    <div class="lb-scrubber-track-line"></div>
                    <div class="lb-scrubber-fill" id="lbScrubberFill"></div>
                    <div class="lb-scrubber-thumb" id="lbScrubberThumb"></div>
                </div>
                <button type="button" class="lb-mute-btn" id="lbMuteBtn" aria-label="Toggle sound"></button>
                <button type="button" class="lb-playpause-btn" id="lbPlayPauseBtn" aria-label="Play or pause"></button>
            </div>`;
    }

    let _lbFeedList = [];
    let _lbFeedIndex = -1;

    function setupLightboxNextPostSwipe(postId) {
        _lbFeedList = ctxPosts().filter(p => getMediaItems(p).some(m => m.type === 'video'));
        _lbFeedIndex = _lbFeedList.findIndex(p => p.id === postId);
    }

    function goToNextLightboxPost() {
        if (_lbFeedIndex < 0 || _lbFeedIndex >= _lbFeedList.length - 1) { showToast(fuT('No more videos')); return; }
        const next = _lbFeedList[_lbFeedIndex + 1];
        openGalleryLightbox(getMediaItems(next), 0, next.id);
    }

    // ─── FREE VIDEO BUFFERS BEFORE REBUILDING TRACK ───
    function releaseGalleryVideos(track) {
        if (!track) return;
        track.querySelectorAll('video').forEach(v => {
            try { v.pause(); } catch (e) {}
            if (v.dataset.protectedBlobUrl) {
                window.FreeUpperProtectedMedia?.release(v.dataset.protectedBlobUrl);
                delete v.dataset.protectedBlobUrl;
            }
            try { v.removeAttribute('src'); v.load(); } catch (e) {}
        });
        track.querySelectorAll('img[data-protected-blob-url]').forEach(img => {
            window.FreeUpperProtectedMedia?.release(img.dataset.protectedBlobUrl);
            delete img.dataset.protectedBlobUrl;
            img.removeAttribute('src');
        });
        track.querySelectorAll('iframe').forEach(frame => {
            try { frame.src = 'about:blank'; } catch (e) {}
        });
    }

    // Protected slides hydrate only through the authorized
    // /api/post-media client; no public URL is derived from assetId.
    function hydrateProtectedSlide(el, item) {
        const assetId = item.assetId || item.asset_id;
        const client = window.FreeUpperProtectedMedia;
        if (!el || !assetId || !client || typeof client.asset !== 'function') return;
        const generation = S._galleryState;
        client.asset(assetId, item.type === 'video' ? 'video' : 'image').then(url => {
            if (!el.isConnected || S._galleryState !== generation) {
                client.release(url);
                return;
            }
            el.dataset.protectedBlobUrl = url;
            el.src = url;
            if (el.tagName === 'VIDEO' && S._galleryState.items[S._galleryState.index] === item) {
                el.muted = false;
                el.play().catch(() => { el.muted = true; el.play().catch(() => {}); });
                updateLbPlayPauseIcon(el);
                updateLbMuteIcon(el);
            }
        }).catch(() => {
            if (el.isConnected && S._galleryState === generation) {
                el.replaceWith(Object.assign(document.createElement('div'), {
                    className: 'gallery-lightbox-protected-unavailable',
                    textContent: 'Protected media unavailable'
                }));
            }
        });
    }

    function renderGalleryTrack() {
        const track = document.getElementById('galleryLightboxTrack');
        const dots = document.getElementById('galleryLightboxDots');
        const counter = document.getElementById('galleryLightboxCounter');
        const { items, index, postId } = S._galleryState;
        releaseGalleryVideos(track);
        track.innerHTML = items.map((it, i) => {
            const isYouTube = it.type === 'video' && isYouTubeUrl(it.url || '');
            const isVideo = it.type === 'video' && !isYouTube;

            if (isYouTube) {
                const ytId = extractYouTubeId(it.url);
                const idx = 'lb' + i;
                if (!ytId) return `<div class="gallery-lightbox-slide"></div>`;
                ytState[idx] = { muted: false, playing: true };
                return `<div class="gallery-lightbox-slide">
                    <div class="ig-video-wrap" style="width:100%;height:100%;margin:0;border-radius:0;">
                      <div class="yt-wrap" style="height:100%;padding-bottom:0;">
                        <iframe id="yt-${idx}" src="https://www.youtube.com/embed/${ytId}?autoplay=1&loop=0&mute=0&controls=0&modestbranding=1&rel=0&showinfo=0&enablejsapi=1&playsinline=1&origin=${encodeURIComponent(window.location.origin)}" allow="autoplay; encrypted-media" allowfullscreen loading="lazy" onload="initYtListener('${idx}')"></iframe>
                        <div class="yt-tap" id="ytTap-${idx}" onclick="toggleYtControls('${idx}')"></div>
                        <div class="yt-mute-badge" id="ytMuteBadge-${idx}">
                          <svg id="ytMuteIco-${idx}" viewBox="0 0 24 24"></svg>
                        </div>
                        <div class="yt-pause-icon" id="ytPauseIcon-${idx}">
                          <svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
                        </div>
                        <div class="yt-progress" id="ytProg-${idx}" onclick="seekYoutube(event, '${idx}')">
                          <div class="yt-progress-fill" id="ytProgFill-${idx}"></div>
                          <div class="yt-progress-thumb" id="ytProgThumb-${idx}"></div>
                        </div>
                      </div>
                    </div>
                </div>`;
            }
            const isProtected = !!(it.protected || it.assetId || it.asset_id);
            if (!isVideo) return `<div class="gallery-lightbox-slide"><img ${isProtected ? 'data-protected-slide="' + i + '"' : 'src="' + escapeHtml(it.url || '') + '"'} class="gallery-lightbox-media" alt=""></div>`;
            return `<div class="gallery-lightbox-slide">
                <div class="lb-video-wrap" data-lb-index="${i}">
                    <video ${isProtected ? 'data-protected-slide="' + i + '"' : 'src="' + escapeHtml(it.url || '') + '"'} playsinline class="gallery-lightbox-media" data-lb-video></video>
                </div>
            </div>`;
        }).join('');
        track.style.transition = 'none';
        track.style.transform = `translateX(-${index * 100}%)`;
        requestAnimationFrame(() => { track.style.transition = 'transform .3s ease'; });
        counter.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : '';
        dots.innerHTML = items.length > 1
            ? items.map((_, i) => `<span class="gallery-dot ${i === index ? 'active' : ''}"></span>`).join('')
            : '';

        track.querySelectorAll('[data-protected-slide]').forEach(el => hydrateProtectedSlide(el, items[Number(el.dataset.protectedSlide)]));
        track.querySelectorAll('[data-lb-video]').forEach(vid => {
            // Slide index, not video ordinal: mixed image/video galleries
            // otherwise wire scrubber/autoplay to the wrong slide.
            const i = Number(vid.closest('[data-lb-index]')?.dataset.lbIndex);
            setupLightboxVideoControls(vid, i);
            if (i === index) {
                const resume = S._galleryState.resumeState;
                const applyResume = () => {
                    if (resume) {
                        try { vid.currentTime = resume.time; vid.muted = resume.muted; } catch (e) {}
                    } else {
                        vid.muted = false;
                    }
                    vid.play().catch(() => {
                        vid.muted = true;
                        vid.play().catch(() => {});
                    });
                    updateLbPlayPauseIcon(vid);
                    updateLbMuteIcon(vid);
                };
                if (resume && vid.readyState < 1) {
                    vid.addEventListener('loadedmetadata', applyResume, { once: true });
                } else {
                    applyResume();
                }
            } else {
                vid.pause();
            }
        });

        document.getElementById('lightbox').classList.remove('ui-hidden');

        const post = postId ? ctxPosts().find(p => p.id === postId) : null;
        let footer = document.getElementById('galleryLightboxFooter');
        if (post) {
            if (!footer) {
                footer = document.createElement('div');
                footer.id = 'galleryLightboxFooter';
                footer.className = 'gallery-lightbox-footer';
                document.getElementById('lightbox').appendChild(footer);
                footer.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const t = e.target;
                    const pid = S._galleryState.postId;
                    if (!pid) return;
                    if (t.closest('.lightbox-caption-seemore')) {
                        const btn = t.closest('.lightbox-caption-seemore');
                        const textEl = document.getElementById('lightboxCaptionText');
                        if (textEl) {
                            const expanded = textEl.classList.toggle('expanded');
                            btn.textContent = expanded ? 'See less' : 'See more';
                        }
                        return;
                    }
                    if (t.closest('.follow-btn')) return;
                    if (t.closest('.lightbox-author-row')) {
                        const uid = t.closest('.lightbox-author-row').dataset.lightboxAuthor;
                        if (uid) { closeLightbox(); openProfile(uid); }
                        return;
                    }
                    if (t.closest('.reaction-btn')) { toggleReaction(pid); return; }
                    if (t.closest('.bookmark-badge')) {
                        const article = document.querySelector(`article[data-post-id="${pid}"]`) ||
                            document.querySelector(`.single-post-container[data-post-id="${pid}"]`);
                        toggleBookmarkUI(article || pid);
                        return;
                    }
                    if (t.closest('.share-btn')) { openShareModal(pid); return; }
                    if (t.closest('[data-repost-btn]')) { triggerRepostFromFeed(t.closest('[data-repost-btn]'), pid); return; }
                    if (t.closest('.comment-btn')) {
                        window.FUSound?.interaction?.('comment');
                        if (isLbSplit()) {
                            const _lbOverlay = document.getElementById('lightboxCommentsOverlay');
                            if (!_lbOverlay.classList.contains('open')) {
                                S._lbPanelDismissed = false;
                                openLightboxCommentsSheet(pid);
                            }
                            const _lbFocus = document.getElementById('lightbox-comment-textarea');
                            if (_lbFocus && !_lbFocus.disabled) _lbFocus.focus();
                        } else {
                            openLightboxCommentsSheet(pid);
                        }
                        return;
                    }
                });
            }
            footer.innerHTML = buildLightboxCaptionHTML(post) + buildLbScrubberHTML() + buildActionsRow(post);
            footer.style.display = 'block';
            {
                const strack = document.getElementById('lbScrubberTrack');
                if (strack && !strack._lbBound) {
                    strack._lbBound = true;
                    strack.addEventListener('click', seekLbVideo);
                    strack.addEventListener('touchstart', seekLbVideo, { passive: true });
                }
                const muteBtn = document.getElementById('lbMuteBtn');
                const playBtn = document.getElementById('lbPlayPauseBtn');
                if (muteBtn && !muteBtn._lbBound) {
                    muteBtn._lbBound = true;
                    muteBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const vid = getActiveLightboxVideo();
                        if (!vid) return;
                        vid.muted = !vid.muted;
                        updateLbMuteIcon(vid);
                    });
                }
                if (playBtn && !playBtn._lbBound) {
                    playBtn._lbBound = true;
                    playBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleActiveLightboxPlayback(); });
                }
                const activeVid = getActiveLightboxVideo();
                updateLbScrubberUI(activeVid);
                updateLbMuteIcon(activeVid);
                updateLbPlayPauseIcon(activeVid);
            }
        } else if (footer) {
            footer.style.display = 'none';
        }
    }

    function galleryGoTo(i) {
        const { items } = S._galleryState;
        if (!items.length) return;
        S._galleryState.index = Math.max(0, Math.min(items.length - 1, i));
        document.getElementById('galleryLightboxTrack').style.transform = `translateX(-${S._galleryState.index * 100}%)`;
        document.getElementById('galleryLightboxCounter').textContent =
            items.length > 1 ? `${S._galleryState.index + 1} / ${items.length}` : '';
        document.querySelectorAll('#galleryLightboxDots .gallery-dot').forEach((d, i2) =>
            d.classList.toggle('active', i2 === S._galleryState.index));
        const activeVid = getActiveLightboxVideo();
        if (activeVid) {
            updateLbScrubberUI(activeVid);
            updateLbMuteIcon(activeVid);
            updateLbPlayPauseIcon(activeVid);
        }
    }

    function closeLightbox() {
        if (S._singlePostId) closeSinglePost();
        const track = document.getElementById('galleryLightboxTrack');
        const modal = document.getElementById('lightbox');
        if (!track || !modal) { closeLightboxCommentsSheet(); return; }
        releaseGalleryVideos(track);
        modal.classList.remove('show');
        document.documentElement.style.background = '';
        document.body.style.background = '';
        emitOverlay(false);
        modal.classList.remove('ui-hidden');
        modal.classList.remove('lb-split');
        unlockBodyScroll();
        S._lightboxScrollLocked = false;
        track.innerHTML = '';
        const footer = document.getElementById('galleryLightboxFooter');
        if (footer) { footer.style.display = 'none'; footer.innerHTML = ''; }
        S._lbPanelDismissed = false;
        closeLightboxCommentsSheet();
    }

    // ─── SINGLE-POST MODE (text posts, Phase 4b) ────────────────────
    // Full post card in a body-level overlay owned by the Post System;
    // used when a post has no media (e.g. text notification taps).
    function openSinglePost(post, opts) {
        if (!post || !post.id) return false;
        ensureViewer();
        if (opts && opts.surface) S._surface = opts.surface;
        const overlay = document.getElementById('fuSinglePostOverlay');
        const body = document.getElementById('fuSinglePostBody');
        if (!overlay || !body) return false;
        body.innerHTML = '';
        const card = document.createElement('fu-post-card');
        card.post = post;
        body.appendChild(card);
        S._singlePostId = post.id;
        S.currentPostId = post.id;
        overlay.classList.add('show');
        emitOverlay(true);
        if (!S._singleScrollLocked) { lockBodyScroll(); S._singleScrollLocked = true; }
        pauseAllVideos();
        registerPostView(post.id);
        return true;
    }

    // ─── FULLSCREEN POST MODAL (the one Home modal, everywhere) ────
    // Moved verbatim from index.html buildSinglePostHTML: back/title
    // header, author/Follow, media grid, title/content, engagements,
    // views, Replies + Top/Recent, composer. Home/Search/
    // Notifications/Notes/shared all open THIS — no page variants.
    function buildSinglePostHTML(post) {
        if (!post) return '<div class="p-8 text-center" style="color:var(--muted);">Post not found</div>';
        const b = builders();
        const author = getAuthorFromProfile(post.profile);
        const aa = author.avatar;
        const da = author.name || 'Anonymous';
        const uname = author.username || '';
        const verifiedStatus = author.verified_status;
        const mh = b.buildMediaHTML ? b.buildMediaHTML(post, 'single') : '';
        const mediaCount = getMediaItems(post).length;
        const hasMedia = mediaCount > 0;
        const bm = ctx().isBookmarked ? ctx().isBookmarked(post.id) : !!post.bookmarkedByMe;
        const followBtn = buildFollowButton(post.user_id, da);
        const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(verifiedStatus) : '';
        const hasCaption = (post.title && post.title.trim()) || (post.description && post.description.trim()) || (post.content && post.content.trim());
        const svgClock = () => '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
        return `<div class="max-w-2xl mx-auto px-4 py-4 single-post-container" data-post-id="${post.id}" data-author-id="${author.id}"><div class="sp-left">
                        <article>
                          <div class="flex items-center gap-2 mb-2" style="width:100%;">
                            <img data-author-avatar src="${escapeHtml(aa || '')}" class="w-10 h-10 rounded-full object-cover cursor-pointer" style="flex-shrink:0;">
                            <div style="flex:1;min-width:0;">
                              <div class="flex items-center gap-1.5 flex-wrap" style="width:100%;min-width:0;">
                                <span data-author-name class="font-bold cursor-pointer hover:underline" style="color:var(--text);font-size:17px;line-height:1.3;overflow-wrap:anywhere;">${escapeHtml(da)}</span>
                                <span data-author-badge-wrapper>${badgeHtml}</span>
                                ${uname ? `<span data-author-handle style="color:var(--muted);font-size:14px;overflow-wrap:anywhere;">@${escapeHtml(uname)}</span>` : ''}
                              </div>
                              <div class="text-xs flex items-center gap-1" style="color:var(--muted);">${svgClock()} ${formatRelativeTime(post.timestamp || post.date)}</div>
                            </div>
                            <div style="flex-shrink:0;margin-left:8px;">${followBtn}</div>
                          </div>
                          ${mh}
                        </article>
                        ${hasCaption ? `<div class="mt-2">
                          ${b.renderPostTitle ? b.renderPostTitle(post.title, { noClamp: true, hasMedia, mentions: post.mentions }) : ''}
                          ${post.description?`<p class="text-sm leading-relaxed mt-1" style="white-space:pre-wrap;color:var(--muted);">${escapeHtml(post.description)}</p>`:''}
                          ${post.content && post.content.trim() && !(post.title && post.title.trim() === post.content.trim()) ? `<div class="mt-1">${b.buildContentBlockHTML ? b.buildContentBlockHTML(post.id, post.content, hasMedia, { noPreview: true, mentions: post.mentions }) : ''}</div>` : ''}
                        </div>` : ''}
                        ${b.buildQuotedPostCard ? b.buildQuotedPostCard(post) : ''}
                        ${b.buildPublishedLinkCard ? b.buildPublishedLinkCard(post) : ''}
                        <div class="post-actions-row" style="max-width:100%;padding:0 4px;" data-post-reactions="${post.id}">
                          ${b.buildReactionButton ? b.buildReactionButton(post.id) : ''}
                          <span class="comment-btn ${post.commentsHidden?'comments-off':''}">${post.commentsHidden?(b.svgCommentOff?b.svgCommentOff():''):(b.svgComment?b.svgComment():'')}<span class="comment-count" id="comments-count-${post.id}">${formatCount(getCommentCount(post))}</span></span>
                          ${b.repostCountBadge ? b.repostCountBadge(post) : ''}
                          <span class="share-btn" id="single-share-btn" data-share-post="${post.id}">${b.svgShare?b.svgShare():''}<span class="share-count">${formatCount(post.shareCount||0)}</span></span>
                          <span class="bookmark-badge ${bm?'bookmarked':''}" id="single-bookmark-${post.id}">${b.bookmarkIcon?b.bookmarkIcon(bm):''}<span class="bookmark-count">${formatCount(post.bookmarkCount||0)}</span></span>
                        </div>
                        </div><div class="sp-right"><hr class="my-4" style="border-color:var(--brd);">

                        <div id="similarPostsSection-${post.id}" class="similar-posts-section" style="display:none;">
                          <div class="similar-posts-title">More like this</div>
                          <div class="similar-posts-scroll" id="similarPostsScroll-${post.id}"></div>
                        </div>

                        <div class="mt-1">
                          <div class="replies-views-line">${svgEye()}<span>${formatCount(post.views||0)} views</span></div>
                          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
                            <h3 class="font-heading font-extrabold text-lg" style="color:var(--text);margin:0;">Replies</h3>
                            <button type="button" class="comment-sort-btn" id="commentSortBtn" data-fu-comment-sort data-list-id="comments-list" data-label-id="commentSortLabel">
                              <span id="commentSortLabel">${getCommentSort(post.id)==='recent'?'Recent':'Top'}</span>${svgChevronDown()}
                            </button>
                          </div>
                          <div id="comments-list">${post.commentsHidden ? '' : commentSkeletons(3)}</div>
                          ${post.commentsHidden ? buildCommentsOffIllustration() : ''}
                        </div>
                      </div>`;
    }

    function wireExploreComposer() {
        const ta = document.getElementById('explore-comment-textarea');
        const sendBtn = document.getElementById('explore-comment-submit-btn');
        if (ta) ta.addEventListener('input', function () {
            this.style.height = 'auto';
            this.style.height = Math.min(this.scrollHeight, 100) + 'px';
            if (sendBtn) sendBtn.disabled = !this.value.trim() && !S.exploreCommentMedia;
        });
        if (sendBtn) sendBtn.addEventListener('click', submitExploreComment);
        document.getElementById('explore-comment-expand-btn')?.addEventListener('click', () => {
            ta?.closest('.comment-textarea-wrap')?.classList.toggle('expanded');
            ta?.focus();
        });
        const mediaBtn = document.getElementById('explore-comment-media-btn');
        const mediaInput = document.getElementById('explore-comment-media-input');
        if (mediaBtn && mediaInput) mediaBtn.addEventListener('click', () => mediaInput.click());
        if (mediaInput) mediaInput.addEventListener('change', e =>
            handleCommentMediaSelect(e.target.files && e.target.files[0], 'explore'));
        document.getElementById('explore-comment-media-remove-btn')?.addEventListener('click', () => clearCommentMedia('explore'));
        document.getElementById('explore-reply-cancel-btn')?.addEventListener('click', cancelExploreReply);
    }

    function setupExploreModal() {
        const fs = document.getElementById('explore-fullscreen');
        if (!fs) return;
        if (!fs._fuWired) {
            fs._fuWired = true;
            document.getElementById('explore-back-btn')?.addEventListener('click', () => {
                // Host back-navigation (Home quote/profile history)
                // applies only to the Home surface. Search/Notes/
                // Notifications back closes the viewer in place on
                // their own surface — exactly one close.
                const surfaceContext = S._surface && S._surface.context;
                if (ctx().onExploreBack && (!surfaceContext || surfaceContext === 'home')) ctx().onExploreBack();
                else closeViewer();
            });
            wireExploreComposer();
        }
        const fc = document.getElementById('explore-fullscreen-content');
        if (fc && !fc._fuWired) {
            fc._fuWired = true;
            setupCommentListDelegation(fc, null);
            fc.addEventListener('click', e => {
                const t = e.target;
                const postId = S.currentPostId;
                if (!postId || t.closest('#comments-list')) return;
                if (t.closest('.plyr__controls') || t.closest('.plyr__control--overlaid')) return;
                const quoteEl = t.closest('[data-fu-quote]');
                if (quoteEl) {
                    e.preventDefault();
                    const outer = findPost(postId);
                    document.dispatchEvent(new CustomEvent('fu:quote-open', { bubbles: true, detail: {
                        postId, quotedPostId: quoteEl.dataset.fuQuoteId || null,
                        quotedPost: (outer && outer.quotedPost) || null,
                        source: quoteEl, surface: S._surface || null,
                    } }));
                    return;
                }
                if (t.closest('#single-share-btn')) { openShareModal(postId); return; }
                if (t.closest('.bookmark-badge')) { toggleBookmarkUI(fc.querySelector('.single-post-container')); return; }
                if (t.closest('.reaction-btn')) { toggleReaction(postId); return; }
                if (t.closest('[data-repost-btn]')) { triggerRepostFromFeed(t.closest('[data-repost-btn]'), postId); return; }
                if (t.closest('.comment-btn')) {
                    const ta = document.getElementById('explore-comment-textarea');
                    if (ta && !ta.disabled) ta.focus();
                    return;
                }
                if (t.closest('[data-author-avatar],[data-author-name],[data-author-handle]')) {
                    const uid = fc.querySelector('.single-post-container')?.dataset.authorId;
                    if (uid) { closePostComments(); openProfile(uid); }
                    return;
                }
                const mediaEl = t.closest('[data-gallery-post],[data-gallery-index]');
                if (mediaEl) {
                    const post = findPost(postId);
                    const items = post ? getMediaItems(post) : [];
                    if (items.length) openGalleryLightbox(items, Number(mediaEl.dataset.galleryIndex || 0), postId);
                }
            });
        }
    }

    function openPostComments(post, opts) {
        if (!post || !post.id) return false;
        ensureViewer();
        setupCommentControlsDelegation();
        if (opts && opts.surface) S._surface = opts.surface;
        setupExploreModal();
        const fs = document.getElementById('explore-fullscreen');
        const fc = document.getElementById('explore-fullscreen-content');
        if (!fs || !fc) return false;
        if (opts && opts.nested && fs.classList.contains('open') &&
            S.currentPostId && S.currentPostId !== post.id) {
            // Quote opened from inside the viewer: remember the outer
            // post + its scroll so back returns to it in place.
            S._exploreStack.push({ postId: S.currentPostId, scrollTop: fc.scrollTop });
        } else if (!(opts && opts._restore)) {
            S._exploreStack = [];
        }
        S._postCommentsFull = true;
        S.currentPostId = post.id;
        S.exploreReplyTarget = null;
        S.expandedThreads.clear();
        const cat = document.getElementById('explore-category-name');
        if (cat) cat.textContent = post.title || 'Post';
        fc.innerHTML = buildSinglePostHTML(post);
        fs.classList.add('open');
        document.body.classList.add('explore-open');
        fc.scrollTop = 0;
        const eb = document.getElementById('explore-comment-bar');
        if (eb) { eb.style.display = 'block'; applyCommentBarLockState(!!post.commentsHidden); }
        updateExploreReplyContextUI();
        if (!S._singleScrollLocked && !(opts && opts.alreadyLocked)) { lockBodyScroll(); S._singleScrollLocked = true; }
        pauseAllVideos();
        registerPostView(post.id);
        emitOverlay(true);
        const b = builders();
        requestAnimationFrame(() => {
            if (b.initInlineMedia) b.initInlineMedia(fc);
            if (b.initAllMediaScrollRows) b.initAllMediaScrollRows(fc);
            if (b.hydratePublishedLinkCards) b.hydratePublishedLinkCards(fc);
            const vid = fc.querySelector('video');
            if (vid) vid.play().catch(() => { vid.muted = true; vid.play().catch(() => {}); });
        });
        if (!post.commentsHidden) refreshCommentsList(post.id, 'comments-list');
        if (opts && opts.focusComment) {
            const ta = document.getElementById('explore-comment-textarea');
            if (ta) setTimeout(() => ta.focus(), 300);
        }
        return true;
    }

    function closePostComments() {
        const fs = document.getElementById('explore-fullscreen');
        if (!fs || !fs.classList.contains('open')) return;
        const eb = document.getElementById('explore-comment-bar');
        if (eb) eb.style.display = 'none';
        fs.classList.remove('open');
        document.body.classList.remove('explore-open');
        S._postCommentsFull = false;
        const fc = document.getElementById('explore-fullscreen-content');
        if (fc) { pauseAllVideos(); fc.innerHTML = ''; }
        if (S._singleScrollLocked) { unlockBodyScroll(); S._singleScrollLocked = false; }
        emitOverlay(false);
    }

    function closeSinglePost() {
        const overlay = document.getElementById('fuSinglePostOverlay');
        const body = document.getElementById('fuSinglePostBody');
        if (!S._singlePostId && !(overlay && overlay.classList.contains('show'))) return;
        S._singlePostId = null;
        if (overlay) overlay.classList.remove('show');
        if (body) body.innerHTML = '';
        closeLightboxCommentsSheet();
        if (S._singleScrollLocked) { unlockBodyScroll(); S._singleScrollLocked = false; }
        emitOverlay(false);
    }

    // ONE authoritative close: determines the active viewer surface
    // and performs its cleanup exactly once. Public close() (runtime
    // and back button) goes through here — never a sequence of
    // close methods with overlapping state transitions.
    function closeViewer() {
        const explore = document.getElementById('explore-fullscreen');
        if (explore && explore.classList.contains('open')) {
            if (S._exploreStack.length) {
                const prev = S._exploreStack.pop();
                const prevPost = findPost(prev.postId) ||
                    (window.FreeUpperPostData && window.FreeUpperPostData.get(prev.postId));
                if (prevPost) {
                    openPostComments(prevPost, { surface: S._surface, _restore: true, alreadyLocked: true });
                    const fc = document.getElementById('explore-fullscreen-content');
                    if (fc) fc.scrollTop = prev.scrollTop || 0;
                    return 'post-comments-restore';
                }
            }
            closePostComments(); return 'post-comments';
        }
        const lightbox = document.getElementById('lightbox');
        if (lightbox && lightbox.classList.contains('show')) { closeLightbox(); return 'lightbox'; }
        const single = document.getElementById('fuSinglePostOverlay');
        if (S._singlePostId || (single && single.classList.contains('show'))) { closeSinglePost(); return 'single'; }
        const sheet = document.getElementById('lightboxCommentsOverlay');
        if (sheet && sheet.classList.contains('open')) { closeLightboxCommentsSheet(); emitOverlay(false); return 'comments'; }
        return null;
    }

    // Open the comments sheet and bring one comment into focus:
    // expand its thread, make sure its top-level ancestor is within the
    // visible window, highlight it and scroll it into view.
    async function focusComment(commentId, postId) {
        if (!commentId) return false;
        const targetPostId = postId || S._lightboxCommentsPostId ||
            S._singlePostId || (S._galleryState && S._galleryState.postId);
        if (!targetPostId) return false;
        ensureViewer();
        const exploreOpen = document.getElementById('explore-fullscreen')?.classList.contains('open');
        const listId = exploreOpen ? 'comments-list' : 'lightbox-comments-list';
        if (!exploreOpen) openLightboxCommentsSheet(targetPostId);
        await refreshCommentsList(targetPostId, listId);
        const comments = S._commentsCache[targetPostId] || [];
        const target = comments.find(c => c.id === commentId);
        if (!target) return false;
        const topId = findTopAncestorId(commentId, comments);
        S.expandedThreads.set(topId, 1000000);
        const topLevel = comments.filter(c => c.parentId === null);
        const topIndex = topLevel.findIndex(c => c.id === topId);
        if (topIndex >= getVisibleComments(targetPostId)) {
            setCommentsVisible(targetPostId, topIndex + 1);
        }
        await refreshCommentsList(targetPostId, listId);
        const list = document.getElementById(listId);
        const el = list && list.querySelector('[data-comment-id="' + CSS.escape(String(commentId)) + '"]');
        if (!el) return false;
        list.querySelectorAll('.fu-comment-focus').forEach(n => n.classList.remove('fu-comment-focus'));
        el.classList.add('fu-comment-focus');
        el.setAttribute('tabindex', '-1');
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        try { el.focus({ preventScroll: true }); } catch (e) { /* focus is best-effort */ }
        return true;
    }

    // ─── COMMENT IMAGE VIEWER ───
    function openCommentImageViewer(url) {
        ensureViewer();
        const v = document.getElementById('commentImageViewer');
        const img = document.getElementById('cimgImg');
        if (!v || !img || !url) return;
        img.style.transition = 'none';
        img.style.transform = '';
        v.style.background = '#000';
        img.src = url;
        v.classList.add('show');
    }

    function closeCommentImageViewer() {
        const v = document.getElementById('commentImageViewer');
        const img = document.getElementById('cimgImg');
        if (!v || !img || !v.classList.contains('show')) return;
        v.classList.remove('show');
        setTimeout(() => {
            if (v.classList.contains('show')) return;
            img.src = '';
            img.style.transform = '';
            v.style.background = '#000';
        }, 220);
    }

    function setupCommentImageViewer() {
        const v = document.getElementById('commentImageViewer');
        const img = document.getElementById('cimgImg');
        if (!v || !img) return;
        let sx = 0, sy = 0, dx = 0, dy = 0, dragging = false, moved = false;
        const dist = () => Math.hypot(dx, dy);

        v.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) { dragging = false; return; }
            sx = e.touches[0].clientX;
            sy = e.touches[0].clientY;
            dx = 0; dy = 0; moved = false; dragging = true;
            img.style.transition = 'none';
        }, { passive: true });

        v.addEventListener('touchmove', e => {
            if (!dragging || e.touches.length !== 1) return;
            dx = e.touches[0].clientX - sx;
            dy = e.touches[0].clientY - sy;
            if (dist() > 10) moved = true;
            const s = Math.max(0.7, 1 - dist() / 1200);
            img.style.transform = `translate(${dx}px, ${dy}px) scale(${s})`;
            v.style.background = `rgba(0,0,0,${Math.max(0.15, 1 - dist() / 400)})`;
        }, { passive: true });

        const end = () => {
            if (!dragging) return;
            dragging = false;
            if (dist() > 90) { closeCommentImageViewer(); return; }
            img.style.transition = 'transform .2s ease';
            img.style.transform = '';
            v.style.background = '#000';
        };
        v.addEventListener('touchend', end, { passive: true });
        v.addEventListener('touchcancel', end, { passive: true });

        v.addEventListener('click', () => {
            if (moved) { moved = false; return; }
            closeCommentImageViewer();
        });
    }


    function setupGallerySwipe() {
        const track = document.getElementById('galleryLightboxTrack');
        if (!track) return;
        let sx = 0, dragging = false;
        track.addEventListener('touchstart', e => { sx = e.touches[0].clientX; dragging = true; }, { passive: true });
        track.addEventListener('touchend', e => {
            if (!dragging) return;
            dragging = false;
            const dx = sx - e.changedTouches[0].clientX;
            if (Math.abs(dx) < 40) return;
            if (S._galleryState.items.length > 1) {
                galleryGoTo(S._galleryState.index + (dx > 0 ? 1 : -1));
                return;
            }
            const current = S._galleryState.items[S._galleryState.index];
            if (!current || current.type !== 'video') closeLightbox();
        }, { passive: true });
    }

    function setupLightboxReelsSwipe() {
        const modal = document.getElementById('lightbox');
        if (!modal) return;
        let startX = 0, startY = 0, startT = 0;
        let dragging = false, axis = null, mode = null, peek = null, busy = false;
        const H = () => window.innerHeight;

        function movers() {
            return [
                document.getElementById('lightboxMediaArea'),
                document.getElementById('galleryLightboxFooter')
            ].filter(Boolean);
        }

        function move(dy, animate) {
            const tr = animate ? 'transform .25s cubic-bezier(.4,0,.2,1)' : 'none';
            movers().forEach(el => {
                el.style.transition = tr;
                el.style.transform = `translateY(${dy}px)`;
            });
            if (peek) {
                peek.style.transition = tr;
                peek.style.transform = `translateY(${(mode === 'next' ? H() : -H()) + dy}px)`;
            }
        }

        function reset() {
            movers().forEach(el => { el.style.transition = ''; el.style.transform = ''; });
        }

        function cleanupPeek() {
            if (peek) { peek.remove(); peek = null; }
        }

        function buildPeek(post, offset) {
            const first = getMediaItems(post)[0];
            const el = document.createElement('div');
            el.className = 'lb-peek';
            el.style.transform = `translateY(${offset}px)`;
            if (first && first.url && !first.protected && !first.assetId && !first.asset_id) {
                if (first.type === 'video' && !isYouTubeUrl(first.url)) {
                    el.innerHTML = `<video src="${escapeHtml(first.url)}#t=0.1" muted playsinline preload="auto"></video>`;
                } else if (first.type !== 'video') {
                    el.innerHTML = `<img src="${escapeHtml(first.url)}" alt="">`;
                }
            }
            modal.insertBefore(el, modal.firstChild);
            return el;
        }

        function begin(dy) {
            const hasNext = _lbFeedIndex >= 0 && _lbFeedIndex < _lbFeedList.length - 1;
            const hasPrev = _lbFeedIndex > 0;
            if (dy < 0) mode = hasNext ? 'next' : 'bounce';
            else mode = hasPrev ? 'prev' : 'dismiss';
            if (mode === 'next') peek = buildPeek(_lbFeedList[_lbFeedIndex + 1], H());
            if (mode === 'prev') peek = buildPeek(_lbFeedList[_lbFeedIndex - 1], -H());
        }

        function apply(dy) {
            let m = 0;
            if (mode === 'next') m = Math.min(0, dy);
            else if (mode === 'prev' || mode === 'dismiss') m = Math.max(0, dy);
            else m = Math.max(-90, Math.min(0, dy * 0.3));
            move(m, false);
        }

        function commitSwap(post, finalDy) {
            busy = true;
            move(finalDy, true);
            setTimeout(() => {
                const p = peek;
                peek = null;
                reset();
                openGalleryLightbox(getMediaItems(post), 0, post.id);
                busy = false;
                if (!p) return;
                const done = () => { if (p.isConnected) p.remove(); };
                const vid = getActiveLightboxVideo();
                if (vid) {
                    vid.addEventListener('playing', () => setTimeout(done, 80), { once: true });
                    setTimeout(done, 1500);
                } else {
                    setTimeout(done, 100);
                }
            }, 260);
        }

        function finish(dy, dt) {
            const dist = Math.abs(dy);
            const fast = dist > 40 && dist / Math.max(dt, 1) > 0.5;
            const commit = dist > H() * 0.18 || fast;

            if (mode === 'next' && dy < 0 && commit) {
                commitSwap(_lbFeedList[_lbFeedIndex + 1], -H());
                return;
            }
            if (mode === 'prev' && dy > 0 && commit) {
                commitSwap(_lbFeedList[_lbFeedIndex - 1], H());
                return;
            }
            if (mode === 'dismiss' && dy > 0 && (dist > 120 || fast)) {
                busy = true;
                move(H(), true);
                setTimeout(() => { closeLightbox(); reset(); busy = false; }, 230);
                return;
            }
            if (mode === 'bounce' && dy < -40 && _lbFeedIndex >= 0) showToast(fuT('No more videos'));
            busy = true;
            move(0, true);
            setTimeout(() => { cleanupPeek(); reset(); busy = false; }, 260);
        }

        modal.addEventListener('touchstart', e => {
            if (busy || e.touches.length !== 1) return;
            if (e.target.closest('.gallery-lightbox-footer, .gallery-lightbox-header')) return;
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            startT = Date.now();
            dragging = true;
            axis = null;
            mode = null;
        }, { passive: true });

        modal.addEventListener('touchmove', e => {
            if (!dragging || e.touches.length !== 1) return;
            const dy = e.touches[0].clientY - startY;
            const dx = e.touches[0].clientX - startX;
            if (axis === null) {
                if (Math.abs(dy) < 10 && Math.abs(dx) < 10) return;
                axis = Math.abs(dy) > Math.abs(dx) ? 'y' : 'x';
                if (axis === 'y') begin(dy);
            }
            if (axis !== 'y') return;
            apply(dy);
        }, { passive: true });

        modal.addEventListener('touchend', e => {
            if (!dragging) return;
            dragging = false;
            if (axis !== 'y') return;
            finish(e.changedTouches[0].clientY - startY, Date.now() - startT);
        }, { passive: true });

        modal.addEventListener('touchcancel', () => {
            if (dragging && axis === 'y') finish(0, 1);
            dragging = false;
        }, { passive: true });
    }

    function buildLightboxCaptionHTML(post) {
        if (!post) return '';
        const author = getAuthorFromProfile(post.profile);
        const da = truncateName(author.name || '', 26);
        const uname = author.username || (post.profile && post.profile.username) || '';
        const usernameStr = uname ? '@' + escapeHtml(uname) : '';
        const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(author.verified_status) : '';
        const _t = (post.title || '').trim(), _c = (post.content || '').trim();
        const rawText = (_t && _t === _c ? _t : [post.title, post.content].filter(Boolean).join('\n')).trim();
        const captionHtml = rawText ? linkifyContent(rawText, post.mentions) : '';
        return `<div class="lightbox-caption-block">
                <div class="lightbox-author-row" style="justify-content:space-between;" data-lightbox-author="${escapeHtml(author.id || '')}">
                    <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                        <img src="${escapeHtml(author.avatar || '')}" alt="">
                        <div class="lightbox-author-info">
                            <div class="lightbox-author-name">${escapeHtml(da)} ${badgeHtml}</div>
                            <div class="lightbox-author-time">${usernameStr?usernameStr+' · ':''}${formatRelativeTime(post.timestamp || post.date)}</div>
                        </div>
                    </div>
                    <div style="flex-shrink:0;">${buildFollowButton(post.user_id, da)}</div>
                </div>
                ${captionHtml ? `<div class="lightbox-caption-text" id="lightboxCaptionText">${captionHtml}</div>
                <button type="button" class="lightbox-caption-seemore" data-i18n=&#83;&#101;&#101;&#32;&#109;&#111;&#114;&#101;>See more</button>` : ''}
            </div>`;
    }

    // ─── LIGHTBOX TAP-TO-TOGGLE UI ───
    function setupLightboxTapToggle() {
        const mediaArea = document.getElementById('lightboxMediaArea');
        if (!mediaArea) return;
        mediaArea.addEventListener('click', (e) => {
            if (e.target.closest('.plyr__controls') || e.target.closest('.plyr__control--overlaid')) return;
            if (e.target.closest('.lb-mute-btn') || e.target.closest('.lb-playpause-btn')) return;
            if (e.target.closest('.lb-scrubber-wrap')) return;
            if (e.target.closest('.yt-tap')) return;
            document.getElementById('lightbox').classList.toggle('ui-hidden');
        });
    }

    // ─── LIGHTBOX COMMENTS SHEET ─────────────────────────────────────
    function lightboxExpandReplies(commentId, postId) {
        S.expandedThreads.set(commentId, (S.expandedThreads.get(commentId) || 0) + REPLY_BATCH);
        refreshCommentsList(postId, 'lightbox-comments-list');
    }

    function lightboxCollapseReplies(commentId, postId) {
        S.expandedThreads.delete(commentId);
        refreshCommentsList(postId, 'lightbox-comments-list');
    }

    function lightboxLoadMoreComments(postId) {
        setCommentsVisible(postId, getVisibleComments(postId) + COMMENT_LOAD_MORE);
        refreshCommentsList(postId, 'lightbox-comments-list');
    }

    function setupLightboxCommentsDelegation(postId) {
        const container = document.getElementById('lightbox-comments-list');
        if (!container) return;
        container.onclick = function(e) {
            const t = e.target;
            if (t.closest('.comment-reply-btn') || t.closest('.reply-reply-btn')) {
                const btn = t.closest('.comment-reply-btn') || t.closest('.reply-reply-btn');
                const ci = btn.closest('[data-comment-id]')?.dataset.commentId;
                const un = btn.closest('[data-comment-id]')?.querySelector('.comment-username,.reply-username')?.textContent;
                if (ci) {
                    S._lightboxReplyTarget = ci;
                    const ta = document.getElementById('lightbox-comment-textarea');
                    const sendBtn = document.getElementById('lightbox-comment-submit-btn');
                    if (ta && un) { ta.value = '@' + un.trim() + ' '; ta.focus(); }
                    if (sendBtn && ta) sendBtn.disabled = !ta.value.trim();
                }
                return;
            }
            if (t.closest('.comment-like-btn') || t.closest('.reply-like-btn')) {
                toggleCommentLikeUI(t.closest('.comment-like-btn') || t.closest('.reply-like-btn'));
                return;
            }
            if (t.closest('.comment-show-more')) {
                e.stopPropagation();
                const btn = t.closest('.comment-show-more');
                const textEl = btn.previousElementSibling;
                if (textEl && textEl.classList.contains('comment-text')) toggleCommentExpand(btn, textEl);
                return;
            }
            if (t.closest('.expand-replies-btn')) {
                const ci = t.closest('.expand-replies-btn').dataset.commentId;
                if (ci) lightboxExpandReplies(ci, postId);
                return;
            }
            if (t.closest('.collapse-replies-btn')) {
                const ci = t.closest('.collapse-replies-btn').dataset.commentId;
                if (ci) lightboxCollapseReplies(ci, postId);
                return;
            }
            if (t.closest('.load-more-comments-btn')) { lightboxLoadMoreComments(postId); return; }
            if (t.closest('.mention-link')) {
                const uid = t.closest('.mention-link').dataset.userid;
                if (uid) { closeLightbox(); openProfile(uid); }
                return;
            }
            if (t.closest('.comment-avatar') || t.closest('.reply-avatar-dot') || t.closest('.comment-username') || t.closest('.reply-username')) {
                const el = t.closest('.comment-avatar') || t.closest('.reply-avatar-dot') || t.closest('.comment-username') || t.closest('.reply-username');
                const uid = el.dataset.userId;
                if (uid) { closeLightbox(); openProfile(uid); }
                return;
            }
        };
    }

    function buildLbSheetHeaderHTML(post) {
        if (!post) return '';
        const author = getAuthorFromProfile(post.profile);
        const da = truncateName(author.name || '', 26);
        const uname = author.username || (post.profile && post.profile.username) || '';
        const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(author.verified_status) : '';
        const _t = (post.title || '').trim(), _c = (post.content || '').trim();
        const rawText = (_t && _t === _c ? _t : [post.title, post.content].filter(Boolean).join('\n')).trim();
        const captionHtml = rawText ? linkifyContent(rawText, post.mentions) : '';
        const sortLbl = getCommentSort(post.id) === 'recent' ? 'Recent' : 'Top';
        return `<div class="lb-sheet-header">
                <div class="lb-sheet-author-row" data-lightbox-sheet-author="${escapeHtml(author.id || '')}">
                    <img src="${escapeHtml(author.avatar || '')}" alt="">
                    <div class="lb-sheet-author-info">
                        <div class="lb-sheet-author-name">${escapeHtml(da)} ${badgeHtml}</div>
                        ${uname?`<div class="lb-sheet-author-username">@${escapeHtml(uname)}</div>`:''}
                    </div>
                    <div>${buildFollowButton(post.user_id, da)}</div>
                </div>
                ${captionHtml ? `<div class="lb-sheet-caption clamp4" id="lbSheetCaption">${captionHtml}</div>
                <button type="button" class="lb-sheet-seemore" id="lbSheetSeeMore" data-i18n=&#83;&#101;&#101;&#32;&#109;&#111;&#114;&#101;>See more</button>` : ''}
                <div class="lb-sheet-meta-row">
                    <span class="lb-sheet-views">${svgEye()}${formatCount(post.views||0)} views</span>
                    <span class="lb-sheet-date">${formatRelativeTime(post.timestamp || post.date)}</span>
                    <button type="button" class="comment-sort-btn" id="lightboxCommentSortBtn" data-fu-comment-sort data-list-id="lightbox-comments-list" data-label-id="lightboxCommentSortLabel">
                        <span id="lightboxCommentSortLabel">${sortLbl}</span>${svgChevronDown()}
                    </button>
                </div>
            </div>`;
    }

    function openLightboxCommentsSheet(postId) {
        ensureViewer();
        setupCommentControlsDelegation();
        window.FUSound?.interaction?.('comment');
        const overlay = document.getElementById('lightboxCommentsOverlay');
        if (!overlay) return;
        const post = ctxPosts().find(p => p.id === postId);
        const commentsOff = !!(post && post.commentsHidden);
        if (commentsOff && !isLbSplit()) { showToast(fuT('Comments are turned off for this post'), 'o'); return; }
        S._lightboxCommentsPostId = postId;
        S._lightboxReplyTarget = null;
        overlay.classList.add('open');
        if (isLbSplit()) document.getElementById('lightbox').classList.add('lb-split');

        const lbCount = document.getElementById('lightboxCommentsCount');
        if (lbCount) lbCount.textContent = post ? formatCount(getCommentCount(post)) : '';

        const header = document.getElementById('lightbox-comments-post-header');
        if (header && S._postCommentsFull && post) {
            header.innerHTML = '';
            const card = document.createElement('fu-post-card');
            card.post = post;
            header.appendChild(card);
        } else if (header) {
            header.innerHTML = buildLbSheetHeaderHTML(post);
            const authorRow = header.querySelector('.lb-sheet-author-row');
            if (authorRow) authorRow.addEventListener('click', (e) => {
                if (e.target.closest('.follow-btn')) return;
                closeLightboxCommentsSheet();
                closeLightbox();
                openProfile(post.user_id);
            });
            requestAnimationFrame(() => {
                const cap = document.getElementById('lbSheetCaption');
                const more = document.getElementById('lbSheetSeeMore');
                if (cap && more) {
                    if (cap.scrollHeight > cap.clientHeight + 2) {
                        more.style.display = 'block';
                        more.onclick = () => {
                            if (cap.classList.contains('clamp4')) {
                                cap.classList.remove('clamp4');
                                more.textContent = fuT('See less');
                            } else {
                                cap.classList.add('clamp4');
                                more.textContent = fuT('See more');
                            }
                        };
                    } else {
                        more.style.display = 'none';
                    }
                }
            });
        }

        const list = document.getElementById('lightbox-comments-list');
        if (commentsOff) {
            if (list) list.innerHTML = buildCommentsOffIllustration();
        } else {
            if (list) list.innerHTML = commentSkeletons(3);
            setupLightboxCommentsDelegation(postId);
            refreshCommentsList(postId, 'lightbox-comments-list');
        }
        const _lbTa = document.getElementById('lightbox-comment-textarea');
        if (_lbTa) {
            _lbTa.disabled = commentsOff;
            _lbTa.placeholder = commentsOff ? 'Comments are turned off for this post' : 'Got something to comment?';
        }
        const ta = document.getElementById('lightbox-comment-textarea');
        const sendBtn = document.getElementById('lightbox-comment-submit-btn');
        if (ta) { ta.value = ''; ta.style.height = '40px'; }
        if (sendBtn) sendBtn.disabled = true;
        clearCommentMedia('lightbox');
    }

    

    function isLbSplit() {
        return window.matchMedia('(min-width: 768px)').matches;
    }

    function closeLightboxCommentsSheet() {
        const overlay = document.getElementById('lightboxCommentsOverlay');
        if (overlay) overlay.classList.remove('open');
        if (S._postCommentsFull) {
            S._postCommentsFull = false;
            if (overlay) overlay.classList.remove('fu-post-comments-full');
            if (S._singleScrollLocked) { unlockBodyScroll(); S._singleScrollLocked = false; }
            emitOverlay(false);
        }
        const lbEl = document.getElementById('lightbox');
        if (lbEl) lbEl.classList.remove('lb-split');
        S._lightboxCommentsPostId = null;
        S._lightboxReplyTarget = null;
    }

    async function submitLightboxComment() {
        const ta = document.getElementById('lightbox-comment-textarea');
        if (!ta || !S._lightboxCommentsPostId) return;
        const message = ta.value.trim();
        if (!message && !S.lightboxCommentMedia) return showToast(fuT('Reply cannot be empty.'));
        window.FUSound?.interaction?.('comment');
        const mentions = window.Mentions ? window.Mentions.extractMentions(ta) : [];
        const pi = S._lightboxReplyTarget;
        const postId = S._lightboxCommentsPostId;
        const mediaFile = S.lightboxCommentMedia?.file || null;
        try {
            let imageUrl = '';
            if (mediaFile) {
                showToast(fuT('Uploading media...'));
                imageUrl = await window.AuthUser.uploadCommentMedia(mediaFile, () => {}) || '';
                if (!imageUrl) throw new Error('Media upload failed.');
            }
            await addComment(postId, pi, message, mentions, imageUrl);
            ta.value = '';
            ta.style.height = '40px';
            S._lightboxReplyTarget = null;
            clearCommentMedia('lightbox');
            const sendBtn = document.getElementById('lightbox-comment-submit-btn');
            if (sendBtn) sendBtn.disabled = true;
            if (!pi) setCommentsVisible(postId, getVisibleComments(postId) + 1);
            await refreshCommentsList(postId, 'lightbox-comments-list');
            updateCommentCount(postId);
            // Silent success (v2.5.21): the comment appearing in
            // the list is the feedback; errors still toast below.
        } catch (err) {
            showToast(err.message || 'Failed to post reply', 'r');
        }
    }

    function setupLightboxCommentsBar() {
        const closeBtn = document.getElementById('lightboxCommentsCloseBtn');
        const overlay = document.getElementById('lightboxCommentsOverlay');
        const ta = document.getElementById('lightbox-comment-textarea');
        const sendBtn = document.getElementById('lightbox-comment-submit-btn');
        const mediaBtn = document.getElementById('lightbox-comment-media-btn');
        const mediaInput = document.getElementById('lightbox-comment-media-input');
        const mediaRemoveBtn = document.getElementById('lightbox-comment-media-remove-btn');
        if (closeBtn) closeBtn.addEventListener('click', () => {
            if (isLbSplit()) S._lbPanelDismissed = true;
            closeLightboxCommentsSheet();
        });
        if (overlay) overlay.addEventListener('click', (e) => { if (e.target === overlay) closeLightboxCommentsSheet(); });
        if (ta) {
            ta.addEventListener('input', function() {
                this.style.height = 'auto';
                this.style.height = Math.min(this.scrollHeight, 100) + 'px';
                if (sendBtn) sendBtn.disabled = !this.value.trim() && !S.lightboxCommentMedia;
            });
        }
        if (sendBtn) sendBtn.addEventListener('click', submitLightboxComment);
        const lbExpandBtn = document.getElementById('lightbox-comment-expand-btn');
        if (lbExpandBtn && ta) {
            lbExpandBtn.addEventListener('click', () => {
                ta.closest('.comment-textarea-wrap').classList.toggle('expanded');
                ta.focus();
            });
        }
        if (mediaBtn && mediaInput) mediaBtn.addEventListener('click', () => mediaInput.click());
        if (mediaInput) mediaInput.addEventListener('change', (e) => handleCommentMediaSelect(e.target.files && e.target.files[0], 'lightbox'));
        if (mediaRemoveBtn) mediaRemoveBtn.addEventListener('click', () => clearCommentMedia('lightbox'));
    }

    // One comment-surface resolution for every shared control
    // (sort, menus, expand, edit/delete/pin): whichever viewer
    // surface is actually open owns the refresh — never a
    // hardcoded explore list while the lightbox sheet is showing.
    function activeCommentSurface(postId) {
        const exploreOpen = document.getElementById('explore-fullscreen')?.classList.contains('open');
        if (exploreOpen) return { postId: postId || S.currentPostId, listId: 'comments-list' };
        const sheetOpen = document.getElementById('lightboxCommentsOverlay')?.classList.contains('open');
        if (sheetOpen) return { postId: postId || S._lightboxCommentsPostId, listId: 'lightbox-comments-list' };
        return { postId: postId || S.currentPostId || S._lightboxCommentsPostId ||
            (S._galleryState && S._galleryState.postId), listId: 'comments-list' };
    }
    function refreshActiveComments(postId) {
        const surface = activeCommentSurface(postId);
        if (surface.postId) return refreshCommentsList(surface.postId, surface.listId);
    }

    // ─── COMMENT SORT ────────────────────────────────────────────────
    function getCommentSort(postId) { return S.currentCommentSort[postId] || 'top'; }

    function openCommentSortModal(postId, listId, labelId) {
        listId = listId || 'comments-list';
        labelId = labelId || 'commentSortLabel';
        let modal = document.getElementById('commentSortModal');
        if (!modal) {
            // Same structure Home ships statically; presentation is
            // owned by post-viewer.css on every consumer.
            modal = document.createElement('div');
            modal.id = 'commentSortModal';
            modal.className = 'comment-sort-modal';
            modal.innerHTML = '<div class="comment-sort-sheet">' +
                '<h3>Sort replies</h3>' +
                '<div class="report-reason-option" data-sort="top"><span>Top</span><span class="dot"></span></div>' +
                '<div class="report-reason-option" data-sort="recent" style="border-bottom:none;"><span>Recent</span><span class="dot"></span></div>' +
                '</div>';
            document.body.appendChild(modal);
        }
        // Backdrop tap closes — owned here, not by a page handler.
        modal.onclick = (e) => { if (e.target === modal) closeCommentSortModal(); };
        const active = getCommentSort(postId);
        modal.querySelectorAll('.report-reason-option').forEach(opt => {
            opt.classList.toggle('selected', opt.dataset.sort === active);
            opt.onclick = () => {
                S.currentCommentSort[postId] = opt.dataset.sort;
                ['commentSortLabel', 'lightboxCommentSortLabel', labelId].forEach(id => {
                    const lbl = id && document.getElementById(id);
                    if (lbl) lbl.textContent = opt.dataset.sort === 'top' ? 'Top' : 'Recent';
                });
                closeCommentSortModal();
                const surface = activeCommentSurface(postId);
                refreshCommentsList(postId, surface.listId || listId);
            };
        });
        modal.classList.add('open');
    }

    function closeCommentSortModal() {
        const modal = document.getElementById('commentSortModal');
        if (modal) modal.classList.remove('open');
    }

    // ─── COMMENTS ─────────────────────────────────────────────────────
    function getAllDescendants(pid, comments) { const r = [];
        const dc = comments.filter(c => c.parentId === pid); for (const c of dc) { r.push(c);
            r.push(...getAllDescendants(c.id, comments)); } return r; }

    function findTopAncestorId(commentId, comments) {
        let current = comments.find(c => c.id === commentId);
        if (!current) return commentId;
        while (current.parentId) {
            const parent = comments.find(c => c.id === current.parentId);
            if (!parent) break;
            current = parent;
        }
        return current.id;
    }

    function getCommentsVisible() { const r = localStorage.getItem(CVK); return r ? JSON.parse(r) : {}; }

    function getVisibleComments(postId) { return getCommentsVisible()[postId] || INITIAL_COMMENT_DISPLAY; }

    function setCommentsVisible(postId, count) { const cv = getCommentsVisible();
        cv[postId] = count;
        localStorage.setItem(CVK, JSON.stringify(cv)); }

    function commentSkeletons(count = 3) {
        let h = '';
        for (let i = 0; i < count; i++) {
            h += `<div class="comment-skeleton">
                    <div class="skeleton-avatar-sm"></div>
                    <div style="flex:1;">
                      <div class="skeleton-line-sm w70"></div>
                      <div class="skeleton-line-sm w90"></div>
                      <div class="skeleton-line-sm w50"></div>
                    </div>
                  </div>`;
        }
        return h;
    }

    function renderCommentsHTML(comments, postId, vc) {
        const tl = comments.filter(c => c.parentId === null);
        if (tl.length === 0) return '<p class="text-sm py-8 text-center" style="color:var(--muted);">No replies yet. Be the first.</p>';
        const sh = tl.slice(0, vc),
            hi = tl.length > vc;
        let h = sh.map(c => renderCommentThread(c, comments, postId)).join('');
        if (hi) h +=
            `<button type="button" class="view-replies-btn load-more-comments-btn" style="margin-left:0;" data-post-id="${postId}">${svgChevronDown()} View ${formatCount(tl.length-vc)} more repl${tl.length-vc!==1?'ies':'y'}</button>`;
        return h;
    }

    // ─── renderCommentThread ────────────────────────────────────────
    function renderCommentThread(c, allComments, postId) {
        const author = getAuthorFromProfile(c.profile);
        const username = truncateName(author.name, 16);
        const avatar = author.avatar;
        const verifiedStatus = author.verified_status;
        const cu = getCurrentUser();
        const post = ctxAppPosts().find(p => p.id === postId);
        const isMine = cu && cu.id === c.userId;
        const isPostOwner = post && cu && post.user_id === cu.id;
        const isPinned = !!c.pinned;
        const pinnedBadgeHtml = isPinned ? '<span class="comment-pinned-badge"><svg viewBox="0 0 24 24" width="11" height="11"><path d="M12 17v5"/><path d="M9 3h6l1 6-2 2v3H8v-3L6 9Z"/></svg> Pinned</span>' : '';
        const editedTagHtml = '';

        const ds = getAllDescendants(c.id, allComments);
        const ownerId = post ? post.user_id : null;
        const ownerReplies = ownerId ? ds.filter(r => r.userId === ownerId) : [];
        const otherReplies = ownerId ? ds.filter(r => r.userId !== ownerId) : ds;
        const ordered = [...ownerReplies, ...otherReplies];
        const userExpanded = S.expandedThreads.has(c.id);
        const extra = userExpanded ? S.expandedThreads.get(c.id) : 0;
        const shown = ordered.slice(0, ownerReplies.length + extra);
        const hiddenCount = ordered.length - shown.length;
        let rh = '';
        if (shown.length) {
            rh = `<div class="replies-thread">${shown.map(r => renderReplyItem(r, allComments, postId)).join('')}</div>`;
        }
        if (hiddenCount > 0) {
            rh += `<button type="button" class="view-replies-btn expand-replies-btn" data-comment-id="${c.id}" data-post-id="${postId}">${svgChevronDown()} View ${formatCount(hiddenCount)} ${shown.length ? 'more ' : ''}repl${hiddenCount !== 1 ? 'ies' : 'y'} <span class="reply-sort-toggle" data-fu-comment-sort data-post-id="${postId}">▾</span></button>`;
        } else if (userExpanded && ordered.length > ownerReplies.length) {
            rh += `<button type="button" class="hide-replies-btn collapse-replies-btn" data-comment-id="${c.id}" data-post-id="${postId}">${svgChevronUp()} Hide replies</button>`;
        }
        const il = c.message.length > 220;
        const avatarHtml = avatar ?
            `<img src="${avatar}" alt="">` :
            `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8.5" r="3.3"/><path d="M4.8 19c.6-4 3.6-6.3 7.2-6.3s6.6 2.3 7.2 6.3c-2 1.8-4.6 2.8-7.2 2.8s-5.2-1-7.2-2.8z"/></svg>`;
        const avatarClass = avatar ? 'comment-avatar has-image' : 'comment-avatar';
        const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(verifiedStatus) : '';
        const renderedMsg = linkifyContent(c.message, c.mentions);
        const commentMediaHtml = c.imageUrl
            ? `<img class="comment-media" src="${escapeHtml(c.imageUrl)}" alt="Comment media" loading="lazy" data-fu-comment-media>`
            : '';

        const _ov = S.locallyLikedComments.get(c.id);
        const likeCount = _ov ? _ov.count : (c.likeCount || 0);
        const isLiked = _ov ? _ov.liked : !!c.likedByMe;

        return `<div class="comment-item" data-comment-id="${c.id}">
                <div class="${avatarClass}" data-user-id="${c.userId}" data-username="${escapeHtml(username)}">
                    ${avatarHtml}
                </div>
                <div class="comment-body">
                    <div class="comment-username-row">
                        <div class="comment-username" data-user-id="${c.userId}">${pinnedBadgeHtml}${escapeHtml(username)} ${badgeHtml}</div>
                        <div class="comment-menu-actions">
                            ${(isPostOwner && isLiked) ? `<span class="owner-like-badge"><svg viewBox="0 0 24 24" fill="#DC2626" stroke="#DC2626"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg></span>` : ''}
                            <button type="button" class="comment-menu-btn-top" data-fu-comment-menu data-comment-id="${c.id}" data-post-id="${postId}" aria-label="Comment actions">⋯</button>
                        </div>
                    </div>
                    <div class="comment-text${il?' collapsed':''}" data-cid="${c.id}" data-edit-message="${escapeHtml(cleanReplyEditText(c.message, ''))}">${renderedMsg}${editedTagHtml}</div>
                    ${commentMediaHtml}
                    ${il?`<button class="comment-show-more" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`:''}
                    <div class="comment-meta">
                        <span class="comment-time">${formatRelativeTime(c.edited && c.updatedAt ? c.updatedAt : c.time)}</span>
                        <button class="comment-reply-btn" data-post-id="${postId}">Reply</button>
                        <button class="comment-like-btn ${isLiked?'liked':''}" data-comment-id="${c.id}">
                            <svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
                            <span class="like-count">${likeCount>0?likeCount:''}</span>
                        </button>
                    </div>
                </div>
            </div>${rh}`;
    }

    // ─── renderReplyItem ────────────────────────────────────────────
    function renderReplyItem(r, allComments, postId) {
        const author = getAuthorFromProfile(r.profile);
        const username = truncateName(author.name, 16);
        const avatar = author.avatar;
        const verifiedStatus = author.verified_status;
        const cu = getCurrentUser();
        const post = ctxAppPosts().find(p => p.id === postId);
        const isMine = cu && cu.id === r.userId;
        const isPostOwner = post && cu && post.user_id === cu.id;
        const editedTagHtml = '';

        const pc = allComments.find(c => c.id === r.parentId),
            ru = pc ? (getAuthorFromProfile(pc.profile || {}).name || '') : '';
        const mn = (ru && ru !== username) ? `<span style="color:#7C3AED;font-weight:600;">@${escapeHtml(ru)}</span> ` :
            '';
        const il = cleanReplyEditText(r.message, ru).length > 220;
        const avatarHtml = avatar ?
            `<img src="${avatar}" alt="">` :
            `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8.5" r="3.3"/><path d="M4.8 19c.6-4 3.6-6.3 7.2-6.3s6.6 2.3 7.2 6.3c-2 1.8-4.6 2.8-7.2 2.8s-5.2-1-7.2-2.8z"/></svg>`;
        const avatarClass = avatar ? 'reply-avatar-dot has-image' : 'reply-avatar-dot';
        const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(verifiedStatus) : '';
        const renderedMsg = linkifyContent(cleanReplyEditText(r.message, ru), r.mentions);
        const replyMediaHtml = r.imageUrl
            ? `<img class="reply-media" src="${escapeHtml(r.imageUrl)}" alt="Reply media" loading="lazy" data-fu-comment-media>`
            : '';

        const _ov = S.locallyLikedComments.get(r.id);
        const likeCount = _ov ? _ov.count : (r.likeCount || 0);
        const isLiked = _ov ? _ov.liked : !!r.likedByMe;

        return `<div class="reply-item" data-comment-id="${r.id}">
                <div class="${avatarClass}" data-user-id="${r.userId}" data-username="${escapeHtml(username)}">
                    ${avatarHtml}
                </div>
                <div class="reply-body">
                    <div class="reply-username-row">
                        <div class="reply-username" data-user-id="${r.userId}">${escapeHtml(username)} ${badgeHtml}</div>
                        <div class="reply-menu-actions">
                            ${(isPostOwner && isLiked) ? `<span class="owner-like-badge"><svg viewBox="0 0 24 24" fill="#DC2626" stroke="#DC2626"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg></span>` : ''}
                            <button type="button" class="reply-menu-btn-top" data-fu-comment-menu data-comment-id="${r.id}" data-post-id="${postId}" data-is-reply="1" aria-label="Reply actions">⋯</button>
                        </div>
                    </div>
                    <div class="comment-text reply-text${il?' collapsed':''}" data-cid="${r.id}" data-edit-message="${escapeHtml(cleanReplyEditText(r.message, ru))}">${mn}${renderedMsg}${editedTagHtml}</div>
                    ${replyMediaHtml}
                    ${il?`<button class="comment-show-more" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`:''}
                    <div class="reply-meta">
                        <span class="reply-time">${formatRelativeTime(r.edited && r.updatedAt ? r.updatedAt : r.time)}</span>
                        <button class="reply-reply-btn" data-post-id="${postId}">Reply</button>
                        <button class="reply-like-btn ${isLiked?'liked':''}" data-comment-id="${r.id}">
                            <svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
                            <span class="like-count">${likeCount>0?likeCount:''}</span>
                        </button>
                    </div>
                </div>
            </div>`;
    }

    // ─── COMMENT ACTION FUNCTIONS ──────────────────────────────────
    function openCommentActionsMenu(event, commentId, isMine, isPostOwner, isPinned, opts) {
        try {
            event.stopPropagation();
            closeActionSheet();

            const icons = {
                edit: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
                delete: '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
                pin: '<svg viewBox="0 0 24 24"><path d="M12 17v5"/><path d="M9 3h6l1 6-2 2v3H8v-3L6 9Z"/></svg>',
                report: '<svg viewBox="0 0 24 24"><path d="M12 9v4"/><path d="M12 17h.01"/><circle cx="12" cy="12" r="10"/></svg>'
            };

            let buttons = '';
            if (isMine) buttons += `<button data-action="edit">${icons.edit} Edit comment</button>`;
            if (isMine || isPostOwner) buttons += `<button data-action="delete" class="danger">${icons.delete} Delete comment</button>`;
            if (isPostOwner && !(opts && opts.isReply)) buttons += `<button data-action="pin">${icons.pin} ${isPinned ? 'Unpin comment' : 'Pin comment'}</button>`;
            if (!isMine) buttons += `<button data-action="report" class="danger">${icons.report} Report comment</button>`;

            if (!buttons) { showToast(fuT("Nothing to do here"), "o"); return; }

            const backdrop = document.createElement('div');
            backdrop.className = 'action-sheet-backdrop';
            backdrop.innerHTML = `<div class="action-sheet">
                <div class="action-sheet-handle"></div>
                ${buttons}
                <button class="action-sheet-cancel" data-action="cancel" data-i18n=&#67;&#97;&#110;&#99;&#101;&#108;>Cancel</button>
            </div>`;
            document.body.appendChild(backdrop);
            const sheet = backdrop.querySelector('.action-sheet');
            requestAnimationFrame(() => {
                backdrop.classList.add('open');
                sheet.classList.add('open');
            });

            backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeActionSheet(); });

            sheet.querySelectorAll('button').forEach(btn => {
                btn.onclick = () => {
                    try {
                        const action = btn.dataset.action;
                        closeActionSheet();
                        const menuPostId = opts && opts.postId;
                        if (action === 'edit') startEditComment(commentId, menuPostId);
                        else if (action === 'delete') confirmDeleteComment(commentId, menuPostId);
                        else if (action === 'pin') togglePinCommentUI(commentId, menuPostId);
                        else if (action === 'report') reportCommentUI(commentId);
                    } catch (innerErr) {
                        console.error('Comment action failed:', innerErr);
                        showToast(fuT('Something went wrong, try again'), 'r');
                    }
                };
            });

            window._activeActionSheet = backdrop;
        } catch (err) {
            console.error('openCommentActionsMenu failed:', err);
            showToast(fuT('Could not open menu'), 'r');
        }
    }

    function closeActionSheet() {
        const el = window._activeActionSheet;
        if (!el) return;
        el.classList.remove('open');
        const sheet = el.querySelector('.action-sheet');
        if (sheet) sheet.classList.remove('open');
        setTimeout(() => el.remove(), 200);
        window._activeActionSheet = null;
    }

    function cleanReplyEditText(text, parentName) {
        let value = String(text || '').trim();
        const name = String(parentName || '').replace(/^@/, '').trim();
        if (name) {
            while (value.toLowerCase().startsWith(('@' + name).toLowerCase()) && (!value[name.length + 1] || /\s/.test(value[name.length + 1]))) {
                value = value.slice(name.length + 1).trimStart();
            }
        }
        return value.replace(/(?:\s*\(edited\))+\s*$/gi, '').trim();
    }
    function startEditComment(commentId, postId) {
        const el = document.querySelector('.comment-text[data-cid="' + commentId + '"]');
        if (!el) return;
        const originalHtml = el.innerHTML;
        const originalText = el.getAttribute('data-edit-message') ?? el.textContent.replace(/\s*\(edited\)\s*$/i, '').trim();
        el.innerHTML =
            '<div class="comment-edit-box">' +
            '<textarea rows="2">' + escapeHtml(originalText) + '</textarea>' +
            '<div class="comment-edit-actions">' +
            '<button class="comment-edit-save" data-i18n=&#83;&#97;&#118;&#101;>Save</button>' +
            '<button class="comment-edit-cancel" data-i18n=&#67;&#97;&#110;&#99;&#101;&#108;>Cancel</button>' +
            '</div></div>';
        const textarea = el.querySelector('textarea');
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        el.querySelector('.comment-edit-cancel').onclick = () => { el.innerHTML = originalHtml; };
        el.querySelector('.comment-edit-save').onclick = async () => {
            const newText = textarea.value.trim();
            if (!newText) return showToast(fuT('Comment cannot be empty.'), 'o');
            try {
                await window.PostsAPI.editComment(commentId, newText);
                showToast(fuT('Comment updated'), 'g');
                refreshActiveComments(postId);
            } catch (err) {
                showToast(err.message || 'Failed to edit comment', 'r');
                el.innerHTML = originalHtml;
            }
        };
    }

    function confirmDeleteComment(commentId, postId) {
        const backdrop = document.createElement('div');
        backdrop.className = 'confirm-modal-backdrop';
        backdrop.innerHTML = `<div class="confirm-modal">
            <h3>Delete comment?</h3>
            <p>This can't be undone. The comment and any replies to it will be permanently removed.</p>
            <div class="confirm-modal-actions">
                <button class="confirm-modal-cancel" data-i18n=&#67;&#97;&#110;&#99;&#101;&#108;>Cancel</button>
                <button class="confirm-modal-confirm" data-i18n=&#68;&#101;&#108;&#101;&#116;&#101;>Delete</button>
            </div>
        </div>`;
        document.body.appendChild(backdrop);
        requestAnimationFrame(() => backdrop.classList.add('open'));

        const close = () => { backdrop.classList.remove('open'); setTimeout(() => backdrop.remove(), 200); };
        backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
        backdrop.querySelector('.confirm-modal-cancel').onclick = close;

        backdrop.querySelector('.confirm-modal-confirm').onclick = () => {
            close();
            try {
                window.PostsAPI.deleteComment(commentId)
                    .then(() => {
                        showToast(fuT('Comment deleted'), 'g');
                        const delPostId = postId || activeCommentSurface().postId;
                        const p = ctxAppPosts().find(p => p.id === delPostId);
                        if (p) p.comments = Math.max(0, getCommentCount(p) - 1);
                        updateCommentCount(delPostId);
                        refreshActiveComments(postId);
                    })
                    .catch(err => showToast(err.message || 'Failed to delete comment', 'r'));
            } catch (err) {
                console.error('deleteComment failed:', err);
                showToast(fuT('Could not delete comment'), 'r');
            }
        };
    }

    function togglePinCommentUI(commentId, postId) {
        try {
            window.PostsAPI.togglePinComment(commentId)
                .then(({ pinned }) => {
                    showToast(pinned ? 'Comment pinned' : 'Comment unpinned', 'g');
                    refreshActiveComments(postId);
                })
                .catch(err => showToast(err.message || 'Failed to pin comment', 'r'));
        } catch (err) {
            console.error('togglePinComment failed:', err);
            showToast(fuT('Could not pin comment'), 'r');
        }
    }

    function reportCommentUI(commentId) {
        const reasons = ['Spam', 'Harassment or bullying', 'Hate speech', 'Inappropriate content', 'False information', 'Something else'];
        let selected = null;

        const backdrop = document.createElement('div');
        backdrop.className = 'report-modal-backdrop';
        backdrop.innerHTML = `<div class="report-modal">
            <h3>Report comment</h3>
            ${reasons.map(r => `<div class="report-reason-option" data-reason="${escapeHtml(r)}"><span>${escapeHtml(r)}</span><span class="dot"></span></div>`).join('')}
            <button class="report-modal-submit" disabled>Submit report</button>
        </div>`;
        document.body.appendChild(backdrop);
        requestAnimationFrame(() => backdrop.classList.add('open'));

        const close = () => { backdrop.classList.remove('open'); setTimeout(() => backdrop.remove(), 200); };
        backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });

        const submitBtn = backdrop.querySelector('.report-modal-submit');
        backdrop.querySelectorAll('.report-reason-option').forEach(opt => {
            opt.onclick = () => {
                backdrop.querySelectorAll('.report-reason-option').forEach(o => o.classList.remove('selected'));
                opt.classList.add('selected');
                selected = opt.dataset.reason;
                submitBtn.disabled = false;
            };
        });

        submitBtn.onclick = () => {
            if (!selected) return;
            close();
            try {
                window.PostsAPI.reportComment(commentId, selected)
                    .then(() => showToast(fuT('Comment reported'), 'g'))
                    .catch(err => showToast(err.message || 'Failed to report comment', 'r'));
            } catch (err) {
                console.error('reportComment failed:', err);
                showToast(fuT('Could not report comment'), 'r');
            }
        };
    }

    // ─── COMMENT LIKE ──────────────────────────────────────────────
    async function toggleCommentLikeUI(btn) {
        const commentId = btn.dataset.commentId;
        if (!commentId || btn.dataset.busy === '1') return;
        const wasLiked = btn.classList.contains('liked');
        if (!wasLiked && window.AuthUser?.getCurrentUser?.()?.isLoggedIn) window.FUSound?.interaction?.('like');
        btn.dataset.busy = '1';

        const countEl = btn.querySelector('.like-count');
        const currentCount = parseInt(countEl.dataset.count || countEl.textContent || '0', 10) || 0;
        const optimisticCount = wasLiked ? Math.max(0, currentCount - 1) : currentCount + 1;

        btn.classList.toggle('liked', !wasLiked);
        if (!wasLiked) { btn.classList.remove('fu-comment-like-pop'); void btn.offsetWidth;
            btn.classList.add('fu-comment-like-pop');
            setTimeout(() => btn.classList.remove('fu-comment-like-pop'), 500); }
        countEl.dataset.count = optimisticCount;
        countEl.textContent = optimisticCount > 0 ? optimisticCount : '';
        S.locallyLikedComments.set(commentId, { liked: !wasLiked, count: optimisticCount });

        try {
            const result = await window.PostsAPI.toggleCommentLike(commentId);
            btn.classList.toggle('liked', result.liked);
            countEl.dataset.count = result.count;
            countEl.textContent = result.count > 0 ? result.count : '';
            S.locallyLikedComments.set(commentId, { liked: result.liked, count: result.count });
        } catch (err) {
            btn.classList.toggle('liked', wasLiked);
            countEl.dataset.count = currentCount;
            countEl.textContent = currentCount > 0 ? currentCount : '';
            S.locallyLikedComments.delete(commentId);
            showToast(err.message || 'Failed to like comment', 'r');
        } finally {
            btn.dataset.busy = '0';
        }
    }

    function toggleCommentExpand(btn, textEl) {
        if (!textEl) return;
        const collapsed = textEl.classList.toggle('collapsed');
        btn.textContent = collapsed ? 'Show more' : 'Show less';
    }

    function expandReplies(commentId, postId) { S.expandedThreads.set(commentId, (S.expandedThreads.get(
            commentId) || 0) + REPLY_BATCH);
        refreshActiveComments(postId); }

    function collapseReplies(commentId, postId) { S.expandedThreads.delete(commentId);
        refreshActiveComments(postId); }

    function loadMoreComments(postId) { setCommentsVisible(postId, getVisibleComments(postId) +
            COMMENT_LOAD_MORE);
        refreshActiveComments(postId); }

    // ONE delegated binding owns comment sort, three-dot menus and
    // comment media on every surface (explore modal, lightbox
    // sheet, any consumer). No inline handlers, no page globals,
    // no per-surface onclick wiring. Permissions are derived at
    // tap time from the shared cache + current user, never baked
    // into rendered HTML.
    let _commentControlsWired = false;
    function setupCommentControlsDelegation() {
        if (_commentControlsWired || typeof document === 'undefined') return;
        _commentControlsWired = true;
        document.addEventListener('click', e => {
            const sortEl = e.target.closest('[data-fu-comment-sort]');
            if (sortEl) {
                e.preventDefault(); e.stopPropagation();
                const surface = activeCommentSurface(sortEl.dataset.postId);
                openCommentSortModal(surface.postId,
                    sortEl.dataset.listId || surface.listId,
                    sortEl.dataset.labelId || undefined);
                return;
            }
            const menuBtn = e.target.closest('[data-fu-comment-menu]');
            if (menuBtn) {
                const commentId = menuBtn.dataset.commentId;
                const surface = activeCommentSurface(menuBtn.dataset.postId);
                const postId = surface.postId;
                const comments = S._commentsCache[postId] || [];
                const comment = comments.find(c => String(c.id) === String(commentId));
                const cu = getCurrentUser();
                const post = ctxAppPosts().find(p => p.id === postId) ||
                    (window.FreeUpperPostData && window.FreeUpperPostData.get(postId));
                const isMine = !!(cu && comment && String(cu.id) === String(comment.userId));
                const isPostOwner = !!(cu && post && String(post.user_id) === String(cu.id));
                openCommentActionsMenu(e, commentId, isMine, isPostOwner,
                    !!(comment && comment.pinned),
                    { postId, isReply: menuBtn.dataset.isReply === '1' || !!(comment && comment.parentId) });
                return;
            }
            const mediaEl = e.target.closest('[data-fu-comment-media]');
            if (mediaEl) {
                e.stopPropagation();
                openCommentImageViewer(mediaEl.currentSrc || mediaEl.src);
            }
        });
    }

    // ─── setupCommentListDelegation ─────────────────────────────────
    function setupCommentListDelegation(container, postId) {
        const pid = () => postId || S.currentPostId;
        container.addEventListener('click', function(e) {
            const t = e.target;
            if (t.closest('.comment-reply-btn') || t.closest('.reply-reply-btn')) {
                const btn = t.closest('.comment-reply-btn') || t.closest('.reply-reply-btn');
                const ci = btn.closest('[data-comment-id]')?.dataset.commentId;
                const un = btn.closest('[data-comment-id]')?.querySelector(
                    '.comment-username,.reply-username')?.textContent;
                if (ci && un) replyToComment(ci, un.trim());
                return;
            }
            if (t.closest('.comment-like-btn') || t.closest('.reply-like-btn')) {
                const btn = t.closest('.comment-like-btn') || t.closest('.reply-like-btn');
                toggleCommentLikeUI(btn);
                return;
            }
            if (t.closest('.comment-show-more')) {
                e.stopPropagation();
                const btn = t.closest('.comment-show-more');
                const textEl = btn.previousElementSibling;
                if (textEl && textEl.classList.contains('comment-text')) {
                    toggleCommentExpand(btn, textEl);
                }
                return;
            }
            if (t.closest('.expand-replies-btn')) {
                const btn = t.closest('.expand-replies-btn');
                if (e.target.closest('.reply-sort-toggle')) return; // shared delegation owns sort
                const ci = btn.dataset.commentId;
                if (ci) expandReplies(ci, pid());
                return;
            }
            if (t.closest('.collapse-replies-btn')) { const ci = t.closest('.collapse-replies-btn')
                    .dataset.commentId; if (ci) collapseReplies(ci, pid()); return; }
            if (t.closest('.load-more-comments-btn')) { loadMoreComments(pid()); return; }
            if (t.closest('.mention-link')) {
                e.stopPropagation();
                const uid = t.closest('.mention-link').dataset.userid;
                if (uid) openProfile(uid);
                return;
            }
            if (t.closest('.comment-avatar') || t.closest('.reply-avatar-dot') || t.closest('.comment-username') || t.closest('.reply-username')) {
                const el = t.closest('.comment-avatar') || t.closest('.reply-avatar-dot') || t.closest('.comment-username') || t.closest('.reply-username');
                const uid = el.dataset.userId;
                if (uid) openProfile(uid);
                else showToast(fuT('User not found'));
                return;
            }
        });
    }

    function replyToComment(commentId, username) {
        if (ctxUiPage() === 'single-post-explore' || document.getElementById('explore-fullscreen')?.classList.contains('open')) {
            S.exploreReplyTarget = { commentId, username };
            updateExploreReplyContextUI();
            const ta = document.getElementById('explore-comment-textarea');
            if (ta) { ta.focus();
                ta.style.height = 'auto';
                ta.style.height = Math.min(ta.scrollHeight, 100) + 'px'; }
            document.getElementById('explore-comment-bar').scrollIntoView({ behavior: 'smooth' });
        } else {
            S.replyTarget = { commentId, username };
            updateReplyContextUI();
            const ta = document.getElementById('global-comment-textarea');
            if (ta) { ta.focus(); }
            setCommentBarVisible(true);
        }
    }

    function updateReplyContextUI() {
        const banner = document.getElementById('reply-context-banner'),
            ue = document.getElementById('reply-context-username');
        if (!banner || !ue) return;
        if (S.replyTarget) { banner.classList.add('show');
            ue.textContent = '@' + S.replyTarget.username; } else { banner.classList.remove('show');
            ue.textContent = ''; }
    }

    function updateExploreReplyContextUI() {
        const banner = document.getElementById('explore-reply-banner'),
            ue = document.getElementById('explore-reply-username');
        if (!banner || !ue) return;
        if (S.exploreReplyTarget) { banner.style.display = 'flex';
            ue.textContent = '@' + S.exploreReplyTarget.username; } else { banner.style.display = 'none';
            ue.textContent = ''; }
    }

    function cancelReply() { S.replyTarget = null;
        updateReplyContextUI(); const ta = document.getElementById('global-comment-textarea'); if (ta) ta
            .value = ''; }

    function cancelExploreReply() { S.exploreReplyTarget = null;
        updateExploreReplyContextUI(); const ta = document.getElementById('explore-comment-textarea'); if (
            ta) ta.value = ''; }

    // ─── COMMENT MEDIA HELPERS ───────────────────────────────────────
    function isSupportedCommentMediaType(file) {
        if (!file) return false;
        return ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);
    }

    function renderCommentMediaPreview(kind) {
        const wrap = document.getElementById(kind + '-comment-media-preview');
        const img = document.getElementById(kind + '-comment-media-preview-img');
        const media = kind === 'global' ? S.globalCommentMedia : (kind === 'explore' ? S.exploreCommentMedia : S.lightboxCommentMedia);
        if (!wrap || !img) return;
        if (media) { img.src = media.url; wrap.style.display = 'inline-flex'; }
        else { img.src = ''; wrap.style.display = 'none'; }
    }

    function clearCommentMedia(kind) {
        if (kind === 'global') {
            if (S.globalCommentMedia && S.globalCommentMedia.url) URL.revokeObjectURL(S.globalCommentMedia.url);
            S.globalCommentMedia = null;
            const input = document.getElementById('global-comment-media-input');
            if (input) input.value = '';
            const btn = document.getElementById('global-comment-submit-btn');
            const ta = document.getElementById('global-comment-textarea');
            if (btn) btn.disabled = !(ta && ta.value.trim());
        } else if (kind === 'explore') {
            if (S.exploreCommentMedia && S.exploreCommentMedia.url) URL.revokeObjectURL(S.exploreCommentMedia.url);
            S.exploreCommentMedia = null;
            const input = document.getElementById('explore-comment-media-input');
            if (input) input.value = '';
            const btn = document.getElementById('explore-comment-submit-btn');
            const ta = document.getElementById('explore-comment-textarea');
            if (btn) btn.disabled = !(ta && ta.value.trim());
        } else {
            if (S.lightboxCommentMedia && S.lightboxCommentMedia.url) URL.revokeObjectURL(S.lightboxCommentMedia.url);
            S.lightboxCommentMedia = null;
            const input = document.getElementById('lightbox-comment-media-input');
            if (input) input.value = '';
            const btn = document.getElementById('lightbox-comment-submit-btn');
            const ta = document.getElementById('lightbox-comment-textarea');
            if (btn) btn.disabled = !(ta && ta.value.trim());
        }
        renderCommentMediaPreview(kind);
    }

    function handleCommentMediaSelect(file, kind) {
        if (!file) return;
        const inputIds = { global: 'global-comment-media-input', explore: 'explore-comment-media-input', lightbox: 'lightbox-comment-media-input' };
        if (file.type === 'image/gif') {
            showToast(fuT('GIFs are handled separately.'), 'o');
            const input = document.getElementById(inputIds[kind]);
            if (input) input.value = '';
            return;
        }
        if (!isSupportedCommentMediaType(file)) { showToast(fuT('Unsupported file type. Choose a JPG, PNG or WebP image.'), 'o'); return; }
        if (file.size > COMMENT_MEDIA_MAX_BYTES) { showToast(fuT('Media must be under 10MB.'), 'o'); return; }
        const url = URL.createObjectURL(file);
        if (kind === 'global') {
            if (S.globalCommentMedia && S.globalCommentMedia.url) URL.revokeObjectURL(S.globalCommentMedia.url);
            S.globalCommentMedia = { file, url };
            const btn = document.getElementById('global-comment-submit-btn');
            if (btn) btn.disabled = false;
        } else if (kind === 'explore') {
            if (S.exploreCommentMedia && S.exploreCommentMedia.url) URL.revokeObjectURL(S.exploreCommentMedia.url);
            S.exploreCommentMedia = { file, url };
            const btn = document.getElementById('explore-comment-submit-btn');
            if (btn) btn.disabled = false;
        } else {
            if (S.lightboxCommentMedia && S.lightboxCommentMedia.url) URL.revokeObjectURL(S.lightboxCommentMedia.url);
            S.lightboxCommentMedia = { file, url };
            const btn = document.getElementById('lightbox-comment-submit-btn');
            if (btn) btn.disabled = false;
        }
        renderCommentMediaPreview(kind);
    }

    // ─── submitCommentFromBar ────────────────────────────────────────
    async function submitCommentFromBar() {
        const ta = document.getElementById('global-comment-textarea');
        const message = ta.value.trim();
        if (!message && !S.globalCommentMedia) return showToast(fuT('Reply cannot be empty.'));
        window.FUSound?.interaction?.('comment');
        const mentions = window.Mentions ? window.Mentions.extractMentions(ta) : [];
        const pi = S.replyTarget ? S.replyTarget.commentId : null;
        const mediaFile = S.globalCommentMedia?.file || null;
        try {
            let imageUrl = '';
            if (mediaFile) {
                showToast(fuT('Uploading media...'));
                imageUrl = await window.AuthUser.uploadCommentMedia(
                    mediaFile,
                    (progress) => {
                        // Upload progress is available here for future UI.
                    }
                ) || '';
                if (!imageUrl) {
                    throw new Error('Media upload failed.');
                }
            }
            await addComment(S.currentPostId, pi, message, mentions, imageUrl);
            ta.value = '';
            ta.style.height = '40px';
            S.replyTarget = null;
            updateReplyContextUI();
            clearCommentMedia('global');
            if (!pi) {
                setCommentsVisible(S.currentPostId, getVisibleComments(S.currentPostId) + 1);
            } else {
                const currentPost = ctxAppPosts().find(p => p.id === S.currentPostId);
                const existingComments = Array.isArray(currentPost?.comments) ? currentPost.comments : [];
                const topAncestorId = findTopAncestorId(pi, existingComments) || pi;
                S.expandedThreads.set(topAncestorId, (S.expandedThreads.get(topAncestorId) || 0) + 1);
            }
            await refreshActiveComments(S.currentPostId);
            updateCommentCount(S.currentPostId);
            // Silent success (v2.5.21): the comment appearing in
            // the list is the feedback; errors still toast below.
        } catch (err) {
            showToast(err.message || 'Failed to post reply', 'r');
        }
    }

    // ─── submitExploreComment ────────────────────────────────────────
    async function submitExploreComment() {
        const ta = document.getElementById('explore-comment-textarea');
        const message = ta.value.trim();
        if (!message && !S.exploreCommentMedia) return showToast(fuT('Reply cannot be empty.'));
        window.FUSound?.interaction?.('comment');
        const mentions = window.Mentions ? window.Mentions.extractMentions(ta) : [];
        const pi = S.exploreReplyTarget ? S.exploreReplyTarget.commentId : null;
        const mediaFile = S.exploreCommentMedia?.file || null;
        try {
            let imageUrl = '';
            if (mediaFile) {
                showToast(fuT('Uploading media...'));
                imageUrl = await window.AuthUser.uploadCommentMedia(
                    mediaFile,
                    (progress) => {
                        // Upload progress is available here for future UI.
                    }
                ) || '';
                if (!imageUrl) {
                    throw new Error('Media upload failed.');
                }
            }
            await addComment(S.currentPostId, pi, message, mentions, imageUrl);
            ta.value = '';
            ta.style.height = '40px';
            S.exploreReplyTarget = null;
            updateExploreReplyContextUI();
            clearCommentMedia('explore');
            if (!pi) {
                setCommentsVisible(S.currentPostId, getVisibleComments(S.currentPostId) + 1);
            } else {
                const currentPost = ctxAppPosts().find(p => p.id === S.currentPostId);
                const existingComments = Array.isArray(currentPost?.comments) ? currentPost.comments : [];
                const topAncestorId = findTopAncestorId(pi, existingComments) || pi;
                S.expandedThreads.set(topAncestorId, (S.expandedThreads.get(topAncestorId) || 0) + 1);
            }
            await refreshActiveComments(S.currentPostId);
            updateCommentCount(S.currentPostId);
            // Silent success (v2.5.21): the comment appearing in
            // the list is the feedback; errors still toast below.
        } catch (err) {
            showToast(err.message || 'Failed to post reply', 'r');
        }
    }

    function setCommentBarVisible(show, focus) {
        const b = document.getElementById('global-comment-bar');
        if (!b) return;
        if (show) { b.classList.add('visible');
            S.replyTarget = null;
            updateReplyContextUI(); const ta = document.getElementById('global-comment-textarea'); if (
                ta) { ta.value = '';
                if (focus) setTimeout(() => ta.focus(), 260); } } else b.classList.remove('visible');
    }

    // ─── refreshCommentsList ────────────────────────────────────────
    async function refreshCommentsList(postId, listId) {
        const p = ctxAppPosts().find(p => p.id === postId);
        if (!p) return;
        const cl = document.getElementById(listId);
        if (!cl) return;
        const myToken = Symbol();
        S._commentsFetchToken[postId] = myToken;
        try {
            const comments = await window.PostsAPI.loadComments(postId);
            if (S._commentsFetchToken[postId] !== myToken) return;
            p.comments = comments;
            S._commentsCache[postId] = comments;
            const sortMode = getCommentSort(postId);
            const sorted = [...comments].sort((a, b) => {
                if (!!b.pinned !== !!a.pinned) return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
                if (sortMode === 'recent') return new Date(b.time) - new Date(a.time);
                if ((b.likeCount || 0) !== (a.likeCount || 0)) return (b.likeCount || 0) - (a
                    .likeCount || 0);
                return new Date(a.time) - new Date(b.time);
            });
            if (S._commentsFetchToken[postId] !== myToken) return;
            const vc = getVisibleComments(postId);
            cl.innerHTML = renderCommentsHTML(sorted, postId, vc);
            updateCommentCount(postId);
        } catch (err) {
            if (S._commentsFetchToken[postId] !== myToken) return;
            console.error('refreshCommentsList failed:', err);
            cl.innerHTML = '<p style="text-align:center;padding:20px;color:var(--muted);font-size:13px;">Could not load comments.</p>';
        }
    }

    function getCommentCount(post) {
        if (!post) return 0;
        if (Array.isArray(post.comments)) {
            return post.comments.filter(c => c.approved !== false).length;
        }
        return typeof post.comments === 'number' ? post.comments : 0;
    }

    // ─── addComment ───────────────────────────────────────
    async function addComment(postId, parentId, message, mentions = [], imageUrl = '') {
        const p = findPost(postId);
        if (!p) return;
        if (!(window.AuthUser && window.AuthUser.requireAuth)) {
            showToast(fuT('Please sign in to comment'), 'o');
            return null;
        }
        if (window.AuthUser && window.AuthUser.requireAuth) {
            return new Promise((resolve, reject) => {
                window.AuthUser.requireAuth(async () => {
                    try {
                        const comment = await window.PostsAPI.addComment(
                            postId,
                            parentId,
                            message,
                            mentions,
                            imageUrl
                        );
                        p.comments = getCommentCount(p) + 1;
                        const user = getCurrentUser();
                        if (parentId) {
                            const _top = findTopAncestorId(parentId, S._commentsCache[postId] || []) || parentId;
                            S.expandedThreads.set(_top, 1000000);
                        }
                        if (comment.id && mentions.length > 0 && window.Mentions) {
                            window.Mentions.notifyMentionedUsers(
                                'comment',
                                comment.id,
                                mentions,
                                user.id,
                                postId
                            );
                        }
                        window.IndexInteractions?.notify(postId, 'comment');
                        resolve(comment);
                    } catch (err) {
                        showToast(err.message, 'r');
                        reject(err);
                    }
                });
            });
        }
    }

    function updateCommentCount(postId) {
        const p = ctxAppPosts().find(p => p.id === postId);
        if (!p) return;
        const cc = getCommentCount(p);
        document.querySelectorAll(`article[data-post-id="${postId}"] .comment-btn .comment-count`).forEach(el =>
            el.textContent = formatCount(cc));
        const h3 = document.querySelector(`#comments-count-${postId}`);
        if (h3) h3.textContent = formatCount(cc);
        const lbCount = document.getElementById('lightboxCommentsCount');
        if (lbCount && S._lightboxCommentsPostId === postId) lbCount.textContent = formatCount(cc);
    }

    // ─── EXPLORE FULLSCREEN ──────────────────────────────────────────
    function buildCommentsOffIllustration() {
        return `<div class="comments-off-illustration">
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/><line x1="3" y1="21" x2="21" y2="3"/></svg>
                <p>Comments are turned off</p>
                <span>The creator has limited who can reply to this post.</span>
              </div>`;
    }

    function applyCommentBarLockState(isOff) {
        const bar = document.getElementById('explore-comment-bar');
        const ta = document.getElementById('explore-comment-textarea');
        const btn = document.getElementById('explore-comment-submit-btn');
        if (!bar || !ta || !btn) return;
        bar.classList.toggle('comments-locked', !!isOff);
        ta.disabled = !!isOff;
        btn.disabled = !!isOff || !(ta.value.trim() || S.exploreCommentMedia);
        ta.placeholder = isOff ? 'Comments are turned off for this post' : 'Got something to comment?';
        if (isOff) { ta.value = '';
            S.exploreReplyTarget = null;
            updateExploreReplyContextUI(); }
    }

    // ─── SINGLETON OVERLAY ──────────────────────────────────────────
    let _viewerEl = null;
    function ensureViewer() {
        const existing = document.querySelector('fu-post-viewer');
        if (existing && document.getElementById('lightbox')) { _viewerEl = existing; setupExploreModal(); return existing; }
        if (existing) existing.remove(); // empty shell not created by ensureViewer
        const host = document.createElement('div');
        host.innerHTML = VIEWER_TEMPLATE;
        const existingExplore = document.getElementById('explore-fullscreen');
        if (existingExplore) host.querySelector('#explore-fullscreen')?.remove();
        const viewer = host.querySelector('fu-post-viewer');
        const comments = host.querySelector('fu-post-comments');
        document.body.appendChild(viewer);
        document.body.appendChild(comments);
        _viewerEl = viewer;
        setupCommentImageViewer();
        setupGallerySwipe();
        setupLightboxReelsSwipe();
        setupLightboxTapToggle();
        setupLightboxCommentsBar();
        setupExploreModal();
        document.getElementById('galleryLightboxClose')?.addEventListener('click', closeLightbox);
        document.getElementById('fuSinglePostClose')?.addEventListener('click', closeSinglePost);
        document.getElementById('fuSinglePostOverlay')?.addEventListener('click', function (e) {
            if (e.target === this) closeSinglePost();
        });
        document.getElementById('lightbox')?.addEventListener('click', function (e) {
            if (e.target === this) closeLightbox();
        });
        return viewer;
    }

    function handleKeydown(e) {
        const _t = e.target;
        const _typing = _t && (_t.tagName === 'TEXTAREA' || _t.tagName === 'INPUT' || _t.isContentEditable);
        if (document.getElementById('commentImageViewer')?.classList.contains('show')) {
            if (e.key === 'Escape') closeCommentImageViewer();
            return true;
        }
        if (!_typing && document.getElementById('lightbox')?.classList.contains('show')) {
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                S._galleryState.items.length > 1 ? galleryGoTo(S._galleryState.index + 1) : goToNextLightboxPost();
                return true;
            }
            if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (S._galleryState.items.length > 1) galleryGoTo(S._galleryState.index - 1);
                return true;
            }
            if (e.key === ' ') {
                e.preventDefault();
                toggleActiveLightboxPlayback();
                return true;
            }
        }
        return false;
    }

    class FuPostViewer extends HTMLElement {
        open(mediaItems, startIndex, postId, resumeState) {
            openGalleryLightbox(mediaItems, startIndex, postId, resumeState);
        }
        close() { closeViewer(); }
        openSingle(post) { return openSinglePost(post); }
        focusComment(commentId, postId) { return focusComment(commentId, postId); }
        get state() { return S._galleryState; }
    }
    class FuPostComments extends HTMLElement {
        open(postId) { openLightboxCommentsSheet(postId); }
        close() { closeLightboxCommentsSheet(); }
        refresh(postId, listId) { return refreshCommentsList(postId, listId); }
    }
    if (typeof customElements !== 'undefined') {
        if (!customElements.get('fu-post-viewer')) customElements.define('fu-post-viewer', FuPostViewer);
        if (!customElements.get('fu-post-comments')) customElements.define('fu-post-comments', FuPostComments);
    }

    const api = {
        ensure: ensureViewer,
        open: openGalleryLightbox,
        close: closeViewer,
        closeViewer,
        closeLightbox,
        galleryGoTo, goToNextLightboxPost, toggleActiveLightboxPlayback,
        handleKeydown, registerPostView,
        openComments: openLightboxCommentsSheet,
        openSingle: openSinglePost,
        openPostComments, closePostComments, buildSinglePostHTML,
        closeSingle: closeSinglePost,
        focusComment,
        closeComments: closeLightboxCommentsSheet,
        submitLightboxComment,
        openCommentImageViewer, closeCommentImageViewer,
        getCommentSort, openCommentSortModal, closeCommentSortModal,
        getVisibleComments, setCommentsVisible, commentSkeletons,
        renderCommentsHTML, openCommentActionsMenu, closeActionSheet,
        startEditComment, confirmDeleteComment, togglePinCommentUI,
        reportCommentUI, toggleCommentLikeUI, setupCommentListDelegation,
        replyToComment, updateReplyContextUI, updateExploreReplyContextUI,
        cancelReply, cancelExploreReply, clearCommentMedia,
        handleCommentMediaSelect, submitCommentFromBar, submitExploreComment,
        setCommentBarVisible, refreshCommentsList, getCommentCount,
        addComment, updateCommentCount, buildCommentsOffIllustration,
        applyCommentBarLockState,
        state: S,
        get element() { return _viewerEl; },
        registered: typeof customElements !== 'undefined' &&
            !!customElements.get('fu-post-viewer') && !!customElements.get('fu-post-comments'),
    };
    window.FreeUpperPostViewer = api;
    // Legacy globals (inline handlers + existing call sites).
    window.openGalleryLightbox = openGalleryLightbox;
    window.closeLightbox = closeLightbox;
    window.openCommentImageViewer = openCommentImageViewer;
    window.closeCommentImageViewer = closeCommentImageViewer;
    window.openCommentSortModal = openCommentSortModal;
    window.openCommentActionsMenu = openCommentActionsMenu;
})();
