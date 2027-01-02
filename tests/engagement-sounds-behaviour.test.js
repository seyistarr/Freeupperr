// Behavioural proof for Mia's engagement-sound verdict (PR #176):
// Bubble Loop only after the server confirms a repost is active
// (prepared inside the trusted tap), one central sound ownership
// path regardless of injected hooks, and no guest sounds anywhere.
// Oscillator counts: Bubble Like 3, Folder Tap 4, Bubble Loop 4,
// Compose Bubble 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fixture } from './helpers/sound-fixture.js';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const tap = () => ({ isTrusted: true, eventPhase: 2 });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const slice = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, 'slice ' + from);
  return src.slice(a, b);
};

// Records every confirmInteraction(token, binding) the real page
// handlers make, delegating to the real engine so playback (or
// silence) is genuine, not stubbed.
const spyConfirm = f => {
  const calls = [];
  const original = f.sandbox.window.FUSound.confirmInteraction;
  f.sandbox.window.FUSound.confirmInteraction = (token, binding) => {
    calls.push(binding);
    return original(token, binding);
  };
  return calls;
};

// ─── Sound engine: prepare / confirm / discard ─────────────────────

test('prepared repost plays Bubble Loop exactly once, only on confirm', async () => {
  const f = await fixture();
  let token;
  f.activate(() => { token = f.sound.prepareInteraction('repost', 'p1'); });
  assert.ok(token, 'token issued inside trusted tap');
  assert.deepEqual(f.frequencies, [], 'preparation itself is silent');
  assert.equal(f.sound.confirmInteraction(token, 'p1'), true);
  assert.deepEqual(f.frequencies, [430, 860, 760, 1520], 'one Bubble Loop');
  assert.equal(f.sound.confirmInteraction(token, 'p1'), false, 'replay refused');
  assert.equal(f.frequencies.length, 4);
});

test('forged, missing, wrong-type and unbound tokens never play', async () => {
  const f = await fixture();
  for (const forged of [null, undefined, 'repost', {}, Object.freeze({}), 42]) {
    assert.equal(f.sound.confirmInteraction(forged, 'p1'), false);
    assert.equal(f.sound.discardInteraction(forged), false);
  }
  f.activate(() => {
    assert.equal(f.sound.prepareInteraction('like', 'p1'), null, 'only repost may be prepared');
    assert.equal(f.sound.prepareInteraction('repost'), null, 'binding required');
    assert.equal(f.sound.prepareInteraction('repost', ''), null);
  });
  assert.deepEqual(f.frequencies, []);
});

test('confirmation validates the prepared post binding; mismatch is silent and consumes', async () => {
  const f = await fixture();
  // Prepared for post A, confirmed for post B: silent, and the
  // token is consumed so confirming A afterwards also fails.
  const tokenA = f.activate(() => f.sound.prepareInteraction('repost', 'postA'));
  assert.ok(tokenA);
  assert.equal(f.sound.confirmInteraction(tokenA, 'postB'), false, 'binding mismatch refused');
  assert.deepEqual(f.frequencies, [], 'mismatch is silent');
  assert.equal(f.sound.confirmInteraction(tokenA, 'postA'), false, 'mismatch consumed the token');
  assert.deepEqual(f.frequencies, []);
  // Missing/empty expected binding never plays and also consumes.
  for (const missing of [undefined, null, '']) {
    const token = f.activate(() => f.sound.prepareInteraction('repost', 'postA'));
    assert.ok(token);
    assert.equal(f.sound.confirmInteraction(token, missing), false, 'missing binding refused');
    assert.equal(f.sound.confirmInteraction(token, 'postA'), false, 'consumed');
  }
  assert.deepEqual(f.frequencies, [], 'no Bubble Loop without the exact binding');
  // Matching binding plays exactly once.
  const token = f.activate(() => f.sound.prepareInteraction('repost', 'postA'));
  assert.equal(f.sound.confirmInteraction(token, 'postA'), true);
  assert.deepEqual(f.frequencies, [430, 860, 760, 1520], 'one Bubble Loop for the bound post');
});

