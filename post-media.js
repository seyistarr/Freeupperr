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
                            <video src="${item.url}" playsinline webkit-playsinline="true" muted preload="metadata" onloadeddata="this.closest('.ig-video-wrap')?.querySelector('.video-loading-overlay')?.classList.add('hide')" onplaying="this.closest('.ig-video-wrap')?.querySelector('.video-loading-overlay')?.classList.add('hide')"></video>
                            <div class="video-loading-overlay"><div class="spinner"></div></div>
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
    let _inlineObserver = null;
    let _inlinePlaying = null;
    let _inlineScrollRoot = null;
    const _inlineObserved = new Set();
    function _makeInlineObserver() {
        if (typeof IntersectionObserver === 'undefined') return null;
        return new IntersectionObserver(entries => {
            entries.forEach(entry => {
                const vid = entry.target;
                if (!vid.isConnected) { _inlinePause(vid); _inlineObserved.delete(vid); return; }
                const visible = entry.isIntersecting && entry.intersectionRatio >= 0.6;
                if (visible) {
                    if (_inlinePlaying && _inlinePlaying !== vid) _inlinePause(_inlinePlaying);
                    if (_inlinePlaying !== vid) _inlinePlay(vid);
                } else if (!entry.isIntersecting || entry.intersectionRatio === 0) {
                    _inlinePause(vid);
                }
            });
        }, { threshold: [0, 0.6, 1], root: _inlineScrollRoot || null, rootMargin: '0px 0px -10% 0px' });
    }
    // The consuming page's actual scroller (e.g. Search #mainScroll)
    // is the observer root, so visibility is judged inside that
    // container — not the document window. Owned here; pages only
    // declare the container through init/mount options.
    function setInlineScrollRoot(rootEl) {
        const el = typeof rootEl === 'string' ? document.querySelector(rootEl) : rootEl;
        if (!el || el === _inlineScrollRoot) return;
        _inlineScrollRoot = el;
        if (_inlineObserver) _inlineObserver.disconnect();
        _inlineObserver = _makeInlineObserver();
        if (_inlineObserver) _inlineObserved.forEach(vid => {
            if (vid.isConnected) _inlineObserver.observe(vid); else _inlineObserved.delete(vid);
        });
    }
    function _inlinePause(vid) {
        if (!vid) return;
        vid.dataset.shouldPlay = '0';
        try { (vid.plyr || vid).pause(); } catch (_) {}
        if (_inlinePlaying === vid) _inlinePlaying = null;
    }
    function _inlinePlay(vid) {
        if (!vid) return;
        vid.muted = true;
        vid.dataset.shouldPlay = '1';
        if (vid.preload === 'none') vid.preload = 'metadata';
        const p = (vid.plyr || vid).play();
        if (p && p.catch) p.catch(() => {});
        _inlinePlaying = vid;
    }
    function initInlineMedia(root, opts) {
        const scope = root || document;
        if (opts && opts.scrollRoot) setInlineScrollRoot(opts.scrollRoot);
        if (!scope.querySelectorAll) {
            if (scope.tagName === 'VIDEO') initInlineMedia(scope.parentElement || document);
            return;
        }
        initAllMediaScrollRows(scope);
        const videos = scope.querySelectorAll(
            '.ig-video-wrap video, .video-container video, .media-scroll-row video, ' +
            '[data-fu-inline-video], .fu-protected-media-placeholder video');
        videos.forEach(vid => {
            if (!vid._fuErrorWired) {
                vid._fuErrorWired = true;
                vid.addEventListener('error', () => {
                    const overlay = vid.closest('.ig-video-wrap')?.querySelector('.video-loading-overlay');
                    if (overlay) overlay.classList.add('hide');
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
                vid.dataset.plyrInit = 'true'; setupPlyrPlayer(vid);
            }
        });
        if (typeof IntersectionObserver === 'undefined') return;
        if (!_inlineObserver) _inlineObserver = _makeInlineObserver();
        videos.forEach(vid => {
            if (!vid._fuInlineObserved) {
                vid._fuInlineObserved = true;
                _inlineObserved.add(vid);
                _inlineObserver.observe(vid);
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
                initInlineMedia(node);
            }
        });
    }
    function pauseInlineMedia(root) {
        (root || document).querySelectorAll('video').forEach(_inlinePause);
    }
    function releaseInlineMedia(root) {
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('video').forEach(vid => {
            _inlinePause(vid);
            if (_inlineObserver && vid._fuInlineObserved) _inlineObserver.unobserve(vid);
            vid._fuInlineObserved = false;
            _inlineObserved.delete(vid);
        });
    }

    window.FreeUpperPostBuilders = Object.assign(window.FreeUpperPostBuilders || {}, {
        ytState, ytInfo, ytWindows, ytPostMessage, updateYtProgressUI, _updateMuteBadge,
        _showYtPauseIcon, toggleYtControls, initYtListener, seekYoutube, setupPlyrPlayer,
        isYouTubeUrl, extractYouTubeId, getMediaItems, buildMediaHTML,
        initMediaScrollRow, initAllMediaScrollRows, initInlineMedia, pauseInlineMedia,
        releaseInlineMedia, setInlineScrollRoot
    });
    window.FreeUpperPostMedia = {
        initInline: initInlineMedia, pauseInline: pauseInlineMedia,
        releaseInline: releaseInlineMedia, setScrollRoot: setInlineScrollRoot,
        get scrollRoot() { return _inlineScrollRoot; }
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
