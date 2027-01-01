// =====================================================================
// index-feed.js
// FreeUpper Feed Controller — v4.1.0 (Algorithm v6 snapshots)
// =====================================================================
//
// PURPOSE
// -----------------------------------------------------------------
// This is the middle layer between data and ranking:
//
//   posts.js (raw data) → index-feed.js (this file) → index-algorithm.js
//                              ↓
//                     ranked, paginated feed
//                              ↓
//                  index.html's existing render functions
//
// It does NOT:
//   - render any HTML
//   - query Supabase directly for posts (PostsAPI does that)
//   - decide scoring math (index-algorithm.js does that)
//
// It DOES:
//   - load a candidate pool from PostsAPI
//   - rank it once into a session-stable Algorithm v6 snapshot
//   - append later candidates to the unseen tail without moving
//     posts the user may already be viewing
//   - hand out pages of ranked posts (matches your PAGE_SIZE pattern)
//   - load/cache the user's profile.interests from Supabase
//   - debounce-save interest updates so we don't hammer the DB on
//     every single like
//   - track per-creator affinity in memory + localStorage
//   - listen to PostsAPI realtime and re-rank/patch as needed
//   - expose a small event bus so index.html can react without
//     this file knowing anything about your DOM
//
// DEPENDENCIES:
//   window.PostsAPI          (posts.js)
//   window.FreeUpperAlgorithm (index-algorithm.js + index-algorithm-v6.js)
//   window.sb                (Supabase client, for profile persistence)
//
// =====================================================================