test('preparation enforces every gate at tap time', async () => {
  const f = await fixture();
  assert.equal(f.sound.prepareInteraction('repost', 'p1'), null, 'no activation');
  assert.equal(f.sound.prepareInteraction('repost', 'p1', { isTrusted: false, eventPhase: 2 }), null, 'untrusted');
  assert.equal(f.sound.prepareInteraction('repost', 'p1', { isTrusted: true, eventPhase: 0 }), null, 'ended dispatch');
  f.sound.setInteractionsEnabled(false);
  assert.equal(f.sound.prepareInteraction('repost', 'p1', tap()), null, 'toggle off at tap');
  f.sound.setInteractionsEnabled(true);
  await f.visibility('hidden');
  assert.equal(f.sound.prepareInteraction('repost', 'p1', tap()), null, 'hidden page');
  await f.visibility('visible');
  f.sandbox.window.FreeUpperScreen = { isActive: () => false };
  assert.equal(f.sound.prepareInteraction('repost', 'p1', tap()), null, 'inactive screen');
  delete f.sandbox.window.FreeUpperScreen;
  const guest = await fixture({ uid: null });
  assert.equal(guest.sound.prepareInteraction('repost', 'p1', tap()), null, 'guest');
  assert.deepEqual(f.frequencies, []);
  assert.deepEqual(guest.frequencies, []);
});

test('toggle off, account switch, expiry and discard before confirmation are silent', async () => {
  { // toggle turned off before confirmation
    const f = await fixture();
    const token = f.activate(() => f.sound.prepareInteraction('repost', 'p1'));
    f.sound.setInteractionsEnabled(false);
    assert.equal(f.sound.confirmInteraction(token, 'p1'), false);
    f.sound.setInteractionsEnabled(true);
    assert.equal(f.sound.confirmInteraction(token, 'p1'), false, 'consumed, not revived');
    assert.deepEqual(f.frequencies, []);
  }
  { // account switch before confirmation
    const f = await fixture();
    const token = f.activate(() => f.sound.prepareInteraction('repost', 'p1'));
    await f.login('bob');
    assert.equal(f.sound.confirmInteraction(token, 'p1'), false);
    assert.deepEqual(f.frequencies, []);
  }
  { // expired token (15s TTL; fixture advance is +2s per call)
    const f = await fixture();
    const token = f.activate(() => f.sound.prepareInteraction('repost', 'p1'));
    for (let i = 0; i < 8; i++) f.advance();
    assert.equal(f.sound.confirmInteraction(token, 'p1'), false);
    assert.deepEqual(f.frequencies, []);
  }
  { // discard (rejection / undo path)
    const f = await fixture();
    const token = f.activate(() => f.sound.prepareInteraction('repost', 'p1'));
    assert.equal(f.sound.discardInteraction(token), true);
    assert.equal(f.sound.confirmInteraction(token, 'p1'), false);
    assert.deepEqual(f.frequencies, []);
  }
});

test('one tap prepares at most once and cannot also play an immediate sound', async () => {
  const f = await fixture();
  let first, second, immediate;
  f.activate(() => {
    first = f.sound.prepareInteraction('repost', 'p1');
    second = f.sound.prepareInteraction('repost', 'p1');
    immediate = f.sound.interaction('repost');
  });
  assert.ok(first);
  assert.equal(second, null, 'duplicate host+controller prepare deduped');
  assert.equal(immediate, false);
  assert.equal(f.sound.confirmInteraction(first, 'p1'), true);
  assert.equal(f.frequencies.length, 4, 'exactly one Bubble Loop for the tap');
});

// ─── Post System controller ────────────────────────────────────────

