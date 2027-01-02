// Home content-first loading, slice L1 (in-memory layer only).
// Behavioural vm harnesses for foryou.js / explore.js / market.js /
// index-feed.js with a minimal fake DOM, PostsAPI error propagation
// via the quote fixture, and source contracts for index.html wiring
// that only a browser could otherwise reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { postsFixture } from './helpers/quote-posts-api-fixture.js';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const tick = () => new Promise(r => setTimeout(r, 0));

// ─── Minimal fake DOM ─────────────────────────────────────────────
class El {
  constructor(tag = 'div', registry = null) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this._html = '';
    this._registry = registry;
    this._classes = new Set();
    this._listeners = {};
    const self = this;
    this.classList = {
      add: (...c) => c.forEach(x => self._classes.add(x)),
      remove: (...c) => c.forEach(x => self._classes.delete(x)),
      toggle: (c, force) => {
        const on = force === undefined ? !self._classes.has(c) : !!force;
        if (on) self._classes.add(c); else self._classes.delete(c);
        return on;
      },
      contains: c => self._classes.has(c)
    };
  }
  set id(v) { this._id = v; if (this._registry && v) this._registry.set(v, this); }
  get id() { return this._id || ''; }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(' '); }
  set innerHTML(v) {
    this._html = String(v);
    this.children = [];
    this._firstChild = null;
    // Register id="..." descendants like a browser would.
    if (this._registry) {
      for (const m of this._html.matchAll(/id="([^"]+)"/g)) {
        if (!this._registry.has(m[1]) || this._registry.get(m[1])._detached) {
          const el = new El('div', this._registry);
          el.id = m[1];
          const cls = this._html.slice(Math.max(0, m.index - 200), m.index + 200)
            .match(new RegExp('id="' + m[1] + '"[^>]*class="([^"]*)"|class="([^"]*)"[^>]*id="' + m[1] + '"'));
          if (cls) el.className = cls[1] || cls[2] || '';
        }
      }
    }
  }
  get innerHTML() { return this._html; }
  get firstElementChild() {
    if (!this._firstChild) {
      this._firstChild = new El('div', this._registry);
      this._firstChild._html = this._html;
    }
    return this._firstChild;
  }
  appendChild(child) {
    this.children.push(child);
    if (child.id && this._registry) this._registry.set(child.id, child);
    return child;
  }
  insertBefore(child, ref) {
    const i = this.children.indexOf(ref);
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    return child;
  }
  removeEventListener() {}
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  click() { (this._listeners.click || []).forEach(fn => fn({ target: this })); }
  contains(child) { return this.children.includes(child); }
  querySelectorAll(selector) {
    if (selector === '.explore-cat-chip') {
      const slot = this._registry?.get('explore-cat-chips-slot');
      const html = this._html.includes('explore-cat-chip') ? this._html : (slot?._html || '');
      const cache = (this._registry._chips ||= new Map());
      return [...html.matchAll(/data-cat="([^"]*)"/g)].map(m => {
        if (!cache.has(m[1])) {
          const el = new El('button', this._registry);
          el.dataset.cat = m[1];
          cache.set(m[1], el);
        }
        return cache.get(m[1]);
      });
    }
    if (selector === '.explore-card') {
      return [...this._html.matchAll(/data-post-id="([^"]+)"/g)].map(m => {
        const el = new El('div', this._registry);
        el.dataset.postId = m[1];
        return el;
      });
    }
    return [];
  }
  querySelector() { return null; }
  get text() {
    return this._html + this.children.map(c => c.text).join('');
  }
}

