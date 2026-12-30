import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Standalone Post System independence (v2.5.14): ownership, not
// symptom fixes. One documented mount/open API on a blank page with
// no index.html/Home globals; canonical full cards + compact
// previews on the same engine; inline/protected/offscreen video;
// container scroll-lock/restore; mount/unmount/cleanup/remount;
// failure isolation. Static gates: no Search duplicate renderers,
// Notes back closes in place, Search focus never rebuilds.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css">
<style>#scroller,#scroller2{height:500px;overflow-y:auto}.spacer{height:900px}</style></head><body>
<div id="scroller"><div id="feed"></div><div id="grid"></div><div class="spacer"></div></div>
<div id="scroller2"><div id="feed2"></div><div class="spacer"></div></div>
<script>
window.__calls = [];
const profile = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
const base = { user_id: 'creator', profile, reactions: { like: 4 }, comments: 2,
  repostCount: 0, shareCount: 1, bookmarkCount: 1, views: 15,
  likedByMe: false, bookmarkedByMe: false, visibility: 'public',
  timestamp: '2026-08-08T00:00:00Z' };
window.__posts = [
  { ...base, id: 'vid1', title: 'Video one', content: 'v1', media: [{ type: 'video', url: '/clip.webm' }] },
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
      if (path === '/clip.webm') {
        // VP8/WebM clip stored base64 (snapshot pushes are UTF-8 only);
        // H.264 fixtures do not decode in every Chromium build.
        const body = Buffer.from(await readFile('tests/fixtures/post-system-clip.webm.b64.txt', 'utf8'), 'base64');
        res.setHeader('Content-Type', 'video/webm');
        res.setHeader('Accept-Ranges', 'bytes');
        const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
        if (range) {
          const start = range[1] ? Number(range[1]) : 0;
          const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
          res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${body.length}`,
            'Content-Length': end - start + 1 });
          res.end(body.subarray(start, end + 1)); return;
        }
        res.setHeader('Content-Length', body.length); res.end(body); return;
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
      vid.src = '/clip.webm'; vid.muted = true; vid.loop = true; vid.playsInline = true;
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

    // Per-surface ownership: mounting a second consumer with a
    // different scrollRoot must not retarget the first surface.
    // Opening from surface 2 locks only scroller2; closing via the
    // one authoritative close emits exactly one overlay-close.
    const surface2 = await page.evaluate(async () => {
      window.__handle2 = FreeUpperPostSystem.mount('#feed2', {
        posts: [window.__posts[1]], mode: 'full', context: 'notes', scrollRoot: '#scroller2'
      });
      document.getElementById('scroller').scrollTop = 200;
      document.getElementById('scroller2').scrollTop = 150;
      window.__closeEvents = 0;
      window.addEventListener('fu:viewer-overlay', e => {
        if (e.detail && e.detail.visible === false) window.__closeEvents++;
      });
      await FreeUpperPostSystem.open('img1', {
        comments: true, context: 'notes',
        scrollRoot: document.getElementById('scroller2')
      });
      return {
        s1Overflow: document.getElementById('scroller').style.overflow,
        s2Overflow: document.getElementById('scroller2').style.overflow,
      };
    });
    assert.equal(surface2.s1Overflow, '', 'first surface untouched by second mount/open');
    assert.equal(surface2.s2Overflow, 'hidden', 'originating surface locked');
    const closedOnce = await page.evaluate(() => {
      const first = FreeUpperPostSystem.close();
      const second = FreeUpperPostSystem.close();
      return {
        first, second, closeEvents: window.__closeEvents,
        s2ScrollTop: document.getElementById('scroller2').scrollTop,
        s2Overflow: document.getElementById('scroller2').style.overflow,
        s1ScrollTop: document.getElementById('scroller').scrollTop,
      };
    });
    assert.equal(closedOnce.first, 'post-comments');
    assert.equal(closedOnce.second, null, 'second close is a no-op');
    assert.equal(closedOnce.closeEvents, 1, 'exactly one overlay-close');
    assert.equal(closedOnce.s2ScrollTop, 150, 'originating surface scroll restored');
    assert.equal(closedOnce.s2Overflow, '');
    assert.equal(closedOnce.s1ScrollTop, 200, 'other surface scroll untouched');
    await page.evaluate(() => window.__handle2.destroy());

    // Retained preview disposal: destroying tracked previews
    // releases them and is idempotent.
    const disposal = await page.evaluate(() => {
      const preview = FreeUpperPostSystem.createPreview(window.__posts[0], {
        variant: 'video', context: 'search', scrollRoot: '#scroller'
      });
      document.getElementById('grid').appendChild(preview);
      const liveBefore = preview._fuPreviewLive;
      preview.destroy();
      preview.destroy();
      return { liveBefore, liveAfter: preview._fuPreviewLive, connected: preview.isConnected };
    });
    assert.deepEqual(disposal, { liveBefore: true, liveAfter: false, connected: false });

    // Mostly-offscreen pause: scroll so the playing video is
    // <40% visible; it must pause without leaving the container.
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 0; });
    try {
      await page.waitForFunction(() =>
        [...document.querySelectorAll('#feed video')].some(v => !v.paused), null, { timeout: 8000 });
    } catch (e) {
      const state = await page.evaluate(async () => {
        const feedVid = document.querySelector('#feed video');
        let manual = 'ok';
        try { feedVid.muted = true; await feedVid.play(); } catch (err) { manual = String(err); }
        return [{ manual, error: feedVid.error && { code: feedVid.error.code, message: feedVid.error.message },
          readyState: feedVid.readyState, networkState: feedVid.networkState,
          currentTime: feedVid.currentTime, duration: feedVid.duration, src: feedVid.currentSrc,
          plyr: !!feedVid.plyr }, ...document.querySelectorAll('video')].map(v => v.manual ? v : ({
        inFeed: !!v.closest('#feed'), paused: v.paused, ended: v.ended,
        shouldPlay: v.dataset.shouldPlay, observed: !!v._fuInlineObserved,
        rect: v.getBoundingClientRect().toJSON(),
        scroller: document.getElementById('scroller').getBoundingClientRect().toJSON(),
        scrollTop: document.getElementById('scroller').scrollTop,
      })); });
      assert.fail('feed video did not resume: ' + JSON.stringify(state));
    }
    await page.evaluate(() => {
      const scroller = document.getElementById('scroller');
      const vid = document.querySelector('#feed video');
      const rect = vid.getBoundingClientRect();
      const sRect = scroller.getBoundingClientRect();
      scroller.scrollTop += (rect.bottom - sRect.top) - rect.height * 0.25;
    });
    await page.waitForFunction(() =>
      [...document.querySelectorAll('#feed video')].every(v => v.paused), null, { timeout: 8000 });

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

test('ownership gates: direct Notes, per-surface scroll, single close, disposal', async () => {
  const [search, searchHtml, index, profileContent, profileHtml, runtime, viewer, media, docs] = await Promise.all([
    readFile('search.js', 'utf8'), readFile('search.html', 'utf8'),
    readFile('index.html', 'utf8'), readFile('profile-content.js', 'utf8'),
    readFile('profile.html', 'utf8'),
    readFile('post-runtime.js', 'utf8'), readFile('post-viewer.js', 'utf8'),
    readFile('post-media.js', 'utf8'), readFile('docs/post-system.md', 'utf8'),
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
  // Notes is a direct consumer: no iframe, no index.html boot, no
  // Home bridge anywhere. Profile installs the Post System and
  // mounts Notes through the documented API.
  assert.doesNotMatch(profileContent, /notesFrame|ProfileNotesRenderer|profileNotes=1|fu-notes-/);
  assert.doesNotMatch(index, /ProfileNotesRenderer|profileNotes|fu-notes-/);
  assert.match(profileContent, /FreeUpperPostSystem\.mount\(root, \{[\s\S]{0,160}context: "notes"/);
  assert.match(profileHtml, /post-system\.js\?v=post-independence-complete-v1/);
  assert.match(profileHtml, /post-system\.css\?v=post-independence-complete-v1/);
  // Per-surface scroll ownership: mount never writes shared config.
  assert.doesNotMatch(runtime, /config\.scrollContainer = options/);
  assert.doesNotMatch(runtime, /setScrollRoot\(config/);
  assert.match(runtime, /const surface = makeSurface/);
  // One authoritative close, exactly once.
  assert.match(viewer, /function closeViewer\(\)/);
  assert.doesNotMatch(runtime, /closeComments\(\)|closeSingle\(\)|closePostComments\(\)/);
  assert.match(runtime, /viewer\.closeViewer\(\)/);
  // Search preview disposal is retained on every DOM replacement.
  assert.match(search, /_livePreviews/);
  assert.match(search, /function disposeSearchComponents/);
  assert.match(search, /function replaceResults/);
  assert.doesNotMatch(search, /resultsContainer'\)\.innerHTML =/);
  // Mostly-offscreen video pause policy.
  assert.match(media, /intersectionRatio < 0\.4/);
  assert.match(media, /_inlineObservers/);
  // Documented mount/open API + adapters.
  assert.match(runtime, /function mount\(/);
  assert.match(runtime, /function createPreview\(/);
  assert.match(docs, /FreeUpperPostSystem\.mount/);
  assert.match(docs, /External adapters/);
  // Release pins.
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
});
