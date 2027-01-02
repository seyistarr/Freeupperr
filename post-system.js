// FreeUpper Post System — ONE independent entry point (generated).
// Source modules: post-media.js, post-card.js, post-data.js, post-engagement.js, post-viewer.js, post-runtime.js (edit those, then run
// scripts/build-post-system.mjs). Consumers load ONLY this file plus
// post-system.css, then FreeUpperPostSystem.init/mount/open/close.
// The entry owns Plyr JS/CSS, fonts and module order internally.
// Explicit adapters (app infrastructure, not Post System internals):
// PostsAPI (posts.js) and the protected-media client; if a consumer
// has not loaded them, the entry loads them itself so a blank page
// with only this entry still works. Await
// window.FreeUpperPostSystemReady before data-dependent calls when
// relying on that fallback.
(function () {
  if (window.__fuPostSystemLoaded) return;
  window.__fuPostSystemLoaded = true;
  var scriptEl = document.currentScript;
  var base = scriptEl && scriptEl.src ? scriptEl.src.replace(/[^/]*$/, '') : '/';
  var pending = [];
  function loadScript(src, isReady) {
    if (isReady()) return;
    pending.push(new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = resolve;
      document.head.appendChild(s);
    }));
  }
  function loadStyle(href) {
    if (document.querySelector('link[href="' + href + '"]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = href;
    document.head.appendChild(l);
  }
  // Plyr chrome styling is owned here — a consumer can never again
  // load Plyr JS without its CSS (the Profile Notes defect).
  loadStyle('https://cdn.plyr.io/3.7.8/plyr.css');
  loadStyle('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Poppins:wght@600;700;800&display=swap');
  loadScript('https://cdn.plyr.io/3.7.8/plyr.js', function () { return typeof window.Plyr !== 'undefined'; });
  loadScript(base + 'posts.js?v=notes-gallery-v1', function () { return !!window.PostsAPI; });
  loadScript(base + 'protected-media-client.js?v=clean-urls-v1', function () {
    return !!window.FreeUpperProtectedMedia || !!document.querySelector('script[src*="protected-media-client"]');
  });
  window.FreeUpperPostSystemReady = Promise.all(pending).then(function () {
    document.dispatchEvent(new CustomEvent('fu:plyr-ready'));
    return window.FreeUpperPostSystem;
  });
})();


