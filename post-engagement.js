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

    async function toggleLike(postId) {
        if (!postId || pending.has('like:' + postId)) return;
        if (hooks.toggleLike) return hooks.toggleLike(postId);
        requireAuth(async () => {
            pending.add('like:' + postId);
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.reactions?.like ?? before.likes ?? 0;
            const optimisticLiked = !before.likedByMe;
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
        if (hooks.toggleBookmark) return hooks.toggleBookmark(postId, article);
        requireAuth(async () => {
            pending.add('bm:' + postId);
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.bookmarkCount ?? before.bookmarks ?? 0;
            const optimistic = !before.bookmarkedByMe;
            data().patch(postId, { bookmarkedByMe: optimistic,
                bookmarkCount: Math.max(0, beforeCount + (optimistic ? 1 : -1)) }, 'bookmark-optimistic');
            try {
                const res = await api().toggleBookmark(postId);
                const bookmarked = typeof res === 'boolean' ? res : !!(res && res.bookmarked);
                const serverCount = res && typeof res.count === 'number' ? res.count
                    : Math.max(0, beforeCount + (bookmarked === !!before.bookmarkedByMe ? 0 : (bookmarked ? 1 : -1)));
                data().patch(postId, { bookmarkedByMe: bookmarked, bookmarkCount: serverCount }, 'bookmark');
            } catch (err) {
                data().patch(postId, { bookmarkedByMe: !!before.bookmarkedByMe, bookmarkCount: beforeCount }, 'bookmark-rollback');
                notify(err && err.message, 'r');
            }
            finally { pending.delete('bm:' + postId); }
        });
    }

    async function share(postId) {
        if (hooks.share) return hooks.share(postId);
        const post = data().get(postId);
        const url = (window.Router && window.Router.getPostShareUrl)
            ? window.Router.getPostShareUrl(post || { id: postId })
            : location.origin + '/home?post=' + encodeURIComponent(postId);
        try {
            if (navigator.share) await navigator.share({ url });
            else if (navigator.clipboard) { await navigator.clipboard.writeText(url); notify('Link copied'); }
            if (api() && api().recordShare) {
                const res = await api().recordShare(postId);
                if (res && typeof res.count === 'number') {
                    data().patch(postId, { shares: res.count, shareCount: res.count, sharedByMe: true }, 'share');
                }
            }
        } catch (e) { /* user dismissed share sheet */ }
    }

    async function repost(postId, source) {
        if (hooks.repost) return hooks.repost(postId, source);
        requireAuth(async () => {
            const before = data().get(postId) || { id: postId };
            const beforeCount = before.repostCount ?? before.reposts ?? 0;
            const optimistic = !(before.repostedByMe ?? before.myRepost);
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
            } catch (err) {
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

    function commentOpen(postId, source) {
        if (hooks.commentOpen) return hooks.commentOpen(postId, source);
        return window.FreeUpperPostSystem.open(postId, { comments: true });
    }
    function mediaOpen(postId, mediaIndex, source) {
        if (hooks.mediaOpen) return hooks.mediaOpen(postId, mediaIndex, source);
        return window.FreeUpperPostSystem.open(postId, { mediaIndex: mediaIndex || 0 });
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

    const HANDLERS = {
        'fu:like': d => toggleLike(d.postId),
        'fu:bookmark': d => toggleBookmark(d.postId, d.article),
        'fu:share': d => share(d.postId),
        'fu:repost': d => repost(d.postId, d.source),
        'fu:comment-open': d => commentOpen(d.postId, d.source),
        'fu:follow': d => follow(d.authorId, d.source),
        'fu:author-open': d => authorOpen(d.authorId),
        'fu:repost-open': d => repostOpen(d.postId),
        'fu:media-open': d => mediaOpen(d.postId, d.mediaIndex, d.source),
        'fu:link-open': d => linkOpen(d.url),
        'fu:hashtag-open': d => hashtagOpen(d.hashtag),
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
        return target;
    }

    window.FreeUpperPostEngagement = {
        attach, toggleLike, toggleBookmark, share, repost, follow,
        commentOpen, mediaOpen, authorOpen, hashtagOpen, linkOpen,
        _setHooks(h) { hooks = h || {}; },
    };
})();
