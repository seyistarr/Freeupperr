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
            try {
                const { liked, count } = await api().toggleLike(postId);
                const post = data().get(postId) || { id: postId, reactions: {} };
                const reactions = Object.assign({}, post.reactions, { like: count });
                data().patch(postId, { likedByMe: liked, reactions, likes: count }, 'like');
            } catch (err) { notify(err && err.message, 'r'); }
            finally { pending.delete('like:' + postId); }
        });
    }

    async function toggleBookmark(postId, article) {
        if (!postId || pending.has('bm:' + postId)) return;
        if (hooks.toggleBookmark) return hooks.toggleBookmark(postId, article);
        requireAuth(async () => {
            pending.add('bm:' + postId);
            try {
                const res = await api().toggleBookmark(postId);
                const bookmarked = typeof res === 'boolean' ? res : !!(res && res.bookmarked);
                data().patch(postId, { bookmarkedByMe: bookmarked }, 'bookmark');
            } catch (err) { notify(err && err.message, 'r'); }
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
                    data().patch(postId, { shares: res.count, sharedByMe: true }, 'share');
                }
            }
        } catch (e) { /* user dismissed share sheet */ }
    }

    async function repost(postId, source) {
        if (hooks.repost) return hooks.repost(postId, source);
        requireAuth(async () => {
            try {
                const res = await api().toggleRepostAPI(postId);
                const reposted = typeof res === 'boolean' ? res : !!(res && (res.reposted ?? res.active));
                const patch = { repostedByMe: reposted };
                if (res && typeof res.count === 'number') patch.reposts = res.count;
                data().patch(postId, patch, 'repost');
            } catch (err) { notify(err && err.message, 'r'); }
        });
    }

    async function follow(authorId, source) {
        if (hooks.follow) return hooks.follow(authorId, source);
        if (window.toggleFollowPlusHandler) {
            return window.toggleFollowPlusHandler(
                { stopPropagation() {}, currentTarget: source }, authorId);
        }
        notify('Please sign in to follow', 'o');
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
