import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Show more ownership (v2.5.16): the card emitted fu:content-toggle
// but only Home's foryou.js handled it, and the button relied on
// Home Tailwind preflight (plain text) vs the native grey pill on
// Search/Notes/Notifications. Permanent acceptance: every consumer
// passes with Home absent, Tailwind absent, on a new blank page
// loading only the Post System entry. Fullscreen post modal media
// must not show a black lining; the black media viewer stays black.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-system.css">
<style>#scroller{height:700px;overflow-y:auto}</style></head><body>
<div id="scroller"><div id="feed"></div></div>
<script src="/post-system.js" defer></script></body></html>`;

test('show more has one shared owner (static gates)', async () => {
  const engagement = await readFile('post-engagement.js', 'utf8');
  const foryou = await readFile('foryou.js', 'utf8');
  const cardCss = await readFile('post-card.css', 'utf8');
  const viewerCss = await readFile('post-viewer.css', 'utf8');
  assert.match(engagement, /'fu:content-toggle': d => contentToggle\(d\)/,
    'shared controller handles content toggle');
  assert.doesNotMatch(foryou, /toggleReadMore/,
    'Home no longer owns Show more handling');
  assert.match(cardCss, /\.read-more-btn \{[^}]*background: transparent/,
    'button presentation owned, no native pill');
  assert.match(viewerCss, /\.explore-fullscreen \.ig-media-container,[^}]*background: transparent/,
    'fullscreen modal media has no black lining');
  assert.match(viewerCss, /\.lightbox-modal \{[^}]*background: #000/,
    'black fullscreen media viewer preserved');
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.16'/);
  assert.match(sw, /freeupper-pwa-v83-post-show-more-v1/);
});

test('all consumers: show more/less identical, Home and Tailwind absent', { timeout: 90000 }, async () => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
      if (path === '/posts.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(`window.PostsAPI={
          loadPostById: async id=>window.__posts.find(p=>p.id===id)||null,
          loadComments: async()=>[], incrementView: async()=>({success:true,views:1}),
          recordShare: async()=>({count:1}), findSimilarPosts: async()=>[]};`);
      }
      if (path === '/protected-media-client.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end('window.FreeUpperProtectedMedia={release(){}};');
      }
      const ext = path.slice(path.lastIndexOf('.'));
      res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream');
      res.end(await readFile('.' + path));
    } catch { res.statusCode = 404; res.end('nf'); }
  });
  await new Promise(r => server.listen(0, r));
  const browser = await chromium.launch({
    executablePath: process.env.FREEUPPER_CHROMIUM || undefined, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.route('https://cdn.plyr.io/3.7.8/plyr.js', r =>
      r.fulfill({ contentType: 'text/javascript', body: 'window.Plyr=class{constructor(el){this.media=el}};' }));
    await page.route('https://cdn.plyr.io/3.7.8/plyr.css', r =>
      r.fulfill({ contentType: 'text/css', body: '.plyr{position:relative}' }));
    await page.route('https://fonts.googleapis.com/**', r =>
      r.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      await window.FreeUpperPostSystemReady;
      const me = { id: 'me', display_name: 'Me', username: 'me', avatar_url: '' };
      const long = 'Long caption sentence. '.repeat(30) + 'ENDMARKER';
      window.__posts = [
        { id: 'long1', user_id: 'me', profile: me, title: 'Long', content: long,
          media: [{ type: 'image', url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }],
          reactions: { like: 1 }, comments: 0, repostCount: 0, shareCount: 0,
          bookmarkCount: 0, views: 5, visibility: 'public',
          timestamp: '2026-08-08T00:00:00Z' },
        { id: 'short1', user_id: 'me', profile: me, title: 'Short', content: 'tiny',
          media: [], reactions: { like: 0 }, comments: 0, repostCount: 0,
          shareCount: 0, bookmarkCount: 0, views: 1, visibility: 'public',
          timestamp: '2026-08-08T00:00:00Z' }];
      window.AuthUser = { requireAuth: fn => fn(),
        getCurrentUser: () => ({ id: 'me', isLoggedIn: true }), uploadCommentMedia: async () => '' };
    });
    const realClick = async (selector, label) => {
      const loc = page.locator(selector).first();
      await loc.scrollIntoViewIfNeeded();
      const box = await loc.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, label + ' tappable box');
      const hit = await page.evaluate(({ x, y, sel }) => {
        const top = document.elementFromPoint(x, y);
        const target = document.querySelector(sel);
        return !!top && !!target && (top === target || target.contains(top));
      }, { x: box.x + box.width / 2, y: box.y + box.height / 2, sel: selector });
      assert.ok(hit, label + ' centre not intercepted');
      await loc.click();
    };
    for (const context of ['home', 'search', 'notes', 'notifications']) {
      await page.evaluate(ctx => {
        window.__handle = FreeUpperPostSystem.mount(document.getElementById('feed'), {
          posts: window.__posts, mode: 'full', context: ctx,
          scrollRoot: document.getElementById('scroller') });
      }, context);
      await page.waitForSelector('#feed .read-more-btn');
      const style = await page.evaluate(() => {
        const b = document.querySelector('#feed .read-more-btn');
        const cs = getComputedStyle(b);
        return { bg: cs.backgroundColor, color: cs.color, weight: cs.fontWeight,
          shortButtons: document.querySelectorAll('#feed article')[1]
            ?.querySelectorAll('.read-more-btn').length };
      });
      assert.equal(style.bg, 'rgba(0, 0, 0, 0)', context + ' no grey pill');
      assert.equal(style.color, 'rgb(124, 58, 237)', context + ' shared colour');
      assert.equal(style.shortButtons, 0, context + ' short caption has no button');
      for (let round = 0; round < 2; round++) {
        await realClick('#feed .read-more-btn', context + ' Show more');
        let state = await page.evaluate(() => ({
          full: !document.querySelector('#feed .full-text-long1').classList.contains('hidden'),
          label: document.querySelector('#feed .read-more-btn').textContent,
          expanded: document.querySelector('#feed .read-more-btn').getAttribute('aria-expanded'),
          end: document.querySelector('#feed .full-text-long1').textContent.includes('ENDMARKER') }));
        assert.deepEqual(state, { full: true, label: 'Show less', expanded: 'true', end: true },
          context + ' expanded round ' + round);
        await realClick('#feed .read-more-btn', context + ' Show less');
        state = await page.evaluate(() => ({
          full: !document.querySelector('#feed .full-text-long1').classList.contains('hidden'),
          label: document.querySelector('#feed .read-more-btn').textContent,
          expanded: document.querySelector('#feed .read-more-btn').getAttribute('aria-expanded') }));
        assert.deepEqual(state, { full: false, label: 'Show more', expanded: 'false' },
          context + ' collapsed round ' + round);
      }
      // Fullscreen modal: no black lining around media.
      await page.evaluate(() => FreeUpperPostSystem.open(window.__posts[0], { comments: true }));
      await page.waitForSelector('#explore-fullscreen.open', { timeout: 5000 });
      const lining = await page.evaluate(() => {
        const c = document.querySelector('#explore-fullscreen .ig-media-container');
        return c ? getComputedStyle(c).backgroundColor : null;
      });
      assert.equal(lining, 'rgba(0, 0, 0, 0)', context + ' fullscreen no black lining');
      await page.evaluate(() => FreeUpperPostSystem.close());
      await page.waitForFunction(() => !document.querySelector('#explore-fullscreen.open'));
      await page.waitForTimeout(400);
      await page.evaluate(() => { window.__handle.destroy(); });
    }
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
    server.close();
  }
});