/* ===== post-media.js ===== */
// FreeUpper post media builders — extracted from index.html (post system
// Phase 1). Logic is unchanged; page state arrives via
// window.FreeUpperPostContext, owned by post-runtime.js (Phase 4a).
(function(){
    const ctx = () => window.FreeUpperPostContext || {};
    function showToast(...args){ if (ctx().showToast) return ctx().showToast(...args); }
            // ─── YOUTUBE PLAYER ───────────────────────────────────────────────
            let ytState = {};
            let ytInfo = {};
            let ytWindows = {};

            function ytPostMessage(idx, func, args = []) {
                const iframe = document.getElementById('yt-' + idx);
                if (!iframe || !iframe.contentWindow) return;
                iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args }),
                    '*');
            }

            function updateYtProgressUI(idx, currentTime, duration) {
                if (!duration) return;
                const pct = (currentTime / duration) * 100;
                const fill = document.getElementById('ytProgFill-' + idx);
                const thumb = document.getElementById('ytProgThumb-' + idx);
                if (fill) fill.style.width = pct + '%';
                if (thumb) thumb.style.setProperty('--pct', pct + '%');
            }

            function _updateMuteBadge(idx) {
                const badge = document.getElementById('ytMuteBadge-' + idx);
                const ico = document.getElementById('ytMuteIco-' + idx);
                if (!badge || !ico) return;
                const state = ytState[idx] || { muted: true };
                if (state.muted) {
                    ico.innerHTML =
                        '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>';
                    badge.style.opacity = '.95';
                } else {
                    ico.innerHTML =
                        '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>';
                    badge.style.opacity = '.6';
                }
            }

            function _showYtPauseIcon(idx, isPlaying) {
                const icon = document.getElementById('ytPauseIcon-' + idx);
                if (!icon) return;
                icon.querySelector('svg').innerHTML = isPlaying ?
                    '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>' :
                    '<polygon points="5 3 19 12 5 21 5 3"/>';
                icon.classList.remove('hide');
                icon.classList.add('show');
                setTimeout(() => {
                    icon.classList.remove('show');
                    icon.classList.add('hide');
                    setTimeout(() => icon.classList.remove('hide'), 200);
                }, 700);
            }

            function toggleYtControls(idx) {
                if (!ytState[idx]) ytState[idx] = { muted: true, playing: true };
                const state = ytState[idx];
                if (state.muted) {
                    ytPostMessage(idx, 'unMute');
                    state.muted = false;
                    showToast(window.fuT ? window.fuT('Sound on 🔊') : 'Sound on 🔊');
                    _updateMuteBadge(idx);
                    return;
                }
                if (state.playing) {
                    ytPostMessage(idx, 'pauseVideo');
                    state.playing = false;
                    _showYtPauseIcon(idx, false);
                } else {
                    ytPostMessage(idx, 'playVideo');
                    state.playing = true;
                    _showYtPauseIcon(idx, true);
                }
            }

            function initYtListener(idx) {
                const iframe = document.getElementById('yt-' + idx);
                if (!iframe || !iframe.contentWindow) return;
                ytWindows[idx] = iframe.contentWindow;
                iframe.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'yt-' + idx }), '*');
            }

            function seekYoutube(e, idx) {
                const prog = document.getElementById('ytProg-' + idx);
                if (!prog) return;
                const rect = prog.getBoundingClientRect();
                const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const info = ytInfo[idx];
                if (!info || !info.duration) return;
                const time = pct * info.duration;
                ytPostMessage(idx, 'seekTo', [time, true]);
                updateYtProgressUI(idx, time, info.duration);
            }


            // ─── PLYR SETUP (fullscreen control removed) ──────────────────────
            function setupPlyrPlayer(videoElement) {
                if (videoElement.plyr || typeof Plyr === 'undefined') return;
                videoElement.setAttribute('playsinline', '');
                videoElement.setAttribute('webkit-playsinline', 'true');
                videoElement.removeAttribute('controls');
                const player = new Plyr(videoElement, {
                    controls: ['play', 'progress', 'current-time', 'mute', 'volume'],
                    fullscreen: { enabled: false },
                    settings: ['quality', 'speed'],
                    quality: { default: 'auto', options: ['1080p', '720p', '480p', '360p'] }
                });
                videoElement.plyr = player;
                return player;
            }

            // ─── MEDIA HELPERS ─────────────────────────────────────────────
            function isYouTubeUrl(url) {
                if (!url) return false;
                return url.includes('youtube.com/embed') || url.includes('youtu.be') || url.includes(
                    'youtube.com/watch');
            }

            function extractYouTubeId(url) {
                const match = url.match(/(?:youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/) ||
                    url.match(/(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/) ||
                    url.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
                return match ? match[1] : null;
            }

            function getMediaItems(post) {
                if (post.media && Array.isArray(post.media) && post.media.length > 0) {
                    return post.media;
                }
                if (post.mediaUrl) {
                    return [{ url: post.mediaUrl, type: post.mediaType || 'image' }];
                }
                return [];
            }

            // ─── MEDIA SCROLL ROW ───────────────────────────────────────────
            function buildMediaHTML(p, postIndex) {
                const mediaItems = getMediaItems(p);
                if (!mediaItems || mediaItems.length === 0) return '';
                // Never render protected assets as public URLs or broken media.
                // The authorized viewer's browser must obtain each image through
                // /api/post-media with a bearer token; public HTML has no token.
                if (mediaItems.some(item => item.protected || item.assetId || item.asset_id)) {
                    if (mediaItems.some(item => !['image', 'video'].includes(item.type) ||
                        !(item.assetId || item.asset_id)) ||
                        (mediaItems.some(item => item.type === 'video') && mediaItems.length !== 1)) {
                        return '<div class="ig-media-container fu-protected-media-placeholder" role="status">Protected media unavailable</div>';
                    }
                    const tiles = mediaItems.map(item => {
                        const id = item.assetId || item.asset_id;
                        if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(id)) return '';
                        const kind = item.type === 'video' ? 'video' : 'image';
                        const poster = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.thumbnailAssetId || '') ? item.thumbnailAssetId : '';
                        return '<div class="ig-media-container fu-protected-media-placeholder" data-protected-asset="' + id +
                            '" data-protected-kind="' + kind + '"' + (poster ? ' data-protected-poster="' + poster + '"' : '') + ' role="status">Loading protected ' + kind + '…</div>';
                    }).join('');
                    return tiles || '<div class="ig-media-container fu-protected-media-placeholder" role="status">Protected media unavailable</div>';
                }

                if (mediaItems.length === 1) {
                    const item = mediaItems[0];
                    const isVideo = item.type === 'video' || (item.url && isYouTubeUrl(item.url));
                    if (isVideo) {
                        if (isYouTubeUrl(item.url)) {
                            const ytId = extractYouTubeId(item.url);
                            if (!ytId) return '';
                            const idx = postIndex;
                            return `
                            <div class="ig-video-wrap">
                              <div class="yt-wrap">
                                <iframe id="yt-${idx}" src="https://www.youtube.com/embed/${ytId}?autoplay=0&loop=0&mute=1&controls=0&modestbranding=1&rel=0&showinfo=0&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}" allow="autoplay; encrypted-media" allowfullscreen loading="lazy" onload="initYtListener('${idx}')"></iframe>
                                <div class="yt-tap" id="ytTap-${idx}" onclick="toggleYtControls('${idx}')"></div>
                                <div class="yt-mute-badge" id="ytMuteBadge-${idx}">
                                  <svg id="ytMuteIco-${idx}" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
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
                          `;
                        }
                        return `<div class="ig-video-wrap" data-gallery-post="${p.id}" data-gallery-index="0">
                            <video src="${item.url}" playsinline webkit-playsinline="true" muted preload="metadata" data-fu-inline-video></video>
                            <div class="video-loading-overlay" data-fu-video-loader aria-hidden="true"><div class="spinner"></div></div>
                          </div>`;
                    }
                    return `<div class="ig-media-container" data-gallery-post="${p.id}" data-gallery-index="0">
                        <img src="${item.url}" class="fade-in-image" loading="lazy" onload="this.classList.add('loaded')" />
                      </div>`;
                }

                const items = mediaItems.filter(m => m.url).slice(0, 20);
                const slides = items.map((item, idx) => {
                    const isVideo = item.type === 'video' || (item.url && isYouTubeUrl(item.url));
                    const badge = isVideo ? `<div class="video-play-badge"><svg viewBox="0 0 24 24" fill="rgba(255,255,255,.9)"><polygon points="6 4 20 12 6 20 6 4"/></svg></div>` : '';
                    const inner = isVideo
                        ? `<video src="${item.url}" controls playsinline preload="metadata" poster="${item.thumbnailUrl || item.thumbnail_url || ''}" onclick="event.stopPropagation()" onpointerdown="event.stopPropagation()"></video>`
                        : `<img src="${item.url}" loading="lazy" alt="">`;
                    return `<div class="scroll-media-item" data-gallery-post="${p.id}" data-gallery-index="${idx}">${inner}${badge}</div>`;
                }).join('');

                return `<div class="media-scroll-row" data-post-id="${p.id}">${slides}<div class="scroll-media-count">1/${items.length}</div></div>`;
            }

            function initMediaScrollRow(el) {
                if (el._inited) return;
                el._inited = true;
                const items = el.querySelectorAll('.scroll-media-item');
                const counter = el.querySelector('.scroll-media-count');
                if (items.length <= 1 || !counter) return;
                el.addEventListener('scroll', () => {
                    const w = items[0].offsetWidth + 6;
                    const idx = Math.round(el.scrollLeft / w);
                    counter.textContent = `${Math.min(idx + 1, items.length)}/${items.length}`;
                }, { passive: true });
            }

            function initAllMediaScrollRows(scope) {
                (scope || document).querySelectorAll('.media-scroll-row').forEach(initMediaScrollRow);
            }


    // ─── INLINE VIDEO CONTROLLER (standalone completeness) ──────────
    // Home originally owned Plyr setup + IntersectionObserver autoplay
    // in index.html, so Search/Notifications cards never played inline.
    // The Post System now owns it: every consumer card autoplays muted
    // when mostly visible, pauses offscreen, one video at a time.
    let _inlinePlaying = null;
    // Per-surface observer ownership: each consuming surface declares
    // its own scroll root (Search #mainScroll, Profile #mainScroll,
    // document for Home/Notifications). Observers are keyed by that
    // root — mounting one surface can never retarget another
    // surface's visibility judgement. No shared global scroll root.
    const _inlineObservers = new Map(); // root element|null -> observer
    const _inlineObserved = new Set();
    function _resolveRoot(rootEl) {
        const el = typeof rootEl === 'string' ? document.querySelector(rootEl) : rootEl;
        return el && el !== document.body && el !== document.documentElement ? el : null;
    }
    function _observerFor(rootEl) {
        const root = _resolveRoot(rootEl);
        if (!_inlineObservers.has(root)) {
            if (typeof IntersectionObserver === 'undefined') return null;
            _inlineObservers.set(root, new IntersectionObserver(entries => {
                entries.forEach(entry => {
                    const vid = entry.target;
                    if (!vid.isConnected) { _inlinePause(vid); _inlineObserved.delete(vid); return; }
                    // Visibility policy: autoplay when mostly visible
                    // (>=60%); pause once mostly offscreen (<40%
                    // visible) so videos never keep playing under
                    // chrome or beyond the fold. Hysteresis between
                    // 40–60% avoids play/pause flapping.
                    if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
                        if (_inlinePlaying && _inlinePlaying !== vid) _inlinePause(_inlinePlaying);
                        if (_inlinePlaying !== vid) _inlinePlay(vid);
                    } else if (!entry.isIntersecting || entry.intersectionRatio < 0.4) {
                        _inlinePause(vid);
                    }
                });
            }, { threshold: [0, 0.4, 0.6, 1], root, rootMargin: '0px 0px -10% 0px' }));
        }
        return _inlineObservers.get(root);
    }
    // Deprecated compat shim: a page-level default root for videos
    // initialized without an explicit surface. New consumers pass
    // scrollRoot per mount/card/preview; this never retargets
    // already-observed videos.
    let _inlineDefaultRoot = null;
    function setInlineScrollRoot(rootEl) { _inlineDefaultRoot = _resolveRoot(rootEl); }
    // Video loader lifecycle is owned by this shared media
    // controller — never inline HTML handlers or page code. Show
    // only while genuinely waiting to play, hide the moment
    // playback starts/recovers, and clean up on pause/end/error/
    // unmount so a spinner can never roll over playing video.
    function _setVideoLoader(vid, show) {
        const overlay = vid && vid.closest('.ig-video-wrap')?.querySelector('[data-fu-video-loader], .video-loading-overlay');
        if (overlay) overlay.classList.toggle('hide', !show);
    }
    function _wireVideoLoader(vid) {
        if (!vid || vid._fuLoaderWired) return;
        vid._fuLoaderWired = true;
        const onWaiting = () => { if (!vid.paused || vid.dataset.shouldPlay === '1') _setVideoLoader(vid, true); };
        const onReady = () => _setVideoLoader(vid, false);
        vid._fuLoaderHandlers = { onWaiting, onReady };
        ['waiting', 'stalled'].forEach(ev => vid.addEventListener(ev, onWaiting));
        ['playing', 'canplay', 'loadeddata', 'pause', 'ended', 'error', 'emptied']
            .forEach(ev => vid.addEventListener(ev, onReady));
        if (vid.readyState >= 2) _setVideoLoader(vid, false);
    }
    function _releaseVideoLoader(vid) {
        if (!vid) return;
        _setVideoLoader(vid, false);
        const h = vid._fuLoaderHandlers;
        if (h) {
            ['waiting', 'stalled'].forEach(ev => vid.removeEventListener(ev, h.onWaiting));
            ['playing', 'canplay', 'loadeddata', 'pause', 'ended', 'error', 'emptied']
                .forEach(ev => vid.removeEventListener(ev, h.onReady));
            vid._fuLoaderHandlers = null;
        }
        vid._fuLoaderWired = false;
    }
    function _inlinePause(vid) {
        if (!vid) return;
        vid.dataset.shouldPlay = '0';
        _setVideoLoader(vid, false);
        try { (vid.plyr || vid).pause(); } catch (_) {}
        if (_inlinePlaying === vid) _inlinePlaying = null;
    }
    function _inlinePlay(vid) {
        if (!vid) return;
        vid.muted = true;
        vid.dataset.shouldPlay = '1';
        if (vid.preload === 'none') vid.preload = 'metadata';
        _wireVideoLoader(vid);
        if (vid.readyState < 3) _setVideoLoader(vid, true);
        const p = (vid.plyr || vid).play();
        if (p && p.catch) p.catch(() => {});
        _inlinePlaying = vid;
    }
    function initInlineMedia(root, opts) {
        const scope = root || document;
        const scrollRoot = (opts && (opts.scrollRoot || opts.scrollContainer)) ||
            (scope._fuSurface && scope._fuSurface.scrollRoot) || _inlineDefaultRoot;
        if (!scope.querySelectorAll) {
            if (scope.tagName === 'VIDEO') initInlineMedia(scope.parentElement || document);
            return;
        }
        initAllMediaScrollRows(scope);
        const videos = scope.querySelectorAll(
            '.ig-video-wrap video, .video-container video, .media-scroll-row video, ' +
            '[data-fu-inline-video], .fu-protected-media-placeholder video');
        videos.forEach(vid => {
            _wireVideoLoader(vid);
            if (!vid._fuErrorWired) {
                vid._fuErrorWired = true;
                vid.addEventListener('error', () => {
                    _setVideoLoader(vid, false);
                    _inlinePause(vid);
                }, true);
            }
            if (vid.preload === 'none') vid.preload = 'metadata';
            vid.muted = true;
            vid.setAttribute('playsinline', '');
            if (vid.dataset.fuCompact) {
                // Compact discovery preview: native muted loop, no
                // Plyr chrome — tap opens the shared viewer. Same
                // one-playing observer/lifecycle as full cards.
                vid.loop = true;
                vid.removeAttribute('controls');
            } else if (!vid.dataset.plyrInit) {
                // Only mark initialized once Plyr actually exists; the
                // entry loads Plyr asynchronously and fu:plyr-ready
                // re-runs init so controls are never silently missing.
                if (setupPlyrPlayer(vid)) vid.dataset.plyrInit = 'true';
            }
        });
        if (typeof IntersectionObserver === 'undefined') return;
        const observer = _observerFor(scrollRoot);
        if (!observer) return;
        videos.forEach(vid => {
            const rootEl = _resolveRoot(scrollRoot);
            if (vid._fuInlineObserved && vid._fuInlineRoot !== rootEl) {
                const prev = _inlineObservers.get(vid._fuInlineRoot || null);
                if (prev) prev.unobserve(vid);
                vid._fuInlineObserved = false;
            }
            if (!vid._fuInlineObserved) {
                vid._fuInlineObserved = true;
                vid._fuInlineRoot = rootEl;
                _inlineObserved.add(vid);
                observer.observe(vid);
            }
        });
    }
    // Protected videos hydrate asynchronously through the authorized
    // client; when one lands in the DOM it joins the same inline
    // lifecycle instead of sitting as a dead spinner/controls video.
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('fu:protected-media-loaded', event => {
            const node = event.detail && event.detail.node;
            // Only Post System surfaces join the inline lifecycle;
            // gallery/profile-grid protected videos keep their own
            // native controls and player.
            if (node && node.isConnected &&
                node.closest('fu-post-card, [data-fu-preview], #explore-fullscreen')) {
                const owner = node.closest('fu-post-card, [data-fu-preview]');
                initInlineMedia(node, {
                    scrollRoot: owner && owner._fuSurface ? owner._fuSurface.scrollRoot : undefined,
                });
            }
        });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('fu:plyr-ready', () => {
            document.querySelectorAll('fu-post-card, [data-fu-preview], #explore-fullscreen')
                .forEach(scope => initInlineMedia(scope, {
                    scrollRoot: scope._fuSurface ? scope._fuSurface.scrollRoot : undefined,
                }));
        });
    }
    function pauseInlineMedia(root) {
        (root || document).querySelectorAll('video').forEach(_inlinePause);
    }
    // After the viewer closes, inline videos were paused by
    // pauseInline; no observer threshold crossing may occur if the
    // video stayed mostly visible behind the overlay. Re-evaluate
    // every observed video against its own surface root and resume
    // the first mostly-visible one (one playing at a time).
    function resumeInlineMedia() {
        let resumed = null;
        _inlineObserved.forEach(vid => {
            if (!vid.isConnected) { _inlineObserved.delete(vid); return; }
            const root = vid._fuInlineRoot || null;
            const bounds = root ? root.getBoundingClientRect()
                : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
            const rect = vid.getBoundingClientRect();
            if (!rect.height || !rect.width) return;
            const visibleH = Math.max(0, Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top));
            const visibleW = Math.max(0, Math.min(rect.right, bounds.right) - Math.max(rect.left, bounds.left));
            const ratio = (visibleH * visibleW) / (rect.height * rect.width);
            if (ratio >= 0.6 && !resumed) resumed = vid;
            else if (ratio < 0.4) _inlinePause(vid);
        });
        if (resumed) {
            if (_inlinePlaying && _inlinePlaying !== resumed) _inlinePause(_inlinePlaying);
            _inlinePlay(resumed);
        }
        return resumed;
    }
    function releaseInlineMedia(root) {
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('video').forEach(vid => {
            _inlinePause(vid);
            _releaseVideoLoader(vid);
            const observer = _inlineObservers.get(vid._fuInlineRoot || null);
            if (observer && vid._fuInlineObserved) observer.unobserve(vid);
            vid._fuInlineObserved = false;
            vid._fuInlineRoot = null;
            _inlineObserved.delete(vid);
        });
    }

    window.FreeUpperPostBuilders = Object.assign(window.FreeUpperPostBuilders || {}, {
        ytState, ytInfo, ytWindows, ytPostMessage, updateYtProgressUI, _updateMuteBadge,
        _showYtPauseIcon, toggleYtControls, initYtListener, seekYoutube, setupPlyrPlayer,
        isYouTubeUrl, extractYouTubeId, getMediaItems, buildMediaHTML,
        initMediaScrollRow, initAllMediaScrollRows, initInlineMedia, pauseInlineMedia,
        resumeInlineMedia, releaseInlineMedia, setInlineScrollRoot
    });
    window.FreeUpperPostMedia = {
        initInline: initInlineMedia, pauseInline: pauseInlineMedia, resumeInline: resumeInlineMedia,
        releaseInline: releaseInlineMedia, setScrollRoot: setInlineScrollRoot,
        get scrollRoot() { return _inlineDefaultRoot; }
    };
    for (const [name, fn] of Object.entries({ toggleYtControls, initYtListener, seekYoutube,
        isYouTubeUrl, extractYouTubeId, getMediaItems, buildMediaHTML })) if (typeof window[name] !== 'function') window[name] = fn;
})();

// ─── fu-post-media element (post system Phase 2) ─────────────────────────
// Light-DOM wrapper around the existing media markup. It owns no viewer
// (Phase 3) and never derives public URLs for protected media; hydration
// stays with the authorized /api/post-media flow. Its job in Phase 2 is
// lifecycle: disconnect/destroy pauses and releases video, Plyr and
// YouTube players so feed recycling cannot leak players or double audio.
(function(){
    function releasePostMedia(root) {
        if (!root || !root.querySelectorAll) return;
        if (window.FreeUpperPostMedia && window.FreeUpperPostMedia.releaseInline) {
            window.FreeUpperPostMedia.releaseInline(root);
        }
        root.querySelectorAll('video').forEach(vid => {
            try { vid.pause(); } catch (_) {}
            if (vid.plyr) {
                try { vid.plyr.destroy(); } catch (_) {}
                vid.plyr = null;
            }
            delete vid.dataset.plyrInit;
            vid.dataset.shouldPlay = '0';
        });
        const builders = window.FreeUpperPostBuilders || {};
        root.querySelectorAll('iframe[id^="yt-"]').forEach(frame => {
            const idx = frame.id.replace('yt-', '');
            if (builders.ytPostMessage) {
                try { builders.ytPostMessage(idx, 'pauseVideo'); } catch (_) {}
            }
            if (builders.ytState) delete builders.ytState[idx];
            if (builders.ytInfo) delete builders.ytInfo[idx];
            if (builders.ytWindows) delete builders.ytWindows[idx];
        });
        root.querySelectorAll('.media-scroll-row').forEach(row => { row._inited = false; });
    }
    window.FreeUpperPostBuilders = Object.assign(window.FreeUpperPostBuilders || {}, { releasePostMedia });

    if (typeof HTMLElement === 'undefined' || !window.customElements) return;
    if (!customElements.get('fu-post-media')) {
        customElements.define('fu-post-media', class extends HTMLElement {
            disconnectedCallback() { releasePostMedia(this); }
            destroy() { releasePostMedia(this); }
        });
    }
})();


