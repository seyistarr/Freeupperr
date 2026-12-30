import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Ownership leaks closed (v2.5.14): quoted posts open through the
// Post System in place (no /home?post= navigation), the viewer is
// isolated from host CSS (explicit avatar/layout tokens), and ONE
// canonical share sheet serves every consumer including Home.
// Hostile host CSS below mimics Profile/Search global rules.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css">
<style>
  body { font-family: Georgia, serif; font-size: 22px; }
  img { width: 300px; height: 300px; border-radius: 50%; }
  button { font-family: Georgia, serif; font-size: 22px; }
  #scroller { height: 600px; overflow-y: auto; }
  .spacer { height: 900px; }
</style></head><body>
<div id="scroller"><div id="feed"></div><div class="spacer"></div></div>
<script>
window.__calls = [];
const profileA = { id: 'authorA', display_name: 'Original author', username: 'original', verified_status: 'verified', avatar_url: '/avatar.png' };
const profileB = { id: 'authorB', display_name: 'Quote author', username: 'quoter', avatar_url: '/avatar.png' };
const base = { reactions: { like: 4 }, comments: 1, repostCount: 0, shareCount: 1,
  bookmarkCount: 1, views: 15, likedByMe: false, bookmarkedByMe: false,
  visibility: 'public', timestamp: '2026-08-08T00:00:00Z' };
window.__A = { ...base, id: 'A', user_id: 'authorA', profile: profileA,
  title: 'Original title', content: 'Original content',
  media: [{ type: 'image', url: '/x.png' }] };
window.__B = { ...base, id: 'B', user_id: 'authorB', profile: profileB,
  title: 'Quote title', content: 'Quote text', isQuote: true,
  quotedPostId: 'A', quotedPost: window.__A, media: [] };
window.__E = { ...base, id: 'E', user_id: 'authorB', profile: profileB,
  title: 'Retry quote', content: 'Retry text', isQuote: true,
  quotedPostId: 'D', media: [],
  quotedPost: { ...base, id: 'D', user_id: 'authorA', profile: profileA,
    title: 'Retry original', content: 'Retry content', media: [] } };
