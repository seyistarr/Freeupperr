import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Standalone Post System independence (v2.5.12): ownership, not
// symptom fixes. One documented mount/open API on a blank page with
// no index.html/Home globals; canonical full cards + compact
// previews on the same engine; inline/protected/offscreen video;
// container scroll-lock/restore; mount/unmount/cleanup/remount;
// failure isolation. Static gates: no Search duplicate renderers,
// Notes back closes in place, Search focus never rebuilds.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css">
<style>#scroller{height:500px;overflow-y:auto}.spacer{height:900px}</style></head><body>
<div id="scroller"><div id="feed"></div><div id="grid"></div><div class="spacer"></div></div>
<script>
window.__calls = [];
const profile = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
const base = { user_id: 'creator', profile, reactions: { like: 4 }, comments: 2,
  repostCount: 0, shareCount: 1, bookmarkCount: 1, views: 15,
  likedByMe: false, bookmarkedByMe: false, visibility: 'public',
  timestamp: '2026-08-08T00:00:00Z' };
window.__posts = [
  { ...base, id: 'vid1', title: 'Video one', content: 'v1', media: [{ type: 'video', url: '/clip.mp4' }] },
  { ...base, id: 'img1', title: 'Image one', content: 'i1', media: [{ type: 'image', url: '/x.png' }] },
  { ...base, id: 'prot1', title: 'Protected', content: 'p1',
    media: [{ type: 'video', assetId: '123e4567-e89b-12d3-a456-426614174000', protected: true }] },
];
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async id => window.__posts.find(p => p.id === id) || null,
  loadPostIds: async ids => window.__posts.filter(p => ids.includes(p.id)),
  toggleLike: async () => ({ liked: true, count: 5 }),
  toggleBookmark: async () => ({ bookmarked: true, count: 2 }),
  toggleRepostAPI: async () => ({ reposted: true, count: 1 }),
  recordShare: async () => ({ count: 2 }),
  loadComments: async () => { throw new Error('comments down'); },
  incrementView: async () => ({ success: true, views: 16 }),
  findSimilarPosts: async () => [],
};
window.AuthUser = { requireAuth: fn => fn(),
  getCurrentUser: () => ({ id: 'me', isLoggedIn: true }), uploadCommentMedia: async () => '' };
window.Router = { getPostShareUrl: () => 'https://freeupper.com/p/abc123',
  resolvePostShareUrl: async () => 'https://freeupper.com/p/abc123',
  openProfile: id => __calls.push(['profile', id]),
  openHashtag: tag => __calls.push(['hashtag', tag]) };