async function engagementFixture({ uid = 'alice', post, api = {}, hooks } = {}) {
  const f = await fixture({ uid });
  const store = new Map(post ? [[post.id, { ...post }]] : []);
  const created = [];
  const fakeEl = () => ({
    children: {}, style: {}, textContent: '', innerHTML: '',
    classList: { add() {}, remove() {} },
    setAttribute() {}, appendChild() {}, remove() {},
    addEventListener(_type, fn) { this._handler = fn; },
    querySelector(sel) { return this.children[sel] ??= fakeEl(); },
    querySelectorAll: () => [],
  });
  f.sandbox.document.createElement = () => { const el = fakeEl(); created.push(el); return el; };
  f.sandbox.document.getElementById = () => null;
  f.sandbox.document.querySelectorAll = () => [];
  f.sandbox.document.body = fakeEl();
  f.sandbox.window.location = { href: '' };
  f.sandbox.window.AuthUser = {
    getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : { id: 'guest', isLoggedIn: false },
    requireAuth: fn => { if (uid) fn(); },
  };
  f.sandbox.window.PostsAPI = api;
  f.sandbox.window.FreeUpperPostData = {
    get: id => store.get(id) || null,
    patch: (id, changes) => { store.set(id, { ...store.get(id), ...changes }); return store.get(id); },
    register: p => { store.set(p.id, p); return p; },
  };
  vm.runInContext(read('post-engagement.js'), f.sandbox);
  const engagement = f.sandbox.window.FreeUpperPostEngagement;
  if (hooks) engagement._setHooks(hooks);
  return { f, engagement, store, created };
}

test('Post System repost: confirmed plays once, rejected/undo/menu-open silent', async () => {
  { // confirmed, and silent until the server answers
    const gate = deferred();
    const { f, engagement } = await engagementFixture({
      post: { id: 'p1', repostedByMe: false, repostCount: 0 },
      api: { toggleRepostAPI: () => gate.promise },
    });
    f.activate(() => engagement.toggleRepost('p1'));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'no optimistic Bubble Loop');
    gate.resolve({ reposted: true, count: 1 });
    await f.flush();
    assert.deepEqual(f.frequencies, [430, 860, 760, 1520]);
  }
  { // rejected
    const { f, engagement } = await engagementFixture({
      post: { id: 'p1', repostedByMe: false, repostCount: 0 },
      api: { toggleRepostAPI: async () => { throw Error('offline'); } },
    });
    f.activate(() => engagement.toggleRepost('p1'));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'rejection silent');
  }
  { // undo
    const { f, engagement } = await engagementFixture({
      post: { id: 'p1', repostedByMe: true, repostCount: 1 },
      api: { toggleRepostAPI: async () => ({ reposted: false, count: 0 }) },
    });
    f.activate(() => engagement.toggleRepost('p1'));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'undo silent');
  }
  { // menu-open
    const { f, engagement } = await engagementFixture({
      post: { id: 'p1', repostedByMe: false },
      api: { toggleRepostAPI: async () => ({ reposted: true, count: 1 }) },
    });
    f.activate(() => engagement.repost('p1'));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'menu-open silent');
  }
});

test('Post System central ownership: injected and plain like/bookmark sound exactly once', async () => {
  for (const injected of [false, true]) {
    const hooks = injected ? {
      // Host handler that also sounds (Home): dedupe must prevent double.
      toggleLike: () => { fRef.sound.interaction('like'); },
      toggleBookmark: () => { fRef.sound.interaction('save'); },
    } : undefined;
    let fRef;
    const like = await engagementFixture({
      post: { id: 'p1', likedByMe: false, likes: 0, reactions: { like: 0 } },
      api: { toggleLike: async () => ({ liked: true, count: 1 }) },
      hooks,
    });
    fRef = like.f;
    if (injected) like.engagement._setHooks(hooks);
    like.f.activate(() => like.engagement.toggleLike('p1'));
    await like.f.flush();
    assert.equal(like.f.frequencies.length, 3, 'like once, injected=' + injected);

    const save = await engagementFixture({
      post: { id: 'p1', bookmarkedByMe: false, bookmarkCount: 0 },
      api: { toggleBookmark: async () => ({ bookmarked: true, count: 1 }) },
    });
    fRef = save.f;
    if (injected) save.engagement._setHooks(hooks);
    save.f.activate(() => save.engagement.toggleBookmark('p1'));
    await save.f.flush();
    assert.equal(save.f.frequencies.length, 4, 'bookmark once, injected=' + injected);
  }
  // Turning off is silent on both paths.
  for (const injected of [false, true]) {
    const { f, engagement } = await engagementFixture({
      post: { id: 'p1', likedByMe: true, bookmarkedByMe: true, likes: 1, reactions: { like: 1 }, bookmarkCount: 1 },
      api: {
        toggleLike: async () => ({ liked: false, count: 0 }),
        toggleBookmark: async () => ({ bookmarked: false, count: 0 }),
      },
      hooks: injected ? { toggleLike() {}, toggleBookmark() {} } : undefined,
    });
    f.activate(() => engagement.toggleLike('p1'));
    await f.flush();
    f.activate(() => engagement.toggleBookmark('p1'));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'unlike/unbookmark silent, injected=' + injected);
  }
});

