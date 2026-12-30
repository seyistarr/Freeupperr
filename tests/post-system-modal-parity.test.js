import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Mia iPhone v2.5.14: Home comment opens the fullscreen post modal
// (back + title header, author/Follow, media grid, title, engagements,
// views, Replies + Top, composer). Search opened a different Replies
// sheet; Notes showed white blank + composer and tabs stopped
// responding. Acceptance: ONE identical standalone modal on every
// surface — Home/Search/Notifications/Notes/shared, no variants.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css"></head><body>
<nav id="tabs"><button id="tabBtn">Notes</button></nav>
<div id="a"></div>
<script>
window.__calls = [];
const profile = { id: 'creator', display_name: 'Algorithm', username: 'algorithm', verified_status: 'verified', avatar_url: '' };
window.__post = { id: 'p1', user_id: 'creator', title: 'Best player of all time in football history',
  content: '', profile, media: [{ type: 'image', url: '/x.png' }, { type: 'image', url: '/y.png' }],
  reactions: { like: 4 }, comments: 2, repostCount: 0, shareCount: 1, bookmarkCount: 1, views: 15,
  likedByMe: false, bookmarkedByMe: true, visibility: 'public', timestamp: '2026-08-08T00:00:00Z' };
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async () => window.__post,
  toggleLike: async () => ({ liked: true, count: 5 }),
  toggleBookmark: async () => ({ bookmarked: false, count: 0 }),
  toggleRepostAPI: async () => ({ reposted: true, count: 1 }),
  recordShare: async () => ({ count: 2 }),
  loadComments: async () => [{ id: 'c1', userId: 'creator', parentId: null, message: 'hi', likes: [], likeCount: 0, profile, created_at: '2026-12-29T00:00:00Z', time: '2026-12-29T00:00:00Z' }],
  incrementView: async () => ({ success: true, views: 15 }),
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

test('comment opens identical Home fullscreen post modal standalone', { timeout: 60000 }, async () => {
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
    await page.evaluate(() => {
      FreeUpperPostSystem.init({ surface: 'search' });
      document.getElementById('a').appendChild(FreeUpperPostSystem.createCard(window.__post, { refresh: 'never' }));
    });
    await page.evaluate(() => document.querySelector('.comment-btn').click());
    await page.waitForSelector('#explore-fullscreen.open', { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('#comments-list')?.textContent.includes('hi'));
    const m = await page.evaluate(() => {
      const fs = document.getElementById('explore-fullscreen');
      const cs = getComputedStyle(fs);
      const r = fs.getBoundingClientRect();
      return {
        transform: cs.transform, opacity: cs.opacity, z: Number(cs.zIndex),
        bg: cs.backgroundColor, top: r.top, height: r.height, vh: innerHeight,
        back: !!document.getElementById('explore-back-btn'),
        headerTitle: document.getElementById('explore-category-name')?.textContent,
        author: fs.querySelector('[data-author-name]')?.textContent,
        handle: fs.querySelector('[data-author-handle]')?.textContent,
        follow: !!fs.querySelector('.follow-btn'),
        media: fs.querySelectorAll('.single-post-container img, .single-post-container video').length,
        title: fs.textContent.includes('Best player of all time'),
        views: fs.querySelector('.replies-views-line')?.textContent.trim(),
        replies: [...fs.querySelectorAll('h3')].some(h => h.textContent.trim() === 'Replies'),
        sort: document.getElementById('commentSortLabel')?.textContent,
        composer: !!document.getElementById('explore-comment-textarea'),
        composerVisible: document.getElementById('explore-comment-bar')?.getBoundingClientRect().height > 0,
        sheetVariant: !!document.querySelector('#lightboxCommentsOverlay.open'),
        counts: [...fs.querySelectorAll('.post-actions-row .comment-count')].map(e => e.textContent),
      };
    });
    assert.equal(m.top, 0); assert.ok(Math.abs(m.height - m.vh) <= 2, JSON.stringify(m));
    assert.ok(m.z >= 12000, 'above page chrome/tabs: ' + JSON.stringify(m));
    assert.equal(m.back, true);
    assert.match(m.headerTitle, /Best player/);
    assert.equal(m.author, 'Algorithm'); assert.equal(m.handle, '@algorithm');
    assert.equal(m.follow, true); assert.ok(m.media >= 2);
    assert.equal(m.title, true); assert.match(m.views, /15 views/);
    assert.equal(m.replies, true); assert.equal(m.sort, 'Top');
    assert.equal(m.composer, true); assert.equal(m.composerVisible, true);
    assert.equal(m.sheetVariant, false, 'no Replies-sheet variant');
    assert.deepEqual(m.counts, ['1']);
    // Back closes, tabs respond again.
    await page.evaluate(() => document.getElementById('explore-back-btn').click());
    await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));
    assert.equal(await page.evaluate(() => {
      let hit = false;
      document.getElementById('tabBtn').addEventListener('click', () => { hit = true; }, { once: true });
      document.getElementById('tabBtn').click();
      return hit && document.body.style.position !== 'fixed';
    }), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('no page-specific modal variants remain', async () => {
  const [index, viewer, runtime, sw] = await Promise.all([
    readFile('index.html', 'utf8'), readFile('post-viewer.js', 'utf8'),
    readFile('post-runtime.js', 'utf8'), readFile('service-worker.js', 'utf8'),
  ]);
  assert.ok(!index.includes('commentOpen:'), 'Home has no commentOpen variant hook');
  assert.ok(!index.includes("parent.postMessage({type:'fu-notes-open'"), 'Notes does not route to parent detail');
  assert.ok(!/function buildSinglePostHTML/.test(index), 'single-post builder not duplicated in index');
  assert.match(viewer, /function buildSinglePostHTML/, 'builder owned by standalone viewer');
  assert.match(runtime, /options\.comments \|\| options\.commentId/, 'commentId uses same modal');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
});