/* ===== post-card.js ===== */
// Actual current Home card renderer; shared with Profile Notes.
(function(){
    function buildPostHTML(p, index) {
        const ctx = window.FreeUpperPostContext || {};
        const _builders = window.FreeUpperPostBuilders || {};
        const B = new Proxy(_builders, { get: (t, k) => t[k] || window[k] });
        const escapeHtml = ctx.escapeHtml || window.escapeHtml;
        const truncateName = ctx.truncateName || window.truncateName;
        const getAuthor = ctx.getAuthorFromProfile || window.getAuthorFromProfile;
        const author = getAuthor(p.profile);
        const da = truncateName(author.name, 15);
        const handle = truncateName(author.username || '', 5);
        const aa = author.avatar;
        const verifiedStatus = author.verified_status;

        const repostBanner = B.buildRepostBanner(p);

        const hd = p.description && p.description.trim().length > 0;
        // Title and content are the same text on many posts (composer
        // mirrors the caption into both): render it once, as the
        // title, instead of duplicated title + content blocks.
        const rawContent = (p.content || '').trim() &&
            (p.content || '').trim() === (p.title || '').trim() ? '' : (p.content || '');
        const hasMedia = B.getMediaItems(p).length > 0;
        const th = p.tags && p.tags.length > 0 ?
            `<div class="flex flex-wrap gap-1 mt-2">${p.tags.map(t =>
                `<span class="tag-badge" style="display:inline-block;padding:3px 9px;border-radius:20px;font-size:.7rem;font-weight:600;background:rgba(124,58,237,.08);color:#7C3AED;cursor:pointer;" onclick="event.stopPropagation();window.Router.openHashtag('${escapeHtml(t)}')">#${escapeHtml(t)}</span>`
            ).join('')}</div>` :
            '';
        const mh = B.buildMediaHTML(p, index);
        B.buildFollowButton(p.user_id, da);
        const badgeFn = ctx.getVerifiedBadgeHTML || window.getVerifiedBadgeHTML;
        const badgeHtml = badgeFn ? badgeFn(verifiedStatus) : '';

        const cuForLock = (ctx.getCurrentUser || window.getCurrentUser)();
        const lockPill = (p.is_hidden && p.user_id === cuForLock.id)
            ? '<span style="display:inline-flex;align-items:center;gap:3px;font-size:.68rem;font-weight:700;color:#7C3AED;background:rgba(124,58,237,.1);padding:2px 8px;border-radius:20px;margin-left:4px"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>Only you</span>'
            : '';

        const isRepostClass = repostBanner ? 'is-repost' : '';

        return `<article class="feed-post ${isRepostClass}" data-post-id="${p.id}" data-author-id="${author.id}">
                ${repostBanner}
                <div class="flex items-start gap-3" style="padding:0 16px;">
                  <div class="avatar-plus-wrap">
                    <img data-author-avatar src="${aa}" class="user-mini-avatar" alt="" style="width:40px;height:40px;border-radius:50%;object-fit:cover;cursor:pointer;flex-shrink:0;">
                    ${B.buildFollowPlusButton(p.user_id)}
                  </div>
                  <div style="min-width:0;flex:1;">
                    <div class="flex items-center gap-1.5" style="min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;">
                      <span data-author-name class="font-bold cursor-pointer hover:underline" style="color:var(--text);font-size:17px;line-height:1.3;min-width:0;overflow:hidden;text-overflow:ellipsis;flex-shrink:1;" title="${escapeHtml(author.name)}">${escapeHtml(da)}</span>
                      <span data-author-badge-wrapper style="flex-shrink:0;display:inline-flex;align-items:center;">${badgeHtml}</span>
                      ${handle ? `<span data-author-handle style="font-size:14px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;flex-shrink:1;min-width:0;" title="@${escapeHtml(author.username)}">@${escapeHtml(handle)}</span>` : ''}
                      <span class="text-xs" style="color:var(--muted);flex-shrink:0;">· ${(ctx.formatRelativeTime || window.formatRelativeTime)(p.timestamp || p.date)}</span>
                      ${lockPill}
                    </div>
                    <div class="cursor-pointer mt-0.5">${B.renderPostTitle(p.title, { hasMedia, mentions: p.mentions })}</div>
                    ${hd ? `<p class="text-sm mt-1 leading-relaxed" style="white-space:pre-wrap;color:var(--muted);">${escapeHtml(p.description)}</p>` : ''}
                    <div class="mt-1" id="post-content-${p.id}">
                      ${B.buildContentBlockHTML(p.id, rawContent, hasMedia, { mentions: p.mentions })}
                    </div>
                  </div>
                </div>
                ${mh}
                ${B.buildQuotedPostCard ? B.buildQuotedPostCard(p) : ''}
                ${B.buildPublishedLinkCard ? B.buildPublishedLinkCard(p) : ''}
                <div style="padding:0 16px;">
                  ${th}
                  <div class="post-actions-row" style="position:relative;">
                    ${B.buildActionsRow(p)}
                  </div>
                </div>
              </article>`;
    }
window.FreeUpperPostCard={render:buildPostHTML};
})();

// ─── Post-card builders extracted from index.html (post system Phase 1) ───
// Logic is unchanged from the inline originals; page state (current user,
// following/bookmark/share sets, feed posts, current tab) arrives via
// window.FreeUpperPostContext, owned by post-runtime.js (Phase 4a). The card renderer
// above is untouched.
(function(){
    const ctx = () => window.FreeUpperPostContext || {};
    function escapeHtml(s){ return ctx().escapeHtml ? ctx().escapeHtml(s)
        : String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
    function truncateName(s, m){ return ctx().truncateName ? ctx().truncateName(s, m) : (s || ''); }
    function formatCount(n){ return ctx().formatCount ? ctx().formatCount(n) : String(Number(n) || 0); }
    function getCurrentUser(){ return ctx().getCurrentUser ? ctx().getCurrentUser() : { id: 'guest', isLoggedIn: false }; }
    function getRelationshipState(id){ return ctx().getRelationshipState ? ctx().getRelationshipState(id) : 'follow'; }
    function isBookmarked(id){ return ctx().isBookmarked ? ctx().isBookmarked(id) : false; }
    function isShared(id){ return ctx().isShared ? ctx().isShared(id) : false; }
    function getFeedContext(id){ return window.PostsAPI && window.PostsAPI.getFeedContext ? window.PostsAPI.getFeedContext(id) : null; }
            // ─── TITLE RENDER SYSTEM ────────────────────────────────────────
            const EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

            function getTitleType(title, hasMedia) {
                const text = (title || '').trim();
                if (!text) return 'none';
                const withoutEmoji = text.replace(EMOJI_REGEX, '').trim();
                if (!withoutEmoji) return hasMedia ? 'short' : 'emoji';
                const words = text.split(/\s+/).filter(Boolean);
                if (words.length <= 6) return 'short';
                return 'normal';
            }

            function getEmojiSizeClass(title) {
                const count = Array.from((title || '').trim()).length;
                if (count <= 2) return 'fu-emoji-lg';
                if (count <= 5) return 'fu-emoji-md';
                return 'fu-emoji-sm';
            }

            function linkifyContent(text, mentions) {
                let html = escapeHtml(text);
                html = html.replace(/(https?:\/\/[^\s<>"{}|\\^`\[\]]+)/g, u =>
                    `<a href="javascript:void(0)" class="text-primary underline font-medium break-all" data-extlink="${encodeURIComponent(u)}">${u}</a>`
                );
                if (window.Mentions && typeof window.Mentions.renderMentions === 'function' && mentions && mentions.length) {
                    html = window.Mentions.renderMentions(html, mentions);
                }
                if (window.Hashtags && typeof window.Hashtags.hashifyHtml === 'function') {
                    html = window.Hashtags.hashifyHtml(html);
                }
                return html;
            }

            function renderPostTitle(title, opts = {}) {
                const text = title || '';
                const type = getTitleType(text, opts.hasMedia);
                const clampClass = (opts.noClamp || opts.hasMedia === false) ? ' fu-title-noclamp' : '';
                if (type === 'none') return '';
                if (type === 'emoji') {
                    const sizeClass = getEmojiSizeClass(text);
                    return `<div class="fu-emoji-title ${sizeClass}"><span class="fu-emoji-inner">${escapeHtml(text)}</span></div>`;
                }
                if (type === 'short') {
                    return `<div class="fu-short-title${clampClass}">${linkifyContent(text, opts.mentions)}</div>`;
                }
                return `<div class="fu-normal-title${clampClass}">${linkifyContent(text, opts.mentions)}</div>`;
            }

            function getContentType(text, hasMedia) {
                const t = (text || '').trim();
                if (!t) return 'none';
                if (hasMedia) return 'normal';
                const withoutEmoji = t.replace(EMOJI_REGEX, '').trim();
                if (!withoutEmoji) return 'emoji';
                const words = t.split(/\s+/).filter(Boolean);
                if (words.length <= 25) return 'short';
                return 'normal';
            }

            function getContentEmojiSizeClass(text) {
                const count = Array.from((text || '').trim()).length;
                if (count <= 2) return 'fu-c-emoji-lg';
                if (count <= 5) return 'fu-c-emoji-md';
                return 'fu-c-emoji-sm';
            }

            function buildContentBlockHTML(postId, rawContent, hasMedia, opts = {}) {
                const text = rawContent || '';
                const mentions = opts.mentions || [];
                const type = getContentType(text, hasMedia);
                if (type === 'none') return '';
                if (type === 'emoji') {
                    const sizeClass = getContentEmojiSizeClass(text);
                    return `<div class="fu-content-emoji ${sizeClass}"><span class="fu-content-emoji-inner">${escapeHtml(text)}</span></div>`;
                }
                if (type === 'short') {
                    return `<div class="fu-content-bold">${linkifyContent(text, mentions)}</div>`;
                }
                if (opts.noPreview) {
                    return `<div class="content-text">${linkifyContent(text, mentions)}</div>`;
                }

                if (!hasMedia) {
                    // Actual rendered lines determine expansion, not words or characters.
                    const rendered = linkifyContent(text, mentions);
                    return `<div class="content-preview no-media-preview preview-text-${postId}" data-fu-ten-line-preview>${rendered}</div>
                        <div class="content-text full-text-${postId} hidden">${rendered}</div>
                        <button type="button" class="read-more-btn mt-1 text-primary font-semibold text-sm" style="display:none" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`;
                }

                const isLong = text.length > 250;
                if (!isLong) {
                    return `<div class="content-text full-text-${postId}">${linkifyContent(text, mentions)}</div>`;
                }
                const pt = text.substring(0, 250);
                const renderedContent = linkifyContent(text, mentions);
                const renderedPreview = linkifyContent(pt, mentions);
                return `<div class="content-preview preview-text-${postId}">${renderedPreview}</div>
                    <div class="content-text full-text-${postId} hidden">${renderedContent}</div>
                    <button type="button" class="read-more-btn mt-1 text-primary font-semibold text-sm" data-i18n=&#83;&#104;&#111;&#119;&#32;&#109;&#111;&#114;&#101;>Show more</button>`;
            }


            // FreeUpper text-only posts: reveal controls only when content exceeds ten visible lines.
            (function initTenLinePostExpansion() {
                const observed = new WeakSet();
                const resizeObserver = typeof ResizeObserver === 'function'
                    ? new ResizeObserver(entries => entries.forEach(entry => update(entry.target)))
                    : null;
                function update(preview) {
                    if (!preview.isConnected) return;
                    const full = preview.nextElementSibling;
                    const button = full && full.nextElementSibling;
                    if (!full || !button || !button.classList.contains('read-more-btn')) return;
                    // Measure natural text height independently of WebKit line-clamp,
                    // which can report misleading scrollHeight on iOS Safari.
                    const probe = preview.cloneNode(true);
                    probe.removeAttribute('data-fu-ten-line-preview');
                    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;display:block;overflow:visible;-webkit-line-clamp:unset;height:auto;max-height:none;width:' + preview.getBoundingClientRect().width + 'px;';
                    preview.parentElement.appendChild(probe);
                    const lineHeight = parseFloat(getComputedStyle(preview).lineHeight) || 24;
                    const overflowing = probe.getBoundingClientRect().height > lineHeight * 10 + 2;
                    probe.remove();
                    if (!overflowing) {
                        preview.classList.remove('hidden');
                        full.classList.add('hidden');
                        button.style.display = 'none';
                    } else {
                        button.style.display = '';
                    }
                }
                function scan(root) {
                    if (root.nodeType !== 1) return;
                    const previews = [];
                    if (root.matches?.('[data-fu-ten-line-preview]')) previews.push(root);
                    root.querySelectorAll?.('[data-fu-ten-line-preview]').forEach(el => previews.push(el));
                    previews.forEach(preview => {
                        if (observed.has(preview)) return;
                        observed.add(preview);
                        resizeObserver?.observe(preview);
                        requestAnimationFrame(() => update(preview));
                    });
                }
                // Phase 2 lifecycle: cards release their previews on destroy.
                window.__fuTenLineUnobserve = el => {
                    observed.delete(el);
                    if (resizeObserver) resizeObserver.unobserve(el);
                };
                if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
                    const observer = new MutationObserver(records => {
                        records.forEach(record => record.addedNodes.forEach(scan));
                    });
                    observer.observe(document.documentElement, { childList: true, subtree: true });
                    if (document.readyState === 'loading') {
                        document.addEventListener('DOMContentLoaded', () => scan(document.body), { once: true });
                    } else scan(document.body);
                    if (!resizeObserver) window.addEventListener('resize', () => {
                        document.querySelectorAll('[data-fu-ten-line-preview]').forEach(update);
                    });
                }
            })();


            // Link cards share the Create Post composer's compact visual language.
            const postLinkMetaCache = new Map();
            function buildPublishedLinkCard(post) {
                const source = [post.content, post.title, post.description].filter(Boolean).join(' ');
                const match = source.match(/https?:\/\/[^\s<>"']+/i);
                if (!match) return '';
                let url;
                try { url = new URL(match[0].replace(/[.,!?;:]+$/, '')); if (!['http:', 'https:'].includes(url.protocol)) return ''; }
                catch (_) { return ''; }
                const host = url.hostname.replace(/^www\./, '');
                const safe = s => escapeHtml(String(s)).replace(/"/g, '&quot;');
                const favicon = 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(host) + '&sz=64';
                return '<a class="published-link-card" data-link-url="' + safe(url.href) + '" href="' + safe(url.href) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' +
                    '<img class="plc-logo" src="' + safe(favicon) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'">' +
                    '<span class="plc-text"><span class="plc-host">' + safe(host) + '</span><span class="plc-title"></span><span class="plc-desc">' + safe(url.href) + '</span></span></a>';
            }
            function hydratePublishedLinkCards(root = document) {
                root.querySelectorAll('.published-link-card:not([data-hydrated])').forEach(card => {
                    card.dataset.hydrated = '1';
                    const url = card.dataset.linkUrl;
                    const apply = meta => {
                        if (!card.isConnected) return;
                        const title = card.querySelector('.plc-title');
                        const desc = card.querySelector('.plc-desc');
                        if (title) { title.textContent = meta.title || ''; title.style.display = meta.title ? '' : 'none'; }
                        if (desc) desc.textContent = meta.description || url;
                        if (meta.logo) {
                            try { const logo = new URL(meta.logo); if (logo.protocol === 'https:') card.querySelector('.plc-logo').src = logo.href; } catch (_) {}
                        }
                    };
                    if (!postLinkMetaCache.has(url)) {
                        postLinkMetaCache.set(url, fetch('https://api.microlink.io/?url=' + encodeURIComponent(url))
                            .then(r => { if (!r.ok) throw new Error('Metadata unavailable'); return r.json(); })
                            .then(j => ({ title: j.data?.title || '', description: j.data?.description || '', logo: j.data?.logo?.url || j.data?.image?.url || '' }))
                            .catch(() => ({})));
                    }
                    postLinkMetaCache.get(url).then(apply);
                });
            }
            window.buildPublishedLinkCard = buildPublishedLinkCard;
            window.hydratePublishedLinkCards = hydratePublishedLinkCards;
            if (typeof MutationObserver === 'function' && typeof document !== 'undefined') new MutationObserver(() => hydratePublishedLinkCards()).observe(document.documentElement, { childList: true, subtree: true });

            function svgComment() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>';
            }

            function svgCommentOff() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/><line x1="3" y1="21" x2="21" y2="3" stroke="var(--danger,#DC2626)"/></svg>';
            }

            function svgShare() {
                return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4z"/></svg>';
            }

            function svgChevronDown() { return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>'; }

            function svgChevronUp() { return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"/></svg>'; }

            function svgHeart(reacted) {
                return reacted ?
                    '<svg class="heart-icon" viewBox="0 0 24 24" fill="#DC2626" stroke="#DC2626" stroke-width="1.5"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>' :
                    '<svg class="heart-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
            }

            function bookmarkIcon(filled) { const color = filled ? '#FFD700' : 'none'; return `<svg width="19" height="19" viewBox="0 0 24 24" fill="${color}" stroke="#FFD700" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`; }

            function bookmarkIconWithCount(id, filled, count) {
                return `<span class="bookmark-badge ${filled?'bookmarked':''}" data-bookmark="${id}"><span class="bookmark-icon-wrap">${bookmarkIcon(filled)}</span><span class="bookmark-count">${formatCount(count||0)}</span></span>`;
            }

            // ─── REPOST BADGE ─────────────────────────────────────────────
            function repostCountBadge(post) {
                const ctx = window.PostsAPI && window.PostsAPI.getFeedContext ? window.PostsAPI.getFeedContext(post.id) : null;
                const cu = getCurrentUser();
                const reposted = !!(ctx && ctx.repost && ctx.repost.items && ctx.repost.items.some(r => r.user.id === cu
                    .id));
                return `<span class="repost-count-badge repost-btn ${reposted?'reposted':''}" data-repost-btn="${post.id}">
                        <svg class="repost-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 1 4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="m7 23-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
                        <span class="repost-count-num">${formatCount(post.repostCount ?? post.reposts ?? 0)}</span>
                    </span>`;
            }


            function buildFollowPlusButton(authorId) {
                const cu = getCurrentUser();
                if (!authorId || authorId === cu.id) return '';
                const state = getRelationshipState(authorId);
                if (state === 'friends' || state === 'following') return '';
                return `<button class="follow-plus-btn" data-user-id="${authorId}" onclick="toggleFollowPlusHandler(event, '${authorId}')" aria-label="Follow">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                </button>`;
            }


            function buildRepostBanner(p) {
                const ctx = getFeedContext(p.id);
                if (!ctx || !ctx.repost || ctx.repost.items.length === 0) return '';
                const rs = ctx.repost.items;
                const firstUser = rs[0].user;
                const avatarsHtml = rs.slice(0, 3).map(r =>
                    `<img src="${r.user.avatar_url || ''}" class="repost-stack-avatar" alt="${escapeHtml(r.user.display_name)}" onerror="this.src='https://api.dicebear.com/7.x/avataaars/svg?seed=${r.user.display_name}'">`
                ).join('');
                let label;
                if (rs.length === 1) label = escapeHtml(firstUser.display_name || firstUser.username);
                else if (rs.length === 2) label = `${escapeHtml(rs[0].user.display_name)} and ${escapeHtml(rs[1].user.display_name)}`;
                else label = `${escapeHtml(rs[0].user.display_name)} +${rs.length - 1} others`;
                const quoteHtml = ((ctx().getUiPage ? ctx().getUiPage() : 'home') !== 'home' && rs.length === 1 && rs[0].comment && rs[0].comment.trim())
                    ? `<div class="repost-quote">${escapeHtml(rs[0].comment)}</div>` : '';
                return `
                    <div class="repost-banner" data-post-id="${p.id}">
                        <span class="repost-avatar-zone" data-repost-avatar data-user-id="${firstUser.id}">${avatarsHtml}</span>
                        <span class="repost-author" data-repost-name data-post-id="${p.id}">${label}</span>
                        <span class="repost-tag-pill" data-repost-tag data-post-id="${p.id}">
                            <i class="ri-repeat-2-line"></i>
                            Reposted
                        </span>
                        ${quoteHtml}
                    </div>
                `;
            }


            function buildReactionButton(postId) {
                const post = ctx().findPost ? ctx().findPost(postId) : null;
                const count = post ? (post.reactions?.like ?? post.likes ?? post.likeCount ?? 0) : 0;
                const reacted = post ? !!post.likedByMe : false;
                return `<button type="button" class="reaction-btn ${reacted?'reacted':''}" data-reaction="like">
                        <span class="heart-icon-wrap">${svgHeart(reacted)}</span>
                        <span class="reaction-count">${formatCount(count)}</span>
                    </button>`;
            }

            // ─── FOLLOW BUTTON ──────────────────────────────────────────────
            function relLabel(state) {
                if (state === 'friends') return 'Friends';
                if (state === 'following') return 'Following';
                if (state === 'follow-back') return 'Follow Back';
                return 'Follow';
            }

            function buildFollowButton(authorId, authorName) {
                const cu = getCurrentUser();
                if (!authorId || authorId === cu.id) return `<span class="follow-btn hidden-follow"></span>`;
                const state = getRelationshipState(authorId);
                if (state === 'friends' || state === 'following') return `<span class="follow-btn hidden-follow"></span>`;
                return `<button class="follow-btn rel-${state}" data-user-id="${authorId}" data-rel-state="${state}" onclick="toggleFollowHandler(event, '${authorId}')">${relLabel(state)}</button>`;
            }


            function buildQuotedPostCard(post) {
                if (!post || !(post.isQuote || post.quotedPostId || post.quoted_post_id)) return '';
                const q = post.quotedPost;
                if (!q || q.unavailable || q.is_hidden || q.is_deleted || q.visibility !== 'public' || q.protectedMedia) {
                    return '<div class="fu-quote-card fu-quote-status">This post is unavailable</div>';
                }
                const p = q.profile || {};
                const safeUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? escapeHtml(u.href) : ''; } catch (_) { return ''; } };
                const media = (q.media || []).find(m => !m.protected && !m.assetId && (m.type === 'image' || m.type === 'video'));
                const thumb = media ? safeUrl(media.type === 'video' ? media.thumbnailUrl : media.url) : '';
                const avatar = safeUrl(p.avatar_url);
                const verifiedStatus = p.verified_status && p.verified_status !== 'none' ? p.verified_status : (p.verified ? 'verified' : 'none');
                const badgeHtml = window.getVerifiedBadgeHTML ? window.getVerifiedBadgeHTML(verifiedStatus) : '';
                const displayName = p.display_name || p.username || 'Anonymous';
                const handle = p.username ? '@' + truncateName(p.username, 5) : '';
                return `<button type="button" class="fu-quote-card" data-fu-quote data-fu-quote-id="${escapeHtml(q.id)}" aria-label="Open quoted post">
                    <div class="fu-quote-head">${avatar ? `<img src="${avatar}" alt="">` : ''}<strong title="${escapeHtml(displayName)}">${escapeHtml(truncateName(displayName, 15))}</strong>${badgeHtml}${handle ? `<span class="fu-quote-meta" title="@${escapeHtml(p.username)}">${escapeHtml(handle)}</span>` : ''}</div>
                    <div class="fu-quote-text">${escapeHtml([q.title, q.content].filter(Boolean).join('\n'))}</div>
                    ${thumb ? `<img class="fu-quote-media" src="${thumb}" alt="Quoted post media" loading="lazy">` : ''}
                </button>`;
            }

            // ─── ACTIONS ROW ──────────────────────────────────────────────────
            function buildActionsRow(p) {
                const bm = isBookmarked(p.id),
                    shared = isShared(p.id),
                    off = !!p.commentsHidden,
                    cc = Array.isArray(p.comments) ? p.comments.filter(c => c.approved !== false).length : (p
                        .comments || 0);
                return `<div class="post-actions-row" data-post-reactions="${p.id}">
                        ${buildReactionButton(p.id)}
                        <span class="comment-btn ${off?'comments-off':''}">${off?svgCommentOff():svgComment()}<span class="comment-count">${formatCount(cc)}</span></span>
                        ${repostCountBadge(p)}
                        <span class="share-btn ${shared?'shared':''}" data-share-post="${p.id}">${svgShare()}<span class="share-count">${formatCount(p.shareCount ?? p.shares ?? 0)}</span></span>
                        ${bookmarkIconWithCount(p.id, bm, p.bookmarkCount ?? p.bookmarks ?? 0)}
                    </div>`;
            }


    window.FreeUpperPostBuilders = Object.assign(window.FreeUpperPostBuilders || {}, {
        linkifyContent, renderPostTitle, buildContentBlockHTML,
        buildPublishedLinkCard, hydratePublishedLinkCards,
        svgComment, svgCommentOff, svgShare, svgChevronDown, svgChevronUp, svgHeart,
        bookmarkIcon, bookmarkIconWithCount, repostCountBadge,
        buildFollowPlusButton, buildRepostBanner, buildReactionButton, relLabel,
        buildFollowButton, buildQuotedPostCard, buildActionsRow
    });
    for (const [name, fn] of Object.entries({ buildPublishedLinkCard, hydratePublishedLinkCards,
        renderPostTitle, buildContentBlockHTML, buildRepostBanner, buildFollowButton,
        buildFollowPlusButton, buildQuotedPostCard, buildActionsRow })) if (typeof window[name] !== 'function') window[name] = fn;
})();

