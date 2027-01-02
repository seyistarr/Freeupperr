import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Interaction ownership completeness (v2.5.16): visual reuse is not
// enough — loader, comment sorting and three-dot menus are owned by
// the shared Post System on every consumer. Reproduced first on
// v2.5.16: loader never re-showed on stall and relied on inline
// handlers; sort wiring was split (explore delegation vs lightbox
// onclick vs inline reply toggle); menus used inline handlers with
// permissions baked into HTML, pin offered on replies, and
// expand/edit/delete/pin refreshed a hardcoded explore list even
// from the lightbox sheet; current user ignored AuthUser adapter.
// Mia HOLD revision: every control below is driven with real
// Playwright locator clicks (hit-testing, no force, no synthetic
// DOM click dispatch) after asserting via elementFromPoint that
// no overlay/stacking layer intercepts the control centre, and
// mount destroy is asserted to release the media loader listeners.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-system.css">
<style>#scroller{height:600px;overflow-y:auto}</style></head><body>
<div id="scroller"><div id="feed"></div></div>
<script src="/post-system.js" defer></script></body></html>`;
const PLYR = `window.Plyr=class{constructor(el){this.media=el;el.plyr=this;
  const w=document.createElement('div');w.className='plyr';
  el.parentNode.insertBefore(w,el);w.appendChild(el);}
  play(){return this.media.play()}pause(){this.media.pause()}};`;

test('interaction controls have one shared owner (static gates)', async () => {
  const viewer = await readFile('post-viewer.js', 'utf8');
  const media = await readFile('post-media.js', 'utf8');
  assert.doesNotMatch(viewer, /onclick="openCommentActionsMenu|onclick="event\.stopPropagation\(\);openCommentSortModal|onclick="event\.stopPropagation\(\); window\.openCommentImageViewer/,
    'no inline comment sort/menu/media handlers');
  assert.doesNotMatch(media, /onloadeddata=|onplaying=/, 'no inline loader handlers');
  assert.match(viewer, /data-fu-comment-sort/, 'shared sort binding marker');
  assert.match(viewer, /data-fu-comment-menu/, 'shared menu binding marker');
  assert.match(media, /data-fu-video-loader/, 'shared loader marker');
  const viewerCss = await readFile('post-viewer.css', 'utf8');
  assert.match(viewerCss, /body > #commentSortModal \{[^}]*z-index: 12260/,
    'sort modal presentation owned above the viewer');
  assert.match(viewerCss, /body > \.action-sheet-backdrop \{[^}]*z-index: 12260/,
    'comment menu presentation owned above the viewer');
  assert.doesNotMatch(viewer, /refreshCommentsList\(S\.currentPostId, 'comments-list'\)/,
    'no hardcoded explore refresh from shared controls');
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /freeupper-pwa-v91-profile-header-birthday-v1/);
});

test('notes and search: loader, sorting, menus work identically', { timeout: 90000 }, async () => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
      if (path === '/clip.webm') {
        res.setHeader('Content-Type', 'video/webm');
        return res.end(Buffer.from(await readFile('tests/fixtures/post-system-clip.webm.b64.txt', 'utf8'), 'base64'));
      }
      if (path === '/posts.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(`window.__calls=[];window.PostsAPI={
          loadPostById: async id=>window.__posts.find(p=>p.id===id)||null,
          loadComments: async()=>window.__comments,
          incrementView: async()=>({success:true,views:1}),
          recordShare: async()=>({count:1}), findSimilarPosts: async()=>[],
          toggleCommentLike: async()=>({liked:true,count:1}),
          editComment: async id=>{__calls.push(['edit',id]);},
          deleteComment: async id=>{__calls.push(['delete',id]);},
          togglePinComment: async id=>{__calls.push(['pin',id]);return{pinned:true};},
          reportComment: async id=>{__calls.push(['report',id]);}};`);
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
      r.fulfill({ contentType: 'text/javascript', body: PLYR }));
    await page.route('https://cdn.plyr.io/3.7.8/plyr.css', r =>
      r.fulfill({ contentType: 'text/css', body: '.plyr{position:relative}' }));
    await page.route('https://fonts.googleapis.com/**', r =>
      r.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      await window.FreeUpperPostSystemReady;
      const me = { id: 'me', display_name: 'Me', username: 'me', avatar_url: '' };
      const other = { id: 'other', display_name: 'Other', username: 'other', avatar_url: '' };
      window.__posts = [{ id: 'vid1', user_id: 'me', profile: me, title: 'Video', content: 'v',
        media: [{ type: 'video', url: '/clip.webm' }], reactions: { like: 1 }, comments: 3,
        repostCount: 0, shareCount: 0, bookmarkCount: 0, views: 5,
        visibility: 'public', timestamp: '2026-08-08T00:00:00Z' }];
      window.__comments = [
        { id: 'c-old', userId: 'other', parentId: null, message: 'old popular', likeCount: 9, profile: other, time: '2026-01-01T00:00:00Z' },
        { id: 'c-new', userId: 'me', parentId: null, message: 'new mine', likeCount: 0, profile: me, time: '2026-06-01T00:00:00Z' },
        { id: 'r1', userId: 'me', parentId: 'c-old', message: 'my reply', likeCount: 0, profile: me, time: '2026-02-01T00:00:00Z' }];
      // AuthUser adapter only — no window.getCurrentUser page global.
      window.AuthUser = { requireAuth: fn => fn(),
        getCurrentUser: () => ({ id: 'me', isLoggedIn: true }), uploadCommentMedia: async () => '' };
      delete window.getCurrentUser;
    });

    // Real tap proof: the control centre's topmost element must be
    // the control itself (no overlay intercepts), then a genuine
    // Playwright locator click — which performs its own hit-target
    // check and fails if another element receives the point.
    const realClick = async (selector, label) => {
      const loc = page.locator(selector).first();
      await loc.scrollIntoViewIfNeeded();
      const box = await loc.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, label + ' has a tappable box');
      const hit = await page.evaluate(({ x, y, sel }) => {
        const top = document.elementFromPoint(x, y);
        const target = document.querySelector(sel);
        return { ok: !!top && !!target && (top === target || target.contains(top)),
          top: top ? (top.className && top.className.baseVal !== undefined
            ? top.className.baseVal : String(top.className || top.tagName)) : null };
      }, { x: box.x + box.width / 2, y: box.y + box.height / 2, sel: selector });
      assert.ok(hit.ok, label + ' centre is not intercepted (top=' + hit.top + ')');
      await loc.click();
    };

    for (const context of ['notes', 'search']) {
      await page.evaluate(ctx => {
        window.__handle = FreeUpperPostSystem.mount(document.getElementById('feed'), {
          posts: window.__posts, mode: 'full', context: ctx,
          scrollRoot: document.getElementById('scroller') });
      }, context);
      // Loader: hidden once playing, re-shows on stall, hides on
      // recovery and on pause — shared lifecycle, no inline code.
      await page.waitForFunction(() => {
        const v = document.querySelector('#feed video');
        return v && !v.paused && v.readyState >= 3;
      }, null, { timeout: 8000 });
      const loader = await page.evaluate(() => {
        const v = document.querySelector('#feed video');
        const o = document.querySelector('#feed [data-fu-video-loader]');
        const state = () => o.classList.contains('hide');
        const playing = state();
        v.dispatchEvent(new Event('waiting')); const stall = state();
        v.dispatchEvent(new Event('playing')); const recovered = state();
        v.dispatchEvent(new Event('waiting')); v.pause();
        v.dispatchEvent(new Event('pause')); const paused = state();
        return { playing, stall, recovered, paused,
          inline: v.getAttribute('onplaying') || v.getAttribute('onloadeddata') };
      });
      assert.deepEqual(loader, { playing: true, stall: false, recovered: true, paused: true, inline: null },
        context + ' loader lifecycle');

      // Sorting in the fullscreen modal.
      await realClick('#feed .comment-btn', context + ' comment button');
      await page.waitForSelector('#explore-fullscreen.open', { timeout: 5000 });
      await page.waitForFunction(() =>
        document.querySelector('#comments-list')?.textContent.includes('old popular'));
      // Sort state is shared per post across consumers: notes
      // starts Top, search inherits Recent from the notes pass.
      let order = await page.evaluate(() =>
        [...document.querySelectorAll('#comments-list .comment-item')].map(e => e.dataset.commentId));
      assert.deepEqual(order, context === 'notes' ? ['c-old', 'c-new'] : ['c-new', 'c-old'],
        context + ' inherited sort order');
      if (context !== 'notes') {
        await realClick('#commentSortBtn', context + ' sort button');
        await page.waitForFunction(() =>
          document.getElementById('commentSortModal')?.classList.contains('open'));
        await realClick('#commentSortModal [data-sort="top"]', context + ' sort Top option');
        await page.waitForFunction(() =>
          document.querySelector('#comments-list .comment-item')?.dataset.commentId === 'c-old');
      }
      await realClick('#commentSortBtn', context + ' sort button');
      await page.waitForFunction(() =>
        document.getElementById('commentSortModal')?.classList.contains('open'));
      await realClick('#commentSortModal [data-sort="recent"]', context + ' sort Recent option');
      await page.waitForFunction(() =>
        document.querySelector('#comments-list .comment-item')?.dataset.commentId === 'c-new');
      assert.equal(await page.evaluate(() =>
        document.getElementById('commentSortLabel').textContent), 'Recent', context + ' sort label');

      // Menus: permissions derived at tap time (AuthUser only).
      const menuFor = async (selector) => {
        await realClick(selector, context + ' three-dot menu ' + selector);
        await page.waitForSelector('.action-sheet [data-action="cancel"]', { state: 'visible' });
        await page.waitForTimeout(150);
        const actions = await page.evaluate(() =>
          [...document.querySelectorAll('.action-sheet button')].map(b => b.dataset.action));
        await realClick('.action-sheet [data-action="cancel"]', context + ' menu Cancel');
        await page.waitForFunction(() => !document.querySelector('.action-sheet'));
        return actions;
      };
      assert.deepEqual(await menuFor('#comments-list .comment-item[data-comment-id="c-new"] [data-fu-comment-menu]'),
        ['edit', 'delete', 'pin', 'cancel'], context + ' own comment menu (post owner)');
      assert.deepEqual(await menuFor('#comments-list .comment-item[data-comment-id="c-old"] [data-fu-comment-menu]'),
        ['delete', 'pin', 'report', 'cancel'], context + ' other comment menu (post owner)');
      // Expand replies, reply menu has no pin.
      if (await page.locator('#comments-list .expand-replies-btn').count())
        await realClick('#comments-list .expand-replies-btn', context + ' expand replies');
      await page.waitForFunction(() =>
        document.querySelector('#comments-list .reply-item[data-comment-id="r1"]'));
      assert.deepEqual(await menuFor('#comments-list .reply-item[data-comment-id="r1"] [data-fu-comment-menu]'),
        ['edit', 'delete', 'cancel'], context + ' reply menu (no pin)');

      // Unmount cleanup: destroying the mounted surface must
      // release the shared loader listeners — no loader behaviour
      // may survive on the detached video afterwards.
      const wiredBefore = await page.evaluate(() => {
        window.__deadVideo = document.querySelector('#feed video');
        window.__deadLoader = document.querySelector('#feed [data-fu-video-loader]');
        return { wired: window.__deadVideo._fuLoaderWired === true,
          handlers: !!window.__deadVideo._fuLoaderHandlers,
          observed: window.__deadVideo._fuInlineObserved === true };
      });
      assert.deepEqual(wiredBefore, { wired: true, handlers: true, observed: true },
        context + ' loader wired before destroy');
      await page.evaluate(() => { FreeUpperPostSystem.close(); window.__handle.destroy(); });
      await page.waitForTimeout(300);
      const cleanup = await page.evaluate(() => {
        const v = window.__deadVideo;
        const o = window.__deadLoader;
        // Stall/ready events after unmount must do nothing: the
        // loader stays hidden and no listener re-shows it.
        v.dataset.shouldPlay = '1';
        v.dispatchEvent(new Event('waiting'));
        v.dispatchEvent(new Event('stalled'));
        const afterStall = o.classList.contains('hide');
        v.dispatchEvent(new Event('playing'));
        return { wired: v._fuLoaderWired, handlers: v._fuLoaderHandlers,
          observed: v._fuInlineObserved, paused: v.paused,
          connected: v.isConnected, loaderHiddenAfterStall: afterStall,
          loaderHiddenFinal: o.classList.contains('hide'),
          feedEmpty: document.getElementById('feed').childElementCount === 0 };
      });
      assert.deepEqual(cleanup, { wired: false, handlers: null, observed: false,
        paused: true, connected: false, loaderHiddenAfterStall: true,
        loaderHiddenFinal: true, feedEmpty: true },
        context + ' destroy releases loader listeners');
    }

    // Lightbox comments sheet: same sort/menu, expand refreshes sheet.
    await page.evaluate(() => {
      window.__handle = FreeUpperPostSystem.mount(document.getElementById('feed'), {
        posts: window.__posts, mode: 'full', context: 'search',
        scrollRoot: document.getElementById('scroller') });
    });
    await page.waitForSelector('#feed .ig-video-wrap');
    await realClick('#feed .ig-video-wrap', 'lightbox video tap');
    await page.waitForFunction(() => document.getElementById('lightbox')?.classList.contains('show'));
    await realClick('#galleryLightboxFooter .comment-btn', 'lightbox comment button');
    await page.waitForFunction(() =>
      document.querySelector('#lightbox-comments-list')?.textContent.includes('old popular'));
    await realClick('#lightboxCommentSortBtn', 'lightbox sort button');
    await page.waitForFunction(() =>
      document.getElementById('commentSortModal')?.classList.contains('open'));
    await realClick('#commentSortModal [data-sort="top"]', 'lightbox sort Top option');
    await page.waitForFunction(() =>
      document.querySelector('#lightbox-comments-list .comment-item')?.dataset.commentId === 'c-old');
    if (await page.locator('#lightbox-comments-list .expand-replies-btn').count())
      await realClick('#lightbox-comments-list .expand-replies-btn', 'lightbox expand replies');
    await page.waitForFunction(() =>
      document.querySelector('#lightbox-comments-list .reply-item[data-comment-id="r1"]'),
      null, { timeout: 5000 });
    await realClick('#lightbox-comments-list .comment-item[data-comment-id="c-new"] [data-fu-comment-menu]',
      'lightbox three-dot menu');
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() =>
      [...document.querySelectorAll('.action-sheet button')].map(b => b.dataset.action)),
      ['edit', 'delete', 'pin', 'cancel'], 'lightbox sheet menu');
    // Pin action reaches the API and refreshes the sheet.
    await realClick('.action-sheet [data-action="pin"]', 'lightbox menu Pin');
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'pin' && c[1] === 'c-new'));
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
    server.close();
  }
});