test('Post System guests: like/bookmark/repost/quote all silent', async () => {
  const { f, engagement, created } = await engagementFixture({
    uid: null,
    post: { id: 'p1', likedByMe: false, bookmarkedByMe: false, repostedByMe: false, likes: 0, reactions: { like: 0 } },
    api: {
      toggleLike: async () => ({ liked: true, count: 1 }),
      toggleBookmark: async () => ({ bookmarked: true, count: 1 }),
      toggleRepostAPI: async () => ({ reposted: true, count: 1 }),
    },
  });
  f.activate(() => engagement.toggleLike('p1'));
  f.activate(() => engagement.toggleBookmark('p1'));
  f.activate(() => engagement.toggleRepost('p1'));
  f.activate(() => engagement.repost('p1'));
  const overlay = created.at(-1);
  const quoteBtn = overlay.children['#fuRepostQuote'];
  f.activate(() => quoteBtn._handler());
  await f.flush();
  assert.deepEqual(f.frequencies, [], 'guest hears nothing');
  assert.equal(f.sandbox.window.location.href, '', 'guest quote does not navigate');
});

test('Post System quote: signed-in Compose Bubble once and navigates', async () => {
  const { f, engagement, created } = await engagementFixture({
    post: { id: 'p1', repostedByMe: false },
  });
  f.activate(() => engagement.repost('p1'));
  const quoteBtn = created.at(-1).children['#fuRepostQuote'];
  f.activate(() => quoteBtn._handler());
  assert.deepEqual(f.frequencies, [380, 760], 'one Compose Bubble');
  assert.equal(f.sandbox.window.location.href, '/create?quote=p1');
});

// ─── Video surface ─────────────────────────────────────────────────

async function videoFixture({ uid = 'alice', video, api = {} } = {}) {
  const f = await fixture({ uid });
  const player = read('video-player.js');
  const helpers = slice(player, '        function engagementSignedIn()', '        function goToProfile');
  Object.assign(f.sandbox, {
    videoPosts: [video], bookmarksSet: new Set(),
    getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : { id: 'guest', isLoggedIn: false },
    updateLikeUI() {}, updateSaveUI() {}, showToast() {},
    loadVideoPosts: async () => [video], buildEligibleFeed: () => [], buildFeed() {},
  });
  f.sandbox.window.fuT = s => s;
  f.sandbox.window.AuthUser = { getCurrentUser: f.sandbox.getCurrentUser };
  f.sandbox.window.PostsAPI = { clearFeedContext() {}, ...api };
  const chain = { eq: () => chain, then: resolve => resolve({}) };
  f.sandbox.window.sb = { from: () => ({ delete: () => chain, insert: async () => ({}) }) };
  vm.runInContext(helpers, f.sandbox);
  vm.runInContext(slice(player, '        async function toggleLike(idx)', '        function updateLikeUI'), f.sandbox);
  vm.runInContext(slice(player, '        async function toggleSave(idx)', '        function updateSaveUI'), f.sandbox);
  vm.runInContext(slice(player, '        async function toggleRepost(idx', '        function submitRepost'), f.sandbox);
  return f;
}

