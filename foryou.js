// foryou.js — FreeUpper "For You" feed tab module
// Depends on accessor functions exposed by the main script:
// window.getCurrentUser, window.escapeHtml, window.getAllPosts,
// window.getHiddenPostsSet, window.getBlockedSet, window.getCategoryFilter,
// window.getSortMethod, window.getSearchQuery, window.shouldShuffleHomeOnce,
// window.getFeedShuffleSeed, window.getFollowingSet, window.toggleFollowUser,
// window.getRelationshipState, window.relLabel, window.getMediaItems,
// window.buildRepostBanner, window.buildMediaHTML, window.buildFollowButton,
// window.buildFollowPlusButton, window.renderPostTitle, window.buildContentBlockHTML,
// window.buildActionsRow, window.truncateName, window.formatRelativeTime,
// window.formatCount, window.initPlayers, window.toggleReaction, window.toggleBookmarkUI,
// window.openShareModal, window.triggerRepostFromFeed, window.openRepostersSheet,
// window.openExplorePost, window.openGalleryLightbox, window.openInAppWebView,
// window.spawnRipple, window.haptic, window.showToast, window.getVerifiedBadgeHTML,
// window.getAuthorFromProfile, window.Router, window.FreeUpperAlgorithm, window.FreeUpperFeed
(function () {
    'use strict';

    const UCK = 'freeupper_user_categories';
    const PAGE_SIZE = 5;

    // ─── LOCAL STATE ──────────────────────────────────────────────
    let feedPage = 1;
    let observer = null, sentinel = null, loader = null;
    let isTogglingContent = false;
    let isLoadingMore = false;
    let lastDoubleTapTime = 0;
    let openPostTimer = null;
    // Algorithm v6 session snapshot: once a post has a position in
    // this feed session, later renders/interactions must not move it.
    let rankedSnapshot = null;
    let rankedSnapshotKey = '';
    let fallbackSessionId = 'foryou-' + Date.now().toString(36);

    function shuffleArray(arr) {
        const a = [...arr];
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }

    function hashStr(s) {
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
        return Math.abs(h);
    }

    function getUserCategories() {
        const r = localStorage.getItem(UCK);
        return r ? JSON.parse(r) : [];
    }

    // ─── ALGORITHM V6 RANKING ────────────────────────────────────────
    function getRankingOptions(currentUser, hiddenPostsSet, blockedSet) {
        const feedOptions = (window.FreeUpperFeed && typeof window.FreeUpperFeed.getRankingOptions === 'function')
            ? window.FreeUpperFeed.getRankingOptions()
            : {};
        return Object.assign({}, feedOptions, {
            viewerId: (currentUser && currentUser.id) || feedOptions.viewerId || null,
            sessionId: feedOptions.sessionId || fallbackSessionId,
            followingIds: window.getFollowingSet ? window.getFollowingSet() : (feedOptions.followingIds || new Set()),
            blockedIds: blockedSet,
            hiddenIds: hiddenPostsSet
        });
    }

    function profileSignature(profile, currentUser, sessionId) {
        // Identity + profile-loaded state only. Interest strengths
        // change as the user interacts; including them here would
        // rebuild the snapshot and move visible posts mid-session.
        // Learned changes apply to appended posts and the next refresh.
        return [
            (currentUser && currentUser.id) || 'guest',
            (profile && profile.id) || 'no-profile',
            sessionId || ''
        ].join('|');
    }

    // Rank the visible For You feed through a stable snapshot.
    // New candidates are ranked among themselves and appended to the
    // unseen tail; existing positions never move during the session.
    function rankForYou(posts, currentUser, hiddenPostsSet, blockedSet, useSnapshot) {
        const profile = window.FreeUpperFeed.getProfile();
        const creatorScores = window.FreeUpperFeed.getCreatorScores
            ? window.FreeUpperFeed.getCreatorScores()
            : new Map();
        const options = getRankingOptions(currentUser, hiddenPostsSet, blockedSet);
        const algorithm = window.FreeUpperAlgorithm;

        if (!useSnapshot || typeof algorithm.createSnapshot !== 'function') {
            return algorithm.rank(posts, profile, creatorScores, options);
        }

        const key = profileSignature(profile, currentUser, options.sessionId);
        if (!rankedSnapshot || rankedSnapshotKey !== key) {
            rankedSnapshot = algorithm.createSnapshot(posts, profile, creatorScores, options);
            rankedSnapshotKey = key;
        } else if (typeof algorithm.appendToSnapshot === 'function') {
            // A post the viewer published after this snapshot was taken
            // goes on top; everything else joins the tail.
            const known = new Set(rankedSnapshot.postIds);
            const since = Date.parse(rankedSnapshot.createdAt);
            const mine = posts.filter(post => !known.has(post.id) &&
                post.user_id === options.viewerId &&
                Date.parse(post.timestamp || post.created_at || post.date) >= since);
            rankedSnapshot.posts.unshift(...mine);
            rankedSnapshot.postIds.unshift(...mine.map(post => post.id));
            algorithm.appendToSnapshot(rankedSnapshot, posts, profile, creatorScores, options);
        }

        // Return current post objects (fresh counters/state) in the
        // snapshot's frozen order, dropping anything now ineligible.
        const currentById = new Map(posts.map(post => [post.id, post]));
        return rankedSnapshot.postIds
            .map(id => currentById.get(id))
            .filter(Boolean);
    }

    // ─── FILTER / SORT ───────────────────────────────────────────────
    function getFilteredSortedPosts() {
        const currentUser = window.getCurrentUser();
        const hiddenPostsSet = window.getHiddenPostsSet();
        const blockedSet = window.getBlockedSet();
        const currentCategoryFilter = window.getCategoryFilter();
        const searchQuery = window.getSearchQuery();
        const currentSortMethod = window.getSortMethod();

        let p = [...window.getAllPosts()];
        p = p.filter(post => !hiddenPostsSet.has(post.id));
        p = p.filter(post => !blockedSet.has(post.user_id));
        p = p.filter(post => {
            if (post.user_id === currentUser.id) return true;
            if (post.is_hidden) return false;
            const profile = post.profile || {};
            return !profile.is_private;
        });
        if (currentCategoryFilter) p = p.filter(p => p.category === currentCategoryFilter);
        if (searchQuery) {
            const q = searchQuery.toLowerCase();
            p = p.filter(p => p.title.toLowerCase().includes(q) || (p.content || '').toLowerCase().includes(q) ||
                (p.description || '').toLowerCase().includes(q) || (p.tags && p.tags.some(t => t.toLowerCase().includes(q))));
        }
        if (currentSortMethod === 'trending') p.sort((a, b) => (b.views || 0) - (a.views || 0));
        else if (currentSortMethod === 'foryou') {
            if (window.shouldShuffleHomeOnce()) {
                p = shuffleArray(p);
                // Freeze the shuffled order so the next render keeps it.
                const options = getRankingOptions(currentUser, hiddenPostsSet, blockedSet);
                const profile = window.FreeUpperFeed && window.FreeUpperFeed.getProfile();
                rankedSnapshot = {
                    createdAt: new Date().toISOString(),
                    posts: p.slice(),
                    postIds: p.map(post => post.id)
                };
                rankedSnapshotKey = profileSignature(profile, currentUser, options.sessionId);
            } else if (window.FreeUpperAlgorithm && window.FreeUpperFeed) {
                // Search/category views rank directly so they do not
                // pollute the main feed snapshot.
                const useSnapshot = !searchQuery && !currentCategoryFilter;
                p = rankForYou(p, currentUser, hiddenPostsSet, blockedSet, useSnapshot);
            } else {
                const uc = getUserCategories();
                const seed = window.getFeedShuffleSeed();
                const jitter = new Map(p.map(post => [post.id, ((hashStr(post.id + seed) % 1000) / 1000) * 0.25]));
                p.sort((a, b) => {
                    const score = p => {
                        const ah = (Date.now() - new Date(p.timestamp || p.date)) / 36e5;
                        const commentCount = Array.isArray(p.comments) ? p.comments.filter(c => c.approved !== false).length : (p.comments || 0);
                        const eg = (p.views || 0) + ((p.reactions?.like ?? p.likes ?? 0) * 2) + (commentCount * 2);
                        return (eg / Math.pow(ah + 2, 1.5)) * (1 + (jitter.get(p.id) || 0));
                    };
                    return (score(b) * (uc.includes(b.category) ? 1.4 : 1)) - (score(a) * (uc.includes(a.category) ? 1.4 : 1));
                });
            }
        } else p.sort((a, b) => new Date(b.timestamp || b.date) - new Date(a.timestamp || a.date));
        return p;
    }

    // ─── RENDER ──────────────────────────────────────────────────────
    function renderFeedContainer() {
        const ps = getFilteredSortedPosts();
        const searchQuery = window.getSearchQuery();
        const currentCategoryFilter = window.getCategoryFilter();
        const hf = searchQuery || currentCategoryFilter;
        const hh = hf ?
            `<div class="mb-4 px-4 pt-3"><h1 class="text-xl font-heading font-bold" style="color:var(--text);">${searchQuery ? 'Search results' : currentCategoryFilter}</h1><p class="text-sm" style="color:var(--muted);">${ps.length} post(s)</p></div>` :
            '';
        return `<div class="max-w-2xl mx-auto"><div>${hh}</div><div id="feed-container" class="px-0"></div></div>`;
    }

    function renderSkeletons(c = 3) {
        let h = '';
        for (let i = 0; i < c; i++) h +=
            `<div class="skeleton-post"><div class="flex gap-3" style="padding:0 16px;align-items:flex-start;">
                <div class="skeleton skeleton-avatar"></div>
                <div style="flex:1;min-width:0;">
                    <div class="skeleton skeleton-line" style="width:35%;height:10px"></div>
                    <div class="skeleton skeleton-title"></div>
                    ${i === 0 ? '<div class="skeleton skeleton-image"></div>' : ''}
                    <div class="skeleton skeleton-line" style="width:100%"></div>
                    <div class="skeleton skeleton-line" style="width:60%;margin-bottom:0"></div>
                    <div class="skeleton skeleton-reactions"></div>
                </div>
            </div></div>`;
        return h;
    }

    function getSentinel() {
        if (!sentinel) { sentinel = document.createElement('div'); sentinel.id = 'sentinel'; sentinel.style.height = '1px'; }
        return sentinel;
    }

    function getLoader() {
        if (!loader) {
            loader = document.createElement('div');
            loader.id = 'feed-loader';
            loader.className = 'hidden';
            loader.innerHTML = '<div style="text-align:center;padding:20px;"><div class="spinner" style="margin:0 auto;"></div></div>';
        }
        return loader;
    }

    function setupSentinel() {
        const co = document.getElementById('feed-container');
        if (co && !co.contains(getSentinel())) co.appendChild(getSentinel());
        const l = getLoader();
        if (co && !co.contains(l)) co.insertBefore(l, getSentinel());
    }

    function setupInfiniteScroll() {
        if (observer) observer.disconnect();
        observer = new IntersectionObserver(es => {
            if (isTogglingContent || isLoadingMore) return;
            if (es[0].isIntersecting) loadMorePosts();
        }, { root: null, rootMargin: '200px', threshold: 0 });
        observer.observe(getSentinel());
    }

    // ─── POST CARDS (post system Phase 2) ────────────────────────────
    // Home creates <fu-post-card> elements (Profile Notes mounts the
    // standalone Post System directly); the render
    // shim remains for compatibility and as a fallback if an older
    // cached post-card.js has not registered the element yet.
    const buildPostHTML = (...args) => window.FreeUpperPostCard.render(...args);
    function createPostCard(post, index) {
        const card = window.FreeUpperPostCard.create
            ? window.FreeUpperPostCard.create(post, index, { mode: 'full' })
            : null;
        if (card) return card;
        const t = document.createElement('template');
        t.innerHTML = buildPostHTML(post, index).trim();
        return t.content.firstElementChild;
    }

    // ─── FEED LOAD / PAGINATE ────────────────────────────────────────
    // Content-first (L1): posts already in memory render immediately
    // and synchronously — no skeleton, no animation-frame flash on
    // tab switch / refresh / return. A skeleton appears only when
    // genuinely empty and still awaiting the first response, after a
    // delay so fast loads never flash grey. Error is distinct from
    // a genuine empty success, and a failed refresh keeps retained
    // posts visible under an error/retry banner.
    let skeletonTimer = null;
    function feedStatus() {
        return typeof window.getHomeFeedStatus === 'function' ? window.getHomeFeedStatus() : 'ready';
    }
    function errorBannerHTML() {
        return `<div class="flex items-center justify-between gap-3" style="margin:12px 16px;padding:12px 14px;border:1px solid var(--brd);border-radius:14px;background:var(--bg3);">
            <p class="text-sm" style="color:var(--text);">Couldn't refresh your feed. Showing posts already loaded.</p>
            <button type="button" class="text-sm font-bold" style="color:var(--p,#8b5cf6);flex-shrink:0;" onclick="window.retryHomeFeed && window.retryHomeFeed()">Retry</button>
        </div>`;
    }
    function errorStateHTML() {
        return `<div class="flex flex-col items-center justify-center py-20 text-center" style="padding-left:16px;padding-right:16px;">
            <p class="text-sm" style="color:var(--muted);">Couldn't load your feed. Check your connection and try again.</p>
            <button type="button" class="text-sm font-bold" style="margin-top:14px;padding:10px 22px;border-radius:999px;background:var(--p,#8b5cf6);color:#fff;" onclick="window.retryHomeFeed && window.retryHomeFeed()">Retry</button>
        </div>`;
    }
    function loadInitialFeed() {
        feedPage = 1;
        isLoadingMore = false;
        if (observer) observer.disconnect();
        if (skeletonTimer) { clearTimeout(skeletonTimer); skeletonTimer = null; }
        const co = document.getElementById('feed-container');
        if (!co) return;
        const ps = getFilteredSortedPosts();
        if (ps.length === 0) {
            const status = feedStatus();
            const hasAnyPosts = window.getAllPosts().length > 0;
            if (status === 'error' && !hasAnyPosts) {
                co.innerHTML = errorStateHTML();
                return;
            }
            if (status === 'loading' && !hasAnyPosts) {
                // Genuinely empty, first response pending: blank
                // briefly, skeleton only past the delay threshold.
                co.innerHTML = '';
                skeletonTimer = setTimeout(() => {
                    skeletonTimer = null;
                    if (document.getElementById('feed-container') !== co) return;
                    if (feedStatus() !== 'loading' || window.getAllPosts().length) return;
                    co.innerHTML = renderSkeletons(3);
                }, 300);
                return;
            }
            co.innerHTML = '<div class="flex flex-col items-center justify-center py-20 text-center"><p class="text-sm" style="color:var(--muted);">No posts yet. Create your first post!</p></div>';
            return;
        }
        const fb = ps.slice(0, PAGE_SIZE);
        co.innerHTML = '';
        if (feedStatus() === 'error') {
            const banner = document.createElement('div');
            banner.innerHTML = errorBannerHTML();
            co.appendChild(banner.firstElementChild);
        }
        fb.forEach((p, i) => {
            if (i === 2) {
                const slot = document.createElement('div');
                slot.id = 'suggested-people-slot';
                co.appendChild(slot);
            }
            co.appendChild(createPostCard(p, i));
        });
        if (fb.length <= 2) {
            const slot = document.createElement('div');
            slot.id = 'suggested-people-slot';
            co.appendChild(slot);
        }
        fillSuggestedPeopleSlot();
        requestAnimationFrame(() => {
            if (document.getElementById('feed-container') !== co) return;
            window.initPlayers(co);
            setupSentinel();
            setupInfiniteScroll();
            setupPostEventDelegation(co);
            window._currentFeedPosts = ps;
            window.IndexRender?.rescan();
        });
    }

    function loadMorePosts() {
        if (isLoadingMore) return;
        const ps = window._currentFeedPosts || getFilteredSortedPosts();
        const start = feedPage * PAGE_SIZE, nb = ps.slice(start, start + PAGE_SIZE);
        if (nb.length === 0) { if (observer && sentinel) observer.unobserve(sentinel); return; }
        isLoadingMore = true;
        const co = document.getElementById('feed-container'), s = getSentinel();
        nb.forEach((p, i) => co.insertBefore(createPostCard(p, start + i), s));
        requestAnimationFrame(() => {
            window.initPlayers(co);
            feedPage++;
            isLoadingMore = false;
            window.IndexRender?.rescan();
        });
    }

    // ─── EVENT DELEGATION (single listener on #feed-container) ──────
    // Phase 2: <fu-post-card> emits fu:* intent events; they are wired
    // here to the same existing handlers, so optimistic UI, animations
    // and PostsAPI calls are unchanged. The click handler below keeps
    // ripple, double-tap-to-like and tap-to-open behaviour.
    // Phase 4a: fu:* intents are handled once by the standalone
    // engagement controller (post-engagement.js, attached by the
    // runtime); Home only injects policy hooks via consumer config.
    function setupPostEventDelegation(container) {
        container.removeEventListener('click', handlePostClick);
        container.addEventListener('click', handlePostClick);
    }

    function handlePostClick(e) {
        const t = e.target;
        const article = t.closest('.feed-post');
        if (!article) return;
        const pid = article.dataset.postId;
        if (!pid) return;

        if (openPostTimer) { clearTimeout(openPostTimer); openPostTimer = null; }

        if (t.closest('.plyr__controls') || t.closest('.plyr__control--overlaid')) return;

        const actionEl = t.closest('.post-actions-row > *');
        if (actionEl) window.spawnRipple(actionEl, e);

        // Component cards already emitted a fu:* intent for this tap and
        // the wired handler above ran; do not handle it twice. The
        // branches below remain for fallback (non-component) cards.
        if (e._fuHandled) return;

        if (t.closest('.reaction-btn')) { e.stopPropagation(); window.toggleReaction(pid); return; }
        if (t.closest('.bookmark-badge')) { e.stopPropagation(); window.toggleBookmarkUI(article); return; }
        if (t.closest('.share-btn')) {
            e.stopPropagation();
            const btn = t.closest('.share-btn');
            const postId = btn.dataset.sharePost || pid;
            btn.classList.add('share-bounce');
            setTimeout(() => btn.classList.remove('share-bounce'), 450);
            window.haptic(6);
            window.openShareModal(postId);
            return;
        }
        if (t.closest('[data-repost-btn]')) {
            e.stopPropagation();
            const btn = t.closest('[data-repost-btn]');
            window.triggerRepostFromFeed(btn, btn.dataset.repostBtn);
            return;
        }
        if (t.closest('.comment-btn')) {
            e.stopPropagation();
            const btn = t.closest('.comment-btn');
            btn.classList.add('comment-pop');
            setTimeout(() => btn.classList.remove('comment-pop'), 260);
            window.haptic(6);
            const p = window.getAllPosts().find(x => x.id === pid);
            window.openExplorePost(pid, 'home', !(p && p.commentsHidden));
            return;
        }
        if (t.closest('.mention-link')) {
            e.stopPropagation();
            const uid = t.closest('.mention-link').dataset.userid;
            if (uid) window.Router.openProfile(uid);
            return;
        }
        if (t.closest('.user-mini-avatar') || t.closest('.font-bold.text-sm')) {
            e.stopPropagation();
            const p = window.getAllPosts().find(p => p.id === pid);
            if (p && p.user_id) window.Router.openProfile(p.user_id);
            return;
        }
        if (t.closest('[data-gallery-post]')) {
            e.stopPropagation();
            const el = t.closest('[data-gallery-post]');
            const post = window.getAllPosts().find(x => x.id === el.dataset.galleryPost);
            if (post) window.openGalleryLightbox(window.getMediaItems(post), Number(el.dataset.galleryIndex || 0), post.id);
            return;
        }
        if (t.closest('[data-extlink]')) { e.stopPropagation(); window.openInAppWebView(decodeURIComponent(t.closest('[data-extlink]').dataset.extlink)); return; }
        if (t.closest('.tag-badge')) {
            e.stopPropagation();
            const tag = t.textContent.replace('#', '').trim();
            if (tag) window.Router.openHashtag(tag);
            return;
        }
        if (t.closest('[data-repost-avatar]')) {
            e.stopPropagation();
            const uid = t.closest('[data-repost-avatar]').dataset.userId;
            if (uid) window.Router.openProfile(uid);
            return;
        }
        if (t.closest('[data-repost-name]') || t.closest('[data-repost-tag]')) {
            e.stopPropagation();
            const pid2 = (t.closest('[data-repost-name]') || t.closest('[data-repost-tag]')).dataset.postId;
            if (pid2) window.openRepostersSheet(pid2);
            return;
        }

        const now = Date.now();
        const gap = now - lastDoubleTapTime;
        if (gap < 300 && gap > 0) {
            e.preventDefault();
            window.toggleReaction(pid);
            lastDoubleTapTime = 0;
            return;
        }
        lastDoubleTapTime = now;
        openPostTimer = setTimeout(() => {
            openPostTimer = null;
            if (lastDoubleTapTime === now) {
                window.openExplorePost(pid, 'home');
            }
        }, 300);
    }


    // ─── SUGGESTED PEOPLE ────────────────────────────────────────────
    function truncateBio(bio, max = 60) {
        bio = bio || '';
        return bio.length > max ? bio.slice(0, max).trim() + '…' : bio;
    }

    async function loadSuggestedPeople() {
        const cu = window.getCurrentUser();
        if (!cu || !cu.isLoggedIn) return [];
        const followingIds = Array.from(window.getFollowingSet());
        let dismissed = [];
        try { dismissed = JSON.parse(localStorage.getItem('freeupper_dismissed_suggestions') || '[]'); } catch (_) {}
        const excludeIds = [...new Set([...followingIds, ...dismissed])];
        let query = window.sb
            .from('profiles')
            .select('id, display_name, username, avatar_url, bio, verified_status')
            .neq('id', cu.id)
            .limit(15);
        if (excludeIds.length) query = query.not('id', 'in', `(${excludeIds.join(',')})`);
        const { data, error } = await query;
        if (error) { console.warn('loadSuggestedPeople error:', error); return []; }
        return data || [];
    }

    function buildSuggestedPeopleHTML(people) {
        if (!people.length) return '';
        const escapeHtml = window.escapeHtml;
        const cards = people.map(p => {
            const name = window.truncateName(p.display_name || 'User', 14);
            const username = window.truncateName(p.username || '', 16);
            const bio = truncateBio(p.bio, 40);
            const avatarHtml = p.avatar_url
                ? `<img src="${p.avatar_url}" alt="">`
                : `<div class="suggested-person-avatar-fallback"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8.5" r="3.3"/><path d="M4.8 19c.6-4 3.6-6.3 7.2-6.3s6.6 2.3 7.2 6.3c-2 1.8-4.6 2.8-7.2 2.8s-5.2-1-7.2-2.8z"/></svg></div>`;
            const vs = p.verified_status || 'none';
            const badgeHtml2 = (vs !== 'none' && window.getVerifiedBadgeHTML) ? window.getVerifiedBadgeHTML(vs) : '';
            return `<div class="suggested-person-card" data-user-id="${p.id}" onclick="window.Router.openProfile('${p.id}')">
                <div class="suggested-person-cancel" onclick="dismissSuggestedPerson(event, '${p.id}')"><i class="ri-close-line"></i></div>
                <div class="suggested-avatar-wrap">${avatarHtml}${badgeHtml2 ? `<span class="suggested-badge-overlay">${badgeHtml2}</span>` : ''}</div>
                <div class="suggested-person-name">${escapeHtml(name)}</div>
                <div class="suggested-person-username">@${escapeHtml(username)}</div>
                <div class="suggested-person-bio">${escapeHtml(bio)}</div>
                <button class="follow-btn rel-none" data-user-id="${p.id}" onclick="toggleSuggestedFollowHandler(event, '${p.id}')" data-i18n=&#70;&#111;&#108;&#108;&#111;&#119;>Follow</button>
            </div>`;
        }).join('');
        return `<div class="suggested-people-section">
            <div class="suggested-people-header">
                <div class="suggested-people-header-text">
                    <h3>Suggested for you</h3>
                </div>
            </div>
            <div class="suggested-people-scroll" id="suggested-people-scroll">${cards}</div>
        </div>`;
    }

    function dismissSuggestedPerson(e, userId) {
        e.stopPropagation();
        let dismissed = [];
        try { dismissed = JSON.parse(localStorage.getItem('freeupper_dismissed_suggestions') || '[]'); } catch (_) {}
        if (!dismissed.includes(userId)) dismissed.push(userId);
        localStorage.setItem('freeupper_dismissed_suggestions', JSON.stringify(dismissed));
        const card = document.querySelector(`.suggested-person-card[data-user-id="${userId}"]`);
        if (!card) return;
        card.classList.add('dismissing');
        setTimeout(() => card.remove(), 200);
    }

    async function toggleSuggestedFollowHandler(e, userId) {
        e.stopPropagation();
        const btn = e.currentTarget;
        await window.toggleFollowUser(userId);
        const newState = window.getRelationshipState(userId);
        btn.textContent = (newState === 'following' || newState === 'friends') ? 'Following' : window.relLabel(newState);
        btn.className = `follow-btn rel-${newState}`;
        window.showToast(newState === 'following' || newState === 'friends' ? 'Following ✓' : 'Unfollowed');
    }

    function goToDiscoverPeople() {
        window.showToast(window.fuT('Coming soon!'));
    }

    // Slot race fix (audit §3.1): init kicks this off before the
    // first render creates #suggested-people-slot, so a fast query
    // used to win and the section was silently lost. Cache the
    // promise/result; whichever arrives second fills the slot, and
    // tab-switch re-renders refill from cache without refetching.
    let suggestedPeoplePromise = null;
    let suggestedPeopleCache = null;
    let suggestedPeopleCacheUser = null;
    function ensureSuggestedPeople() {
        const cu = window.getCurrentUser();
        const userId = cu && cu.isLoggedIn ? cu.id : null;
        if (suggestedPeoplePromise && suggestedPeopleCacheUser !== userId) {
            suggestedPeoplePromise = null;
            suggestedPeopleCache = null;
        }
        suggestedPeopleCacheUser = userId;
        if (!suggestedPeoplePromise) {
            suggestedPeoplePromise = loadSuggestedPeople()
                .then(people => { suggestedPeopleCache = people; return people; })
                .catch(() => { suggestedPeopleCache = []; return []; });
        }
        return suggestedPeoplePromise;
    }
    function fillSuggestedPeopleSlot() {
        const slot = document.getElementById('suggested-people-slot');
        if (!slot) return;
        const fill = people => {
            // The slot may have been recreated since; fill the live one.
            const live = document.getElementById('suggested-people-slot');
            if (!live || !people || !people.length) return;
            let dismissed = [];
            try { dismissed = JSON.parse(localStorage.getItem('freeupper_dismissed_suggestions') || '[]'); } catch (_) {}
            const visible = people.filter(p => !dismissed.includes(p.id));
            if (visible.length) live.innerHTML = buildSuggestedPeopleHTML(visible);
        };
        if (suggestedPeopleCache) fill(suggestedPeopleCache);
        else if (suggestedPeoplePromise) suggestedPeoplePromise.then(fill);
    }
    function loadSuggestedPeopleIntoSlot() {
        ensureSuggestedPeople().then(() => fillSuggestedPeopleSlot());
    }

    // ─── TAB ENTRY POINT ─────────────────────────────────────────────
    function renderForYouTab(container) {
        container.innerHTML = renderFeedContainer();
        loadInitialFeed();
    }

    // ─── EXPOSE GLOBALLY ─────────────────────────────────────────────
    window.renderForYouTab = renderForYouTab;
    window.setupForYouInfiniteScroll = setupInfiniteScroll;
    window.loadSuggestedPeopleIntoSlot = loadSuggestedPeopleIntoSlot;
    window.dismissSuggestedPerson = dismissSuggestedPerson;
    window.toggleSuggestedFollowHandler = toggleSuggestedFollowHandler;
    window.goToDiscoverPeople = goToDiscoverPeople;
    window.renderSkeletons = renderSkeletons;

    // Expose a safe way to disconnect the infinite-scroll observer from the main script
    window.disconnectForYouObserver = function () {
        if (observer) observer.disconnect();
    };

})();