(function () {
  'use strict';

  if (!window.PostsAPI) {
    console.error('index-feed.js: PostsAPI missing. Load posts.js first.');
    return;
  }
  if (!window.FreeUpperAlgorithm) {
    console.error('index-feed.js: FreeUpperAlgorithm missing. Load index-algorithm.js first.');
    return;
  }

  const API = window.PostsAPI;
  const Algorithm = window.FreeUpperAlgorithm;

  // ===================================================================
  // CONFIG
  // ===================================================================
  const CONFIG = {
    CANDIDATE_POOL_SIZE: 100,   // how many posts we pull + rank at once
    PAGE_SIZE: 5,               // matches your existing index.html PAGE_SIZE
    INTEREST_SAVE_DEBOUNCE_MS: 4000,
    CREATOR_SCORES_STORAGE_KEY: 'freeupper_creator_scores',
    SEEN_STORAGE_KEY: 'freeupper_seen_posts',
    MAX_STORED_SEEN: 500
  };

  // ===================================================================
  // STATE
  // ===================================================================
  const state = {
    profile: null,               // { id, interests: {...}, onboarding_completed }
    rawPosts: [],                // unranked candidate pool from PostsAPI
    rankedPosts: [],             // snapshot order; visible posts never move
    snapshot: null,              // Algorithm v6 session snapshot
    sessionId: (window.crypto && typeof window.crypto.randomUUID === 'function')
      ? window.crypto.randomUUID()
      : 'feed-' + Date.now().toString(36),
    viewerId: null,
    seenIds: new Set(),          // persisted seen ids (recently-seen penalty)
    creatorScores: new Map(),    // userId -> 0..1 affinity
    source: 'composer',
    page: 0,                     // current page index into rankedPosts
    loading: false,
    refreshing: false,
    hasMore: true,
    initialized: false,
    realtimeStarted: false,
    interestSaveTimer: null,
    pendingInterests: null
  };

  // ===================================================================
  // EVENT BUS
  // ===================================================================
  const bus = new EventTarget();
  function emit(name, detail = {}) {
    bus.dispatchEvent(new CustomEvent(name, { detail }));
  }

  // ===================================================================
  // PROFILE / INTERESTS
  // ===================================================================
  async function loadProfile(userId) {
    if (!userId) {
      state.profile = null;
      return null;
    }
    try {
      // Interests are owner-only (D10): read via secure RPC.
      const { data: rows, error } = await window.sb.rpc('get_my_interests');
      if (error) throw error;
      const data = (rows && rows[0]) || {};
      state.profile = {
        id: userId,
        interests: data.interests || {},
        onboarding_completed: !!data.onboarding_completed
      };
      return state.profile;
    } catch (err) {
      console.warn('index-feed.js: failed to load profile interests:', err);
      state.profile = { id: userId, interests: {}, onboarding_completed: false };
      return state.profile;
    }
  }

  function getProfile() {
    return state.profile;
  }

  function needsOnboarding() {
    return !!state.profile && !state.profile.onboarding_completed;
  }

  // Debounced save so we don't write to Supabase on every single tap.
  // Multiple registerInteraction() calls within the window get merged
  // into one write of the latest interests object.
  function scheduleInterestSave(interests) {
    state.pendingInterests = interests;
    if (state.interestSaveTimer) {
      clearTimeout(state.interestSaveTimer);
    }
    state.interestSaveTimer = setTimeout(async () => {
      const toSave = state.pendingInterests;
      state.pendingInterests = null;
      state.interestSaveTimer = null;
      if (!state.profile || !state.profile.id || !toSave) return;
      try {
        const { error } = await window.sb.rpc('save_my_interests', { p_interests: toSave });
        if (error) throw error;
        emit('interests-saved', { interests: toSave });
      } catch (err) {
        console.warn('index-feed.js: failed to save interests:', err);
      }
    }, CONFIG.INTEREST_SAVE_DEBOUNCE_MS);
  }

  // Called by index.html once, right after onboarding chips are submitted.
  // This writes immediately (no debounce) since it's a deliberate one-time action.
  async function saveOnboardingInterests(interestsObject) {
    if (!state.profile || !state.profile.id) return false;
    try {
      const { error } = await window.sb.rpc('save_my_interests', {
        p_interests: interestsObject, p_onboarding_completed: true
      });
      if (error) throw error;
      state.profile.interests = interestsObject;
      state.profile.onboarding_completed = true;
      emit('onboarding-completed', { interests: interestsObject });
      return true;
    } catch (err) {
      console.error('index-feed.js: failed to save onboarding interests:', err);
      return false;
    }
  }

  // ===================================================================
  // CREATOR SCORES (in-memory + localStorage persistence)
  // ===================================================================
  function loadCreatorScoresFromStorage() {
    try {
      const raw = localStorage.getItem(CONFIG.CREATOR_SCORES_STORAGE_KEY);
      if (!raw) return new Map();
      const obj = JSON.parse(raw);
      return new Map(Object.entries(obj));
    } catch (_) {
      return new Map();
    }
  }

  function saveCreatorScoresToStorage() {
    try {
      const obj = Object.fromEntries(state.creatorScores);
      localStorage.setItem(CONFIG.CREATOR_SCORES_STORAGE_KEY, JSON.stringify(obj));
    } catch (_) {
      // localStorage full or unavailable — non-fatal, just skip persistence
    }
  }

  // ===================================================================
  // SEEN POSTS (persisted across reloads so scroll position feels stable)
  // ===================================================================
  function loadSeenFromStorage() {
    try {
      const raw = localStorage.getItem(CONFIG.SEEN_STORAGE_KEY);
      if (!raw) return;
      const ids = JSON.parse(raw);
      if (Array.isArray(ids)) state.seenIds = new Set(ids);
      // Persisted ids are recently seen, not seen in this session, so
      // they receive the smaller v6 penalty. Current-session visibility
      // still goes through Algorithm.markSeen() via markSeen() below.
    } catch (_) { /* non-fatal */ }
  }

  function safeSetFromGetter(name) {
    try {
      const value = typeof window[name] === 'function' ? window[name]() : null;
      if (value instanceof Set) return value;
      if (Array.isArray(value)) return new Set(value);
    } catch (_) { /* getter not ready yet */ }
    return new Set();
  }

  // Context Algorithm v6 needs beyond profile interests. Getters are
  // read at ranking time because index.html exposes them after this
  // module loads. Missing getters degrade to empty sets, never errors.
  // Viewer location context for ranking only (never rendered):
  // home = locked first-signup location from the owner's private
  // profile mirror; current = latest trusted session registration.
  let currentSessionLocation = null;
  if (typeof document !== 'undefined') {
    document.addEventListener('freeupper:session-location', (event) => {
      const detail = event.detail || {};
      if (detail.country_code || detail.region) {
        currentSessionLocation = { countryCode: detail.country_code || '', region: detail.region || '' };
        if (state.rawPosts && state.rawPosts.length) rerank();
      }
    });
  }
  function getViewerLocations() {
    let home = null;
    try {
      const me = window.AuthUser && window.AuthUser.getCurrentUser();
      if (me && me.homeCountryCode) {
        home = { countryCode: me.homeCountryCode, region: me.homeRegion || '' };
      }
    } catch (_) { /* ranking degrades without location */ }
    return { home, current: currentSessionLocation };
  }

  function getRankingOptions() {
    return {
      viewerLocations: getViewerLocations(),
      viewerId: state.viewerId || state.profile?.id || null,
      sessionId: state.sessionId,
      followingIds: safeSetFromGetter('getFollowingSet'),
      blockedIds: safeSetFromGetter('getBlockedSet'),
      hiddenIds: safeSetFromGetter('getHiddenPostsSet'),
      recentlySeenIds: state.seenIds
    };
  }

  function getSessionId() {
    return state.sessionId;
  }

  function getSnapshot() {
    return state.snapshot;
  }

  function saveSeenToStorage(postId) {
    try {
      const raw = localStorage.getItem(CONFIG.SEEN_STORAGE_KEY);
      let ids = raw ? JSON.parse(raw) : [];
      if (!ids.includes(postId)) {
        ids.push(postId);
        if (ids.length > CONFIG.MAX_STORED_SEEN) {
          ids = ids.slice(ids.length - CONFIG.MAX_STORED_SEEN);
        }
        localStorage.setItem(CONFIG.SEEN_STORAGE_KEY, JSON.stringify(ids));
      }
    } catch (_) { /* non-fatal */ }
  }

  // ===================================================================
  // RANKING
  // ===================================================================
  function rerank() {
    const options = getRankingOptions();
    if (typeof Algorithm.createSnapshot === 'function') {
      state.snapshot = Algorithm.createSnapshot(
        state.rawPosts,
        state.profile,
        state.creatorScores,
        options
      );
      state.rankedPosts = state.snapshot.posts;
    } else {
      // v6 script failed to load: v5 rank() still works.
      state.snapshot = null;
      state.rankedPosts = Algorithm.rank(
        state.rawPosts,
        state.profile,
        state.creatorScores,
        options
      );
    }
    state.page = 0; // a new snapshot is a new feed session position
  }

  // ===================================================================
  // CANDIDATE POOL LOADING
  // ===================================================================
  // Note: this pulls a larger pool than one page needs (CANDIDATE_POOL_SIZE)
  // so the algorithm has enough posts to meaningfully rank. Pagination
  // afterward (getPage / loadMore) just slices the already-ranked array —
  // it does NOT re-query Supabase per page. This matches your existing
  // index.html pattern of loading everything then paginating client-side.
  // ===================================================================
  async function loadCandidatePool(source) {
    const items = await API.loadFeedWithReposts(0, CONFIG.CANDIDATE_POOL_SIZE, source);
    // Unwrap { feedType, sortTime, post } → flat post objects, but keep
    // feedType/context accessible via PostsAPI.getFeedContext(post.id)
    // exactly like your current index.html already does.
    return items.map(item => item.post).filter(Boolean);
  }

  // ===================================================================
  // PUBLIC: INITIAL LOAD
  // ===================================================================
  async function loadInitial(options = {}) {
    if (state.loading) return getCurrentPage();
    state.loading = true;

    const source = options.source !== undefined ? options.source : state.source;
    state.source = source;

    try {
      const userId = options.userId || state.profile?.id || null;
      state.viewerId = userId;

      if (userId && !state.profile) {
        await loadProfile(userId);
      }
      if (!state.creatorScores.size) {
        state.creatorScores = loadCreatorScoresFromStorage();
      }
      loadSeenFromStorage();

      state.rawPosts = await loadCandidatePool(source);
      rerank();
      state.hasMore = state.rawPosts.length >= CONFIG.CANDIDATE_POOL_SIZE;
      state.initialized = true;

      emit('loaded', { posts: getCurrentPage() });
      return getCurrentPage();
    } catch (err) {
      console.error('index-feed.js: loadInitial error:', err);
      emit('error', { error: err });
      return [];
    } finally {
      state.loading = false;
    }
  }

  // ===================================================================
  // PUBLIC: SEED FROM AN ALREADY-FETCHED POOL (Home content-first, L1)
  // -------------------------------------------------------------------
  // index.html reloadPosts() already fetched the candidate pool for
  // first paint (loadFeedWithReposts(0, 100, 'composer')). Seeding
  // this controller from that same pool replaces the old behaviour of
  // loadInitial() re-running the identical candidate pipeline a
  // second (and, from init, potentially third) time per load/refresh.
  // Profile/interests, creator scores and seen state load exactly as
  // loadInitial() loaded them, and the snapshot is ranked from the
  // same posts the visible feed ranks — ranking order and seen
  // behaviour are unchanged; only the duplicate fetch is gone.
  // Posts are shallow-cloned so patchPost()/realtime replacement in
  // this controller never mutates index.html's allPosts objects.
  // ===================================================================
  let seedGeneration = 0;
  async function seedInitial(options = {}) {
    const generation = ++seedGeneration;
    const source = options.source !== undefined ? options.source : state.source;
    state.source = source;
    const posts = Array.isArray(options.posts) ? options.posts : [];
    try {
      const userId = options.userId || state.profile?.id || null;
      state.viewerId = userId;
      if (userId && !state.profile) {
        await loadProfile(userId);
      }
      // A newer seed (refresh) superseded this one while the profile
      // loaded; do not let the older pool overwrite the newer state.
      if (generation !== seedGeneration) return getCurrentPage();
      if (!state.creatorScores.size) {
        state.creatorScores = loadCreatorScoresFromStorage();
      }
      loadSeenFromStorage();
      state.rawPosts = posts.map(post => ({ ...post }));
      rerank();
      state.hasMore = state.rawPosts.length >= CONFIG.CANDIDATE_POOL_SIZE;
      state.initialized = true;
      emit('loaded', { posts: getCurrentPage() });
      return getCurrentPage();
    } catch (err) {
      console.error('index-feed.js: seedInitial error:', err);
      emit('error', { error: err });
      return getCurrentPage();
    }
  }

  // ===================================================================
  // PUBLIC: PAGINATION (client-side, over the already-ranked pool)
  // ===================================================================
  function getCurrentPage() {
    const start = 0;
    const end = (state.page + 1) * CONFIG.PAGE_SIZE;
    return state.rankedPosts.slice(start, end);
  }

  function loadNextPage() {
    const maxPage = Math.ceil(state.rankedPosts.length / CONFIG.PAGE_SIZE) - 1;
    if (state.page >= maxPage) {
      // Ran out of ranked posts — try pulling a fresh, larger pool.
      return loadMoreFromSource();
    }
    state.page += 1;
    const posts = getCurrentPage();
    emit('page-advanced', { posts, page: state.page });
    return posts;
  }

  // Falls back to re-fetching more candidates from PostsAPI when the
  // ranked pool is exhausted (user has scrolled through everything).
  async function loadMoreFromSource() {
    if (state.loading || !state.hasMore) return getCurrentPage();
    state.loading = true;
    try {
      const items = await API.loadFeedWithReposts(
        state.rawPosts.length,
        CONFIG.CANDIDATE_POOL_SIZE,
        state.source
      );
      const newPosts = items.map(item => item.post).filter(Boolean);
      if (!newPosts.length) {
        state.hasMore = false;
        emit('end');
        return getCurrentPage();
      }
      // Merge raw candidates, then rank only the new posts and append
      // them to the snapshot tail. Existing order never moves, so the
      // user's scroll position stays stable.
      const rankedBefore = state.rankedPosts.length;
      const merged = new Map(state.rawPosts.map(p => [p.id, p]));
      newPosts.forEach(p => merged.set(p.id, p));
      state.rawPosts = [...merged.values()];
      if (state.snapshot && typeof Algorithm.appendToSnapshot === 'function') {
        Algorithm.appendToSnapshot(
          state.snapshot,
          newPosts,
          state.profile,
          state.creatorScores,
          getRankingOptions()
        );
        state.rankedPosts = state.snapshot.posts;
      } else {
        rerank();
      }
      state.page = Math.max(0, Math.ceil(rankedBefore / CONFIG.PAGE_SIZE) - 1);
      state.hasMore = newPosts.length >= CONFIG.CANDIDATE_POOL_SIZE;
      const posts = getCurrentPage();
      emit('more', { posts });
      return posts;
    } catch (err) {
      console.error('index-feed.js: loadMoreFromSource error:', err);
      emit('error', { error: err });
      return getCurrentPage();
    } finally {
      state.loading = false;
    }
  }

  // ===================================================================
  // PUBLIC: REFRESH (pull-to-refresh, tab switch, logo tap)
  // ===================================================================
  async function refresh(options = {}) {
    if (state.refreshing) return getCurrentPage();
    state.refreshing = true;
    try {
      Algorithm.resetSeen();
      state.sessionId = (window.crypto && typeof window.crypto.randomUUID === 'function')
        ? window.crypto.randomUUID()
        : 'feed-' + Date.now().toString(36);
      if (options.userId) state.viewerId = options.userId;
      const source = options.source !== undefined ? options.source : state.source;
      state.source = source;
      state.rawPosts = await loadCandidatePool(source);
      rerank();
      state.hasMore = state.rawPosts.length >= CONFIG.CANDIDATE_POOL_SIZE;
      emit('refreshed', { posts: getCurrentPage() });
      return getCurrentPage();
    } catch (err) {
      console.error('index-feed.js: refresh error:', err);
      emit('error', { error: err });
      return [];
    } finally {
      state.refreshing = false;
    }
  }

  // ===================================================================
  // PUBLIC: SOURCE SWITCH (e.g. composer vs studio feeds, if you use that)
  // ===================================================================
  async function setSource(source) {
    return refresh({ source });
  }

  // ===================================================================
  // PUBLIC: INTERACTION REGISTRATION
  // ===================================================================
  // Call this from index-interactions.js / your existing toggleReaction()
  // etc. right after a successful API call. Example:
  //
  //   const result = await PostsAPI.toggleLike(postId);
  //   FreeUpperFeed.registerInteraction(postId, result.liked ? 'like' : 'unlike');
  //
  // This updates BOTH the topic-interest vector and the creator-affinity
  // map, then debounce-saves the interest vector to Supabase.
  // ===================================================================
  function registerInteraction(postId, type) {
    const post = state.rawPosts.find(p => p.id === postId);
    if (!post) return;

    // Update topic interests
    if (state.profile) {
      const updated = Algorithm.updateInterests(state.profile.interests, post, type);
      state.profile.interests = updated;
      scheduleInterestSave(updated);
    }

    // Update creator affinity
    state.creatorScores = Algorithm.updateCreatorScore(
      state.creatorScores,
      post.user_id,
      type
    );
    saveCreatorScoresToStorage();

    // A meaningful interaction implicitly counts as "seen"
    markSeen(postId);

    emit('interaction-registered', { postId, type });
  }

  // ===================================================================
  // PUBLIC: SEEN TRACKING
  // ===================================================================
  function markSeen(postId) {
    if (postId) state.seenIds.add(postId);
    Algorithm.markSeen(postId);
    saveSeenToStorage(postId);
  }

  function markManySeen(ids = []) {
    ids.forEach(markSeen);
  }

  // ===================================================================
  // PUBLIC: LOCAL PATCHING (for optimistic UI / realtime updates)
  // ===================================================================
  function patchPost(postId, changes = {}) {
    const idx = state.rawPosts.findIndex(p => p.id === postId);
    if (idx === -1) return null;
    const updated = { ...state.rawPosts[idx], ...changes };
    // Clear cached topic inference if text fields changed
    if (changes.title || changes.content || changes.description || changes.tags) {
      delete updated._topics;
    }
    state.rawPosts[idx] = updated;
    const rankedIdx = state.rankedPosts.findIndex(p => p.id === postId);
    if (rankedIdx !== -1) {
      state.rankedPosts[rankedIdx] = updated;
    }
    if (state.snapshot) {
      const snapshotIdx = state.snapshot.posts.findIndex(p => p.id === postId);
      if (snapshotIdx !== -1) state.snapshot.posts[snapshotIdx] = updated;
    }
    emit('post-patched', { post: updated });
    return updated;
  }

  function removePost(postId) {
    state.rawPosts = state.rawPosts.filter(p => p.id !== postId);
    state.rankedPosts = state.rankedPosts.filter(p => p.id !== postId);
    if (state.snapshot) {
      state.snapshot.posts = state.snapshot.posts.filter(p => p.id !== postId);
      state.snapshot.postIds = state.snapshot.postIds.filter(id => id !== postId);
      state.rankedPosts = state.snapshot.posts;
    }
    emit('post-removed', { postId });
  }

  async function reloadSinglePost(postId) {
    try {
      const fresh = await API.loadPostById(postId);
      if (fresh) {
        patchPost(postId, fresh);
      }
      return fresh;
    } catch (err) {
      console.warn('index-feed.js: reloadSinglePost error:', err);
      return null;
    }
  }

  // ===================================================================
  // REALTIME
  // ===================================================================
  function startRealtime() {
    if (state.realtimeStarted) return;
    if (typeof API.subscribeToAll !== 'function') {
      console.warn('index-feed.js: PostsAPI.subscribeToAll unavailable.');
      return;
    }
    state.realtimeStarted = true;
    API.subscribeToAll(change => handleRealtimeChange(change));
  }

  function handleRealtimeChange(change) {
    if (!change || !change.table) return;
    const { table, event, payload } = change;

    switch (table) {
      case 'posts':
        if (event === 'INSERT') {
          emit('new-post-available', { postId: payload.id });
        } else if (event === 'UPDATE') {
          if (payload.is_hidden === true) {
            removePost(payload.id);
          } else {
            patchPost(payload.id, payload);
          }
        } else if (event === 'DELETE') {
          removePost(payload.id);
        }
        break;

      case 'post_likes':
        emit('post-like-change', { postId: payload.post_id, event });
        break;

      case 'comments':
        emit('comment-change', { postId: payload.post_id, event });
        break;

      case 'reposts':
        API.clearFeedContext?.();
        emit('repost-change', { postId: payload.post_id, event });
        break;

      case 'bookmarks':
        emit('bookmark-change', { postId: payload.post_id, event });
        break;

      case 'shares':
        emit('share-change', { postId: payload.post_id, event });
        break;
    }
  }

  function stopRealtime() {
    if (typeof API.unsubscribe === 'function') {
      API.unsubscribe();
    }
    state.realtimeStarted = false;
  }

  // ===================================================================
  // DEBUG HELPERS
  // ===================================================================
  function getState() {
    return {
      profile: state.profile,
      rawCount: state.rawPosts.length,
      rankedCount: state.rankedPosts.length,
      page: state.page,
      hasMore: state.hasMore,
      creatorScoreCount: state.creatorScores.size,
      source: state.source,
      sessionId: state.sessionId,
      algorithmVersion: Algorithm.version || null,
      snapshotId: state.snapshot ? state.snapshot.id : null
    };
  }

  // ─── FIX: expose the live creatorScores Map ──────────────────────
  // index.html's own ranking call (getFilteredSortedPosts -> 'foryou'
  // branch) currently passes `new Map()` to FreeUpperAlgorithm.rank()
  // instead of the real, learned creator-affinity scores, because
  // there was previously no way to read them out of this module.
  // Returns the SAME Map instance (not a copy) so it always reflects
  // the latest state without index.html having to re-fetch it after
  // every interaction.
  function getCreatorScores() {
    return state.creatorScores;
  }

  function explainPost(postId) {
    const post = state.rawPosts.find(p => p.id === postId);
    if (!post) return null;
    return Algorithm.explain(post, state.profile, state.creatorScores, getRankingOptions());
  }

  // ===================================================================
  // PUBLIC API
  // ===================================================================
  window.FreeUpperFeed = {
    // lifecycle
    loadInitial,
    seedInitial,
    refresh,
    setSource,

    // pagination
    getCurrentPage,
    loadNextPage,

    // profile / onboarding
    loadProfile,
    getProfile,
    needsOnboarding,
    saveOnboardingInterests,

    // interactions
    registerInteraction,
    markSeen,
    markManySeen,

    // local patching
    patchPost,
    removePost,
    reloadSinglePost,

    // realtime
    startRealtime,
    stopRealtime,

    // events
    on(name, cb) { bus.addEventListener(name, cb); },
    off(name, cb) { bus.removeEventListener(name, cb); },

    // debug
    getState,
    explainPost,

    // FIX: real creator-affinity map, for index.html's ranking call
    getCreatorScores,

    // Algorithm v6 context, shared with foryou.js
    getRankingOptions,
    getSessionId,
    getSnapshot
  };

  console.log('✅ FreeUpper Feed Controller v4.1.0 loaded — Algorithm v6 snapshots.');
})();