test('video repost: confirmed plays once, rejected/undo/guest silent', async () => {
  {
    const gate = deferred();
    const f = await videoFixture({
      video: { id: 'p1', myRepost: false, reposts: 0 },
      api: { toggleRepostAPI: () => gate.promise },
    });
    f.activate(() => vm.runInContext('toggleRepost(0, "")', f.sandbox));
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'silent before server confirmation');
    gate.resolve({ reposted: true, count: 1, comment: '', time: null });
    await f.flush();
    assert.deepEqual(f.frequencies, [430, 860, 760, 1520]);
  }
  for (const [video, api, label] of [
    [{ id: 'p1', myRepost: false, reposts: 0 },
     { toggleRepostAPI: async () => { throw Error('offline'); } }, 'rejected'],
    [{ id: 'p1', myRepost: true, reposts: 1 },
     { toggleRepostAPI: async () => ({ reposted: false, count: 0 }) }, 'undo'],
  ]) {
    const f = await videoFixture({ video, api });
    f.activate(() => vm.runInContext('toggleRepost(0, "")', f.sandbox));
    await f.flush();
    assert.deepEqual(f.frequencies, [], label + ' silent');
  }
  const guest = await videoFixture({
    uid: null, video: { id: 'p1', myRepost: false, reposts: 0 },
    api: { toggleRepostAPI: async () => ({ reposted: true, count: 1 }) },
  });
  guest.activate(() => vm.runInContext('toggleRepost(0, "")', guest.sandbox));
  await guest.flush();
  assert.deepEqual(guest.frequencies, [], 'guest repost silent');
});

test('video guests: like/save silent; signed-in like/save sound once', async () => {
  const guest = await videoFixture({
    uid: null, video: { id: 'p1', liked: false, likes: 0, saved: false, bookmarks: 0 },
    api: { toggleLike: async () => ({ liked: true, count: 1 }) },
  });
  guest.activate(() => vm.runInContext('toggleLike(0)', guest.sandbox));
  guest.activate(() => vm.runInContext('toggleSave(0)', guest.sandbox));
  await guest.flush();
  assert.deepEqual(guest.frequencies, []);

  const f = await videoFixture({
    video: { id: 'p1', liked: false, likes: 0, saved: false, bookmarks: 0 },
    api: { toggleLike: async () => ({ liked: true, count: 1 }) },
  });
  f.activate(() => vm.runInContext('toggleLike(0)', f.sandbox));
  await f.flush();
  assert.equal(f.frequencies.length, 3, 'Bubble Like once');
  f.activate(() => vm.runInContext('toggleSave(0)', f.sandbox));
  await f.flush();
  assert.equal(f.frequencies.length, 7, 'Folder Tap once more');
});

// ─── Home surface ──────────────────────────────────────────────────

async function homeFixture({ uid = 'alice', api = {}, label = 'Repost' } = {}) {
  const f = await fixture({ uid });
  const html = read('index.html');
  Object.assign(f.sandbox, {
    homeRepostTarget: 'p1', pendingHomeReposts: new Set(),
    allPosts: [{ id: 'p1' }], closeHomeRepostMenu() {},
    reloadPosts: async () => {}, renderUI() {}, showToast() {},
    getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : { id: 'guest', isLoggedIn: false },
  });
  f.sandbox.window.fuT = s => s;
  f.sandbox.window.AuthUser = {
    getCurrentUser: f.sandbox.getCurrentUser,
    requireAuth: fn => { if (uid) fn(); },
    openModal() {},
  };
  f.sandbox.window.PostsAPI = api;
  f.sandbox.window.IndexInteractions = { notify() {} };
  f.sandbox.window.location = { href: '' };
  vm.runInContext(slice(html, '            function engagementSignedIn()', '            function updateNavAvatar'), f.sandbox);
  const handlers = {};
  f.sandbox.document.getElementById = id => ({
    addEventListener(_type, fn) { handlers[id] = fn; },
    textContent: label, disabled: false,
  });
  vm.runInContext(slice(html, "            document.getElementById('homeRepostDo').addEventListener",
    "            document.getElementById('homeRepostQuote').addEventListener"), f.sandbox);
  vm.runInContext(slice(html, "            document.getElementById('homeRepostQuote').addEventListener",
    '            function triggerRepostFromFeed'), f.sandbox);
  return { f, handlers };
}

