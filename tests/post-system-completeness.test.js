import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Completeness (Mia iPhone v2.5.9): the standalone post card must carry
// the WHOLE Home original on every consumer — inline video autoplay,
// comment-icon fullscreen post+comments, black media viewer, text-only
// modal, FreeUpper share sheet (native only via Share via device),
// repost menu, owner actions, counts sync, cleanup. No blank overlay.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css"></head><body>
<div id="a"></div>
<script>
window.__calls = [];
const profile = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
window.__post = { id: 'p1', user_id: 'creator', title: 'Video post', content: 'caption #tag',
  profile, media: [{ type: 'video', url: '/clip.mp4' }], reactions: { like: 5 },
  comments: 1, repostCount: 2, shareCount: 3, bookmarkCount: 4, views: 9,
  likedByMe: false, bookmarkedByMe: false, visibility: 'public' };
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async () => window.__post,
  toggleLike: async () => ({ liked: true, count: 6 }),
  toggleBookmark: async () => ({ bookmarked: true, count: 5 }),
  toggleRepostAPI: async () => ({ reposted: true, count: 3 }),
  recordShare: async () => ({ count: 4 }),
  loadComments: async () => [{ id: 'c1', user_id: 'creator', content: 'hi', profile, created_at: '2026-12-29T00:00:00Z' }],
  incrementView: async () => {},
};
window.AuthUser = { requireAuth: fn => fn(),
  getCurrentUser: () => ({ id: 'creator', isLoggedIn: true }), uploadCommentMedia: async () => '' };
window.Router = { getPostShareUrl: () => 'https://freeupper.com/p/abc123',
  resolvePostShareUrl: async () => 'https://freeupper.com/p/abc123',
  openProfile: id => __calls.push(['profile', id]),
  openHashtag: tag => __calls.push(['hashtag', tag]) };