</script>
<script src="/post-media.js"></script>
<script src="/post-card.js"></script>
<script src="/post-data.js"></script>
<script src="/post-engagement.js"></script>
<script src="/post-viewer.js"></script>
<script src="/post-runtime.js"></script>
</body></html>`;

test('blank page: mount/open/preview/scroll-lock/cleanup without Home', { timeout: 90000 }, async () => {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://fixture').pathname;
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); return; }
      if (path === '/clip.mp4') {
        const body = await readFile('tests/fixtures/gallery-ui-video.mp4');
        res.setHeader('Content-Type', 'video/mp4'); res.end(body); return;
      }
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
    // No Home globals/init on this page.
    assert.equal(await page.evaluate(() =>
      typeof window.renderProfileNotes === 'undefined' &&
      !document.getElementById('feed-container')), true);

    const mounted = await page.evaluate(() => {
      FreeUpperPostSystem.init({ surface: 'search', scrollContainer: '#scroller' });
      window.__handle = FreeUpperPostSystem.mount('#feed', {
        posts: [window.__posts[0]], mode: 'full', context: 'search', scrollRoot: '#scroller'
      });
      window.__grid = FreeUpperPostSystem.mount('#grid', {
        posts: window.__posts, mode: 'preview', variant: 'video', context: 'search', scrollRoot: '#scroller'
      });
      return {
        cards: document.querySelectorAll('#feed fu-post-card').length,
        previews: document.querySelectorAll('#grid .fu-post-preview').length,
        previewVideos: document.querySelectorAll('#grid video[data-fu-inline-video]').length,
        protectedPlaceholder: !!document.querySelector('#grid [data-protected-asset]'),
        protectedRawUrl: document.querySelector('#grid').innerHTML.includes('123e4567') &&
          !!document.querySelector('#grid video[src*="123e4567"]'),
        api: ['mount', 'unmount', 'createPreview', 'open', 'close', 'destroy']
          .every(k => typeof FreeUpperPostSystem[k] === 'function'),
      };
    });
    assert.equal(mounted.cards, 1);
    assert.equal(mounted.previews, 3);
    assert.ok(mounted.previewVideos >= 1, 'compact video is a real inline video: ' + JSON.stringify(mounted));
    assert.equal(mounted.protectedPlaceholder, true);
    assert.equal(mounted.protectedRawUrl, false);
    assert.equal(mounted.api, true);

    // Inline video autoplays muted inside the scroll container, and
    // exactly one video is playing at a time.
    await page.waitForFunction(() =>
      [...document.querySelectorAll('video')].some(v => !v.paused && v.muted), null, { timeout: 8000 });
    const playing = await page.evaluate(() =>
      [...document.querySelectorAll('video')].filter(v => !v.paused).length);
    assert.equal(playing, 1, 'one active inline video');

    // Protected async hydration joins the inline lifecycle.
    await page.evaluate(() => {
      const node = document.querySelector('#grid [data-protected-asset]');
      const vid = document.createElement('video');
      vid.src = '/clip.mp4'; vid.muted = true; vid.loop = true; vid.playsInline = true;
      vid.dataset.fuCompact = '1';
      node.replaceChildren(vid);
      document.dispatchEvent(new CustomEvent('fu:protected-media-loaded', { detail: { node, kind: 'video' } }));
    });
    await page.waitForFunction(() => {
      const vid = document.querySelector('#grid [data-protected-asset] video');
      return vid && vid._fuInlineObserved === true;
    }, null, { timeout: 5000 });

    // Container scroll-lock: open viewer from a scrolled position,
    // background container freezes, close restores exact scroll.
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 120; });
    await page.evaluate(() => FreeUpperPostSystem.open('img1', { comments: true }));
    await page.waitForSelector('#explore-fullscreen.open', { timeout: 5000 });
    // Failure isolation: comments request throws, modal still works.
    await page.waitForFunction(() =>
      document.getElementById('comments-list')?.textContent.includes('Could not load comments'));
    const locked = await page.evaluate(() => {
      const scroller = document.getElementById('scroller');
      return { overflow: scroller.style.overflow, bodyFixed: document.body.style.position === 'fixed',
        modalVisible: document.getElementById('explore-fullscreen').getBoundingClientRect().height > 0 };
    });
    assert.equal(locked.overflow, 'hidden');
    assert.equal(locked.bodyFixed, false, 'container lock, not body lock');
    assert.equal(locked.modalVisible, true, 'no blank viewer');
    await page.evaluate(() => document.getElementById('explore-back-btn').click());
    await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));
    const restored = await page.evaluate(() => ({
      scrollTop: document.getElementById('scroller').scrollTop,
      overflow: document.getElementById('scroller').style.overflow,
    }));
    assert.equal(restored.scrollTop, 120, 'exact container scroll restored');
    assert.equal(restored.overflow, '');

    // Offscreen pause: scroll the container past the videos.
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 5000; });
    await page.waitForFunction(() =>
      [...document.querySelectorAll('video')].every(v => v.paused), null, { timeout: 8000 });

    // Unmount cleanup + remount.
    const cleanup = await page.evaluate(() => {
      window.__grid.destroy();
      const afterDestroy = document.querySelectorAll('#grid .fu-post-preview').length;
      window.__grid2 = FreeUpperPostSystem.mount('#grid', {
        posts: [window.__posts[1]], mode: 'preview', variant: 'photo', context: 'search'
      });
      const afterRemount = document.querySelectorAll('#grid .fu-post-preview').length;
      const unmounted = FreeUpperPostSystem.unmount('#grid');
      return { afterDestroy, afterRemount, unmounted,
        final: document.querySelectorAll('#grid .fu-post-preview').length };
    });
    assert.deepEqual(cleanup, { afterDestroy: 0, afterRemount: 1, unmounted: true, final: 0 });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('ownership gates: no duplicate Search renderers, Notes back, focus', async () => {
  const [search, searchHtml, index, profileContent, runtime, docs] = await Promise.all([
    readFile('search.js', 'utf8'), readFile('search.html', 'utf8'),
    readFile('index.html', 'utf8'), readFile('profile-content.js', 'utf8'),
    readFile('post-runtime.js', 'utf8'), readFile('docs/post-system.md', 'utf8'),
  ]);
  // Canonical Search cards + compact previews on the shared engine.
  assert.doesNotMatch(search, /vidCardHtml|pcardHtml|squareForPost/);
  assert.match(search, /fullPostCardSlot/);
  assert.match(search, /createPreview/);
  assert.match(search, /scrollContainer: document\.getElementById\('mainScroll'\)/);
  assert.doesNotMatch(searchHtml, /\.pcard|\.vid-card|\.sq-item/);
  // Focus never rebuilds Discovery.
  assert.match(search, /_discoveryLoaded/);
  assert.doesNotMatch(search, /function onFocus\(\) \{ if \(!currentQuery\) renderDiscovery\(\); \}/);
  // Notes back closes in place; parent recovery exists.
  assert.match(index, /get\('profileNotes'\) === '1'[\s\S]{0,200}closePostComments/);
  assert.match(index, /fu-notes-close-viewer/);
  assert.match(profileContent, /fu-notes-close-viewer/);
  // Documented mount/open API + adapters.
  assert.match(runtime, /function mount\(/);
  assert.match(runtime, /function createPreview\(/);
  assert.match(docs, /FreeUpperPostSystem\.mount/);
  assert.match(docs, /External adapters/);
  // Release pins.
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.12'/);
  assert.match(sw, /freeupper-pwa-v79-post-independence-v1/);
});
