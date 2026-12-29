import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Phase 4c acceptance: Search is a standalone Post System consumer.
// Trending Posts render as full reusable fu-post-card instances
// inline (Home appearance/attributes/behaviour, engagement row,
// counts at first paint, no duplicated title/content, no compact
// row or single-overlay substitute); compact tiles remain for
// videos/photos. Media taps open the shared viewer in place over
// Search with
// instant engagements/comments/share/bookmark/repost/follow, close
// returns to the exact Search scroll, legacy /search?post= opens in
// place, share emits Router URLs, and Search's duplicate
// lightbox/actions/comments implementation is deleted.
const mockScript = `
window.__calls = [];
window.__shareUrls = [];
window.fuT = key => key;
window.Router = {
  openProfile: id => window.__calls.push(['profile', id]),
  openListing: id => window.__calls.push(['listing', id]),
  getPostShareUrl: post => { const u = location.origin + '/p/' + post.id; window.__shareUrls.push(u); return u; }
};
window.AuthUser = {
  getCurrentUser: () => ({ id: 'me', isLoggedIn: true }),
  requireAuth: fn => fn(),
  openModal: () => {},
  onChange: () => {},
  uploadCommentMedia: async () => ''
};
window.ListingsAPI = { getListings: async () => ({ data: [] }) };
const creator = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
const now = new Date().toISOString();
const rawPosts = [
  { id: 'post-text', title: 'hello search text', content: 'hello search text', media_url: null, media_type: 'text', media: [], views: 5, like_count: 3, created_at: now, user_id: 'creator', profiles: creator, tags: ['search'] },
  { id: 'post-img', title: 'Image post', content: 'img caption', media_url: '/freeupper.png', media_type: 'image', media: [{ url: '/freeupper.png', type: 'image' }], views: 9, like_count: 3, created_at: now, user_id: 'creator', profiles: creator, tags: ['search'] },
  { id: 'post-prot', title: 'Protected post', content: 'secret caption', media_url: '', media_type: 'image', media: [{ asset_id: 'asset-secret-1', type: 'image' }], views: 7, like_count: 2, created_at: now, user_id: 'creator', profiles: creator, tags: ['search'] },
  { id: 'post-vid', title: 'Video post', content: 'vid caption', media_url: '/clip.mp4', media_type: 'video', media: [{ url: '/clip.mp4', type: 'video' }], views: 11, like_count: 4, created_at: now, user_id: 'creator', profiles: creator, tags: ['search'] }
];
class Query {
  constructor(table) { this.table = table; this.filters = []; this.sel = ''; }
  select(sel) { this.sel = sel || ''; return this; }
  is() { return this; } not() { return this; } order() { return this; }
  or() { return this; } contains() { return this; } range() { return this; }
  eq(col, val) { this.filters.push([col, val]); return this; }
  limit() { return Promise.resolve({ data: this.rows(), error: null }); }
  single() { return Promise.resolve({ data: rawPosts[0], error: null }); }
  insert(row) { window.__calls.push(['follow-insert', row.following_id]); return Promise.resolve({ error: null }); }
  delete() { return { eq: () => ({ eq: () => Promise.resolve({ error: null }) }) }; }
  rows() {
    if (this.table === 'profiles') return [creator];
    if (this.table !== 'posts') return [];
    if (this.sel === 'tags') return rawPosts;
    const type = (this.filters.find(f => f[0] === 'media_type') || [])[1];
    if (type === 'video') return rawPosts.filter(p => p.media_type === 'video');
    if (type === 'image') return rawPosts.filter(p => p.media_type === 'image');
    return rawPosts;
  }
  then(resolve) { resolve({ data: this.rows(), error: null }); }
}
window.sb = {
  auth: { getSession: async () => ({ data: { session: null } }) },
  from: table => new Query(table),
  channel: () => { const ch = { on: () => ch, subscribe: cb => { cb('SUBSCRIBED'); return ch; } }; return ch; },
  removeChannel: () => {}
};
const base = { user_id: 'creator', profile: creator, likes: 3, comments: 1,
  repostCount: 1, shareCount: 1, bookmarkCount: 1, views: 9,
  likedByMe: false, bookmarkedByMe: false, sharedByMe: false, repostedByMe: false,
  timestamp: now };
window.__full = {
  'post-text': { ...base, id: 'post-text', title: 'hello search text', content: 'hello search text', media: [] },
  'post-img': { ...base, id: 'post-img', title: 'Image post', content: 'img caption', media: [{ type: 'image', url: '/freeupper.png' }] },
  'post-prot': { ...base, id: 'post-prot', title: 'Protected post', content: 'secret caption',
    media: [{ type: 'image', protected: true, assetId: 'asset-secret-1', url: '' }] },
  'post-vid': { ...base, id: 'post-vid', title: 'Video post', content: 'vid caption', likes: 4, views: 11, media: [{ type: 'video', url: '/clip.mp4' }] }
};
window.__comments = { 'post-text': [], 'post-img': [], 'post-prot': [], 'post-vid': [] };
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async id => { window.__calls.push(['load', id]); return window.__full[id] || null; },
  loadPostIds: async ids => { window.__calls.push(['loadIds', ids.join(',')]); return ids.map(id => window.__full[id]).filter(Boolean); },
  loadComments: async id => window.__comments[id] || [],
  addComment: async (postId, parentId, message) => {
    window.__calls.push(['addComment', postId, message]);
    const c = { id: 'c-new-' + Date.now(), message, parentId: null, userId: 'me',
      profile: { id: 'me', display_name: 'Me', username: 'me', avatar_url: '' },
      time: new Date().toISOString(), likeCount: 0, likedByMe: false };
    (window.__comments[postId] = window.__comments[postId] || []).push(c);
    return c;
  },
  toggleLike: async id => { window.__calls.push(['like', id]); await new Promise(r => setTimeout(r, 400)); return { liked: true, count: 5 }; },
  toggleBookmark: async id => { window.__calls.push(['bookmark', id]); await new Promise(r => setTimeout(r, 400)); return { bookmarked: true, count: 2 }; },
  toggleRepostAPI: async id => { window.__calls.push(['repost', id]); return { reposted: true, count: 2 }; },
  recordShare: async id => { window.__calls.push(['share', id]); return { count: 2 }; },
  toggleFollow: async id => { window.__calls.push(['follow', id]); return { following: true }; },
  incrementView: async () => ({ success: true, counted: true })
};
window.FreeUpperProtectedMedia = {
  asset: async assetId => { window.__calls.push(['protected-asset', assetId]); return '/freeupper.png'; },
  release: () => {}
};
`;