// ─── fu-post-card / fu-post-engagements elements (post system Phase 2) ──
// Light DOM: the element renders the exact existing card markup through
// the FreeUpperPostCard.render shim (byte-identical, fixture-pinned), then
// wraps the media block in <fu-post-media> and the actions row in
// <fu-post-engagements>. Appearance, classes, data-post-id seen-tracking
// and protected-media placeholders are unchanged. The component emits
// bubbling fu:* intent events; the page wires them to the existing
// handlers/PostsAPI (optimistic UI stays where it is). It never calls
// Supabase itself.
(function(){
    const registry = new Set();
    const ctx = () => window.FreeUpperPostContext || {};
    const formatCount = n => ctx().formatCount ? ctx().formatCount(n) : String(Number(n) || 0);

    function wrapMedia(article, postId) {
        const blocks = Array.from(article.children);
        const headerBlock = blocks.find(block => block.querySelector('.avatar-plus-wrap')) || null;
        const finalBlock = blocks.find(block => block.querySelector('[data-post-reactions]')) || null;
        if (!headerBlock || !finalBlock) return null;
        const mediaNodes = [];
        let node = headerBlock.nextElementSibling;
        while (node && node !== finalBlock) {
            const next = node.nextElementSibling;
            if (!node.classList.contains('fu-quote-card') && !node.classList.contains('published-link-card')) {
                mediaNodes.push(node);
            }
            node = next;
        }
        if (!mediaNodes.length) return null;
        const media = document.createElement('fu-post-media');
        media.dataset.fuPostId = postId;
        mediaNodes[0].before(media);
        mediaNodes.forEach(n => media.appendChild(n));
        return media;
    }

    function wrapEngagements(article, postId) {
        const actions = article.querySelector('[data-post-reactions]');
        if (!actions) return null;
        const engagements = document.createElement('fu-post-engagements');
        engagements.dataset.fuPostId = postId;
        actions.before(engagements);
        engagements.appendChild(actions);
        return engagements;
    }

    const INTENT_RULES = [
        ['[data-fu-quote]', 'fu:quote-open'],
        ['.reaction-btn', 'fu:like'],
        ['.bookmark-badge', 'fu:bookmark'],
        ['.share-btn', 'fu:share'],
        ['[data-repost-btn]', 'fu:repost'],
        ['.comment-btn', 'fu:comment-open'],
        ['.follow-plus-btn', 'fu:follow'],
        ['.mention-link', 'fu:author-open'],
        ['.user-mini-avatar', 'fu:author-open'],
        ['[data-repost-avatar]', 'fu:author-open'],
        ['[data-repost-name]', 'fu:repost-open'],
        ['[data-repost-tag]', 'fu:repost-open'],
        ['[data-gallery-post]', 'fu:media-open'],
        ['[data-extlink]', 'fu:link-open'],
        ['.tag-badge', 'fu:hashtag-open'],
        ['.read-more-btn', 'fu:content-toggle'],
    ];

    function defineElements() {
        if (typeof HTMLElement === 'undefined' || !window.customElements) return false;

        if (!customElements.get('fu-post-engagements')) {
            customElements.define('fu-post-engagements', class extends HTMLElement {
                destroy() {}
            });
        }
        if (customElements.get('fu-post-card')) return true;

        customElements.define('fu-post-card', class extends HTMLElement {
            constructor() {
                super();
                this._post = null;
                this._index = 0;
                this.mode = 'full';
                this.context = null;
                this._rendered = false;
                this._onClick = event => this._emitIntent(event);
            }
            set post(value) { this._post = value; if (value && this.isConnected && !this._rendered) this.renderCard(); }
            get post() { return this._post; }
            set index(value) { this._index = value; }
            get index() { return this._index; }
            get postId() { return this._post ? this._post.id : this.dataset.postId; }

            connectedCallback() {
                if (this.getAttribute('mode')) this.mode = this.getAttribute('mode');
                registry.add(this);
                this.addEventListener('click', this._onClick);
                if (this._post && !this._rendered) this.renderCard();
            }
            disconnectedCallback() {
                registry.delete(this);
                this.removeEventListener('click', this._onClick);
                this._releaseMedia();
            }
            destroy() {
                this._releaseMedia();
                registry.delete(this);
            }
            _releaseMedia() {
                const media = this.querySelector('fu-post-media');
                if (media && typeof media.destroy === 'function') media.destroy();
                else if (window.FreeUpperPostBuilders && window.FreeUpperPostBuilders.releasePostMedia) {
                    window.FreeUpperPostBuilders.releasePostMedia(this);
                }
                this.querySelectorAll('[data-fu-ten-line-preview]').forEach(el => {
                    if (window.__fuTenLineUnobserve) window.__fuTenLineUnobserve(el);
                });
            }

            renderCard() {
                if (!this._post) return;
                if (this._rendered) this._releaseMedia();
                this.dataset.mode = this.mode || 'full';
                this.innerHTML = window.FreeUpperPostCard.render(this._post, this._index);
                const article = this.querySelector('article.feed-post');
                if (article) {
                    wrapMedia(article, this._post.id);
                    wrapEngagements(article, this._post.id);
                    // Inline handlers the component now owns via fu:* events.
                    article.querySelectorAll('.tag-badge[onclick], .follow-plus-btn[onclick]')
                        .forEach(el => el.removeAttribute('onclick'));
                }
                this._rendered = true;
                // Standalone inline video: Plyr + autoplay observer are
                // owned by the Post System, identical on every surface.
                if (window.FreeUpperPostMedia) window.FreeUpperPostMedia.initInline(this, {
                    scrollRoot: this._fuSurface ? this._fuSurface.scrollRoot : undefined,
                });
            }

            // Patch counts/state in place; media elements are never
            // recreated, so playing video and gallery position survive.
            update(post, opts = {}) {
                if (!post) return;
                this._post = Object.assign({}, this._post, post);
                const p = this._post;
                const animate = typeof opts.animateCount === 'function'
                    ? opts.animateCount
                    : (el, text) => { el.textContent = text; };
                const setCount = (selector, value) => {
                    const el = this.querySelector(selector);
                    if (el) animate(el, formatCount(value || 0));
                };
                setCount('.reaction-count', p.reactions ? p.reactions.like : p.likes);
                setCount('.comment-count', Array.isArray(p.comments)
                    ? p.comments.filter(c => c.approved !== false).length : p.comments);
                setCount('.repost-count-num', p.repostCount);
                setCount('.share-count', p.shareCount);
                setCount('.bookmark-count', p.bookmarkCount);
                setCount('.views-count span', p.views);

                const reactionBtn = this.querySelector('.reaction-btn');
                if (reactionBtn && typeof p.likedByMe === 'boolean') {
                    reactionBtn.classList.toggle('reacted', p.likedByMe);
                    const wrap = reactionBtn.querySelector('.heart-icon-wrap');
                    const builders = window.FreeUpperPostBuilders || {};
                    if (wrap && builders.svgHeart) wrap.innerHTML = builders.svgHeart(p.likedByMe);
                }
                const bookmark = this.querySelector('.bookmark-badge');
                if (bookmark && typeof p.bookmarkedByMe === 'boolean') {
                    bookmark.classList.toggle('bookmarked', p.bookmarkedByMe);
                    const wrap = bookmark.querySelector('.bookmark-icon-wrap');
                    const builders = window.FreeUpperPostBuilders || {};
                    if (wrap && builders.bookmarkIcon) wrap.innerHTML = builders.bookmarkIcon(p.bookmarkedByMe);
                }
                const share = this.querySelector('.share-btn');
                if (share && typeof p.sharedByMe === 'boolean') share.classList.toggle('shared', p.sharedByMe);
                const repost = this.querySelector('[data-repost-btn]');
                if (repost && typeof p.myRepost === 'boolean') repost.classList.toggle('reposted', p.myRepost);
                const comment = this.querySelector('.comment-btn');
                if (comment && typeof p.commentsHidden === 'boolean') {
                    comment.classList.toggle('comments-off', p.commentsHidden);
                }
            }

            _emitIntent(event) {
                const target = event.target;
                if (!target || !target.closest) return;
                if (target.closest('.plyr__controls') || target.closest('.plyr__control--overlaid')) return;
                for (const [selector, type] of INTENT_RULES) {
                    const source = target.closest(selector);
                    if (!source || !this.contains(source)) continue;
                    const detail = {
                        postId: this.postId,
                        authorId: (this._post && this._post.user_id) || null,
                        card: this,
                        surface: this._fuSurface || null,
                        source,
                        article: this.querySelector('article.feed-post'),
                    };
                    if (type === 'fu:media-open') {
                        detail.postId = source.dataset.galleryPost || detail.postId;
                        detail.mediaIndex = Number(source.dataset.galleryIndex || 0);
                    }
                    if (type === 'fu:author-open') {
                        detail.authorId = source.dataset.userid || source.dataset.userId || detail.authorId;
                    }
                    if (type === 'fu:follow') detail.authorId = source.dataset.userId || detail.authorId;
                    if (type === 'fu:hashtag-open') detail.hashtag = source.textContent.replace('#', '').trim();
                    if (type === 'fu:link-open') {
                        try { detail.url = decodeURIComponent(source.dataset.extlink || ''); } catch (_) { detail.url = ''; }
                    }
                    if (type === 'fu:share') detail.postId = source.dataset.sharePost || detail.postId;
                    if (type === 'fu:quote-open') {
                        detail.quotedPostId = source.dataset.fuQuoteId || null;
                        detail.quotedPost = (this._post && this._post.quotedPost) || null;
                        event.preventDefault();
                    }
                    if (type === 'fu:repost') detail.postId = source.dataset.repostBtn || detail.postId;
                    event._fuHandled = true;
                    this.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
                    return;
                }
            }
        });
        return true;
    }

    const defined = defineElements();
    window.FreeUpperPostCard = Object.assign(window.FreeUpperPostCard || {}, {
        create(post, index = 0, opts = {}) {
            if (!defined) return null;
            const card = document.createElement('fu-post-card');
            card.post = post;
            card.index = index;
            card.mode = opts.mode || 'full';
            card.context = opts.context || null;
            card.renderCard();
            return card;
        },
        cardsFor(postId) {
            return Array.from(registry).filter(card => card.postId === postId);
        },
        updateById(postId, post, opts) {
            const cards = this.cardsFor(postId);
            cards.forEach(card => card.update(post, opts));
            return cards.length;
        },
        registered: defined,
    });
})();


