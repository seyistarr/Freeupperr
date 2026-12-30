import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Post System Independence Completion (v2.5.14): ONE entry point.
// Consumers load only post-system.js/css; the entry owns Plyr JS/CSS,
// fonts, styles and module order. A blank page with only the entry
// (no index.html/Home, no page-assembled pieces, no pre-loaded
// adapters) renders, plays inline video with styled controls, opens
// the shared viewer/share sheet, and cleans up — identically for
// every surface context.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-system.css">
<style>#scroller{height:500px;overflow-y:auto}.spacer{height:1200px}</style></head><body>
<div id="scroller"><div id="feed"></div><div id="feed2"></div><div class="spacer"></div></div>
<script src="/post-system.js" defer></script>
</body></html>`;

const PLYR_STUB = `window.Plyr = class {
  constructor(el, opts) {
    this.media = el; el.plyr = this; window.__plyrOpts = opts;
    const wrap = document.createElement('div'); wrap.className = 'plyr';
    el.parentNode.insertBefore(wrap, el); wrap.appendChild(el);
    const controls = document.createElement('div');
    controls.className = 'plyr__controls';
    controls.innerHTML = '<button class="plyr__control" aria-label="Play">Play</button>';
    wrap.appendChild(controls);
  }
  play() { return this.media.play(); }
  pause() { this.media.pause(); }
};`;
const PLYR_CSS = `.plyr{position:relative}.plyr__controls{height:44px;display:flex;align-items:center}
.plyr__control{width:32px;height:32px}`;

test('consumers load only the single entry; bundle matches module sources', async () => {
  for (const f of ['index.html', 'search.html', 'notification.html', 'profile.html']) {
    const src = await readFile(f, 'utf8');
    assert.equal((src.match(/post-system\.js\?v=post-independence-complete-v1/g) || []).length, 1, f + ' one entry script');
    assert.equal((src.match(/post-system\.css\?v=post-independence-complete-v1/g) || []).length, 1, f + ' one entry stylesheet');
    assert.doesNotMatch(src, /cdn\.plyr|post-(?:media|card|data|engagement|viewer|runtime)\.(?:js|css)\?v=/,
      f + ' must not assemble Post System pieces (Plyr/modules/styles)');
  }
  const bundle = await readFile('post-system.js', 'utf8');
  for (const m of ['post-media.js', 'post-card.js', 'post-data.js',
    'post-engagement.js', 'post-viewer.js', 'post-runtime.js']) {
    assert.ok(bundle.includes(await readFile(m, 'utf8')), 'bundle drift: rerun scripts/build-post-system.mjs (' + m + ')');
  }
  assert.match(bundle, /cdn\.plyr\.io\/3\.7\.8\/plyr\.js/, 'entry owns Plyr JS');
  assert.match(bundle, /cdn\.plyr\.io\/3\.7\.8\/plyr\.css/, 'entry owns Plyr CSS');
  const css = await readFile('post-system.css', 'utf8');
  assert.ok(!css.includes('@import'), 'no render-blocking @import chain');
  assert.match(bundle, /family=Inter/, 'entry owns Inter font');
  assert.match(bundle, /family=Poppins/, 'entry owns Poppins font');
  for (const m of ['post-card.css', 'post-viewer.css']) {
    assert.ok(css.includes(await readFile(m, 'utf8')), 'css bundle drift: ' + m);
  }
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
  assert.match(sw, /post-system\.js\?v=post-independence-complete-v1/);
  assert.match(sw, /post-system\.css\?v=post-independence-complete-v1/);
});

test('blank page with only the entry: video controls, parity, cleanup', async () => {
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
      if (path === '/clip.webm') {
        const body = Buffer.from(await readFile('tests/fixtures/post-system-clip.webm.b64.txt', 'utf8'), 'base64');
        res.setHeader('Content-Type', 'video/webm'); return res.end(body);
      }
      if (path === '/posts.js') { // adapter the entry must load itself
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(`window.PostsAPI = {
          loadPostById: async id => window.__posts?.find(p => p.id === id) || null,
          loadComments: async () => [], incrementView: async () => ({ success: true, views: 1 }),
          recordShare: async () => ({ count: 1 }), findSimilarPosts: async () => [] };`);
      }
      if (path === '/protected-media-client.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end('window.FreeUpperProtectedMedia = { release() {} };');
      }
      const ext = path.slice(path.lastIndexOf('.'));
      res.setHeader('Content-Type', types[ext] || 'application/octet-stream');
      res.end(await readFile('.' + path));
    } catch { res.statusCode = 404; res.end('nf'); }
  });
  await new Promise(r => server.listen(0, r));
  const browser = await chromium.launch({
    executablePath: process.env.FREEUPPER_CHROMIUM || undefined,
    args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.route('https://cdn.plyr.io/3.7.8/plyr.js', r =>
      r.fulfill({ contentType: 'text/javascript', body: PLYR_STUB }));
    await page.route('https://cdn.plyr.io/3.7.8/plyr.css', r =>
      r.fulfill({ contentType: 'text/css', body: PLYR_CSS }));
    await page.route('https://fonts.googleapis.com/**', r =>
      r.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      await window.FreeUpperPostSystemReady;
      const profile = { id: 'creator', display_name: 'Creator', username: 'creator', avatar_url: '' };
      const base = { user_id: 'creator', profile, reactions: { like: 4 }, comments: 2,
        repostCount: 0, shareCount: 1, bookmarkCount: 1, views: 15,
        likedByMe: false, bookmarkedByMe: false, visibility: 'public',
        timestamp: '2026-08-08T00:00:00Z' };
      window.__posts = [
        { ...base, id: 'vid1', title: 'Video one', content: 'v1', media: [{ type: 'video', url: '/clip.webm' }] },
        { ...base, id: 'prot1', title: 'Protected', content: 'p1',
          media: [{ type: 'video', assetId: '123e4567-e89b-12d3-a456-426614174000', protected: true }] },
      ];
      window.AuthUser = { requireAuth: fn => fn(),
        getCurrentUser: () => ({ id: 'me', isLoggedIn: true }), uploadCommentMedia: async () => '' };
      window.__handle = FreeUpperPostSystem.mount(document.getElementById('feed'), {
        posts: window.__posts, mode: 'full', context: 'notes',
        scrollRoot: document.getElementById('scroller') });
      window.__handle2 = FreeUpperPostSystem.mount(document.getElementById('feed2'), {
        posts: [window.__posts[0]], mode: 'full', context: 'home',
        scrollRoot: document.getElementById('scroller') });
    });
    // Plyr constructed by the entry, controls styled by entry CSS
    // (44px bar, not oversized unstyled chrome), muted autoplay.
    await page.waitForFunction(() =>
      document.querySelector('#feed .plyr__controls') &&
      !document.querySelector('#feed video').paused, null, { timeout: 8000 });
    const probe = await page.evaluate(() => {
      const controls = document.querySelector('#feed .plyr__controls');
      const vid = document.querySelector('#feed video');
      const card = document.querySelector('#feed fu-post-card');
      const card2 = document.querySelector('#feed2 fu-post-card');
      return {
        controlsH: controls.getBoundingClientRect().height,
        muted: vid.muted, playing: !vid.paused,
        font: getComputedStyle(card).fontFamily,
        font2: getComputedStyle(card2).fontFamily,
        protectedPlaceholder: !!document.querySelector('#feed .fu-protected-media-placeholder'),
        rawAssetLeak: !!document.querySelector('video[src*="123e4567"], img[src*="123e4567"]'),
        adaptersLoaded: !!window.PostsAPI && !!window.FreeUpperProtectedMedia,
      };
    });
    assert.equal(probe.controlsH, 44, 'Plyr controls styled by entry CSS');
    assert.equal(probe.muted, true);
    assert.equal(probe.playing, true, 'inline autoplay');
    assert.match(probe.font, /Inter/);
    assert.equal(probe.font, probe.font2, 'computed parity across surfaces');
    assert.equal(probe.protectedPlaceholder, true);
    assert.equal(probe.rawAssetLeak, false, 'no raw protected asset id/url');
    assert.equal(probe.adaptersLoaded, true, 'entry loaded adapters itself');
    // Offscreen pause (mostly offscreen policy), then destroy cleanup.
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 1400; });
    await page.waitForFunction(() =>
      document.querySelector('#feed video').paused, null, { timeout: 8000 });
    await page.evaluate(() => { window.__handle.destroy(); window.__handle2.destroy(); });
    const after = await page.evaluate(() => ({
      cards: document.querySelectorAll('fu-post-card').length,
      playing: [...document.querySelectorAll('video')].some(v => !v.paused),
    }));
    assert.equal(after.playing, false, 'destroy pauses media');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});