test('Home repost menu: confirmed plays once, rejected/undo/guest silent, quote gated', async () => {
  {
    const gate = deferred();
    const { f, handlers } = await homeFixture({ api: { toggleRepostAPI: () => gate.promise } });
    const confirmBindings = spyConfirm(f);
    f.activate(() => handlers.homeRepostDo());
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'silent before confirmation');
    gate.resolve({ reposted: true, count: 1 });
    await f.flush();
    assert.deepEqual(f.frequencies, [430, 860, 760, 1520]);
    assert.deepEqual(confirmBindings, ['p1'], 'Home confirms with the prepared post binding');
  }
  for (const [opts, label] of [
    [{ api: { toggleRepostAPI: async () => { throw Error('offline'); } } }, 'rejected'],
    [{ label: 'Undo repost', api: { toggleRepostAPI: async () => ({ reposted: false, count: 0 }) } }, 'undo'],
    [{ uid: null, api: { toggleRepostAPI: async () => ({ reposted: true, count: 1 }) } }, 'guest'],
  ]) {
    const { f, handlers } = await homeFixture(opts);
    f.activate(() => handlers.homeRepostDo());
    await f.flush();
    assert.deepEqual(f.frequencies, [], label + ' silent');
  }
  const guest = await homeFixture({ uid: null });
  guest.f.activate(() => guest.handlers.homeRepostQuote());
  assert.deepEqual(guest.f.frequencies, [], 'guest quote silent');
  const signed = await homeFixture({});
  signed.f.activate(() => signed.handlers.homeRepostQuote());
  assert.deepEqual(signed.f.frequencies, [380, 760], 'signed-in quote once');
});

test('Home guests: like/bookmark silent; signed-in bookmark sounds once', async () => {
  const html = read('index.html');
  async function run(uid) {
    const f = await fixture({ uid });
    Object.assign(f.sandbox, {
      appData: { posts: [{ id: 'p1', likedByMe: false, likes: 0, reactions: { like: 0 }, bookmarkCount: 0 }],
        userReactions: {} },
      pendingLikes: new Set(), pendingBookmarks: new Set(), bookmarksSet: new Set(),
      getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : { id: 'guest', isLoggedIn: false },
      haptic() {}, showToast() {}, updateReactionsUI() {},
      formatCount: String, isDuplicateKeyError: () => false,
    });
    f.sandbox.window.fuT = s => s;
    f.sandbox.window.AuthUser = {
      getCurrentUser: f.sandbox.getCurrentUser,
      requireAuth: fn => { if (uid) fn(); }, openModal() {},
    };
    f.sandbox.window.PostsAPI = {
      toggleLike: async () => ({ liked: true, count: 1 }),
      toggleBookmark: async () => ({ bookmarked: true, count: 1 }),
    };
    f.sandbox.window.FreeUpperPostEngagement = { fx: { animateLike() {}, animateBookmark() {}, bookmarkToast() {} } };
    f.sandbox.window.FreeUpperPostData = { patch() {} };
    f.sandbox.window.IndexInteractions = { notify() {} };
    f.sandbox.document.querySelectorAll = () => [];
    vm.runInContext(slice(html, '            function engagementSignedIn()', '            function updateNavAvatar'), f.sandbox);
    vm.runInContext(slice(html, '            async function toggleReaction(postId)', '            function updateReactionsUI'), f.sandbox);
    vm.runInContext(slice(html, '            async function toggleBookmarkUI(article)', '            // ─── SHARE MODAL'), f.sandbox);
    return f;
  }
  const guest = await run(null);
  guest.activate(() => vm.runInContext('toggleReaction("p1")', guest.sandbox));
  guest.activate(() => vm.runInContext('toggleBookmarkUI({dataset:{postId:"p1"}})', guest.sandbox));
  await guest.flush();
  assert.deepEqual(guest.frequencies, [], 'guest like/bookmark silent');

  const f = await run('alice');
  f.activate(() => vm.runInContext('toggleReaction("p1")', f.sandbox));
  await f.flush();
  assert.equal(f.frequencies.length, 3, 'like once');
  f.activate(() => vm.runInContext('toggleBookmarkUI({dataset:{postId:"p1"}})', f.sandbox));
  await f.flush();
  assert.equal(f.frequencies.length, 7, 'bookmark once more');
});