/* ===== post-data.js ===== */
// FreeUpper Post System — data adapter (Phase 4a).
// One canonical in-page post store + resolver shared by every consumer
// surface. Pages supply post objects or IDs; stale objects refresh through
// PostsAPI (never Supabase directly). Protected media items keep
// {assetId, protected:true, url:''} — this module never derives a URL
// from an assetId.
(function () {
    'use strict';
    const store = new Map();       // id -> canonical post object (mapPost shape)
    const listeners = new Set();
    let apiOverride = null;

    const api = () => apiOverride || window.PostsAPI || null;
    const idOf = postOrId => (postOrId && typeof postOrId === 'object') ? postOrId.id : postOrId;

    function emit(post, source) {
        const detail = { post, postId: post && post.id, source: source || 'data' };
        listeners.forEach(fn => { try { fn(detail); } catch (e) { /* listener fault isolated */ } });
        if (typeof document !== 'undefined') {
            document.dispatchEvent(new CustomEvent('fu:post-change', { detail }));
        }
        // Sync every mounted card instance of this post.
        if (post && window.FreeUpperPostCard && window.FreeUpperPostCard.updateById) {
            window.FreeUpperPostCard.updateById(post.id, post);
        }
    }

    // Canonical count fields at first paint: PostsAPI mapPost supplies
    // likes/comment_count-derived fields, Home additionally populates
    // reactions.like. Normalize aliases so every surface renders the
    // same readings immediately, with no zero flash or lag.
    function normalizeCounts(post) {
        if (!post || typeof post !== 'object') return post;
        const like = post.reactions?.like ?? post.likes ?? post.likeCount;
        if (typeof like === 'number') {
            post.likes = like;
            post.reactions = Object.assign({}, post.reactions, { like });
        }
        if (typeof post.shareCount !== 'number' && typeof post.shares === 'number') post.shareCount = post.shares;
        if (typeof post.shares !== 'number' && typeof post.shareCount === 'number') post.shares = post.shareCount;
        if (typeof post.repostCount !== 'number' && typeof post.reposts === 'number') post.repostCount = post.reposts;
        if (typeof post.reposts !== 'number' && typeof post.repostCount === 'number') post.reposts = post.repostCount;
        if (typeof post.bookmarkCount !== 'number' && typeof post.bookmarks === 'number') post.bookmarkCount = post.bookmarks;
        return post;
    }

    function register(postOrPosts, source) {
        const list = Array.isArray(postOrPosts) ? postOrPosts : [postOrPosts];
        let last = null;
        list.forEach(post => {
            if (!post || !post.id) return;
            const prev = store.get(post.id);
            // Merge so a slim object never wipes richer known fields.
            const merged = normalizeCounts(prev ? Object.assign({}, prev, post) : post);
            store.set(post.id, merged);
            last = merged;
        });
        if (last && source !== 'silent') emit(last, source || 'register');
        return last;
    }

    function get(postOrId) { return store.get(idOf(postOrId)) || null; }
    function all() { return Array.from(store.values()); }
    function invalidate(postOrId) { store.delete(idOf(postOrId)); }

    async function refresh(postOrId, opts) {
        const id = idOf(postOrId);
        if (!id) return null;
        const a = api();
        if (!a || typeof a.loadPostById !== 'function') return get(id);
        const fresh = await a.loadPostById(id);
        // Strict refresh (quote open): a null load is a real failure,
        // not a reason to silently serve the slim quoted embed.
        if (!fresh) return opts && opts.strict ? null : get(id);
        return register(fresh, 'refresh');
    }

    // Resolve a supplied object or an ID to a canonical post.
    // refresh: 'if-stale' (default) renders the object immediately and
    // refreshes in the background when it lacks interaction state;
    // 'always' awaits fresh data; 'never' trusts the object/store.
    async function resolve(postOrId, opts) {
        const options = opts || {};
        const mode = options.refresh || 'if-stale';
        let post = null;
        if (postOrId && typeof postOrId === 'object') {
            post = register(postOrId, 'silent');
            const stale = postOrId._fuStale === true ||
                typeof postOrId.likedByMe === 'undefined';
            if (mode === 'always') {
                post = await refresh(post.id, { strict: true });
            } else if (mode === 'if-stale' && stale && options.awaitRefresh) {
                post = await refresh(post.id) || post;
            } else if (mode === 'if-stale' && stale) {
                refresh(post.id).catch(() => {});
            }
            return post;
        }
        post = get(postOrId);
        if (post && mode !== 'always') {
            if (mode === 'if-stale') refresh(post.id).catch(() => {});
            return post;
        }
        return refresh(postOrId, { strict: mode === 'always' });
    }

    // Apply an engagement patch (counts / liked / bookmarked / shared /
    // reposted / comments) and sync all instances + listeners.
    function patch(postOrId, changes, source) {
        const id = idOf(postOrId);
        const prev = store.get(id) || (postOrId && typeof postOrId === 'object' ? postOrId : { id });
        const next = normalizeCounts(Object.assign({}, prev, changes || {}));
        store.set(id, next);
        emit(next, source || 'patch');
        return next;
    }

    function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

    window.FreeUpperPostData = {
        register, get, all, invalidate, refresh, resolve, patch, on,
        _setApi(a) { apiOverride = a; },
        _store: store,
    };
})();


