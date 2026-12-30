import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// Phase 0 fixtures were generated from main c6443e9 BEFORE extraction
// (renderer output for text/image/multi/video/mixed/YouTube/protected/
// quote/link/hidden/hostile posts). Phase 1 extraction must reproduce
// them byte-for-byte.
const fixture = JSON.parse(await readFile(new URL('./fixtures/post-card-phase0.json', import.meta.url), 'utf8'));

async function loadBuilders() {
  const windowObj = {
    location: { origin: 'https://freeupper.com' },
    PostsAPI: { getFeedContext: () => null },
    getAuthorFromProfile: p => ({ id: p.id, name: p.display_name, username: p.username, avatar: p.avatar_url, verified_status: p.verified_status }),
    getVerifiedBadgeHTML: s => s === 'verified' ? '<span>VERIFIED</span>' : '',
    fuT: s => s,
    addEventListener: () => {},
  };
  windowObj.FreeUpperPostContext = {
    escapeHtml: s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    truncateName: (s, m) => { s = s || ''; return s.length > m ? s.slice(0, m) + '…' : s; },
    formatCount: n => String(Number(n) || 0),
    formatRelativeTime: () => '1m ago',
    getCurrentUser: () => ({ id: 'viewer', isLoggedIn: true }),
    getRelationshipState: () => 'follow',
    isBookmarked: id => id === 'p-text',
    isShared: () => false,
    getUiPage: () => 'home',
    findPost: id => fixture.posts.find(p => p.id === id),
    showToast: () => {},
  };
  // Card renderer reads these from window (unchanged contract).
  Object.assign(windowObj, {
    escapeHtml: windowObj.FreeUpperPostContext.escapeHtml,
    truncateName: windowObj.FreeUpperPostContext.truncateName,
    formatRelativeTime: windowObj.FreeUpperPostContext.formatRelativeTime,
    getCurrentUser: windowObj.FreeUpperPostContext.getCurrentUser,
  });
  const context = vm.createContext({ window: windowObj, console, URL, encodeURIComponent,
    MutationObserver: class { observe() {} disconnect() {} },
    document: { createElement: () => ({}), documentElement: {}, readyState: 'complete', body: {}, querySelectorAll: () => [] } });
  vm.runInContext(await readFile('post-media.js', 'utf8'), context);
  vm.runInContext(await readFile('post-card.js', 'utf8'), context);
  return windowObj;
}

test('extracted builders reproduce Phase 0 renderer fixtures exactly', async () => {
  const w = await loadBuilders();
  const byId = Object.fromEntries(fixture.posts.map(p => [p.id, p]));
  const names = { 'p-text': 'text', 'p-img': 'image', 'p-multi': 'multi', 'p-vid': 'video', 'p-mix': 'mixed', 'p-yt': 'youtube', 'p-prot': 'protected', 'p-quote': 'quote', 'p-link': 'link', 'p-hidden': 'hidden', 'p-xss': 'hostile' };
  for (const [id, name] of Object.entries(names)) {
    assert.equal(w.FreeUpperPostCard.render(byId[id], 0), fixture.expected[name], name);
  }
});

test('protected media never renders a public URL; hostile text stays escaped', async () => {
  const w = await loadBuilders();
  const prot = fixture.posts.find(p => p.id === 'p-prot');
  const html = w.FreeUpperPostCard.render(prot, 0);
  assert.match(html, /data-protected-asset="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"/);
  assert.doesNotMatch(html, /should-never-render/);
  const xss = w.FreeUpperPostCard.render(fixture.posts.find(p => p.id === 'p-xss'), 0);
  assert.doesNotMatch(xss, /<script>alert|<img src=x onerror/);
});

test('index.html loads the single Post System entry, which owns the extracted CSS/JS builders', async () => {
  const index = await readFile('index.html', 'utf8');
  // Independence completion: Home is one consumer of the single entry
  // point; it must not hand-assemble the internal pieces itself.
  for (const asset of ['post-system.css', 'post-system.js']) assert(index.includes(asset), asset);
  for (const asset of ['post-card.css', 'post-viewer.css', 'post-media.js', 'post-card.js', 'post-data.js', 'post-engagement.js', 'post-viewer.js', 'post-runtime.js']) {
    assert(!new RegExp(`(?:href|src)="[^"]*${asset.replace('.', '\\.')}`).test(index),
      asset + ' must not be loaded independently by index.html');
  }
  // The entry owns the extracted styles and builders (Phase 1 guarantee,
  // now behind post-system.css/post-system.js instead of page-level tags).
  const entryCss = await readFile('post-system.css', 'utf8');
  for (const mod of ['post-card.css', 'post-viewer.css']) {
    assert(entryCss.includes(`/* ===== ${mod} ===== */`), 'post-system.css must bundle ' + mod);
  }
  const entryJs = await readFile('post-system.js', 'utf8');
  for (const mod of ['post-media.js', 'post-card.js', 'post-data.js', 'post-engagement.js', 'post-viewer.js', 'post-runtime.js']) {
    assert(entryJs.includes(`/* ===== ${mod} ===== */`), 'post-system.js must bundle ' + mod);
  }
  for (const fn of ['function buildMediaHTML', 'function buildActionsRow', 'function buildContentBlockHTML', 'function buildQuotedPostCard', 'function getMediaItems']) {
    assert(!index.includes(fn), fn + ' still defined in index.html');
    assert(entryJs.includes(fn), fn + ' must live in the Post System entry');
  }
});