window.__failD = 1;
window.PostsAPI = {
  loadPostById: async id => {
    window.__calls.push(['load', id]);
    if (id === 'D' && window.__failD-- > 0) return null;
    return { A: window.__A, B: window.__B, D: window.__E.quotedPost, E: window.__E }[id] || null;
  },
  loadComments: async () => [],
  incrementView: async () => ({ success: true, views: 16 }),
  recordShare: async () => ({ count: 2 }),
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

test('quote opens in place, viewer/share isolated from host CSS, retry works', { timeout: 90000 }, async () => {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://fixture').pathname;
      if (path === '/' || path === '/notes') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); return; }
      if (path.endsWith('.png')) {
        // 1x1 png
        res.setHeader('Content-Type', 'image/png');
        res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'));
        return;
      }
      const body = await readFile('.' + path);
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'text/css');
      res.end(body);
    } catch (_) { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.FREEUPPER_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(url => url.origin !== origin, r => r.abort());
    await page.goto(origin + '/notes', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.FreeUpperPostSystem);

    // Notes consumer mounts the quote post; no Home anywhere.
    await page.evaluate(() => {
      FreeUpperPostSystem.init({ surface: 'notes', scrollContainer: '#scroller' });
      window.__handle = FreeUpperPostSystem.mount('#feed', {
        posts: [window.__B], mode: 'full', context: 'notes', scrollRoot: '#scroller',
      });
      document.getElementById('scroller').scrollTop = 60;
    });
    const quote = page.locator('#feed [data-fu-quote]');
    assert.equal(await quote.evaluate(el => el.tagName), 'BUTTON', 'quote is not a Home link');
    assert.equal(await quote.evaluate(el => el.getAttribute('href')), null);

    // Tap quoted post: opens original in place, URL untouched.
    await quote.click();
    await page.waitForFunction(() =>
      document.querySelector('#explore-fullscreen.open .single-post-container')?.dataset.postId === 'A');
    assert.equal(page.url(), origin + '/notes', 'no Home navigation');
    const viewerMetrics = await page.evaluate(() => {
      const avatar = document.querySelector('#explore-fullscreen [data-author-avatar]');
      const rect = avatar.getBoundingClientRect();
      const name = document.querySelector('#explore-fullscreen [data-author-name]');
      return {
        avatarW: Math.round(rect.width), avatarH: Math.round(rect.height),
        nameFont: getComputedStyle(name).fontFamily,
        nameSize: getComputedStyle(name).fontSize,
        modalFont: getComputedStyle(document.getElementById('explore-fullscreen')).fontFamily,
      };
    });
    assert.equal(viewerMetrics.avatarW, 40, 'avatar explicit 40px despite host img rule');
    assert.equal(viewerMetrics.avatarH, 40);
    assert.match(viewerMetrics.modalFont, /Inter/);
    assert.equal(viewerMetrics.nameSize, '17px');

    // Back closes in place and restores exact origin scroll.
    await page.evaluate(() => document.getElementById('explore-back-btn').click());
    await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));
    assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 60);

    // Cross-surface computed parity: same post via search context.
    const searchMetrics = await page.evaluate(async () => {
      await FreeUpperPostSystem.open('A', { comments: true, context: 'search', scrollRoot: '#scroller' });
      const avatar = document.querySelector('#explore-fullscreen [data-author-avatar]');
      const rect = avatar.getBoundingClientRect();
      return { avatarW: Math.round(rect.width),
        nameSize: getComputedStyle(document.querySelector('#explore-fullscreen [data-author-name]')).fontSize };
    });
    assert.deepEqual(searchMetrics, { avatarW: 40, nameSize: '17px' });
    await page.evaluate(() => FreeUpperPostSystem.close());

    // Nested: open quote post B, tap its quoted card inside the
    // viewer, back returns to B (outer post), back again closes.
    await page.evaluate(() => FreeUpperPostSystem.open('B', { comments: true, context: 'notes', scrollRoot: '#scroller' }));
    await page.waitForFunction(() =>
      document.querySelector('#explore-fullscreen.open .single-post-container')?.dataset.postId === 'B');
    await page.locator('#explore-fullscreen [data-fu-quote]').click();
    await page.waitForFunction(() =>
      document.querySelector('#explore-fullscreen.open .single-post-container')?.dataset.postId === 'A');
    await page.evaluate(() => document.getElementById('explore-back-btn').click());
    await page.waitForFunction(() =>
      document.querySelector('#explore-fullscreen.open .single-post-container')?.dataset.postId === 'B');
    await page.evaluate(() => document.getElementById('explore-back-btn').click());
    await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));

    // Canonical share sheet: explicit typography despite host serif.
    await page.locator('#feed .share-btn').first().click();
    await page.waitForSelector('#share-modal.open');
    const shareMetrics = await page.evaluate(() => ({
      h3: getComputedStyle(document.querySelector('#share-modal h3')).fontFamily,
      option: getComputedStyle(document.querySelector('#share-modal .share-option')).fontFamily,
      optionSize: getComputedStyle(document.querySelector('#share-modal .share-option')).fontSize,
      canonical: document.getElementById('share-modal')._fuCanonicalShare === true,
    }));
    assert.match(shareMetrics.h3, /Poppins/);
    assert.match(shareMetrics.option, /Inter/);
    assert.equal(shareMetrics.canonical, true);
    await page.evaluate(() => document.getElementById('share-close-btn').click());
    await page.waitForFunction(() => !document.querySelector('#share-modal.open'));

    // Failed hydration: origin untouched, next tap retries and opens.
    await page.evaluate(() => {
      window.__handle.update([window.__E]);
    });
    await page.locator('#feed [data-fu-quote]').click();
    await page.waitForFunction(() =>
      document.getElementById('fu-post-toast')?.textContent.includes('tap again to retry'));
    assert.equal(await page.evaluate(() => !!document.querySelector('#explore-fullscreen.open')), false,
      'failed quote does not blank the page');
    assert.equal(page.url(), origin + '/notes');
    await page.locator('#feed [data-fu-quote]').click();
    await page.waitForFunction(() =>
      document.querySelector('#explore-fullscreen.open .single-post-container')?.dataset.postId === 'D');
    await page.evaluate(() => FreeUpperPostSystem.close());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('ownership gates: no Home quote/share duplicates remain', async () => {
  const files = {};
  for (const f of ['index.html', 'post-card.js', 'post-engagement.js', 'post-runtime.js',
    'post-viewer.js', 'search.html', 'profile.html', 'notification.html', 'docs/post-system.md']) {
    files[f] = await readFile(f, 'utf8');
  }
  for (const [f, src] of Object.entries(files)) {
    assert.doesNotMatch(src, /\/home\?post=/, f + ' must not navigate quotes/share to Home');
  }
  assert.doesNotMatch(files['index.html'], /<div id="share-modal">/, 'no static Home share modal');
  assert.doesNotMatch(files['index.html'], /share: id => openShareModal/, 'no Home share presentation hook');
  assert.doesNotMatch(files['index.html'], /quoteNavigation|loadQuoteNavigationPost/, 'no Home quote navigation');
  assert.doesNotMatch(files['post-engagement.js'], /hooks\.share/, 'share presentation not host-injected');
  assert.match(files['post-engagement.js'], /fu:quote-open/);
  assert.match(files['post-card.js'], /data-fu-quote-id/);
  for (const f of ['search.html', 'profile.html', 'notification.html', 'index.html']) {
    assert.match(files[f], /post-system\.js\?v=post-independence-complete-v1/, f + ' single entry pin');
    assert.match(files[f], /post-system\.css\?v=post-independence-complete-v1/, f + ' single entry css pin');
    assert.doesNotMatch(files[f], /cdn\.plyr|post-(?:media|card|data|engagement|viewer|runtime)\.(?:js|css)\?v=/, f + ' must not assemble Post System pieces');
  }
});