/* ===== post-engagement.js ===== */
// FreeUpper Post System — engagement controller (Phase 4a).
// Owns like / bookmark / share / repost / follow / comment-open /
// media-open / author / hashtag / link handling for every consumer
// surface. Defaults run over PostsAPI + AuthUser + Router; a host page
// may inject richer policy (e.g. Home's share modal / explore sheet)
// through FreeUpperPostSystem.init({ engagements: {...} }) — injection
// is optional, never required for the system to work standalone.
(function () {
    'use strict';
    let hooks = {};
    const pending = new Set();
    const data = () => window.FreeUpperPostData;
    const api = () => window.PostsAPI || null;
    const notify = (msg, type) => {
        if (hooks.notify) return hooks.notify(msg, type);
        if (window.FreeUpperPostSystem && window.FreeUpperPostSystem._toast) {
            return window.FreeUpperPostSystem._toast(msg, type);
        }
    };
    const requireAuth = fn => {
        if (window.AuthUser && window.AuthUser.requireAuth) return window.AuthUser.requireAuth(fn);
        notify('Please sign in', 'o');
    };


    // ─── ENGAGEMENT FX (Mia's chosen animations, v2.5.21) ──────────
    // Like = "Sparkle Burst" (gold/red four-point sparkles), bookmark
    // = "Sparkle Save" (gold/purple sparkles) + the exact demo toast
    // Mia specified. Owned here so every consumer surface (Home,
    // Search, Notifications, Profile Notes, fullscreen viewer) shows
    // the identical reaction; Home's injected handlers call fx too.
    const SPARKLE_PATH = 'M12 2l2.2 7.8L22 12l-7.8 2.2L12 22l-2.2-7.8L2 12l7.8-2.2z';
    const BOOKMARK_PATH = 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z';
    const reducedMotion = () => !!(window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function sparkleBurst(el, colors) {
        if (!el || reducedMotion()) return;
        const wrap = el.querySelector('.heart-icon-wrap, .bookmark-icon-wrap') || el;
        // Rapid taps never stack: clear any in-flight burst first.
        wrap.querySelectorAll('.fu-sparkle').forEach(n => n.remove());
        for (let i = 0; i < 12; i++) {
            const p = document.createElement('span');
            p.className = 'fu-sparkle';
            const angle = (Math.PI * 2 * i / 12) - Math.PI / 2;
            const dist = 30 + Math.random() * 14;
            const size = 9 + Math.random() * 7;
            p.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${colors[i % colors.length]}"><path d="${SPARKLE_PATH}"/></svg>`;
            p.style.setProperty('--fu-sx', Math.cos(angle) * dist + 'px');
            p.style.setProperty('--fu-sy', Math.sin(angle) * dist + 'px');
            p.style.setProperty('--fu-sr', (Math.random() * 90 - 45) + 'deg');
            wrap.appendChild(p);
            setTimeout(() => p.remove(), 800);
        }
    }

    function popIcon(el, cls) {
        if (!el || reducedMotion()) return;
        el.classList.remove(cls);
        void el.offsetWidth;
        el.classList.add(cls);
        setTimeout(() => el.classList.remove(cls), 650);
    }

    // Animate every rendered instance of this post's like button.
    function animateLike(postId, willLike) {
        if (!willLike) return; // unlike: gentle outline return, no burst
        document.querySelectorAll(
            `[data-post-reactions="${postId}"] .reaction-btn, [data-post-id="${postId}"] .reaction-btn`)
            .forEach(btn => { popIcon(btn, 'fu-like-pop'); sparkleBurst(btn, ['#f59e0b', '#e0245e']); });
    }

    function animateBookmark(postId, willSave) {
        if (!willSave) return; // unbookmark: no sparkles
        document.querySelectorAll(`[data-bookmark="${postId}"], #single-bookmark-${postId}`)
            .forEach(el => { popIcon(el, 'fu-bookmark-pop'); sparkleBurst(el, ['#f59e0b', '#7c3aed']); });
    }

    // The exact bookmark toast from Mia's approved demo — dark pill,
    // gold filled bookmark icon, slide-up spring, above the pill nav.
    // One singleton element: repeated saves never stack toasts.
    function bookmarkToast(saved) {
        let el = document.getElementById('fu-bookmark-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'fu-bookmark-toast';
            el.className = 'fu-bookmark-toast';
            el.setAttribute('role', 'status');
            el.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="#fbbf24" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${BOOKMARK_PATH}"/></svg><span></span>`;
            document.body.appendChild(el);
        }
        el.querySelector('span').textContent =
            saved ? 'Saved to your bookmarks' : 'Removed from bookmarks';
        el.classList.remove('show');
        void el.offsetWidth;
        el.classList.add('show');
        clearTimeout(el._fuTimer);
        el._fuTimer = setTimeout(() => el.classList.remove('show'), 2600);
    }

    const fx = { sparkleBurst, animateLike, animateBookmark, bookmarkToast };

    // Engagement sounds (Mia's chosen set, v2.5.23) are owned here so
    // every Post System surface sounds identical, injected host hooks
    // included: this controller sounds (like/bookmark/quote) or
    // prepares (repost) centrally BEFORE any hook runs, and FUSound's
    // per-tap dedupe means a host handler that also sounds can never
    // double-play one tap. Only the turning-on action sounds: unlike /
    // unbookmark / undo-repost / menu-open stay silent, and no sound
    // or preparation happens before authentication is established.
    // Repost is prepared in the trusted tap and played only when the
    // server confirms the repost is active (see ui-sounds.js
    // prepareInteraction); rejection/undo discard it silently. The
    // existing Settings "Interaction sounds" toggle gates everything.
    const sound = type => { try { window.FUSound?.interaction?.(type); } catch (_) {} };
    const signedIn = () => {
        try { const u = window.AuthUser?.getCurrentUser?.(); return !!(u && u.isLoggedIn); }
        catch (_) { return false; }
    };
    const prepareRepostSound = postId => {
        if (!signedIn()) return null;
        try { return window.FUSound?.prepareInteraction?.('repost', postId) || null; }
        catch (_) { return null; }
    };
    const confirmRepostSound = (token, postId) => {
        try { window.FUSound?.confirmInteraction?.(token, postId); } catch (_) {}
    };
    const discardRepostSound = token => {
        try { window.FUSound?.discardInteraction?.(token); } catch (_) {}
    };

    async function toggleLike(postId) {
        if (!postId || pending.has('like:' + postId)) return;
        // Central sound ownership: sound here, before any injected
        // hook, when the canonical post state says this tap turns the
        // like on. Unknown state defers to the handler below (the
        // in-callback fallback / host handler), never a guess.
        const knownLike = data() && data().get(postId);
        if (signedIn() && knownLike && knownLike.likedByMe === false) sound('like');
        if (hooks.toggleLike) return hooks.toggleLike(postId);
        requireAuth(async () => {
            pending.add('like:' + postId);
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.reactions?.like ?? before.likes ?? 0;
            const optimisticLiked = !before.likedByMe;
            if (optimisticLiked) sound('like');
            animateLike(postId, optimisticLiked);
            // Immediate optimistic count/state — no network lag.
            data().patch(postId, { likedByMe: optimisticLiked,
                likes: Math.max(0, beforeCount + (optimisticLiked ? 1 : -1)),
                reactions: Object.assign({}, before.reactions,
                    { like: Math.max(0, beforeCount + (optimisticLiked ? 1 : -1)) }) }, 'like-optimistic');
            try {
                const { liked, count } = await api().toggleLike(postId);
                const post = data().get(postId) || { id: postId, reactions: {} };
                const reactions = Object.assign({}, post.reactions, { like: count });
                data().patch(postId, { likedByMe: liked, reactions, likes: count }, 'like');
            } catch (err) {
                data().patch(postId, { likedByMe: !!before.likedByMe, likes: beforeCount,
                    reactions: Object.assign({}, before.reactions, { like: beforeCount }) }, 'like-rollback');
                notify(err && err.message, 'r');
            }
            finally { pending.delete('like:' + postId); }
        });
    }

    async function toggleBookmark(postId, article) {
        if (!postId || pending.has('bm:' + postId)) return;
        const knownBookmark = data() && data().get(postId);
        if (signedIn() && knownBookmark && knownBookmark.bookmarkedByMe === false) sound('save');
        if (hooks.toggleBookmark) return hooks.toggleBookmark(postId, article);
        requireAuth(async () => {
            pending.add('bm:' + postId);
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.bookmarkCount ?? before.bookmarks ?? 0;
            const optimistic = !before.bookmarkedByMe;
            if (optimistic) sound('save');
            animateBookmark(postId, optimistic);
            data().patch(postId, { bookmarkedByMe: optimistic,
                bookmarkCount: Math.max(0, beforeCount + (optimistic ? 1 : -1)) }, 'bookmark-optimistic');
            try {
                const res = await api().toggleBookmark(postId);
                const bookmarked = typeof res === 'boolean' ? res : !!(res && res.bookmarked);
                const serverCount = res && typeof res.count === 'number' ? res.count
                    : Math.max(0, beforeCount + (bookmarked === !!before.bookmarkedByMe ? 0 : (bookmarked ? 1 : -1)));
                data().patch(postId, { bookmarkedByMe: bookmarked, bookmarkCount: serverCount }, 'bookmark');
                bookmarkToast(bookmarked);
            } catch (err) {
                data().patch(postId, { bookmarkedByMe: !!before.bookmarkedByMe, bookmarkCount: beforeCount }, 'bookmark-rollback');
                notify(err && err.message, 'r');
            }
            finally { pending.delete('bm:' + postId); }
        });
    }

    // ─── CANONICAL SHARE SHEET (one implementation, every consumer) ──
    // Share icon opens this FreeUpper modal sheet on Home, Search,
    // Notes, Notifications and future pages alike; the native
    // iOS/Android sheet appears only via "Share via device". No page
    // supplies its own share modal — a host-provided #share-modal
    // shell is replaced with the canonical markup and wiring.
    let _sharePostId = null;
    let _shareUrl = '';
    function ensureShareSheet() {
        let modal = document.getElementById('share-modal');
        if (modal && modal._fuCanonicalShare) return modal;
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'share-modal';
        }
        modal._fuCanonicalShare = true;
        modal.innerHTML = `<div class="share-sheet">
            <h3>Share post</h3>
            <p class="share-sub">Choose how you'd like to share this</p>
            <div class="share-options">
                <button class="share-option share-notinterested" data-share="notinterested">
                    <span class="share-icon-circle"><svg viewBox="0 0 24 24"><path d="M17.32 4.68A9 9 0 105.32 16.68M4.68 5.32a9 9 0 0012 12"/><line x1="3" y1="3" x2="21" y2="21"/></svg></span>
                    <span>Not interested</span>
                </button>
                <button class="share-option share-copy" data-share="copy">
                    <span class="share-icon-circle"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></span>
                    <span>Copy Link</span>
                </button>
                <button class="share-option share-native" data-share="native">
                    <span class="share-icon-circle"><svg viewBox="0 0 24 24"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg></span>
                    <span>Share via device</span>
                </button>
            </div>
            <button class="share-lock-btn" id="share-edit-btn" style="display:none;">
                <svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L9 17l-4 1 1-4Z"/></svg>
                <span>Edit post</span>
            </button>
            <button class="share-delete-btn" id="share-delete-btn" style="display:none;">
                <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                Delete post
            </button>
            <button class="share-lock-btn" id="share-lock-btn" style="display:none;">
                <svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                <span id="share-lock-lbl">Hide Post</span>
            </button>
            <button class="share-lock-btn" id="share-comments-btn" style="display:none;">
                <svg viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
                <span id="share-comments-lbl">Turn Off Comments</span>
            </button>
            <button class="share-report-btn" id="share-report-btn">
                <svg viewBox="0 0 24 24"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                Report this post
            </button>
            <button class="share-close-btn" id="share-close-btn">Cancel</button>
        </div>`;
        document.body.appendChild(modal);
        if (!modal._fuShareWired) {
            modal._fuShareWired = true;
            modal.addEventListener('click', e => { if (e.target === modal) closeShareSheet(); });
        }
        modal.querySelector('#share-close-btn').addEventListener('click', closeShareSheet);
        modal.querySelectorAll('.share-option').forEach(btn =>
            btn.addEventListener('click', () => handleShareAction(btn.dataset.share)));
        modal.querySelector('#share-report-btn').addEventListener('click', () => reportFromShare(_sharePostId));
        modal.querySelector('#share-edit-btn').addEventListener('click', () => {
            const id = _sharePostId; closeShareSheet();
            (window.FreeUpperScreen?.navigationWindow || window).location.href =
                '/create?edit=' + encodeURIComponent(id);
        });
        modal.querySelector('#share-delete-btn').addEventListener('click', () => deleteFromShare(_sharePostId));
        modal.querySelector('#share-lock-btn').addEventListener('click', () => toggleHideFromShare(_sharePostId));
        modal.querySelector('#share-comments-btn').addEventListener('click', () => toggleCommentsFromShare(_sharePostId));
        return modal;
    }
    function closeShareSheet() {
        const modal = document.getElementById('share-modal');
        if (modal) modal.classList.remove('open');
        document.body.style.overflow = '';
        _sharePostId = null;
        window.dispatchEvent(new CustomEvent('fu:viewer-overlay', { detail: { visible: false } }));
    }
    function recordShare(postId) {
        if (api() && api().recordShare) {
            api().recordShare(postId).then(res => {
                if (res && typeof res.count === 'number') {
                    data().patch(postId, { shares: res.count, shareCount: res.count, sharedByMe: true }, 'share');
                }
            }).catch(() => {});
        }
    }
    function removeCard(postId) {
        document.querySelectorAll('fu-post-card').forEach(card => {
            if (card.postId === postId) { if (card.destroy) card.destroy(); card.remove(); }
        });
    }
    function handleShareAction(action) {
        const postId = _sharePostId;
        if (!postId) return;
        const post = data().get(postId) || { id: postId };
        if (action === 'notinterested') {
            try {
                const hidden = JSON.parse(localStorage.getItem('freeupper_hidden_posts') || '[]');
                if (!hidden.includes(postId)) hidden.push(postId);
                localStorage.setItem('freeupper_hidden_posts', JSON.stringify(hidden));
            } catch (_) {}
            if (window.FreeUpperImpressions?.hide) window.FreeUpperImpressions.hide(postId);
            if (hooks.notInterested) hooks.notInterested(postId);
            removeCard(postId);
            closeShareSheet();
            notify('Post removed from your feed');
            return;
        }
        if (action === 'copy') {
            if (window.Router && !/^https:\/\/[^/]+\/[pv]\/[A-Za-z0-9_-]{6,16}$/.test(_shareUrl || '')) {
                const post = data().get(postId) || { id: postId };
                if (window.Router.resolvePostShareUrl) {
                    Promise.resolve(window.Router.resolvePostShareUrl(post))
                        .then(url => { if (url && _sharePostId === postId) _shareUrl = url; }).catch(() => {});
                }
                notify('Preparing short link. Please try again in a moment.');
                return;
            }
            recordShare(postId);
            const done = () => { closeShareSheet(); notify('Link copied to clipboard 📋'); };
            if (navigator.clipboard) navigator.clipboard.writeText(_shareUrl).then(done).catch(done);
            else done();
            return;
        }
        if (action === 'native') {
            recordShare(postId);
            const title = post.title || 'FreeUpper post';
            if (navigator.share) navigator.share({ title, text: title, url: _shareUrl }).catch(() => {});
            else if (navigator.clipboard) navigator.clipboard.writeText(_shareUrl).then(() => notify('Link copied to clipboard 📋'));
            closeShareSheet();
        }
    }
    function reportFromShare(postId) {
        if (!postId) return;
        closeShareSheet();
        const reasons = ['Spam', 'Harassment or bullying', 'Hate speech', 'Inappropriate content', 'False information', 'Something else'];
        let selected = null;
        const backdrop = document.createElement('div');
        backdrop.className = 'report-modal-backdrop';
        backdrop.innerHTML = `<div class="report-modal"><h3>Report post</h3>${
            reasons.map(r => `<div class="report-reason-option" data-reason="${r}"><span>${r}</span><span class="dot"></span></div>`).join('')
        }<button class="report-modal-submit" disabled>Submit report</button></div>`;
        document.body.appendChild(backdrop);
        requestAnimationFrame(() => backdrop.classList.add('open'));
        const close = () => { backdrop.classList.remove('open'); setTimeout(() => backdrop.remove(), 200); };
        backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
        const submit = backdrop.querySelector('.report-modal-submit');
        backdrop.querySelectorAll('.report-reason-option').forEach(opt => {
            opt.onclick = () => {
                backdrop.querySelectorAll('.report-reason-option').forEach(o => o.classList.remove('selected'));
                opt.classList.add('selected'); selected = opt.dataset.reason; submit.disabled = false;
            };
        });
        submit.onclick = () => {
            if (!selected || !api() || !api().reportPost) return;
            close();
            api().reportPost(postId, selected)
                .then(() => notify('Report submitted. Thank you for helping keep FreeUpper safe.', 'g'))
                .catch(err => notify(err.message || 'Failed to report post', 'r'));
        };
    }
    function deleteFromShare(postId) {
        if (!postId || !api() || !api().deletePost) { notify('Delete is unavailable right now', 'r'); return; }
        if (!confirm('Move this post to Recently Deleted for 7 days? You can restore it or delete it permanently at /recently-deleted.html.')) return;
        api().deletePost(postId).then(() => {
            if (hooks.onDelete) hooks.onDelete(postId);
            removeCard(postId); closeShareSheet(); notify('Post moved to Recently Deleted');
        }).catch(err => notify(err.message || 'Failed to delete post', 'r'));
    }
    async function toggleHideFromShare(postId) {
        const post = data().get(postId);
        if (!post || !api() || !api().toggleHidePost) { notify('Unavailable right now', 'r'); return; }
        const newVal = !post.is_hidden;
        try {
            const res = await api().toggleHidePost(postId, newVal);
            const hidden = res && typeof res.is_hidden === 'boolean' ? res.is_hidden : newVal;
            data().patch(postId, { is_hidden: hidden }, 'hide');
            notify(hidden ? 'Post hidden — only you can see it' : 'Post is visible again', 'g');
            closeShareSheet();
        } catch (err) { notify(err.message || 'Failed to update', 'r'); }
    }
    async function toggleCommentsFromShare(postId) {
        const post = data().get(postId);
        if (!post || !api() || !api().toggleCommentsHidden) { notify('Unavailable right now', 'r'); return; }
        try {
            const res = await api().toggleCommentsHidden(postId, !post.commentsHidden);
            const hidden = res && typeof res.commentsHidden === 'boolean' ? res.commentsHidden : !post.commentsHidden;
            data().patch(postId, { commentsHidden: hidden }, 'comments-hidden');
            notify(hidden ? 'Comments turned off' : 'Comments turned on', 'g');
            closeShareSheet();
        } catch (err) { notify(err.message || 'Failed to update', 'r'); }
    }
    function openShareSheet(postId) {
        const modal = ensureShareSheet();
        _sharePostId = postId;
        const post = data().get(postId) || { id: postId };
        _shareUrl = (window.Router && window.Router.getPostShareUrl)
            ? window.Router.getPostShareUrl(post)
            : location.origin + '/?post=' + encodeURIComponent(postId);
        if (window.Router && window.Router.resolvePostShareUrl) {
            Promise.resolve(window.Router.resolvePostShareUrl(post))
                .then(url => { if (url && _sharePostId === postId) _shareUrl = url; }).catch(() => {});
        }
        const cu = window.AuthUser && window.AuthUser.getCurrentUser ? window.AuthUser.getCurrentUser() : null;
        const isOwner = !!(cu && cu.isLoggedIn && post.user_id === cu.id);
        const show = (id, on) => { const el = modal.querySelector(id); if (el) el.style.display = on ? 'flex' : 'none'; };
        show('#share-edit-btn', isOwner && post.visibility === 'public' && !post.protectedMedia && !post.is_hidden && !post.is_deleted);
        show('#share-delete-btn', isOwner);
        show('#share-report-btn', !isOwner);
        show('#share-lock-btn', isOwner);
        show('#share-comments-btn', isOwner);
        const lockLbl = modal.querySelector('#share-lock-lbl');
        if (lockLbl) lockLbl.textContent = post.is_hidden ? 'Unhide Post' : 'Hide Post';
        const commentsLbl = modal.querySelector('#share-comments-lbl');
        if (commentsLbl) commentsLbl.textContent = post.commentsHidden ? 'Turn On Comments' : 'Turn Off Comments';
        document.body.appendChild(modal); // top of body: above viewer stacking
        modal.classList.add('open');
        document.body.style.overflow = 'hidden';
        window.dispatchEvent(new CustomEvent('fu:viewer-overlay', { detail: { visible: true } }));
    }
    function share(postId) {
        // One canonical sheet everywhere; host share hooks are not
        // consulted for presentation (ownership leak closed).
        if (window.FUSound && window.FUSound.interaction) window.FUSound.interaction('share');
        openShareSheet(postId);
    }

    let _repostPostId = null;
    function ensureRepostSheet() {
        let overlay = document.getElementById('fuRepostOverlay');
        if (overlay) return overlay;
        overlay = document.createElement('div');
        overlay.id = 'fuRepostOverlay';
        overlay.className = 'repost-modal-overlay';
        overlay.innerHTML = `<div class="repost-sheet" role="dialog" aria-modal="true" aria-label="Repost options">
          <div class="repost-sheet-body">
            <button type="button" id="fuRepostDo" class="fu-repost-choice"><span id="fuRepostLabel">Repost</span></button>
            <button type="button" id="fuRepostQuote" class="fu-repost-choice">Quote</button>
            <button type="button" id="fuRepostCancel" class="fu-repost-choice">Cancel</button>
          </div></div>`;
        document.body.appendChild(overlay);
        const close = () => { overlay.classList.remove('open'); document.body.style.overflow = '';
            window.dispatchEvent(new CustomEvent('fu:viewer-overlay', { detail: { visible: false } })); };
        overlay._close = close;
        overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
        overlay.querySelector('#fuRepostCancel').addEventListener('click', close);
        overlay.querySelector('#fuRepostDo').addEventListener('click', () => { const id = _repostPostId; close(); toggleRepost(id); });
        overlay.querySelector('#fuRepostQuote').addEventListener('click', () => {
            const id = _repostPostId; close();
            const goQuote = () => { (window.FreeUpperScreen?.navigationWindow || window).location.href =
                '/create?quote=' + encodeURIComponent(id); };
            // Compose Bubble only for an already signed-in tap; a
            // guest hears nothing before authentication.
            if (signedIn()) { sound('quote'); goQuote(); }
            else requireAuth(goQuote);
        });
        return overlay;
    }
    function repost(postId, source) {
        if (hooks.repost) return hooks.repost(postId, source);
        const overlay = ensureRepostSheet();
        _repostPostId = postId;
        const post = data().get(postId) || {};
        const label = overlay.querySelector('#fuRepostLabel');
        if (label) label.textContent = (post.repostedByMe ?? post.myRepost) ? 'Undo repost' : 'Repost';
        document.body.appendChild(overlay); // top of body: above viewer stacking
        overlay.classList.add('open');
        document.body.style.overflow = 'hidden';
        window.dispatchEvent(new CustomEvent('fu:viewer-overlay', { detail: { visible: true } }));
    }
    async function toggleRepost(postId) {
        requireAuth(async () => {
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.repostCount ?? before.reposts ?? 0;
            const optimistic = !(before.repostedByMe ?? before.myRepost);
            // Prepare inside this trusted tap (requireAuth runs the
            // callback synchronously only when already signed in; a
            // guest deferred past signup gets no token). Bubble Loop
            // itself waits for server confirmation below.
            const repostSound = optimistic ? prepareRepostSound(postId) : null;
            data().patch(postId, { repostedByMe: optimistic, myRepost: optimistic,
                repostCount: Math.max(0, beforeCount + (optimistic ? 1 : -1)),
                reposts: Math.max(0, beforeCount + (optimistic ? 1 : -1)) }, 'repost-optimistic');
            try {
                const res = await api().toggleRepostAPI(postId);
                const reposted = typeof res === 'boolean' ? res : !!(res && (res.reposted ?? res.active));
                const patch = { repostedByMe: reposted };
                if (res && typeof res.count === 'number') { patch.reposts = res.count; patch.repostCount = res.count; }
                if (typeof patch.repostCount !== 'number') {
                    patch.repostCount = Math.max(0, beforeCount + (reposted === !!(before.repostedByMe ?? before.myRepost) ? 0 : (reposted ? 1 : -1)));
                    patch.reposts = patch.repostCount;
                }
                patch.myRepost = reposted;
                data().patch(postId, patch, 'repost');
                if (reposted) confirmRepostSound(repostSound, postId);
                else discardRepostSound(repostSound);
            } catch (err) {
                discardRepostSound(repostSound);
                data().patch(postId, { repostedByMe: !!(before.repostedByMe ?? before.myRepost),
                    myRepost: !!(before.repostedByMe ?? before.myRepost),
                    repostCount: beforeCount, reposts: beforeCount }, 'repost-rollback');
                notify(err && err.message, 'r');
            }
        });
    }

    // Standalone follow via the data service (PostsAPI.toggleFollow);
    // a host handler (Home) still wins when present.
    async function toggleFollow(authorId) {
        const user = (window.AuthUser && window.AuthUser.getCurrentUser)
            ? window.AuthUser.getCurrentUser() : null;
        if (!user || !user.isLoggedIn) {
            if (window.AuthUser && window.AuthUser.openModal) window.AuthUser.openModal('signup');
            else notify('Please sign in to follow', 'o');
            return null;
        }
        if (!api() || !api().toggleFollow || !authorId || authorId === user.id) return null;
        const res = await api().toggleFollow(authorId);
        return typeof res === 'boolean' ? res : !!(res && res.following);
    }

    async function follow(authorId, source) {
        if (hooks.follow) return hooks.follow(authorId, source);
        if (window.__fuHostFollowHandler) {
            return window.__fuHostFollowHandler(
                { stopPropagation() {}, currentTarget: source }, authorId);
        }
        try {
            const following = await toggleFollow(authorId);
            if (following === null) return;
            document.querySelectorAll('.follow-btn[data-user-id="' + authorId + '"], .follow-plus-btn[data-user-id="' + authorId + '"]')
                .forEach(btn => {
                    if (following) btn.outerHTML = '<span class="follow-btn hidden-follow"></span>';
                    else { btn.textContent = 'Follow'; btn.className = 'follow-btn rel-follow'; }
                });
            notify(following ? 'Following ✓' : 'Unfollowed');
        } catch (err) { notify(err && err.message, 'r'); }
    }

    // Card/viewer markup calls these globals inline; provide standalone
    // defaults only when the host page has not defined its own.
    if (typeof window.toggleFollowHandler !== 'function') {
        window.toggleFollowHandler = (event, authorId) => {
            if (event && event.stopPropagation) event.stopPropagation();
            return follow(authorId, event && event.currentTarget);
        };
    }
    if (typeof window.toggleFollowPlusHandler !== 'function') {
        window.toggleFollowPlusHandler = (event, authorId) => {
            if (event && event.stopPropagation) event.stopPropagation();
            return follow(authorId, event && event.currentTarget);
        };
    }

    // Quoted posts open through the Post System in place on the
    // originating surface — never by navigating to Home. The quoted
    // object is registered canonically, then resolved fresh; a
    // failed load leaves the origin untouched and the next tap
    // retries (runtime invalidates the failed entry).
    let _quotePending = false;
    async function quoteOpen(detail) {
        const d = detail || {};
        const quotedId = d.quotedPostId || (d.quotedPost && d.quotedPost.id);
        if (!quotedId || _quotePending) return null;
        if (d.quotedPost && d.quotedPost.id) data().register(d.quotedPost, 'silent');
        _quotePending = true;
        const source = d.source || null;
        if (source) source.setAttribute('aria-busy', 'true');
        try {
            const nested = !!(source && source.closest && source.closest('#explore-fullscreen'));
            const result = await window.FreeUpperPostSystem.open(quotedId, {
                comments: true, surface: d.surface, returnFocus: source,
                refresh: 'always', nested,
            });
            if (!result) notify('This post is unavailable or private — tap again to retry', 'o');
            return result;
        } catch (err) {
            notify('This post is unavailable or private — tap again to retry', 'o');
            return null;
        } finally {
            _quotePending = false;
            if (source) source.removeAttribute('aria-busy');
        }
    }
    function commentOpen(postId, source, surface) {
        if (hooks.commentOpen) return hooks.commentOpen(postId, source);
        return window.FreeUpperPostSystem.open(postId, { comments: true, surface, returnFocus: source });
    }
    function mediaOpen(postId, mediaIndex, source, surface) {
        if (hooks.mediaOpen) return hooks.mediaOpen(postId, mediaIndex, source);
        return window.FreeUpperPostSystem.open(postId, { mediaIndex: mediaIndex || 0, surface, returnFocus: source });
    }
    function authorOpen(authorId) {
        if (hooks.authorOpen) return hooks.authorOpen(authorId);
        if (authorId && window.Router && window.Router.openProfile) window.Router.openProfile(authorId);
    }
    function hashtagOpen(tag) {
        if (hooks.hashtagOpen) return hooks.hashtagOpen(tag);
        if (tag && window.Router && window.Router.openHashtag) window.Router.openHashtag(tag);
    }
    function linkOpen(url) {
        if (hooks.linkOpen) return hooks.linkOpen(url);
        if (url) window.open(url, '_blank', 'noopener');
    }
    function repostOpen(postId) {
        if (hooks.repostOpen) return hooks.repostOpen(postId);
    }


    // Show more/less is owned by the shared Post System: the card
    // emits fu:content-toggle and this controller expands/collapses
    // in place on whichever surface mounted the card. No page
    // (Home foryou.js included) provides its own handler.
    function contentToggle(detail) {
        const d = detail || {};
        const btn = d.source;
        const root = d.article || (btn && btn.closest('article, fu-post-card, .single-post-container'));
        if (!btn || !root) return;
        const pid = d.postId;
        const pv = root.querySelector('.preview-text-' + pid) || btn.previousElementSibling?.previousElementSibling;
        const fl = root.querySelector('.full-text-' + pid) || btn.previousElementSibling;
        if (!pv || !fl) return;
        const scrollRoot = d.surface && d.surface.scrollRoot;
        const scroller = scrollRoot && scrollRoot.nodeType === 1 ? scrollRoot : null;
        const beforeTop = root.getBoundingClientRect().top;
        const expanding = fl.classList.contains('hidden');
        pv.classList.toggle('hidden', expanding);
        fl.classList.toggle('hidden', !expanding);
        const label = expanding ? 'Show less' : 'Show more';
        btn.textContent = window.fuT ? window.fuT(label) : label;
        btn.setAttribute('aria-expanded', expanding ? 'true' : 'false');
        const delta = root.getBoundingClientRect().top - beforeTop;
        if (delta) { if (scroller) scroller.scrollTop += delta; else window.scrollBy(0, delta); }
    }

    const HANDLERS = {
        'fu:quote-open': d => quoteOpen(d),
        'fu:like': d => toggleLike(d.postId),
        'fu:bookmark': d => toggleBookmark(d.postId, d.article),
        'fu:share': d => share(d.postId),
        'fu:repost': d => repost(d.postId, d.source),
        'fu:comment-open': d => commentOpen(d.postId, d.source, d.surface),
        'fu:follow': d => follow(d.authorId, d.source),
        'fu:author-open': d => authorOpen(d.authorId),
        'fu:repost-open': d => repostOpen(d.postId),
        'fu:media-open': d => mediaOpen(d.postId, d.mediaIndex, d.source, d.surface),
        'fu:link-open': d => linkOpen(d.url),
        'fu:hashtag-open': d => hashtagOpen(d.hashtag),
        'fu:content-toggle': d => contentToggle(d),
    };

    // Attach default handling to a container (or document). Cards emit
    // bubbling fu:* intents; the controller is the single handler.
    function attach(root) {
        const target = root || document;
        Object.entries(HANDLERS).forEach(([type, handler]) => {
            target.addEventListener(type, event => {
                if (event._fuEngagementHandled) return;
                event._fuEngagementHandled = true;
                handler(event.detail || {});
            });
        });
        // Legacy fallback cards: Home's createPostCard falls back to the
        // render-shim HTML string only when FreeUpperPostCard.create()
        // returns null, which happens only when Custom Elements are
        // unavailable (defineElements() false). That plain <article> has
        // no element to emit fu:content-toggle, so the shared controller
        // also owns a direct .read-more-btn click for any card rendered
        // outside <fu-post-card>. Component cards are excluded here —
        // they already emitted the intent above, so no double toggle.
        // No page (Home included) provides its own Show more handler.
        target.addEventListener('click', event => {
            if (event._fuContentToggleHandled) return;
            const btn = event.target && event.target.closest
                ? event.target.closest('.read-more-btn') : null;
            if (!btn || btn.closest('fu-post-card')) return;
            const article = btn.closest('article, .single-post-container');
            if (!article) return;
            event._fuContentToggleHandled = true;
            event.stopPropagation();
            contentToggle({
                source: btn,
                article,
                postId: article.dataset ? article.dataset.postId : null,
            });
        }, true); // capture: beat page container tap-to-open handlers
        return target;
    }

    window.FreeUpperPostEngagement = {
        attach, toggleLike, toggleBookmark, share, repost, follow, fx,
        prepareRepostSound, confirmRepostSound, discardRepostSound, toggleRepost,
        quoteOpen, openShareSheet, closeShareSheet,
        commentOpen, mediaOpen, authorOpen, hashtagOpen, linkOpen, contentToggle,
        _setHooks(h) { hooks = h || {}; },
    };
})();


/* ===== post-viewer.js ===== */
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


/* ===== post-runtime.js ===== */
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
