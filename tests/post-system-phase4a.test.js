import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Phase 4a acceptance: a blank page with NO index.html, NO Home globals
// and NO context registration installs the standalone Post System via
// the documented init API and renders/opens/engages posts by object
// and by ID (text, image, video, protected), refreshes stale objects,
// and syncs multiple instances.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css"></head><body>
<div id="a"></div><div id="b"></div>
<script>
// Only platform services exist here — no Home page globals at all.
window.__calls = [];
const profile = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
window.__fresh = {
  p1: { id: 'p1', user_id: 'creator', title: 'Fresh', content: 'fresh text', profile,
        media: [{ type: 'image', url: '/freeupper.png' }], reactions: { like: 99 },
        comments: 3, repostCount: 1, shareCount: 2, bookmarkCount: 4, views: 10,
        likedByMe: false, bookmarkedByMe: false },
  p2: { id: 'p2', user_id: 'creator', title: 'Video', content: '', profile,
        media: [{ type: 'video', url: '/clip.mp4' }], reactions: { like: 5 },
        comments: 0, repostCount: 0, shareCount: 0, bookmarkCount: 0, views: 5,
        likedByMe: false, bookmarkedByMe: false },
  p3: { id: 'p3', user_id: 'creator', title: 'Text only', content: 'hello <script>alert(1)<\\/script>', profile,
        media: [], reactions: { like: 1 }, comments: 0, repostCount: 0,
        shareCount: 0, bookmarkCount: 0, views: 1, likedByMe: false },
  p4: { id: 'p4', user_id: 'creator', title: 'Protected', content: '', profile,
        media: [{ type: 'image', protected: true, assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', url: '' }],
        reactions: { like: 0 }, comments: 0, repostCount: 0, shareCount: 0,
        bookmarkCount: 0, views: 1, likedByMe: false },
};
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async id => { __calls.push(['load', id]); return __fresh[id] || null; },
  toggleLike: async id => { __calls.push(['like', id]); return { liked: true, count: 100 }; },
  toggleBookmark: async id => { __calls.push(['bookmark', id]); return { bookmarked: true }; },
  loadComments: async () => [],
  incrementView: async () => {},
};
window.AuthUser = { requireAuth: fn => fn(), uploadCommentMedia: async () => '' };
window.FreeUpperProtectedMedia = {
  asset: async () => 'blob:protected-1', release: () => {},
};
</script>
<script src="/post-media.js"></script>
<script src="/post-card.js"></script>
<script src="/post-data.js"></script>
<script src="/post-engagement.js"></script>
<script src="/post-viewer.js"></script>
<script src="/post-runtime.js"></script>
</body></html>`;

test('blank page: standalone Post System without index.html or Home globals', { timeout: 60000 }, async () => {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://fixture').pathname;
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); return; }
      const body = await readFile('.' + path);
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'image/png');
      res.end(body);
    } catch (_) { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.FREEUPPER_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(url => url.origin !== origin, r => r.abort());
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.FreeUpperPostSystem);

    const result = await page.evaluate(async () => {
      const out = {};
      out.noHomeGlobals = ['toggleReaction', 'openShareModal', 'getAllPosts', 'openExplorePost']
        .every(name => typeof window[name] === 'undefined');
      FreeUpperPostSystem.init({ surface: 'blank-test' });
      out.initialized = FreeUpperPostSystem.initialized;

      // By stale object (no likedByMe): renders immediately, refreshes.
      const stale = { ...window.__fresh.p1, reactions: { like: 1 } };
      delete stale.likedByMe;
      const cardA = FreeUpperPostSystem.createCard(stale);
      document.getElementById('a').appendChild(cardA);
      out.staleRendered = cardA.querySelector('.reaction-count').textContent;
      await new Promise(r => setTimeout(r, 50));
      out.afterRefresh = cardA.querySelector('.reaction-count').textContent;

      // Second instance of the same post + by-ID video + text + protected.
      const cardB = FreeUpperPostSystem.createCard('p1');
      const cardVideo = FreeUpperPostSystem.createCard('p2');
      const cardText = FreeUpperPostSystem.createCard(window.__fresh.p3);
      const cardProtected = FreeUpperPostSystem.createCard(window.__fresh.p4);
      document.getElementById('b').append(cardB, cardVideo, cardText, cardProtected);
      await new Promise(r => setTimeout(r, 50));
      out.byIdRendered = !!cardB.querySelector('article[data-post-id="p1"]');
      out.videoRendered = !!cardVideo.querySelector('video');
      out.textRendered = cardText.textContent.includes('hello');
      out.hostileEscaped = !cardText.innerHTML.includes('<script>alert(1)');
      out.protectedPlaceholder = !!cardProtected.querySelector('[data-protected-asset]');
      out.protectedUrlLeaked = document.body.innerHTML.includes('secret.example');

      // Engagement independent: like via card A syncs card B.
      cardA.querySelector('.reaction-btn').click();
      await new Promise(r => setTimeout(r, 50));
      out.likeA = cardA.querySelector('.reaction-count').textContent;
      out.likeB = cardB.querySelector('.reaction-count').textContent;
      out.reactedB = cardB.querySelector('.reaction-btn').classList.contains('reacted');
      cardB.querySelector('.bookmark-badge').click();
      await new Promise(r => setTimeout(r, 50));
      out.bookmarkedA = cardA.querySelector('.bookmark-badge').classList.contains('bookmarked');

      // Viewer independent: open by ID, close restores.
      const opened = await FreeUpperPostSystem.open('p1');
      out.openedPost = opened && opened.post.id;
      out.viewerShown = !!document.querySelector('#lightbox.show, .lightbox-modal.show');
      out.counter = (document.getElementById('galleryLightboxCounter') || {}).textContent;
      FreeUpperPostSystem.close();
      await new Promise(r => setTimeout(r, 50));
      out.viewerClosed = !document.querySelector('#lightbox.show, .lightbox-modal.show');

      // update() refresh + on() sync event.
      let events = 0;
      FreeUpperPostSystem.on('fu:post-change', () => events++);
      await FreeUpperPostSystem.update('p2');
      out.events = events;
      out.calls = window.__calls;
      return out;
    });

    assert.equal(result.noHomeGlobals, true);
    assert.equal(result.initialized, true);
    assert.equal(result.staleRendered, '1');
    assert.equal(result.afterRefresh, '99');
    assert.equal(result.byIdRendered, true);
    assert.equal(result.videoRendered, true);
    assert.equal(result.textRendered, true);
    assert.equal(result.hostileEscaped, true);
    assert.equal(result.protectedPlaceholder, true);
    assert.equal(result.protectedUrlLeaked, false);
    assert.equal(result.likeA, '100');
    assert.equal(result.likeB, '100');
    assert.equal(result.reactedB, true);
    assert.equal(result.bookmarkedA, true);
    assert.equal(result.openedPost, 'p1');
    assert.equal(result.viewerShown, true);
    assert.equal(result.viewerClosed, true);
    assert.ok(result.events >= 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('Phase 4a boundaries: runtime owns context, Home is consumer', async () => {
  const index = await readFile('index.html', 'utf8');
  assert.doesNotMatch(index, /window\.FreeUpperPostContext =/);
  assert.doesNotMatch(index, /window\.FreeUpperPostViewerContext =/);
  assert.match(index, /FreeUpperPostSystemConfig/);
  assert.doesNotMatch(index, /cdn\.plyr|post-(?:media|card|data|engagement|viewer|runtime)\.(?:js|css)\?v=/, 'single entry only');
  for (const file of ['post-data.js', 'post-engagement.js']) {
    const src = await readFile(file, 'utf8');
    assert.doesNotMatch(src, /supabase\.from|sb\.from/, file);
  }
  assert.match(index, /post-system\.js\?v=post-independence-complete-v1/);
  const runtime = await readFile('post-runtime.js', 'utf8');
  assert.match(runtime, /FreeUpperPostSystem\.init/);
  assert.match(runtime, /createCard/);
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
  assert.match(sw, /post-system\.js\?v=post-independence-complete-v1/);
  assert.match(sw, /post-system\.css\?v=post-independence-complete-v1/);
  // 4c Search migrated in v2.5.14 (consumer, no duplicate viewer).
  const search = await readFile('search.js', 'utf8');
  assert.match(search, /FreeUpperPostSystem\.open/);
  const notification = await readFile('notification.js', 'utf8');
  assert.match(notification, /FreeUpperPostSystem\.open/);
});