test('Phase 4c: Search taps open Post System in place, exact scroll return, no Home routing', { timeout: 120000 }, async () => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    try {
      let body = await readFile('.' + path, 'utf8');
      if (path === '/search.html') {
        body = body
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script =>
            /src=["']\/?(?:js\/freeupper-time|post-media|post-card|post-data|post-engagement|post-viewer|post-runtime|search)\.js(?:\?[^"']*)?["']/.test(script) ? script : '')
          .replace(/<link\b[^>]*https:[^>]*>/gi, '')
          .replace('<script src="search.js?v=post-completeness-v1" defer></script>',
            `<script>${mockScript}</script><script src="search.js?v=post-completeness-v1" defer></script>`);
      }
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.FREEUPPER_CHROMIUM || '/usr/bin/chromium',
    args: ['--no-sandbox']
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(url => url.origin !== origin, r => r.abort());
    await page.goto(origin + '/search.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-search-card="post-img"] fu-post-card article.feed-post');
    // Trending Posts = full Home post cards inline: engagement row,
    // counts + bookmark at first paint, no compact .tpost rows, and
    // title==content renders once (no duplicated text).
    const parity = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.search-trending-posts fu-post-card article.feed-post')];
      const img = document.querySelector('[data-search-card="post-img"]');
      const text = document.querySelector('[data-search-card="post-text"]');
      const vid = document.querySelector('[data-search-card="post-vid"] video');
      return {
        cardCount: cards.length,
        compactRows: document.querySelectorAll('.tpost').length,
        imgCounts: ['.reaction-count', '.comment-count', '.repost-count-num', '.share-count', '.bookmark-count']
          .map(sel => img.querySelector(sel)?.textContent),
        bookmarkIcon: !!img.querySelector('.bookmark-badge svg'),
        engagements: !!img.querySelector('fu-post-engagements'),
        dupOccurrences: (text.textContent.match(/hello search text/g) || []).length,
        videoPreload: vid ? vid.preload : null,
        contentVisibility: getComputedStyle(document.querySelector('[data-search-card="post-img"]')).contentVisibility
      };
    });
    assert.equal(parity.cardCount, 4, 'all trending posts are full fu-post-cards');
    assert.equal(parity.compactRows, 0, 'no compact trending rows remain');
    assert.deepEqual(parity.imgCounts, ['3', '1', '1', '1', '1'], 'card counts at first paint');
    assert.equal(parity.bookmarkIcon, true, 'bookmark visible at first paint');
    assert.equal(parity.engagements, true, 'shared engagements element present');
    assert.equal(parity.dupOccurrences, 1, 'title==content renders once, not duplicated');
    assert.equal(parity.videoPreload, 'metadata', 'inline video preloads metadata and autoplays like Home');
    assert.equal(parity.contentVisibility, 'visible', 'no content-visibility trapping Search scroll');
    await page.waitForFunction(() => window.FreeUpperPostSystem && window.Search);
    const urlBefore = page.url();

    // Protected tile: no raw asset URL anywhere in Search DOM.
    const domHtml = await page.evaluate(() => document.getElementById('resultsContainer').innerHTML);
    assert.ok(!domHtml.includes('asset-secret-1'), 'protected asset id not exposed in tiles');
    assert.ok(await page.locator('[data-search-card="post-prot"] fu-post-card').count(), 'protected trending post renders full card');

    // Image tile: viewer in place, counts first paint, instant engagements.
    await page.evaluate(() => {
      const main = document.getElementById('mainScroll');
      const filler = document.createElement('div');
      filler.style.height = '900px';
      document.getElementById('resultsContainer').appendChild(filler);
      main.scrollTop = 240;
    });
    const scrollBefore = await page.evaluate(() => document.getElementById('mainScroll').scrollTop);
    assert.ok(scrollBefore > 0, 'search scrolled before tap');
    await page.evaluate(() => document.querySelector('[data-search-card="post-img"] [data-gallery-post="post-img"]').click());
    await page.waitForSelector('#lightbox.show');
    assert.equal(page.url(), urlBefore, 'no navigation on image tap');
    const footer = await page.evaluate(() => {
      const f = document.getElementById('galleryLightboxFooter');
      return [f.querySelector('.reaction-count').textContent,
        f.querySelector('.comment-count').textContent,
        f.querySelector('.repost-count-num').textContent,
        f.querySelector('.share-count').textContent,
        f.querySelector('.bookmark-count').textContent,
        !!f.querySelector('.bookmark-badge svg')];
    });
    assert.deepEqual(footer, ['3', '1', '1', '1', '1', true], 'counts + bookmark at first paint');
    await page.locator('#galleryLightboxFooter .reaction-btn').click();
    assert.equal(await page.locator('#galleryLightboxFooter .reaction-count').textContent(), '4',
      'like optimistic instant, API still in flight');
    await page.locator('#galleryLightboxFooter .bookmark-badge').click();
    assert.equal(await page.locator('#galleryLightboxFooter .bookmark-count').textContent(), '2',
      'bookmark optimistic instant');
    await page.locator('#galleryLightboxFooter [data-repost-btn]').click();
    await page.locator('#fuRepostOverlay.open #fuRepostDo').click();
    await page.locator('#galleryLightboxFooter .share-btn').click();
    await page.locator('#share-modal.open [data-share="native"]').click();
    await page.waitForTimeout(600);
    let calls = await page.evaluate(() => window.__calls.map(c => c[0]));
    for (const kind of ['load', 'like', 'bookmark', 'repost', 'share']) {
      assert.ok(calls.includes(kind), kind + ' called: ' + calls.join(','));
    }
    const shareUrls = await page.evaluate(() => window.__shareUrls);
    assert.ok(shareUrls.length && shareUrls.every(u => u.includes('/p/post-img')),
      'share emits Router URL, never /search?post=: ' + shareUrls.join(','));
    const cardLikes = await page.evaluate(() =>
      document.querySelector('[data-search-card="post-img"] .reaction-count')?.textContent || '');
    assert.match(cardLikes, /5/, 'inline trending card like count syncs from viewer');
    const followBtn = page.locator('#galleryLightboxFooter .follow-btn[data-user-id="creator"]');
    if (await followBtn.count()) {
      await followBtn.click();
      await page.waitForTimeout(200);
      calls = await page.evaluate(() => window.__calls.map(c => c.join(':')));
      assert.ok(calls.includes('follow-insert:creator'), 'viewer follow flips relationship: ' + calls.join(','));
    }
    await page.locator('#galleryLightboxClose').click();
    await page.waitForFunction(() => !document.querySelector('#lightbox.show'));
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.getElementById('mainScroll').scrollTop),
      scrollBefore, 'exact Search scroll restored');
    assert.equal(page.url(), urlBefore);

    // Comment button: fullscreen post + comments modal like Home
    // explore (full card above the comment list), not black viewer.
    await page.evaluate(() => document.querySelector('[data-search-card="post-text"] .comment-btn').click());
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() =>
      !!document.querySelector('#lightboxCommentsOverlay.fu-post-comments-full.open')), true,
      'fullscreen post+comments modal opens');
    assert.equal(await page.evaluate(() =>
      !!document.querySelector('#lightboxCommentsOverlay fu-post-card')), true,
      'full post card inside comments modal');
    assert.equal(await page.evaluate(() =>
      !!document.querySelector('#lightbox.show')), false, 'not the black media viewer');
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForTimeout(200);

    // Video tile: viewer in place.
    await page.evaluate(() => document.querySelector('[data-search-card="post-vid"] [data-gallery-post="post-vid"]').click());
    await page.waitForSelector('#lightbox.show');
    assert.equal(page.url(), urlBefore, 'no navigation on video tap');
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForFunction(() => !document.querySelector('#lightbox.show'));

    // Protected tile: viewer hydrates via authorized client only.
    await page.evaluate(() => window.Search._openPost('post-prot'));
    await page.waitForSelector('#lightbox.show');
    await page.waitForTimeout(300);
    calls = await page.evaluate(() => window.__calls.map(c => c.join(':')));
    assert.ok(calls.includes('protected-asset:asset-secret-1'),
      'protected media hydrated via client: ' + calls.join(','));
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForFunction(() => !document.querySelector('#lightbox.show'));

    // Scroll performance proxy: programmatic scroll through Search
    // must not produce long main-thread stalls (no layout thrash /
    // observer storms). Generous bound for CI; the structural fixes
    // (content-visibility, preload=none, decoding=async, passive
    // scroll listener) are asserted above/in boundaries.
    const scrollPerf = await page.evaluate(async () => {
      const main = document.getElementById('mainScroll');
      const filler = document.createElement('div');
      filler.style.height = '3000px';
      document.getElementById('resultsContainer').appendChild(filler);
      let worst = 0;
      for (let y = 0; y <= 2400; y += 240) {
        const t0 = performance.now();
        main.scrollTop = y;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        worst = Math.max(worst, performance.now() - t0);
      }
      filler.remove();
      return worst;
    });
    assert.ok(scrollPerf < 500, 'scroll frames stay responsive, worst ' + Math.round(scrollPerf) + 'ms');

    // Legacy /search?post= deep link opens in place over Search.
    await page.goto(origin + '/search.html?post=post-img', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#lightbox.show');
    assert.match(page.url(), /\/search\.html\?post=post-img$/, 'deep link stays on Search');
    await page.evaluate(() => window.FreeUpperPostSystem.close());

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('Phase 4c boundaries: Search installs Post System, duplicate deleted, Profile untouched, pins', async () => {
  const [html, js, sw, settings, profile, cardCss, viewerJs, viewerCss, runtimeJs] = await Promise.all([
    readFile('search.html', 'utf8'), readFile('search.js', 'utf8'),
    readFile('service-worker.js', 'utf8'), readFile('settings.html', 'utf8'),
    readFile('profile.html', 'utf8'), readFile('post-card.css', 'utf8'),
    readFile('post-viewer.js', 'utf8'), readFile('post-viewer.css', 'utf8'), readFile('post-runtime.js', 'utf8')
  ]);
  for (const file of ['post-media.js', 'post-data.js',
    'post-engagement.js', 'post-viewer.js']) {
    assert.match(html, new RegExp(file.replace('.', '\\.') + '\\?v=post-completeness-v1'), file);
  }
  assert.match(html, /post-card\.js\?v=post-completeness-v1/);
  assert.match(html, /post-runtime\.js\?v=post-completeness-v1/);
  // Trending parity + scroll performance structure.
  assert.match(js, /data-search-card/, 'trending posts mount full cards');
  assert.match(js, /createCard\(post, \{ mode: 'full' \}\)/, 'same full card as Home');
  assert.ok(!js.includes('class="tpost"'), 'compact trending row deleted');
  assert.ok(!html.includes('.search-post-card{content-visibility'), 'no content-visibility on trending cards (scroll-stuck)');
  assert.ok(!html.includes('.discovery-block{content-visibility'), 'no content-visibility on discovery blocks');
  assert.match(html, /touch-action:pan-y/, 'scroller touch-action');
  assert.ok(!js.includes("vid.preload = 'none'"), 'inline video not preload-blocked (Home autoplay parity)');
  assert.match(js, /\{ passive: true \}\)/, 'passive scroll listener');
  assert.match(html, /post-card\.css\?v=post-completeness-v1/);
  assert.match(html, /post-viewer\.css\?v=post-completeness-v1/);
  assert.match(html, /posts\.js\?v=notes-gallery-v1" data-fu-quotes/);
  assert.match(html, /protected-media-client\.js\?v=clean-urls-v1/);
  assert.match(html, /search\.js\?v=post-completeness-v1/);
  assert.match(js, /FreeUpperPostSystem\.init\(\{\s*surface: 'search'/);
  assert.match(js, /FreeUpperPostSystem\.open\(id/);
  assert.match(js, /params\.get\('post'\)/, 'legacy deep link handled in place');
  // Duplicate Search post system deleted (grep gate for this surface).
  for (const dup of ['function buildActionsRow', 'function getMediaItems',
    'function openGalleryLightbox', 'function toggleReaction',
    'function openShareModal', 'function renderCommentsHTML',
    'function openLightboxCommentsSheet', 'searchPeek', 'lightboxComments',
    'No media to show']) {
    assert.ok(!js.includes(dup) && !html.includes(dup), 'duplicate removed: ' + dup);
  }
  // Full attribute parity: standalone fonts + utilities owned by
  // the Post System; caption title/content dedupe in viewer/comments.
  assert.ok(!cardCss.includes('@import'), 'no render-blocking font @import in post system');
  assert.match(html, /fonts\.googleapis\.com\/css2\?family=Inter[^"]*family=Poppins/, 'Inter/Poppins via non-blocking link');
  for (const u of ['.feed-post .flex', '.feed-post .items-start', '.feed-post .gap-3', '.feed-post .text-xs', '.feed-post .font-bold', '.feed-post .leading-relaxed'])
    assert.ok(cardCss.includes(u), 'standalone utility ' + u);
  assert.ok(!viewerJs.includes("[post.title, post.content].filter(Boolean).join('\\n').trim()"), 'no duplicated title+content caption');
  // Two fullscreen modes: text-only single modal; text+media
  // fullscreen modal / black media view, flex layout standalone.
  assert.match(runtimeJs, /viewer\.open\(media/, 'media posts open fullscreen viewer');
  assert.match(runtimeJs, /viewer\.openSingle\(post\)/, 'text posts open single modal');
  assert.match(viewerCss, /\.lightbox-modal \{[\s\S]*?background: #000;[\s\S]*?display: flex;[\s\S]*?flex-direction: column;/, 'black flex media modal');
  assert.match(viewerCss, /\.fu-single-post-overlay \{[\s\S]*?display: flex;/, 'text-only modal flex');
  assert.doesNotMatch(js, /\/home\?post=/, 'no Home routing for post taps');
  assert.doesNotMatch(profile, /post-runtime\.js/, 'Profile migration is 4d');
  assert.match(sw, /APP_VERSION = '2\.5\.10'/);
  assert.match(sw, /freeupper-pwa-v77-post-completeness-v1/);
  assert.match(sw, /search\.js\?v=post-completeness-v1/);
  assert.match(settings, /id="fuAppVersionBadge">v2\.5\.10</);
});
