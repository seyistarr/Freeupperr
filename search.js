// ============================================================
// search.js — FreeUpper search + discovery (Phase 4c Post System consumer)
// REWRITTEN — every bug from the previous revision fixed inline.
// Fixes are marked with // ★ FIX
//
// Post viewing/engagements/comments are owned by the standalone
// Post System (post-runtime.js et al.) — Search is just a consumer:
// Trending Posts + Top post results render as full reusable
// fu-post-card instances inline (Home appearance/attributes/
// behaviour); compact tiles remain for videos/photos. Media taps
// open the shared viewer in place over Search, close returns to
// the exact scroll position. No duplicate
// lightbox/actions/comments implementation lives in this file.
//
// Depends on: window.sb, window.AuthUser, window.PostsAPI,
//             window.FreeUpperPostSystem, window.ListingsAPI,
//             window.Hashtags, window.Router,
//             window.getAuthorFromProfile / getVerifiedBadgeHTML.
//
// SOFT-DELETE: all `.from('posts')` queries filter `.is('deleted_at', null)`.
// RACE: `_searchReqToken` guards against stale async responses.
// ============================================================
(function () {
  'use strict';

  // ─── CONSTANTS ────────────────────────────────────────────
  const RECENT_KEY = 'freeupper_recent_searches';
  const PAGE_SIZE = 30;

  // ─── STATE ────────────────────────────────────────────────
  let currentTab = 'top';
  let currentQuery = '';
  let searchDebounce = null;
  let hashtagMode = false;
  let currentHashtag = '';
  let hashtagSort = 'top';
  let hashtagView = 'top';
  let followingSet = new Set();
  let followerSet = new Set();
  let followSetsLoaded = false;
  let _searchReqToken = 0;

  const paging = {
    top:      { offset: 0, hasMore: true, cache: null, scrollY: 0 },
    users:    { offset: 0, hasMore: true, cache: null, scrollY: 0 },
    videos:   { offset: 0, hasMore: true, cache: null, scrollY: 0 },
    photos:   { offset: 0, hasMore: true, cache: null, scrollY: 0 },
    market:   { offset: 0, hasMore: true, cache: null, scrollY: 0 },
    hashtags: { offset: 0, hasMore: true, cache: null, scrollY: 0 }
  };
  let loadingMore = false;
  let observer = null;

  const _postStore = new Map();
  function _rememberPost(p) { if (p && p.id) _postStore.set(p.id, p); return p; }
  function _getPost(id) { return _postStore.get(id) || null; }

  // Canonical (mapPost-shape) posts for full fu-post-card rendering.
  // Search queries return raw rows; the Home card needs mapped media,
  // counts and interaction state, so resolve through PostsAPI
  // loadPostIds (one batched call) and fall back to a local mapping
  // of the row if that is unavailable — never a compact substitute.
  const _cardPosts = new Map();
  function _mapRowToCardPost(row) {
    const media = (Array.isArray(row.media) ? row.media : []).map(m => {
      if (!m) return m;
      const assetId = m.assetId || m.asset_id || null;
      return { ...m, assetId, protected: !!(m.protected || assetId),
        url: assetId ? '' : (m.url || ''), type: m.type || m.media_type || row.media_type || 'image' };
    });
    const protectedMedia = media.some(m => m && m.protected);
    return {
      id: row.id, user_id: row.user_id, profile: row.profiles || row.profile || {},
      title: row.title || '', content: row.content || '', description: row.description || '',
      media, protectedMedia,
      mediaUrl: protectedMedia ? '' : (row.media_url || row.mediaUrl || (media[0] && media[0].url) || ''),
      mediaType: row.media_type || row.mediaType || (media[0] && media[0].type) || null,
      thumbnailUrl: protectedMedia ? '' : (row.thumbnail_url || ''),
      timestamp: row.created_at || row.timestamp, createdAt: row.created_at || row.timestamp,
      views: Number(row.views) || 0, comments: Number(row.comment_count ?? row.comments) || 0,
      likes: Number(row.like_count ?? row.likes) || 0,
      repostCount: Number(row.repost_count ?? row.repostCount) || 0,
      shareCount: Number(row.share_count ?? row.shareCount) || 0,
      bookmarkCount: Number(row.bookmark_count ?? row.bookmarkCount) || 0,
      likedByMe: false, bookmarkedByMe: false, myRepost: false,
      tags: Array.isArray(row.tags) ? row.tags : [],
      mentions: Array.isArray(row.mentions) ? row.mentions : [],
      is_hidden: !!row.is_hidden, commentsHidden: !!row.comments_hidden,
      _fuStale: true // fallback mapping: refresh canonical counts/state
    };
  }
  async function _canonicalCardPosts(rows) {
    const list = (rows || []).filter(r => r && r.id);
    let mapped = null;
    if (window.PostsAPI && typeof window.PostsAPI.loadPostIds === 'function') {
      try { mapped = await window.PostsAPI.loadPostIds(list.map(r => r.id)); } catch (e) { mapped = null; }
    }
    const byId = new Map((mapped || []).map(p => [p.id, p]));
    return list.map(row => {
      const post = byId.get(row.id) || _mapRowToCardPost(row);
      _cardPosts.set(post.id, post);
      _rememberPost(row);
      return post;
    });
  }

  // ─── ICONS ────────────────────────────────────────────────
  const ICON = {
    search: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    photo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    market: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8h12l-1 12H7z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>',
    hashtag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="9" y1="3" x2="6" y2="21"/><line x1="18" y1="3" x2="15" y2="21"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="2.5" y1="15" x2="20.5" y2="15"/></svg>',
    trendUp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    chevRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
    heartOutline: '<svg viewBox="0 0 24 24" fill="none" stroke="#111" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
    clock: '<svg class="clk" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    fire: `<svg viewBox="0 0 24 24" width="20" height="20"><defs><linearGradient id="fireOuter" x1="0" y1="1" x2="0" y2="0"><stop offset="0%" stop-color="#B91C1C"/><stop offset="45%" stop-color="#F97316"/><stop offset="100%" stop-color="#FDE047"/></linearGradient><linearGradient id="fireInner" x1="0" y1="1" x2="0" y2="0"><stop offset="0%" stop-color="#F97316"/><stop offset="60%" stop-color="#FACC15"/><stop offset="100%" stop-color="#FEF9C3"/></linearGradient></defs><path d="M12 2c1 3-2 4-2 7a3 3 0 1 0 6 0c0-1-1-2-1-3 2 1 4 4 4 7.5A6.5 6.5 0 0 1 12.5 20 6.5 6.5 0 0 1 6 13.5C6 8 10 5 12 2z" fill="url(#fireOuter)"/><path d="M12.5 9c.6 1.4-.8 2-.8 3.4a1.8 1.8 0 1 0 3.6 0c0-.7-.4-1.1-.4-1.7 1 .7 1.7 1.9 1.7 3.2A3.9 3.9 0 0 1 12.7 18a3.9 3.9 0 0 1-3.9-3.9c0-2.6 2.2-3.7 3.7-5.1z" fill="url(#fireInner)"/></svg>`
    // ★ FIX: `share` key was previously referenced but never defined. Left out on
    // purpose and always use svgShare() instead, which is defined below.
  };

  // ─── SHARED HELPERS ───────────────────────────────────────
  function getCurrentUser() {
    if (window.AuthUser && window.AuthUser.getCurrentUser) return window.AuthUser.getCurrentUser();
    return { id: 'guest', isLoggedIn: false };
  }
  function escapeHtml(s) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
    const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML;
  }
  function fmtNum(n) {
    n = Number(n) || 0;
                if (window.FreeUpperI18n) return window.FreeUpperI18n.number(n, { notation: 'compact', maximumFractionDigits: 1 });
    if (n < 1000) return String(n);
    if (n < 1e6) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    if (n < 1e9) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'm';
    return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'b';
  }
  function formatCount(n) { return fmtNum(n); }
  function formatRelativeTime(iso) {
    const parsed = window.FreeUpperTime.parseTimestamp(iso);
    if (!parsed) return '';
    const now = Date.now(), then = parsed.getTime();
    const diff = Math.floor((now - then) / 1000);
    if (diff < 60) return 'Just now';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    if (window.FreeUpperTime.localDayDifference(parsed) === 1) return 'Yesterday';
    if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
    return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function truncateName(s, n) { s = s || ''; n = n || 22; return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function getThumb(mediaUrl) {
    const ytMatch = (mediaUrl || '').match(/(?:embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    return ytMatch ? `https://img.youtube.com/vi/${ytMatch[1]}/hqdefault.jpg` : mediaUrl;
  }
  function profileIdOf(profile) { return (profile && profile.id) ? profile.id : ''; }
  function haptic(ms) { if (navigator.vibrate) navigator.vibrate(ms || 8); }

  function getAuthor(profile) {
    if (window.getAuthorFromProfile) {
      try { return window.getAuthorFromProfile(profile || {}); } catch (e) {}
    }
    return {
      id: (profile && profile.id) || '',
      name: (profile && (profile.display_name || profile.username)) || 'Anonymous',
      avatar: (profile && profile.avatar_url) || '',
      verified_status: (profile && profile.verified_status) || 'none'
    };
  }
  function badgeHTML(status) {
    if (window.getVerifiedBadgeHTML) return window.getVerifiedBadgeHTML(status);
    if (!status || status === 'none' || status === 'pending') return '';
    return `<span class="verified-badge">${ICON.check}</span>`;
  }

  function showToast(msg, type) {
    const t = document.getElementById('toast');
    if (!t) { console.log('[toast]', msg); return; }
    const iconEl = document.getElementById('toast-icon');
    const msgEl = document.getElementById('toast-message');
    const icons = {
      g: '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
      r: '<svg viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
      o: '<svg viewBox="0 0 24 24"><line x1="12" y1="9" x2="12" y2="13"/><circle cx="12" cy="17" r="1" fill="#fff" stroke="none"/></svg>',
      p: '<svg viewBox="0 0 24 24"><line x1="12" y1="8" x2="12" y2="13"/><circle cx="12" cy="16.5" r="1" fill="#fff" stroke="none"/></svg>'
    };
    const valid = icons[type] ? type : 'p';
    if (msgEl) msgEl.textContent = msg;
    if (iconEl) { iconEl.className = 'fu-toast-icon t-' + valid; iconEl.innerHTML = icons[valid]; }
    t.classList.add('show');
    clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function svgShare() { return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4z"/></svg>'; }
  // ─── RELATIONSHIP SYSTEM ──────────────────────────────────
  // ★ FIX: do NOT mark followSetsLoaded=true when user is guest — retry
  // when auth resolves.
  async function loadFollowSets(force = false) {
    if (followSetsLoaded && !force) return;
    const user = getCurrentUser();
    if (!user || !user.isLoggedIn) return; // stay unloaded; retry on auth change
    try {
      const [f1, f2] = await Promise.all([
        window.sb.from('follows').select('following_id').eq('follower_id', user.id),
        window.sb.from('follows').select('follower_id').eq('following_id', user.id)
      ]);
      followingSet = new Set((f1.data || []).map(r => r.following_id));
      followerSet = new Set((f2.data || []).map(r => r.follower_id));
      followSetsLoaded = true;
    } catch (e) { console.warn('loadFollowSets:', e); }
  }
  function relationshipState(userId) {
    const me = getCurrentUser();
    if (!me.isLoggedIn || userId === me.id) return 'self';
    const iF = followingSet.has(userId);
    const theyF = followerSet.has(userId);
    if (iF && theyF) return 'friends';
    if (iF) return 'following';
    if (theyF) return 'follow-back';
    return 'follow';
  }
  function relLabel(state) {
    return { friends: 'Friends', following: 'Following', 'follow-back': 'Follow Back', follow: 'Follow', self: '' }[state] || 'Follow';
  }
  // ★ FIX: return { ok, following } so callers can distinguish success vs failure.
  async function toggleFollowUser(userId) {
    const me = getCurrentUser();
    if (!me.isLoggedIn) {
      if (window.AuthUser && window.AuthUser.openModal) window.AuthUser.openModal('signup');
      else showToast(window.fuT('Please sign in to follow'), 'o');
      return { ok: false, following: false };
    }
    if (userId === me.id) return { ok: false, following: false };
    const currently = followingSet.has(userId);
    try {
      if (currently) {
        const { error } = await window.sb.from('follows').delete().eq('follower_id', me.id).eq('following_id', userId);
        if (error) throw error;
        followingSet.delete(userId);
      } else {
        const { error } = await window.sb.from('follows').insert({ follower_id: me.id, following_id: userId });
        if (error) throw error;
        followingSet.add(userId);
      }
      return { ok: true, following: !currently };
    } catch (err) {
      showToast(err.message || 'Failed', 'r');
      return { ok: false, following: currently };
    }
  }

  // ★ FIX: keep the button visible; flip label to "Following"/"Friends".
  //          Skip the "Unfollowed"/"Following" toast if the call failed
  //          (e.g. guest, network error). try/finally ensures the button
  //          is never left permanently disabled.
  async function toggleFollowHandler(e, userId) {
      window.FUSound?.interaction?.('follow');
    if (e) e.stopPropagation();
    const clicked = e ? e.currentTarget : null;
    if (clicked) clicked.disabled = true;
    let result;
    try {
      result = await toggleFollowUser(userId);
    } finally {
      if (clicked) clicked.disabled = false;
    }
    const newState = relationshipState(userId);
    document.querySelectorAll(`.follow-btn[data-user-id="${userId}"]`).forEach(b => {
      b.textContent = relLabel(newState);
      b.className = `follow-btn rel-${newState}`;
      b.dataset.relState = newState;
    });
    if (!result || !result.ok) return;
    showToast(newState === 'friends' ? 'You are now friends' : (newState === 'following' ? 'Following' : 'Unfollowed'));
  }
  window.toggleFollowHandler = toggleFollowHandler;

  // ─── DATA ──────────────────────────────────────────────────
  async function fetchTrendingHashtags(limit = 10) {
    if (window.Hashtags && typeof window.Hashtags.fetchTrendingHashtags === 'function') {
      return window.Hashtags.fetchTrendingHashtags(limit);
    }
    const { data, error } = await window.sb.from('posts').select('tags').is('deleted_at', null).not('tags', 'is', null).limit(500);
    if (error || !data) return [];
    const counts = {};
    data.forEach(p => (p.tags || []).forEach(t => { counts[t] = (counts[t] || 0) + 1; }));
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([tag, count]) => ({ tag, count }));
  }
  async function fetchSuggestedUsers(limit = 6) {
    const { data, error } = await window.sb.from('profiles').select('id,username,display_name,avatar_url,verified_status').limit(limit);
    return error ? [] : (data || []);
  }
  async function fetchTrendingPosts(limit = 3) {
    const { data, error } = await window.sb.from('posts')
      .select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
      .is('deleted_at', null).order('views', { ascending: false }).limit(limit);
    const rows = error ? [] : (data || []);
    return _canonicalCardPosts(rows);
  }
  async function fetchTrendingVideos(limit = 10) {
    const { data, error } = await window.sb.from('posts')
      .select('id,title,media_url,media_type,views')
      .is('deleted_at', null).eq('media_type', 'video').order('views', { ascending: false }).limit(limit);
    const rows = error ? [] : (data || []);
    rows.forEach(_rememberPost);
    return rows;
  }
  async function fetchTrendingPhotos(limit = 9) {
    const { data, error } = await window.sb.from('posts')
      .select('id,title,media_url,media_type,views')
      .is('deleted_at', null).eq('media_type', 'image').order('views', { ascending: false }).limit(limit);
    const rows = error ? [] : (data || []);
    rows.forEach(_rememberPost);
    return rows;
  }
  async function fetchTrendingMarket(limit = 6) {
    const { data } = await window.ListingsAPI.getListings({ status: 'active', order_by: 'views_count', limit });
    return data || [];
  }
  async function searchAll(q, offset = 0) {
    const like = `%${q}%`;
    const [postsRes, usersRes, marketRes] = await Promise.all([
      window.sb.from('posts').select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
        .is('deleted_at', null)
        .or(`title.ilike.${like},content.ilike.${like}`)
        .order('created_at', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1),
      window.sb.from('profiles').select('id,username,display_name,avatar_url,verified_status,bio')
        .or(`username.ilike.${like},display_name.ilike.${like}`).range(offset, offset + PAGE_SIZE - 1),
      window.ListingsAPI.getListings({ search: q, limit: PAGE_SIZE, offset }).catch(() => ({ data: [] }))
    ]);
    const posts = await _canonicalCardPosts(postsRes.data || []);
    const users = usersRes.data || [];
    const market = marketRes.data || [];
    const hashtags = Array.from(new Set(posts.flatMap(p => p.tags || []).filter(t => t.toLowerCase().includes(q.toLowerCase()))));
    return { posts, users, market, hashtags };
  }
  async function searchUsers(q, offset = 0) {
    const like = `%${q}%`;
    const { data, error } = await window.sb.from('profiles').select('id,username,display_name,avatar_url,verified_status,bio')
      .or(`username.ilike.${like},display_name.ilike.${like}`).range(offset, offset + PAGE_SIZE - 1);
    return error ? [] : (data || []);
  }
  async function searchVideos(q, offset = 0) {
    const like = `%${q}%`;
    const { data, error } = await window.sb.from('posts').select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
      .is('deleted_at', null).eq('media_type', 'video')
      .or(`title.ilike.${like},content.ilike.${like}`)
      .order('created_at', { ascending: false }).range(offset, offset + PAGE_SIZE - 1);
    const rows = error ? [] : (data || []); rows.forEach(_rememberPost); return rows;
  }
  async function searchPhotos(q, offset = 0) {
    const like = `%${q}%`;
    const { data, error } = await window.sb.from('posts').select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
      .is('deleted_at', null).eq('media_type', 'image')
      .or(`title.ilike.${like},content.ilike.${like}`)
      .order('created_at', { ascending: false }).range(offset, offset + PAGE_SIZE - 1);
    const rows = error ? [] : (data || []); rows.forEach(_rememberPost); return rows;
  }
  async function searchListings(q, offset = 0) {
    const { data } = await window.ListingsAPI.getListings({ search: q, limit: PAGE_SIZE, offset });
    return data || [];
  }
  async function searchHashtagsOnly(q, offset = 0) {
    if (window.Hashtags && typeof window.Hashtags.searchHashtags === 'function') {
      const results = await window.Hashtags.searchHashtags(q, 50);
      return results.slice(offset, offset + PAGE_SIZE).map(r => r.tag);
    }
    const { data, error } = await window.sb.from('posts').select('tags')
      .is('deleted_at', null).contains('tags', [q]).range(offset, offset + PAGE_SIZE - 1);
    if (error || !data) return [];
    const allTags = data.flatMap(p => p.tags || []).filter(t => t.toLowerCase().includes(q.toLowerCase()));
    return [...new Set(allTags)];
  }
  async function searchHashtagPosts(tag, sort, offset = 0) {
    if (window.Hashtags && typeof window.Hashtags.fetchHashtagPostIds === 'function') {
      const postIds = await window.Hashtags.fetchHashtagPostIds(tag);
      if (!postIds.length) return [];
      const { data, error } = await window.sb.from('posts')
        .select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
        .is('deleted_at', null).in('id', postIds)
        .order(sort === 'latest' ? 'created_at' : 'views', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);
      const rows = error ? [] : (data || []); rows.forEach(_rememberPost); return rows;
    }
    const { data, error } = await window.sb.from('posts')
      .select('*, profiles:user_id(id,display_name,username,avatar_url,verified_status)')
      .is('deleted_at', null).contains('tags', [tag])
      .order(sort === 'latest' ? 'created_at' : 'views', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1);
    const rows = error ? [] : (data || []); rows.forEach(_rememberPost); return rows;
  }
  async function getHashtagCount(tag) {
    if (window.Hashtags && typeof window.Hashtags.fetchHashtagPostIds === 'function') {
      const postIds = await window.Hashtags.fetchHashtagPostIds(tag);
      return postIds.length;
    }
    const { count, error } = await window.sb.from('posts')
      .select('id', { count: 'exact', head: true }).is('deleted_at', null).contains('tags', [tag]);
    return error ? 0 : (count || 0);
  }

  // ─── CARD RENDERERS ──────────────────────────────────────
  // Protected media never exposes a raw URL in a tile: protected
  // items render the text/gradient preview and hydrate only inside
  // the Post System viewer via the authorized client.
  function isProtectedPost(p) {
    return Array.isArray(p.media) && p.media.some(m => m && (m.protected || m.asset_id || m.assetId));
  }
  function tileMediaUrl(p) {
    if (isProtectedPost(p)) return '';
    const media = Array.isArray(p.media) ? p.media : [];
    const first = media.find(m => m && m.url);
    return p.media_url || p.mediaUrl || (first && first.url) || '';
  }
  function tileMediaType(p) {
    const media = Array.isArray(p.media) ? p.media : [];
    return p.media_type || p.mediaType || (media[0] && (media[0].type || media[0].media_type)) || '';
  }
  function renderSquareGrid(posts, withPage) {
    if (!posts || !posts.length) return '';
    return `<div class="sq-grid">${posts.map(p => squareForPost(p, withPage)).join('')}</div>`;
  }
  function squareForPost(p, withPage) {
    _rememberPost(p);
    const mediaType = p.media_type || p.mediaType;
    const mediaUrl = p.media_url || p.mediaUrl;
    const media = Array.isArray(p.media) ? p.media : [];
    let inner;
    if (mediaUrl) {
      const thumb = mediaType === 'video' ? getThumb(mediaUrl) : mediaUrl;
      inner = `<img src="${thumb}" loading="lazy" decoding="async" draggable="false" onerror="this.parentElement.innerHTML='<div class=\\'sq-text-preview\\' style=\\'background:#7C3AED\\'>${escapeHtml(p.title||'').replace(/'/g,"\\'")}</div>'">`;
    } else {
      const hue = Math.abs((String(p.id) || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0)) % 360;
      inner = `<div class="sq-text-preview" style="background:linear-gradient(135deg,hsl(${hue},60%,35%),hsl(${(hue+40)%360},60%,25%))">${escapeHtml((p.title || p.content || '').slice(0, 80))}</div>`;
    }
    if (withPage && media.length > 1) inner += `<span class="page-badge">1/${media.length}</span>`;
    inner += `<span class="heart-badge" data-search-views="${p.id}">${formatCount(p.views || 0)} views</span>`;
    return `<div class="sq-item" data-search-post="${p.id}" tabindex="0" onclick="Search._openPost('${p.id}',event)">${inner}</div>`;
  }
  function vidCardHtml(p) {
    _rememberPost(p);
    const profile = p.profiles || p.profile || {};
    const author = getAuthor(profile);
    const thumb = getThumb(tileMediaUrl(p));
    const pid = profileIdOf(profile);
    return `<div class="vid-card" data-search-post="${p.id}" tabindex="0" onclick="Search._openPost('${p.id}',event)">
      <div class="thumb">
        ${thumb ? `<img src="${escapeHtml(thumb)}" loading="lazy" decoding="async">` : `<div class="sq-text-preview" style="background:linear-gradient(135deg,#7C3AED,#5B21B6)">${escapeHtml((p.title || p.content || '').slice(0, 80))}</div>`}
        ${p.duration ? `<span class="dur">${p.duration}</span>` : ''}
      </div>
      <div class="title">${escapeHtml(p.title||'')}</div>
      <div class="author-row">
        <div class="author" onclick="_searchOpenProfile(event,'${pid}')"><img src="${author.avatar||''}" onerror="this.style.display='none'"><span class="au-name">${escapeHtml(author.name)}</span>${badgeHTML(author.verified_status)}</div>
        <span class="views" data-search-views="${p.id}">${formatCount(p.views||0)} views</span>
      </div>
    </div>`;
  }
  function pcardHtml(p) {
    _rememberPost(p);
    const profile = p.profiles || p.profile || {};
    const author = getAuthor(profile);
    const mediaType = tileMediaType(p);
    const mediaUrl = tileMediaUrl(p);
    const thumb = mediaType === 'video' ? getThumb(mediaUrl) : mediaUrl;
    const pid = profileIdOf(profile);
    return `<div class="pcard">
      <div class="head" onclick="_searchOpenProfile(event,'${pid}')">
        <img src="${author.avatar||''}" onerror="this.style.display='none'">
        <span class="nm">${escapeHtml(author.name)}</span>${badgeHTML(author.verified_status)}
      </div>
      <div class="media" data-search-post="${p.id}" tabindex="0" onclick="Search._openPost('${p.id}',event)">
        ${thumb ? `<img src="${escapeHtml(thumb)}" loading="lazy" decoding="async">` : `<div class="sq-text-preview" style="background:linear-gradient(135deg,#7C3AED,#5B21B6)">${escapeHtml((p.title || p.content || '').slice(0, 80))}</div>`}
        <div class="stats">
          <span data-search-likes="${p.id}">${ICON.heart}${formatCount(p.like_count || p.likes || 0)}</span>
          <span data-search-views="${p.id}">${ICON.play}${formatCount(p.views||0)}</span>
        </div>
      </div>
    </div>`;
  }
  // Trending Posts / Top post results: the SAME full reusable
  // fu-post-card as Home, inline — author, title/content, media,
  // engagement row with counts and instant behaviour. No compact
  // row, no tap-to-single-overlay substitute. The placeholder is
  // mounted after innerHTML so the element gets the canonical post
  // object; content-visibility keeps offscreen cards out of layout
  // and paint while scrolling (Search scroll-lag fix).
  function trendingPostCard(p) {
    _rememberPost(p);
    if (p && p.id && !_cardPosts.has(p.id)) _cardPosts.set(p.id, p);
    return `<div class="search-post-card" data-search-card="${p.id}"></div>`;
  }
  function mountSearchCards(root) {
    initPostSystem();
    const scope = root || document;
    scope.querySelectorAll('[data-search-card]').forEach(slot => {
      const post = _cardPosts.get(slot.dataset.searchCard) ||
        (window.FreeUpperPostData && window.FreeUpperPostData.get(slot.dataset.searchCard));
      if (!post) return;
      slot.innerHTML = '';
      const card = window.FreeUpperPostSystem
        ? window.FreeUpperPostSystem.createCard(post, { mode: 'full' })
        : null;
      if (!card) return;
      slot.appendChild(card); // renders on connect; tune media after
      // Scroll performance: inline video must not preload/decode while
      // scrolling Search — poster (when known) + preload="none"; tap
      // opens the fullscreen viewer. Images decode off the main path.
      card.querySelectorAll('video').forEach(vid => {
        vid.preload = 'none';
        if (!vid.poster && post.thumbnailUrl) vid.poster = post.thumbnailUrl;
        const overlay = vid.closest('.ig-video-wrap')?.querySelector('.video-loading-overlay');
        if (overlay) overlay.classList.add('hide');
      });
      card.querySelectorAll('img').forEach(img => { img.decoding = 'async'; });
    });
  }
  // ★ FIX: added data-user-id to the follow button.
  function userRowHtml(u) {
    const state = relationshipState(u.id);
    const btn = state === 'self' ? '' : `<button class="follow-btn rel-${state}" data-user-id="${u.id}" onclick="toggleFollowHandler(event,'${u.id}')">${relLabel(state)}</button>`;
    const showBadge = u.verified_status && u.verified_status !== 'none' && u.verified_status !== 'pending';
    return `<div class="user-row" onclick="(window.FreeUpperScreen?.navigationWindow || window).location.href='/profile?uid='+encodeURIComponent('${u.id}')">
      <div class="av"><img src="${u.avatar_url||''}" onerror="this.style.display='none'">${showBadge?`<span class="vb">${ICON.check}</span>`:''}</div>
      <div class="info">
        <div class="name-line">${escapeHtml(u.display_name||u.username||'')}</div>
        <div class="handle">@${escapeHtml(u.username||'')}</div>
        ${u.bio ? `<div class="bio">${escapeHtml(u.bio)}</div>` : ''}
      </div>
      <div class="actions">${btn}</div>
    </div>`;
  }
  function classifyCondition(cond) {
    const c = (cond || '').toLowerCase();
    if (c === 'new') return 'cond-new';
    if (c.includes('like') || c.includes('excellent')) return 'cond-good';
    return 'cond-fair';
  }
  function marketCardHtml(m) {
    const img = (m.images && m.images[0] && m.images[0].url) || '';
    return `<div class="market-card" onclick="window.Router.openListing('${m.id}')">
      <div class="img-wrap">
        <img src="${img}" loading="lazy" decoding="async">
        ${m.featured ? `<span class="featured">Featured</span>` : ''}
        <span class="fav" onclick="event.stopPropagation()">${ICON.heartOutline}</span>
      </div>
      <div class="title">${escapeHtml(m.title||'')}</div>
      <div class="price">₦${Number(m.price||0).toLocaleString()}</div>
      <div class="meta-row">
        <span class="loc">${ICON.pin}${escapeHtml(m.location||'')}</span>
        ${m.condition ? `<span class="cond ${classifyCondition(m.condition)}">${escapeHtml(m.condition)}</span>` : ''}
      </div>
    </div>`;
  }
  function emptyState(title, sub) {
    return `<div class="empty-state"><div class="ic">${ICON.search}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(sub||'')}</p></div>`;
  }

  // ─── POST SYSTEM CONSUMER (Phase 4c) ─────────────────────
  // Search installs the standalone Post System; every post tap
  // (text/image/video/protected, compact tile or trending card)
  // opens the shared viewer/single mode in place over Search.
  // Engagements, comments, share (Router URL), bookmark, repost
  // and follow are the shared controller's — instant counts, no
  // Search-local copies. Close restores the exact Search scroll.
  let _postSystemReady = false;
  let _viewerReturnScroll = null;
  function initPostSystem() {
    if (_postSystemReady || !window.FreeUpperPostSystem) return;
    _postSystemReady = true;
    window.FreeUpperPostSystem.init({
      surface: 'search',
      notify: (msg, type) => showToast(msg, type),
      relationship: { getRelationshipState: id => relationshipState(id) },
      // Host policy hook: Search owns relationship sets, so viewer
      // follow flips the same labels as user-row follow buttons.
      engagements: { follow: authorId => toggleFollowHandler(null, authorId) }
    });
    // Tile count sync: engagement patches land on compact tiles too.
    window.FreeUpperPostSystem.on('fu:post-change', ({ post }) => {
      if (!post || !post.id) return;
      const likes = post.reactions?.like ?? post.likes;
      if (typeof likes === 'number') {
        document.querySelectorAll(`[data-search-likes="${post.id}"]`).forEach(el => {
          el.innerHTML = ICON.heart + formatCount(likes);
        });
      }
      if (typeof post.views === 'number') {
        document.querySelectorAll(`[data-search-views="${post.id}"]`).forEach(el => {
          const suffix = el.classList.contains('heart-badge') || el.classList.contains('views') ? ' views' : '';
          el.innerHTML = (el.classList.contains('stat-badge') || suffix === '' ? ICON.play : '') +
            formatCount(post.views) + suffix;
        });
      }
    });
    window.addEventListener('fu:viewer-overlay', event => {
      if (event.detail && event.detail.visible === false && _viewerReturnScroll !== null) {
        const main = document.getElementById('mainScroll');
        if (main) main.scrollTop = _viewerReturnScroll;
        _viewerReturnScroll = null;
      }
    });
  }
  async function _openPost(id, event) {
    initPostSystem();
    if (!window.FreeUpperPostSystem) { showToast(window.fuT('Post not available'), 'o'); return; }
    const main = document.getElementById('mainScroll');
    _viewerReturnScroll = main ? main.scrollTop : null;
    const returnFocus = event && event.currentTarget ? event.currentTarget : null;
    const known = _cardPosts.get(id);
    const opened = await window.FreeUpperPostSystem.open(id, {
      returnFocus, refresh: known && known._fuStale ? 'always' : 'if-stale'
    });
    if (!opened) _viewerReturnScroll = null;
  }

  function openProfileSafe(e, id) {
    if (!id) return;
    e.stopPropagation();
    if (window.Router && window.Router.openProfile) window.Router.openProfile(id);
  }
  window._searchOpenProfile = openProfileSafe;

  // ─── SEARCH UI ────────────────────────────────────────────
  // D3: recent searches are device-local only, account-scoped, capped at
  // 10, and clearable. The legacy browser-global key is deleted
  // unattributed so searches never leak across account switches.
  function recentKey() {
    try { localStorage.removeItem(RECENT_KEY); } catch (e) {}
    const user = getCurrentUser();
    return RECENT_KEY + ':' + (user && user.id ? user.id : 'guest');
  }
  function getRecentSearches() { try { return JSON.parse(localStorage.getItem(recentKey()) || '[]'); } catch (e) { return []; } }
  // ★ FIX: collapse prefix duplicates so typing "Monis" replaces "Mon", "Moni", etc.
  function addRecentSearch(q) {
    if (!q || q.trim().length < 2) return;
    const val = q.trim();
    const lower = val.toLowerCase();
    let list = getRecentSearches().filter(x => {
      const xl = (x || '').toLowerCase();
      if (xl === lower) return false;
      if (xl.startsWith(lower) || lower.startsWith(xl)) return false;
      return true;
    });
    list.unshift(val);
    localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, 10)));
  }
  function removeRecentSearch(q) {
    localStorage.setItem(recentKey(), JSON.stringify(getRecentSearches().filter(x => x.toLowerCase() !== q.toLowerCase())));
    renderDiscovery();
  }
  function clearAllRecent() { localStorage.removeItem(recentKey()); renderDiscovery(); }

  function showNormalHeader(show) { const el = document.getElementById('normalHeader'); if (el) el.style.display = show ? 'block' : 'none'; }
  function showTabs(show) { const el = document.getElementById('searchTabs'); if (el) el.classList.toggle('visible', show); }
  function renderTabsBar() {
    const defs = [
      { id: 'top', label: 'Top' },
      { id: 'users', label: 'Users' },
      { id: 'videos', label: 'Videos' },
      { id: 'photos', label: 'Photos' },
      { id: 'market', label: 'Market' },
      { id: 'hashtags', label: 'Hashtags' }
    ];
    document.getElementById('searchTabs').innerHTML = defs.map(t =>
      `<button class="tab${t.id===currentTab?' active':''}" data-tab="${t.id}" onclick="Search.switchTab('${t.id}')"><span>${t.label}</span></button>`
    ).join('');
  }

  function createSentinel() {
    if (document.getElementById('searchSentinel')) return;
    const s = document.createElement('div');
    s.id = 'searchSentinel';
    document.getElementById('resultsContainer')?.appendChild(s);
  }
  function showLoadingMore(show) {
    let el = document.getElementById('loadingMore');
    if (show) {
      if (!el) {
        el = document.createElement('div');
        el.id = 'loadingMore';
        el.className = 'load-more-row muted';
        el.innerHTML = `<span class="spin-icon"></span><span>Loading more</span>`;
        document.getElementById('resultsContainer')?.appendChild(el);
      }
      el.style.display = 'flex';
    } else if (el) el.style.display = 'none';
  }
  function showLoadMoreIdle() {
    document.getElementById('loadingMore')?.remove();
    document.getElementById('endResults')?.remove();
    if (document.getElementById('loadMoreIdle')) return;
    const el = document.createElement('div');
    el.id = 'loadMoreIdle';
    el.className = 'load-more-row';
    el.innerHTML = `<span class="dashed"></span><span>Load more</span>`;
    document.getElementById('resultsContainer')?.appendChild(el);
  }
  function showEndResults() {
    document.getElementById('loadingMore')?.remove();
    document.getElementById('loadMoreIdle')?.remove();
    let el = document.getElementById('endResults');
    if (!el) {
      el = document.createElement('div');
      el.id = 'endResults';
      el.className = 'load-more-row muted';
      el.textContent = "You're all caught up";
      document.getElementById('resultsContainer')?.appendChild(el);
    }
    el.style.display = 'flex';
  }
  function startInfiniteScroll() {
    disconnectObserver();
    const s = document.getElementById('searchSentinel');
    if (!s) return;
    const root = document.getElementById('mainScroll');
    observer = new IntersectionObserver(onReachBottom, { root, rootMargin: '500px', threshold: 0 });
    observer.observe(s);
  }
  function disconnectObserver() { if (observer) { observer.disconnect(); observer = null; } }
  async function onReachBottom(entries) {
    if (!entries[0].isIntersecting) return;
    if (loadingMore) return;
    const ts = paging[currentTab];
    if (!ts.hasMore) return;
    if (!currentQuery && !hashtagMode) return;
    loadingMore = true;
    showLoadingMore(true);
    if (hashtagMode) await loadHashtagResults(false);
    else await renderSearchResults(currentQuery, false);
    loadingMore = false;
  }
  function cacheCurrentTab(html) {
    if (!currentQuery && !hashtagMode) return;
    const key = hashtagMode ? 'hashtags' : currentTab;
    paging[key].cache = { query: currentQuery || currentHashtag, html };
  }

  async function renderDiscovery() {
    if(window.FreeUpperScreen?.isDisposed())return;
    ++_searchReqToken;
    showNormalHeader(true);
    if (!currentQuery && !hashtagMode) showTabs(false);
    disconnectObserver();
    const c = document.getElementById('resultsContainer');
    const recent = getRecentSearches();
    let recentHtml = '';
    if (recent.length) {
      recentHtml = `<div class="discovery-block"><div class="section-title">Recent Searches</div><div class="recent-wrap">${recent.map(r => {
        const isTag = r.startsWith('#');
        const action = isTag ? `Search.openHashtag('${escapeHtml(r.slice(1)).replace(/'/g,"\\'")}')` : `Search.runSearch('${escapeHtml(r).replace(/'/g,"\\'")}')`;
        return `<div class="recent-pill">${ICON.clock}<span onclick="${action}">${escapeHtml(r)}</span><span class="x-btn" onclick="event.stopPropagation();Search.removeRecent('${escapeHtml(r).replace(/'/g,"\\'")}')"><svg viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span></div>`;
      }).join('')}</div></div>`;
    }
    c.innerHTML = recentHtml + `<div class="center-loading"><span class="spin-icon"></span>Loading</div>`;
    await loadFollowSets();
    const [hashtags, users, posts, videos, photos, market] = await Promise.all([
      fetchTrendingHashtags(4), fetchSuggestedUsers(6), fetchTrendingPosts(3),
      fetchTrendingVideos(10), fetchTrendingPhotos(9), fetchTrendingMarket(6)
    ]);
    let html = recentHtml;
    html += `<div class="discovery-block"><div class="section-title">${ICON.fire}Trending Hashtags</div><div class="trend-tag-grid">${hashtags.map(h => `<div class="trend-tag-card" onclick="Search.openHashtag('${escapeHtml(h.tag)}')"><div class="box">${ICON.hashtag}</div><div class="name">#${escapeHtml(h.tag)}</div><div class="cnt">${formatCount(h.count)} posts</div></div>`).join('')}</div></div>`;
    if (users.length) {
      // ★ FIX: added data-user-id
      html += `<div class="discovery-block"><div class="section-title">${ICON.user}Suggested Users</div><div class="sugg-scroll">${users.map(u => {
        const state = relationshipState(u.id);
        const btn = state === 'self' ? '' : `<button class="follow-btn rel-${state}" data-user-id="${u.id}" onclick="toggleFollowHandler(event,'${u.id}')">${relLabel(state)}</button>`;
        const showBadge = u.verified_status && u.verified_status !== 'none' && u.verified_status !== 'pending';
        return `<div class="sugg-card" onclick="window.Router.openProfile('${u.id}')"><div class="sugg-avatar"><img src="${u.avatar_url||''}" onerror="this.style.display='none'">${showBadge?`<span class="vb">${ICON.check}</span>`:''}</div><div class="name">${escapeHtml(u.display_name||u.username||'')}</div><div class="handle">@${escapeHtml(u.username||'')}</div><div onclick="event.stopPropagation()">${btn}</div></div>`;
      }).join('')}</div></div>`;
    }
    if (posts.length) html += `<div class="discovery-block search-trending-posts"><div class="section-title">${ICON.trendUp}Trending Posts</div>${posts.map(trendingPostCard).join('')}</div>`;
    if (videos.length) {
      html += `<div class="discovery-block"><div class="section-title">${ICON.video}Trending Videos</div><div class="sugg-scroll">${videos.map(v => {
        const thumb = getThumb(tileMediaUrl(v));
        return `<div style="flex-shrink:0;width:120px;cursor:pointer;" data-search-post="${v.id}" tabindex="0" onclick="Search._openPost('${v.id}',event)"><div style="position:relative;width:120px;height:160px;border-radius:16px;overflow:hidden;background:#000;">${thumb ? `<img src="${escapeHtml(thumb)}" style="width:100%;height:100%;object-fit:cover;" loading="lazy" decoding="async">` : `<div class="sq-text-preview" style="background:linear-gradient(135deg,#7C3AED,#5B21B6);height:100%">${escapeHtml((v.title || '').slice(0, 80))}</div>`}<span data-search-views="${v.id}" style="position:absolute;bottom:9px;left:9px;color:#fff;font-weight:700;font-size:11.5px;text-shadow:0 1px 4px rgba(0,0,0,.7);">${formatCount(v.views)} views</span></div></div>`;
      }).join('')}</div></div>`;
    }
    if (photos.length) html += `<div class="discovery-block"><div class="section-title">${ICON.photo}Trending Photos</div>${renderSquareGrid(photos, false)}</div>`;
    if (market.length) html += `<div class="discovery-block"><div class="section-title">${ICON.market}Trending Marketplace</div><div class="sugg-scroll">${market.map(m => `<div style="flex-shrink:0;width:132px;cursor:pointer;" onclick="window.Router.openListing('${m.id}')"><div style="width:132px;height:132px;border-radius:16px;overflow:hidden;background:#eee;"><img src="${(m.images&&m.images[0]&&m.images[0].url)||''}" style="width:100%;height:100%;object-fit:cover;" loading="lazy" decoding="async"></div><div style="font-size:14px;font-weight:800;margin-top:7px;color:var(--p);">₦${Number(m.price||0).toLocaleString()}</div><div style="font-size:12px;color:#6b7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.title||'')}</div></div>`).join('')}</div></div>`;
    c.innerHTML = html || (recentHtml + emptyState('Nothing to discover yet'));
    mountSearchCards(c);
    window.FreeUpperScreen?.ready();
  }

  // ★ FIX: load-more must not clobber the token of an in-flight fresh search.
  async function renderSearchResults(q, replace = true) {
    if(window.FreeUpperScreen?.isDisposed())return;
    showNormalHeader(true); showTabs(true); renderTabsBar();
    const container = document.getElementById('resultsContainer');
    const tabForCall = currentTab;
    const ts = paging[tabForCall];
    const myToken = replace ? ++_searchReqToken : _searchReqToken;
    if (replace) {
      ts.offset = 0; ts.hasMore = true; ts.cache = null;
      container.innerHTML = `<div class="center-loading"><span class="spin-icon"></span>Loading</div>`;
    }
    await loadFollowSets();
    if (myToken !== _searchReqToken) return;
    let dataCount = 0, html = '', headHtml = '';
    if (tabForCall === 'users') {
      const users = await searchUsers(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = users.length;
      html = users.map(u => userRowHtml(u)).join('') || emptyState('No users found', `No users match "${q}"`);
      if (replace) headHtml = `<div class="results-head"><h2>Users<span class="cnt">(${formatCount(dataCount)} found)</span></h2></div>`;
    } else if (tabForCall === 'videos') {
      const posts = await searchVideos(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = posts.length;
      html = posts.length ? `<div class="vid-grid">${posts.map(vidCardHtml).join('')}</div>` : emptyState('No videos found', `No videos match "${q}"`);
      if (replace) headHtml = `<div class="results-head"><div><h2 style="margin-bottom:2px;">Videos</h2><div class="sub">Top videos matching "${escapeHtml(q)}"</div></div></div>`;
    } else if (tabForCall === 'photos') {
      const posts = await searchPhotos(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = posts.length;
      html = renderSquareGrid(posts, false) || emptyState('No photos found', `No photos match "${q}"`);
      if (replace) headHtml = `<div class="results-head"><h2>Photos<span class="cnt">(${formatCount(dataCount)} found)</span></h2></div>`;
    } else if (tabForCall === 'market') {
      const listings = await searchListings(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = listings.length;
      const cards = listings.map(marketCardHtml).join('');
      html = cards ? `<div class="market-grid">${cards}</div>` : emptyState('No listings found', `No listings match "${q}"`);
      if (replace) headHtml = `<div class="results-head"><h2>Market<span class="cnt">(${formatCount(dataCount)} found)</span></h2></div>`;
    } else if (tabForCall === 'hashtags') {
      const tags = await searchHashtagsOnly(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = tags.length;
      html = tags.map(t => `<div class="tag-row" onclick="Search.openHashtag('${escapeHtml(t)}')"><div class="box">${ICON.hashtag}</div><div class="info"><div class="name">#${escapeHtml(t)}</div></div><div class="chev">${ICON.chevRight}</div></div>`).join('') || emptyState('No hashtags found', `No hashtags match "${q}"`);
      if (replace) headHtml = `<div class="results-head"><h2>Hashtags<span class="cnt">(${formatCount(dataCount)} found)</span></h2></div>`;
    } else {
      const result = await searchAll(q, ts.offset);
      if (myToken !== _searchReqToken) return;
      dataCount = result.posts.length;
      const mixed = [];
      result.posts.forEach(p => mixed.push({ type: 'post', item: p }));
      result.users.slice(0, 4).forEach(u => mixed.push({ type: 'user', item: u }));
      result.market.slice(0, 4).forEach(m => mixed.push({ type: 'market', item: m }));
      result.hashtags.slice(0, 3).forEach(t => mixed.push({ type: 'hashtag', item: t }));
      html = mixed.map(e => {
        if (e.type === 'post') return trendingPostCard(e.item);
        if (e.type === 'user') return userRowHtml(e.item);
        if (e.type === 'market') return `<div class="market-grid" style="grid-template-columns:1fr;">${marketCardHtml(e.item)}</div>`;
        if (e.type === 'hashtag') return `<div class="tag-row" onclick="Search.openHashtag('${escapeHtml(e.item)}')"><div class="box">${ICON.hashtag}</div><div class="info"><div class="name">#${escapeHtml(e.item)}</div></div><div class="chev">${ICON.chevRight}</div></div>`;
        return '';
      }).join('');
      if (!html) html = emptyState('No results found', `We couldn't find anything for "${q}"`);
    }
    if (myToken !== _searchReqToken) return;
    if (replace) container.innerHTML = headHtml + html;
    else container.insertAdjacentHTML('beforeend', html);
    mountSearchCards(container);
    ts.offset += dataCount;
    ts.hasMore = dataCount === PAGE_SIZE;
    if (replace) cacheCurrentTab(container.innerHTML);
    createSentinel();
    if (!ts.hasMore) showEndResults(); else showLoadMoreIdle();
    startInfiniteScroll();
    window.FreeUpperScreen?.ready();
  }

  function openHashtag(tag) {
    if (!tag) return;
    const clean = tag.replace(/^#/, '');
    history.pushState({}, '', '?tag=' + encodeURIComponent(clean));
    enterHashtagMode(clean);
  }

  function renderHashtagHeaderShell() {
    const hh = document.getElementById('hashtagHeader');
    hh.style.display = 'block';
    hh.className = 'tag-header';
    // ★ FIX: was ICON.share which doesn't exist → now uses svgShare().
    hh.innerHTML = `
      <div class="top-row">
        <button class="back" onclick="Search.exitHashtagMode()">${ICON.back}</button>
        <div class="box">${ICON.hashtag}</div>
        <div class="title-block"><h1>#${escapeHtml(currentHashtag)}</h1><div class="cnt" id="hashtagCount"></div></div>
        <div class="side-actions"><button class="follow-btn rel-follow" id="hashtagFollowBtn" data-i18n=&#70;&#111;&#108;&#108;&#111;&#119;>Follow</button><button class="icon-btn">${svgShare()}</button></div>
      </div>
      <div class="subtabs" id="hashtagSubtabs">
        <button data-view="top" class="active" onclick="Search._setHashtagView('top')">${ICON.trendUp}Top</button>
        <button data-view="photos" onclick="Search._setHashtagView('photos')">${ICON.photo}Photos</button>
        <button data-view="videos" onclick="Search._setHashtagView('videos')">${ICON.video}Videos</button>
      </div>`;
  }

  async function enterHashtagMode(tag) {
    ++_searchReqToken;
    hashtagMode = true; currentHashtag = tag; hashtagView = 'top'; hashtagSort = 'top'; currentQuery = '';
    showNormalHeader(false); showTabs(false); disconnectObserver();
    renderHashtagHeaderShell();
    document.getElementById('searchInput').value = '';
    document.getElementById('clearBtn').classList.remove('show');
    const ts = paging.hashtags;
    ts.offset = 0; ts.hasMore = true; ts.cache = null;
    document.getElementById('resultsContainer').innerHTML = '';
    await loadHashtagResults(true);
  }

  function setHashtagView(view) {
    hashtagView = view;
    document.querySelectorAll('#hashtagSubtabs button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
    paging.hashtags.offset = 0; paging.hashtags.hasMore = true; paging.hashtags.cache = null;
    document.getElementById('resultsContainer').innerHTML = '';
    loadHashtagResults(true);
  }

  async function loadHashtagResults(replace = true) {
    const container = document.getElementById('resultsContainer');
    const ts = paging.hashtags;
    if (replace) { ts.offset = 0; ts.hasMore = true; container.innerHTML = ''; }
    const [posts, count] = await Promise.all([
      searchHashtagPosts(currentHashtag, hashtagSort, ts.offset),
      replace ? getHashtagCount(currentHashtag) : Promise.resolve(null)
    ]);
    if (replace && count !== null) {
      const el = document.getElementById('hashtagCount');
      if (el) el.textContent = `${formatCount(count)} posts`;
    }
    let html;
    if (hashtagView === 'photos') html = renderSquareGrid(posts.filter(p => tileMediaType(p) !== 'video'), true);
    else if (hashtagView === 'videos') html = posts.length ? `<div class="vid-grid">${posts.filter(p=>tileMediaType(p)==='video').map(vidCardHtml).join('')}</div>` : '';
    else html = `<div class="pcard-grid">${posts.map(pcardHtml).join('')}</div>`;
    if (!html) html = emptyState('No posts yet', `Be the first to post with #${currentHashtag}`);
    if (replace) container.innerHTML = html;
    else container.insertAdjacentHTML('beforeend', html);
    ts.offset += posts.length;
    ts.hasMore = posts.length === PAGE_SIZE;
    if (replace) cacheCurrentTab(container.innerHTML);
    createSentinel();
    if (!ts.hasMore) showEndResults(); else showLoadMoreIdle();
    startInfiniteScroll();
    window.FreeUpperScreen?.ready();
  }

  function switchTab(tab) {
      window.FUSound?.interaction?.('tap');
    ++_searchReqToken;
    const main = document.getElementById('mainScroll');
    if (main) paging[currentTab].scrollY = main.scrollTop;
    currentTab = tab;
    renderTabsBar();
    const cached = paging[tab].cache;
    if (cached && cached.query === currentQuery) {
      document.getElementById('resultsContainer').innerHTML = cached.html;
      mountSearchCards(document.getElementById('resultsContainer'));
      if (main) requestAnimationFrame(() => { main.scrollTop = paging[tab].scrollY || 0; });
      createSentinel(); startInfiniteScroll();
      return;
    }
    if (currentQuery) renderSearchResults(currentQuery, true);
    else if (tab === 'hashtags') renderHashtagsTabDiscovery();
    else renderDiscovery();
  }

  async function renderHashtagsTabDiscovery() {
    showNormalHeader(true); showTabs(true); renderTabsBar(); disconnectObserver();
    const c = document.getElementById('resultsContainer');
    c.innerHTML = `<div class="center-loading"><span class="spin-icon"></span>Loading</div>`;
    const hashtags = await fetchTrendingHashtags(30);
    c.innerHTML = `<div class="results-head"><h2>Hashtags<span class="cnt">(${formatCount(hashtags.length)} found)</span></h2></div>` +
      (hashtags.length ? hashtags.map(h => `<div class="tag-row" onclick="Search.openHashtag('${escapeHtml(h.tag)}')"><div class="box">${ICON.hashtag}</div><div class="info"><div class="name">#${escapeHtml(h.tag)}</div><div class="cnt">${formatCount(h.count)} posts</div></div><div class="chev">${ICON.chevRight}</div></div>`).join('') : emptyState('No hashtags yet'));
  }

  function onQueryInput(val) {
    const hadQuery = !!currentQuery;
    currentQuery = val.trim();
    document.getElementById('clearBtn').classList.toggle('show', !!currentQuery);
    clearTimeout(searchDebounce);
    if (!currentQuery) { ++_searchReqToken; disconnectObserver(); renderDiscovery(); return; }
    if (!hadQuery) { showTabs(true); renderTabsBar(); }
    searchDebounce = setTimeout(() => { addRecentSearch(currentQuery); renderSearchResults(currentQuery, true); }, 350);
  }
  function runSearch(q) { document.getElementById('searchInput').value = q; onQueryInput(q); }
  function onFocus() { if (!currentQuery) renderDiscovery(); }
  function clear() {
    ++_searchReqToken;
    document.getElementById('searchInput').value = '';
    document.getElementById('clearBtn').classList.remove('show');
    currentQuery = ''; disconnectObserver(); renderDiscovery();
  }
  function exitHashtagMode() {
    ++_searchReqToken;
    hashtagMode = false; currentHashtag = '';
    document.getElementById('hashtagHeader').style.display = 'none';
    showNormalHeader(true); disconnectObserver();
    history.pushState({}, '', '/search');
    renderDiscovery();
  }

  // ─── EXTERNAL LINK DELEGATION ────────────────────────────
  function wireModals() {
    document.addEventListener('click', (e) => {
      const a = e.target.closest('[data-extlink]');
      if (!a) return;
      e.preventDefault();
      try {
        const url = decodeURIComponent(a.dataset.extlink);
        window.open(url, '_blank', 'noopener,noreferrer');
      } catch (err) {}
    });
  }

  // ─── PUBLIC API ──────────────────────────────────────────
  window.Search = {
    switchTab, onQueryInput, onFocus, clear, runSearch,
    openHashtag, exitHashtagMode,
    _setHashtagView: setHashtagView,
    removeRecent: removeRecentSearch,
    clearAllRecent,
    _openPost: _openPost,
    reloadFollowSets: () => loadFollowSets(true) // ★ FIX: expose manual refresh
  };

  // Retained Search owns its query/results; the shell never re-runs init.
  const searchSnapshot = window.FreeUpperScreen?.takeSnapshot();
  window.FreeUpperScreen?.register({
    snapshot() {
      const controls = {currentTab,currentQuery,hashtagMode,currentHashtag,hashtagSort,hashtagView,scroll:document.getElementById('mainScroll').scrollTop};
      const container = document.getElementById('resultsContainer');
      if (container.querySelector('.center-loading')) return {controls};
      return {controls, paging, html:container.innerHTML, posts:[..._postStore], cardPosts:[..._cardPosts], following:[...followingSet], followers:[...followerSet], bookmarks:[], header:document.getElementById('hashtagHeader').innerHTML};
    },
    dispose() { clearTimeout(searchDebounce); ++_searchReqToken; disconnectObserver(); _postStore.clear(); _cardPosts.clear(); }
  });
  function restoreSearch(snapshot) {
    if (!snapshot?.controls) return false;
    const c=snapshot.controls;
    currentTab=c.currentTab;currentQuery=c.currentQuery;hashtagMode=c.hashtagMode;
    currentHashtag=c.currentHashtag;hashtagSort=c.hashtagSort;hashtagView=c.hashtagView;
    document.getElementById('searchInput').value=currentQuery;
    document.getElementById('clearBtn').classList.toggle('show',!!currentQuery);
    if (snapshot.html === undefined) {
      if (hashtagMode) { showNormalHeader(false);showTabs(false);renderHashtagHeaderShell();loadHashtagResults(true); }
      else if (currentQuery) renderSearchResults(currentQuery,true);
      else renderDiscovery();
    } else {
      Object.assign(paging,snapshot.paging);
      for (const [id,post] of snapshot.posts) _postStore.set(id,post);
      for (const [id,post] of (snapshot.cardPosts || [])) _cardPosts.set(id,post);
      followingSet=new Set(snapshot.following);followerSet=new Set(snapshot.followers);followSetsLoaded=true;
      showNormalHeader(!hashtagMode);showTabs(!!currentQuery && !hashtagMode);renderTabsBar();
      const header=document.getElementById('hashtagHeader');header.innerHTML=snapshot.header;header.style.display=hashtagMode?'block':'none';
      document.getElementById('resultsContainer').innerHTML=snapshot.html;
      mountSearchCards(document.getElementById('resultsContainer'));
      if (currentQuery || hashtagMode) { createSentinel();startInfiniteScroll(); }
      window.FreeUpperScreen?.ready();
    }
    requestAnimationFrame(()=>{document.getElementById('mainScroll').scrollTop=c.scroll;});
    return true;
  }

  // ─── INIT ────────────────────────────────────────────────
  function init() {
    document.getElementById('searchIcon').innerHTML = ICON.search;
    document.getElementById('clearBtn').innerHTML = ICON.close;
    wireModals();
    initPostSystem();

    // ★ FIX: retry follow-set load when auth resolves
    if (window.AuthUser && window.AuthUser.onChange) {
      window.AuthUser.onChange(() => {
        loadFollowSets(true).then(() => {
          // Re-render anything currently showing follow buttons so they reflect the new state
          if (currentQuery) renderSearchResults(currentQuery, true);
          else if (!hashtagMode) renderDiscovery();
        });
      });
    }

    const params = new URLSearchParams(window.location.search);
    const tagParam = params.get('tag') || params.get('hashtag');
    const queryParam = params.get('q');
    const postParam = params.get('post');
    showTabs(false);
    if (restoreSearch(searchSnapshot)) {}
    else if (tagParam) enterHashtagMode(tagParam);
    else if (queryParam) { document.getElementById('searchInput').value = queryParam; runSearch(queryParam); }
    else renderDiscovery();
    // Legacy /search?post=ID share links open the shared viewer in
    // place over Search (share now emits Router URLs, never this).
    if (postParam) _openPost(postParam);
    const main = document.getElementById('mainScroll');
    if (main) main.addEventListener('scroll', function () {
      if (currentQuery || hashtagMode) paging[currentTab].scrollY = main.scrollTop;
    }, { passive: true });
    window.addEventListener('popstate', () => {
      const np = new URLSearchParams(location.search);
      const t = np.get('tag');
      if (t) enterHashtagMode(t);
      else {
        hashtagMode = false;
        document.getElementById('hashtagHeader').style.display = 'none';
        showNormalHeader(true); renderDiscovery();
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
