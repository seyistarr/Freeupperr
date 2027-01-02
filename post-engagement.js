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