Object.defineProperty(navigator, 'share', { value: async () => { __calls.push(['native-share']); } });
HTMLMediaElement.prototype.play = function () { __calls.push(['play']); return Promise.resolve(); };
HTMLMediaElement.prototype.pause = function () { __calls.push(['pause']); };
</script>
<script src="/post-media.js"></script>
<script src="/post-card.js"></script>
<script src="/post-data.js"></script>
<script src="/post-engagement.js"></script>
<script src="/post-viewer.js"></script>
<script src="/post-runtime.js"></script>
</body></html>`;

test('standalone completeness: video, comment modal, share/repost sheets', { timeout: 60000 }, async () => {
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
      FreeUpperPostSystem.init({ surface: 'blank-test' });
      document.getElementById('a').appendChild(FreeUpperPostSystem.createCard(window.__post));
    });
    // Inline video autoplays like Home (observer + metadata preload).
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'play'));
    assert.equal(await page.evaluate(() => document.querySelector('video').preload), 'metadata');

    // Share icon: FreeUpper modal sheet, NOT native; owner actions show.
    await page.evaluate(() => document.querySelector('.share-btn').click());
    await page.waitForSelector('#share-modal.open');
    const share = await page.evaluate(() => ({
      native: window.__calls.some(c => c[0] === 'native-share'),
      edit: document.getElementById('share-edit-btn').style.display,
      del: document.getElementById('share-delete-btn').style.display,
      report: document.getElementById('share-report-btn').style.display,
      labels: [...document.querySelectorAll('#share-modal button')].map(b => b.textContent.trim()),
    }));
    assert.equal(share.native, false, 'native sheet not opened by share icon');
    assert.equal(share.edit, 'flex'); assert.equal(share.del, 'flex');
    assert.equal(share.report, 'none', 'report hidden for owner');
    for (const label of ['Not interested', 'Copy Link', 'Share via device', 'Edit post', 'Delete post', 'Hide Post', 'Turn Off Comments', 'Cancel'])
      assert.ok(share.labels.some(l => l.includes(label)), 'share sheet has ' + label);
    await page.evaluate(() => document.querySelector('[data-share="native"]').click());
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'native-share'));

    // Repost icon: menu sheet (Repost/Quote/Cancel), not direct toggle.
    await page.evaluate(() => document.querySelector('[data-repost-btn]').click());
    await page.waitForSelector('#fuRepostOverlay.open');
    await page.evaluate(() => document.getElementById('fuRepostCancel').click());

    // Comment icon: fullscreen post + comments, card inside, visible.
    await page.evaluate(() => document.querySelector('.comment-btn').click());
    await page.waitForSelector('#explore-fullscreen.open');
    const modal = await page.evaluate(() => {
      const o = document.getElementById('explore-fullscreen');
      const cs = getComputedStyle(o);
      return { opacity: cs.opacity, height: o.getBoundingClientRect().height,
        vh: innerHeight, card: !!o.querySelector('.single-post-container'),
        header: !!document.getElementById('explore-back-btn'),
        replies: o.textContent.includes('Replies'),
        composer: !!document.getElementById('explore-comment-textarea'),
        blackViewer: !!document.querySelector('#lightbox.show') };
    });
    assert.equal(modal.opacity, '1');
    assert.equal(modal.header, true); assert.equal(modal.replies, true);
    assert.equal(modal.composer, true);
    assert.ok(Math.abs(modal.height - modal.vh) <= 2, 'fullscreen height ' + JSON.stringify(modal));
    assert.equal(modal.card, true);
    assert.equal(modal.blackViewer, false);
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));

    // Media tap: black fullscreen viewer, visible (no blank/white).
    await page.evaluate(() => document.querySelector('[data-gallery-post]').click());
    await page.waitForSelector('#lightbox.show');
    await page.waitForFunction(() =>
      getComputedStyle(document.getElementById('lightbox')).opacity === '1');
    const viewer = await page.evaluate(() => {
      const el = document.getElementById('lightbox');
      const cs = getComputedStyle(el);
      return { opacity: cs.opacity, bg: cs.backgroundColor, z: Number(cs.zIndex) };
    });
    assert.equal(viewer.opacity, '1');
    assert.equal(viewer.bg, 'rgb(0, 0, 0)');
    assert.ok(viewer.z >= 12000, 'viewer above page chrome');
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('completeness boundaries: no blocking font import, unified pins, checklist doc', async () => {
  const [cardCss, viewerCss, sw, docs, searchJs] = await Promise.all([
    readFile('post-card.css', 'utf8'), readFile('post-viewer.css', 'utf8'),
    readFile('service-worker.js', 'utf8'), readFile('docs/post-system.md', 'utf8'),
    readFile('search.js', 'utf8'),
  ]);
  assert.ok(!cardCss.includes('@import'), 'no render-blocking font @import');
  // Repost sheet must stack above the fullscreen viewer (12000),
  // comments overlay (12100) and share sheet (12200).
  const repostZ = cardCss.match(/\.repost-modal-overlay \{[\s\S]*?z-index: (\d+);/);
  assert.ok(repostZ && Number(repostZ[1]) > 12200, 'repost overlay above viewer: ' + (repostZ && repostZ[1]));
  assert.match(sw, /freeupper-pwa-v78-post-modal-parity-v1/);
  assert.match(sw, /APP_VERSION = '2\.5\.11'/);
  for (const f of ['post-media.js', 'post-card.js', 'post-data.js', 'post-engagement.js',
    'post-viewer.js', 'post-runtime.js', 'post-card.css', 'post-viewer.css'])
    assert.ok(sw.includes('./' + f + '?v=post-modal-parity-v1'), f + ' precache pin unified');
  assert.ok(!searchJs.includes("vid.preload = 'none'"), 'Search video not preload-blocked');
  assert.match(viewerCss, /\.explore-fullscreen \{/, 'identical Home post modal styled standalone');
  assert.match(docs, /Completeness checklist/, 'checklist documented');
});