test('Home Explore repost submit: runtime handler confirms with tap-time binding', async () => {
  // Exercises the real repostSubmitBtn handler from index.html
  // (not source-pattern assertions): confirmed plays once with the
  // correct binding even if the modal target changes mid-flight;
  // rejected and guest stay silent.
  async function run({ uid = 'alice', api }) {
    const f = await fixture({ uid });
    const html = read('index.html');
    Object.assign(f.sandbox, {
      repostQuoteTargetId: 'p1', allPosts: [{ id: 'p1', repostCount: 0 }],
      closeRepostQuoteModal() {}, reloadPosts: async () => {},
      renderUI() {}, showToast() {},
      getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : { id: 'guest', isLoggedIn: false },
    });
    f.sandbox.window.fuT = s => s;
    f.sandbox.window.AuthUser = {
      getCurrentUser: f.sandbox.getCurrentUser,
      requireAuth: fn => { if (uid) fn(); }, openModal() {},
    };
    f.sandbox.window.PostsAPI = api;
    f.sandbox.window.IndexInteractions = { notify() {} };
    vm.runInContext(slice(html, '            function engagementSignedIn()', '            function updateNavAvatar'), f.sandbox);
    const elements = {
      repostQuoteInput: { value: '', addEventListener() {} },
      repostRemoveBtn: { style: { display: 'none' }, addEventListener() {} },
      repostSubmitBtn: { textContent: 'Repost', disabled: false,
        addEventListener(_type, fn) { this._handler = fn; } },
    };
    f.sandbox.document.getElementById = id => elements[id];
    vm.runInContext(slice(html, "            document.getElementById('repostSubmitBtn').addEventListener",
      "            document.getElementById('repostRemoveBtn').addEventListener"), f.sandbox);
    return { f, submit: elements.repostSubmitBtn._handler };
  }
  { // confirmed; modal target switches to another post while awaiting
    const gate = deferred();
    const apiCalls = [];
    const { f, submit } = await run({ api: {
      toggleRepostAPI: id => { apiCalls.push(id); return gate.promise; },
    } });
    const confirmBindings = spyConfirm(f);
    f.activate(() => submit());
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'silent before server confirmation');
    f.sandbox.repostQuoteTargetId = 'p2'; // target changed mid-flight
    gate.resolve({ reposted: true, count: 1 });
    await f.flush();
    assert.deepEqual(apiCalls, ['p1'], 'API called for the tap-time post');
    assert.deepEqual(confirmBindings, ['p1'], 'confirmed with the tap-time binding, not p2');
    assert.deepEqual(f.frequencies, [430, 860, 760, 1520], 'one Bubble Loop');
  }
  { // rejected
    const { f, submit } = await run({ api: {
      toggleRepostAPI: async () => { throw Error('offline'); },
    } });
    const confirmBindings = spyConfirm(f);
    f.activate(() => submit());
    await f.flush();
    assert.deepEqual(confirmBindings, [], 'rejection never confirms');
    assert.deepEqual(f.frequencies, [], 'rejection silent');
  }
  { // guest: no preparation, no confirmation, no sound
    let apiCalls = 0;
    const { f, submit } = await run({ uid: null, api: {
      toggleRepostAPI: async () => { apiCalls++; return { reposted: true, count: 1 }; },
    } });
    const confirmBindings = spyConfirm(f);
    f.activate(() => submit());
    await f.flush();
    assert.equal(apiCalls, 0, 'guest action does not proceed');
    assert.deepEqual(confirmBindings, []);
    assert.deepEqual(f.frequencies, [], 'guest silent');
  }
});