function fakeDocument() {
  const registry = new Map();
  return {
    registry,
    readyState: 'complete',
    getElementById: id => registry.get(id) || null,
    createElement: tag => new El(tag, registry),
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
}

const post = (id, extra = {}) => ({
  id, user_id: 'author-' + id, title: 'Post ' + id, content: 'Body ' + id,
  category: 'comedy', tags: [], views: 10, reactions: { like: 1 },
  timestamp: new Date().toISOString(), profile: { id: 'author-' + id },
  media: [], ...extra
});

// ─── PostsAPI error propagation ───────────────────────────────────
test('PostsAPI.loadAllPosts throws on error; genuine empty stays []', async () => {
  const failing = postsFixture({ readError: { message: 'network down' } });
  await assert.rejects(failing.api.loadAllPosts(), err => err && err.message === 'network down');
  const empty = postsFixture({ rows: [] });
  assert.equal((await empty.api.loadAllPosts()).length, 0);
});

// ─── For You ──────────────────────────────────────────────────────
function forYouHarness() {
  const document = fakeDocument();
  let allPosts = [];
  let status = 'ready';
  const window = {
    getCurrentUser: () => ({ id: 'viewer', isLoggedIn: true }),
    getAllPosts: () => allPosts,
    getHomeFeedStatus: () => status,
    getHiddenPostsSet: () => new Set(),
    getBlockedSet: () => new Set(),
    getCategoryFilter: () => '',
    getSortMethod: () => 'foryou',
    getSearchQuery: () => '',
    shouldShuffleHomeOnce: () => false,
    getFeedShuffleSeed: () => 1,
    getFollowingSet: () => new Set(),
    escapeHtml: s => String(s || ''),
    truncateName: (s, n) => String(s || '').slice(0, n),
    initPlayers: () => {},
    FreeUpperFeed: {
      getProfile: () => ({ id: 'viewer', interests: {} }),
      getCreatorScores: () => new Map(),
      getRankingOptions: () => ({ viewerId: 'viewer', sessionId: 's1' })
    },
    FreeUpperAlgorithm: {
      rank: posts => [...posts],
      createSnapshot: posts => ({ posts: [...posts], postIds: posts.map(p => p.id), createdAt: new Date().toISOString() }),
      appendToSnapshot: () => {}
    },
    FreeUpperPostCard: {
      create: p => {
        const el = new El('article', document.registry);
        el.className = 'feed-post';
        el.dataset.postId = p.id;
        el._html = p.title;
        return el;
      }
    },
    sb: {
      from: () => {
        const q = {
          select: () => q, neq: () => q, not: () => q, limit: () => q,
          then: resolve => resolve({
            data: [{ id: 'person-1', display_name: 'Person One', username: 'person1', avatar_url: '', bio: '', verified_status: 'none' }],
            error: null
          })
        };
        return q;
      }
    }
  };
  const context = vm.createContext({
    window, document, console,
    localStorage: { getItem: () => null, setItem: () => {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    requestAnimationFrame: cb => cb(),
    setTimeout, clearTimeout
  });
  vm.runInContext(read('foryou.js'), context, { filename: 'foryou.js' });
  const container = new El('div', document.registry);
  return {
    window, document, container,
    setPosts: p => { allPosts = p; },
    setStatus: s => { status = s; },
    feed: () => document.getElementById('feed-container')
  };
}

test('For You: in-memory posts render synchronously, no skeleton on tab switch', () => {
  const h = forYouHarness();
  h.setPosts([post('a'), post('b'), post('c')]);
  h.window.renderForYouTab(h.container);
  // Synchronous: cards exist before any timer/frame runs.
  assert.match(h.feed().text, /Post a/);
  assert.doesNotMatch(h.feed().text + h.container.innerHTML, /skeleton/);
  // Tab switch away and back: same, no grey flash.
  h.window.renderForYouTab(h.container);
  assert.match(h.feed().text, /Post a/);
  assert.doesNotMatch(h.feed().text, /skeleton/);
});

test('For You: retained posts survive failed refresh under error/retry banner', () => {
  const h = forYouHarness();
  h.setPosts([post('a')]);
  h.setStatus('error');
  h.window.renderForYouTab(h.container);
  assert.match(h.feed().text, /Post a/, 'retained post still visible');
  assert.match(h.feed().text, /Retry/);
  assert.doesNotMatch(h.feed().text, /No posts yet/);
});

test('For You: error with nothing retained is error+retry, genuine empty is "No posts yet"', () => {
  const h = forYouHarness();
  h.setPosts([]);
  h.setStatus('error');
  h.window.renderForYouTab(h.container);
  assert.match(h.feed().innerHTML, /Retry/);
  assert.doesNotMatch(h.feed().innerHTML, /No posts yet/);
  h.setStatus('ready');
  h.window.renderForYouTab(h.container);
  assert.match(h.feed().innerHTML, /No posts yet/);
  assert.doesNotMatch(h.feed().innerHTML, /Retry/);
});

test('For You: genuinely empty first load skeletons only after the delay', async () => {
  const h = forYouHarness();
  h.setPosts([]);
  h.setStatus('loading');
  h.window.renderForYouTab(h.container);
  assert.doesNotMatch(h.feed().innerHTML, /skeleton/, 'no immediate skeleton flash');
  await new Promise(r => setTimeout(r, 360));
  assert.match(h.feed().innerHTML, /skeleton/, 'skeleton after ~300ms still loading');
});

test('For You: suggested-people slot race — query winning before slot exists still fills it', async () => {
  const h = forYouHarness();
  h.setPosts([post('a'), post('b'), post('c')]);
  h.window.loadSuggestedPeopleIntoSlot(); // kicked off before first render, as in init()
  await tick(); await tick();
  h.window.renderForYouTab(h.container);
  const slot = h.document.getElementById('suggested-people-slot');
  assert.ok(slot, 'slot created');
  assert.match(slot.innerHTML, /Suggested for you/);
});

// ─── Explore ──────────────────────────────────────────────────────
function exploreHarness() {
  const document = fakeDocument();
  let allPosts = [];
  let status = 'ready';
  let category = '';
  const chips = (document.registry._chips ||= new Map());
  document.querySelectorAll = selector => {
    if (selector !== '.explore-cat-chip') return [];
    const slot = document.getElementById('explore-cat-chips-slot');
    return slot ? slot.querySelectorAll(selector) : [];
  };
  const window = {
    innerWidth: 1024,
    getCurrentUser: () => ({ id: 'viewer', isLoggedIn: true }),
    getAllPosts: () => allPosts,
    getHomeFeedStatus: () => status,
    getHiddenPostsSet: () => new Set(),
    getBlockedSet: () => new Set(),
    getCategoryFilter: () => category,
    setCategoryFilter: v => { category = v; },
    getUiPage: () => 'explore',
    escapeHtml: s => String(s || ''),
    formatCount: n => String(n),
    getMediaItems: () => [],
    isYouTubeUrl: () => false,
    extractYouTubeId: () => null,
    getAuthorFromProfile: () => ({ name: 'Author', avatar: '' }),
    getVerifiedBadgeHTML: () => '',
    openExplorePost: () => {},
    FreeUpperAlgorithm: { getPostTopics: p => p.topics || [] },
    FreeUpperOnboarding: { getInterests: async () => [{ key: 'comedy', label: 'Comedy' }] }
  };
  const context = vm.createContext({
    window, document, console,
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: cb => cb(),
    setTimeout, clearTimeout
  });
  vm.runInContext(read('explore.js'), context, { filename: 'explore.js' });
  return {
    window, document, chips,
    container: new El('div', document.registry),
    setPosts: p => { allPosts = p; },
    setStatus: s => { status = s; },
    grid: () => document.getElementById('explore-grid-content')
  };
}

test('Explore: in-memory posts render synchronously with no skeleton flash', () => {
  const h = exploreHarness();
  h.setPosts([post('a'), post('b')]);
  h.window.renderExploreTab(h.container);
  assert.match(h.grid().innerHTML, /Post a/);
  assert.doesNotMatch(h.grid().innerHTML + h.container.innerHTML, /skeleton/);
});

test('Explore: category filter renders instantly from memory (no 350ms skeleton)', async () => {
  const h = exploreHarness();
  h.setPosts([
    post('funny', { topics: ['comedy'] }),
    post('sporty', { topics: ['sports'] })
  ]);
  h.window.renderExploreTab(h.container);
  await tick(); await tick(); // chips arrive
  const chip = h.chips.get('comedy');
  assert.ok(chip, 'comedy chip rendered');
  chip.click();
  // Synchronous after the click: filtered, no skeleton, no waiting.
  assert.match(h.grid().innerHTML, /Post funny/);
  assert.doesNotMatch(h.grid().innerHTML, /Post sporty/);
  assert.doesNotMatch(h.grid().innerHTML, /skeleton/);
  assert.doesNotMatch(read('explore.js'), /setTimeout\([^)]*,\s*350\)/, 'artificial delay removed');
});

test('Explore: error empty is error+retry, genuine empty is "No posts yet"', () => {
  const h = exploreHarness();
  h.setPosts([]);
  h.setStatus('error');
  h.window.renderExploreTab(h.container);
  assert.match(h.grid().innerHTML, /Retry/);
  assert.doesNotMatch(h.grid().innerHTML, /No posts yet/);
  h.setStatus('ready');
  h.window.renderExploreTab(h.container);
  assert.match(h.grid().innerHTML, /No posts yet/);
});

// ─── Market ───────────────────────────────────────────────────────
function marketHarness() {
  const document = fakeDocument();
  let listingsImpl = async () => ({ data: [] });
  let listingsCalls = 0;
  const listing = {
    id: 'l1', title: 'Nice Shoes', price: 5000, images: ['x.jpg'],
    location: 'Lagos', featured: false, description: '', status: 'active',
    seller_id: 'seller-1', profiles: { display_name: 'Seller', avatar_url: '' },
    market_categories: { name: 'Fashion' }, market_subcategories: { name: 'Shoes' }
  };
  const window = {
    getCurrentUser: () => ({ id: 'guest', isLoggedIn: false }),
    getUiPage: () => 'market',
    escapeHtml: s => String(s || ''),
    showToast: () => {},
    getVerifiedBadgeHTML: () => '',
    CategoryAPI: { loadCategories: async () => [{ id: 'c1', name: 'Fashion' }] },
    ListingsAPI: {
      getListings: (...args) => { listingsCalls++; return listingsImpl(...args); },
      getListing: async () => listing,
      getSavedListings: async () => []
    }
  };
  const context = vm.createContext({
    window, document, console,
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout, clearTimeout
  });
  vm.runInContext(read('market.js'), context, { filename: 'market.js' });
  return {
    window, document, listing,
    container: new El('div', document.registry),
    setListingsImpl: fn => { listingsImpl = fn; },
    listingsCalls: () => listingsCalls,
    gridText: () => (document.getElementById('featuredGrid')?.innerHTML || '') +
      (document.getElementById('newlyGrid')?.innerHTML || ''),
    el: id => document.getElementById(id)
  };
}

test('Market: refresh keeps listings visible during fetch and after failure; failure unlatches', async () => {
  const h = marketHarness();
  h.setListingsImpl(async () => ({ data: [h.listing] }));
  await h.window.renderMarketTab(h.container);
  assert.match(h.gridText(), /Nice Shoes/);

  // Refresh with a pending fetch: listings stay on screen.
  let resolveFetch;
  h.setListingsImpl(() => new Promise(r => { resolveFetch = r; }));
  const refreshing = h.window.triggerMarketRefresh();
  assert.match(h.gridText(), /Nice Shoes/, 'visible during refresh');
  assert.doesNotMatch(h.gridText(), /skeleton/);
  resolveFetch({ data: [h.listing] });
  assert.equal(await refreshing, true);

  // Failed refresh: listings retained, banner with retry, not empty state.
  h.setListingsImpl(async () => { throw new Error('offline'); });
  assert.equal(await h.window.triggerMarketRefresh(), false);
  assert.match(h.gridText(), /Nice Shoes/, 'retained after failure');
  assert.equal(h.el('marketErrorBanner').classList.contains('hidden'), false, 'retry banner visible');
  assert.equal(h.el('emptyState').classList.contains('hidden'), true, 'not masquerading as empty');

  // Unlatched: returning to the tab refetches and recovers.
  const callsBefore = h.listingsCalls();
  h.setListingsImpl(async () => ({ data: [h.listing] }));
  const back = h.window.renderMarketTab(h.container);
  assert.match(h.gridText(), /Nice Shoes/, 'retained render is synchronous on return');
  assert.equal(await back, true);
  assert.ok(h.listingsCalls() > callsBefore, 'refetched after failure');
  assert.equal(h.el('marketErrorBanner').classList.contains('hidden'), true, 'banner cleared');
});

test('Market: first-load failure is error+retry (not "No products here yet") and retry recovers', async () => {
  const h = marketHarness();
  h.setListingsImpl(async () => { throw new Error('offline'); });
  assert.equal(await h.window.renderMarketTab(h.container), false);
  assert.equal(h.el('marketErrorState').classList.contains('hidden'), false, 'error state visible');
  assert.equal(h.el('emptyState').classList.contains('hidden'), true, 'empty state hidden');
  h.setListingsImpl(async () => ({ data: [h.listing] }));
  assert.equal(await h.window.retryMarketLoad(), true);
  assert.match(h.gridText(), /Nice Shoes/);
  assert.equal(h.el('marketErrorState').classList.contains('hidden'), true);
});

test('Market: genuine empty success shows the empty state', async () => {
  const h = marketHarness();
  h.setListingsImpl(async () => ({ data: [] }));
  assert.equal(await h.window.renderMarketTab(h.container), true);
  assert.equal(h.el('emptyState').classList.contains('hidden'), false);
  assert.equal(h.el('marketErrorState').classList.contains('hidden'), true);
});

// ─── index-feed seed dedupe ───────────────────────────────────────
test('index-feed seedInitial ranks the fetched pool without refetching candidates', async () => {
  let candidateFetches = 0;
  const window = {
    PostsAPI: {
      loadFeedWithReposts: async () => { candidateFetches++; return []; },
      subscribeToAll: () => {}
    },
    FreeUpperAlgorithm: {
      createSnapshot: posts => ({ posts: [...posts], postIds: posts.map(p => p.id) }),
      rank: posts => [...posts],
      markSeen: () => {}, resetSeen: () => {}
    },
    sb: { rpc: async () => ({ data: [{ interests: {}, onboarding_completed: true }], error: null }) }
  };
  const context = vm.createContext({
    window, console, EventTarget, CustomEvent,
    localStorage: { getItem: () => null, setItem: () => {} },
    crypto: globalThis.crypto, setTimeout, clearTimeout
  });
  vm.runInContext(read('index-feed.js'), context, { filename: 'index-feed.js' });
  const page = await window.FreeUpperFeed.seedInitial({
    userId: 'viewer', source: 'composer', posts: [post('a'), post('b')]
  });
  assert.equal(candidateFetches, 0, 'no duplicate candidate pipeline');
  assert.deepEqual(page.map(p => p.id), ['a', 'b']);
  assert.equal(window.FreeUpperFeed.getState().rawCount, 2);
  assert.equal(window.FreeUpperFeed.needsOnboarding(), false, 'profile still loaded for onboarding check');
});

// ─── index.html wiring contracts ──────────────────────────────────
test('index.html: delayed skeleton only, pull spinner bound to refresh, generation guard, dedupe', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /async function init\(\) \{\s*renderInitialSkeleton\(\)/,
    'init must not skeleton unconditionally');
  assert.match(html, /scheduleInitialSkeleton\(\)/);
  assert.match(html, /INITIAL_SKELETON_DELAY_MS = 300/);
  assert.doesNotMatch(html, /refresh-spinner'\)\.classList\.add\('hidden'\), 1000/,
    'pull spinner must not use a fixed 1000ms timer');
  assert.match(html, /Promise\.resolve\(refreshCurrentTab\(\)\)[\s\S]*?finally\(\(\) => spinner\.classList\.add\('hidden'\)\)/);
  assert.match(html, /const generation = \+\+_reloadPostsGeneration/);
  assert.match(html, /if \(generation !== _reloadPostsGeneration\) return allPosts/);
  assert.match(html, /homeFeedStatus = 'error'/);
  assert.match(html, /seedInitial\(\{ userId: _cuSync\.id, source: 'composer', posts \}\)/);
  assert.doesNotMatch(html, /FreeUpperFeed\.loadInitial/,
    'double candidate fetch removed from Home');
  assert.match(html, /window\.getHomeFeedStatus = \(\) => homeFeedStatus/);
  assert.match(html, /window\.retryHomeFeed = retryHomeFeed/);
});

test('release version pins: 2.5.24 / v91 profile-header-birthday, changed assets precached', () => {
  const sw = read('service-worker.js');
  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1'/);
  // v2.5.20 changed posts/explore/foryou; market/index-feed keep their pin.
  for (const asset of ['foryou.js', 'explore.js', 'posts.js']) {
    assert.ok(sw.includes(`./${asset}?v=like-count-fix-v1`), asset + ' precache pin');
  }
  assert.ok(sw.includes('./market.js?v=engagement-sounds-v1'), 'market.js precache pin');
  assert.ok(sw.includes('./index-feed.js?v=home-content-first-v1'), 'index-feed.js precache pin');
  const html = read('index.html');
  for (const asset of ['foryou.js', 'explore.js', 'posts.js']) {
    assert.ok(html.includes(`${asset}?v=like-count-fix-v1`), asset + ' script pin');
  }
  assert.ok(html.includes('market.js?v=engagement-sounds-v1'), 'market.js script pin');
  assert.ok(html.includes('index-feed.js?v=home-content-first-v1'), 'index-feed.js script pin');
});
