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