// ─── Profile surface ───────────────────────────────────────────────

async function profileFixture({ uid = 'alice', post, select, insert, remove } = {}) {
  const f = await fixture({ uid });
  const html = read('profile.html');
  Object.assign(f.sandbox, {
    allPosts: [post], activeTab: 'posts', renderTab() {}, showToast() {},
    getCurrentUser: () => uid ? { id: uid, isLoggedIn: true } : null,
  });
  f.sandbox.window.fuT = s => s;
  f.sandbox.window.AuthUser = {
    getCurrentUser: f.sandbox.getCurrentUser,
    requireAuth: fn => { if (uid) fn(); },
  };
  f.sandbox.window.PostsAPI = { toggleLike: async () => ({ liked: true, count: 1 }) };
  const chain = { eq: () => chain, maybeSingle: async () => select, then: resolve => resolve(remove ?? {}) };
  f.sandbox.window.sb = {
    from: () => ({
      select: () => chain, delete: () => chain,
      insert: row => insert ? insert(row) : Promise.resolve({}),
    }),
  };
  vm.runInContext(slice(html, '            function engagementSignedIn()', '            // ─── URL READER'), f.sandbox);
  vm.runInContext(slice(html, '            window.toggleReaction =', '            // ─── MODAL HELPERS'), f.sandbox);
  return f;
}

test('Profile repost: confirmed plays once, rejected/undo/guest silent', async () => {
  {
    const gate = deferred();
    const f = await profileFixture({
      post: { id: 'p1', repostedByMe: false },
      select: { data: null, error: null },
      insert: () => gate.promise,
    });
    const confirmBindings = spyConfirm(f);
    f.activate(() => { f.sandbox.window.toggleRepost('p1'); });
    await f.flush();
    assert.deepEqual(f.frequencies, [], 'silent before insert confirms');
    gate.resolve({ error: null });
    await f.flush();
    assert.deepEqual(f.frequencies, [430, 860, 760, 1520]);
    assert.deepEqual(confirmBindings, ['p1'], 'Profile confirms with the prepared post binding');
  }
  const rejected = await profileFixture({
    post: { id: 'p1', repostedByMe: false },
    select: { data: null, error: null },
    insert: async () => ({ error: Error('offline') }),
  });
  await assert.rejects(
    rejected.activate(() => rejected.sandbox.window.toggleRepost('p1')), /offline/);
  assert.deepEqual(rejected.frequencies, [], 'rejected silent');

  const undo = await profileFixture({
    post: { id: 'p1', repostedByMe: true },
    select: { data: { id: 'r1' }, error: null },
  });
  undo.activate(() => { undo.sandbox.window.toggleRepost('p1'); });
  await undo.flush();
  assert.deepEqual(undo.frequencies, [], 'undo silent');

  const guest = await profileFixture({
    uid: null, post: { id: 'p1', repostedByMe: false, likedByMe: false, bookmarkedByMe: false },
    select: { data: null, error: null },
  });
  guest.activate(() => { guest.sandbox.window.toggleRepost('p1'); });
  guest.activate(() => { guest.sandbox.window.toggleReaction('p1'); });
  guest.activate(() => { guest.sandbox.window.toggleBookmark('p1'); });
  await guest.flush();
  assert.deepEqual(guest.frequencies, [], 'guest like/bookmark/repost silent');
});

test('no surface plays repost directly; every repost path prepares then confirms', () => {
  for (const file of ['post-engagement.js', 'post-system.js', 'video-player.js',
    'index.html', 'profile.html', 'search.js', 'market.js']) {
    assert.doesNotMatch(read(file), /interaction\?\.\('repost'\)|sound\('repost'\)/, file);
  }
  for (const file of ['post-engagement.js', 'video-player.js', 'index.html', 'profile.html']) {
    assert.match(read(file), /prepareInteraction\?\.\('repost'/, file + ' prepares');
    assert.match(read(file), /confirmInteraction/, file + ' confirms');
    assert.match(read(file), /discardInteraction/, file + ' discards');
  }
});
