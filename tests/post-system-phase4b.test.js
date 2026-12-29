import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Phase 4b acceptance: post-related notification taps open the
// standalone Post System viewer in place over Notifications —
// like/comment/reply/mention/repost, text/image/video, relevant
// comment focused, engagements work, close returns to the exact
// Notifications scroll position, and nothing routes through Home.
const mockScript = `
window.__calls = [];
window.__profileOpens = [];
window.fuT = key => key;
window.Router = {
  openProfile: id => window.__profileOpens.push(id),
  getPostShareUrl: post => location.origin + '/p/' + post.id
};
window.AuthUser = {
  getCurrentUser: () => ({ id: 'me', isLoggedIn: true }),
  requireAuth: fn => fn(),
  openModal: () => {},
  uploadCommentMedia: async () => ''
};
const now = Date.now();
const iso = ms => new Date(now - ms).toISOString();
const rows = [
  {id:'n-like',actor_id:'actor-a',type:'like',post_id:'post-img',comment_id:null,read:false,created_at:iso(60000)},
  {id:'n-comment',actor_id:'actor-b',type:'comment',post_id:'post-vid',comment_id:'c-target',read:false,created_at:iso(120000)},
  {id:'n-mention',actor_id:'actor-c',type:'mention',post_id:'post-text',comment_id:'c-text',read:false,created_at:iso(180000)},
  {id:'n-repost',actor_id:'actor-d',type:'repost',post_id:'post-gone',comment_id:null,read:true,created_at:iso(240000)},
  {id:'n-follow',actor_id:'actor-e',type:'follow',post_id:null,comment_id:null,read:true,created_at:iso(300000)}
];
for (let i = 0; i < 14; i++) rows.push({id:'n-fill-'+i,actor_id:'actor-a',type:'like',post_id:'post-fill-'+i,comment_id:null,read:true,created_at:iso(360000 + i*60000)});
const actors = ['a','b','c','d','e'].map(x => ({id:'actor-'+x,username:'actor'+x,display_name:'Actor '+x.toUpperCase(),avatar_url:'/freeupper.png',verified_status:null}));
const slimPosts = [
  {id:'post-img',title:'Image post',content:'',media_url:'/freeupper.png',media_type:'image',user_id:'me'},
  {id:'post-vid',title:'Video post',content:'',media_url:'/clip.mp4',media_type:'video/mp4',user_id:'me'},
  {id:'post-text',title:'Text post',content:'hello text',media_url:null,media_type:'text',user_id:'creator'}
];
const slimComments = [
  {id:'c-target',message:'Target reply',post_id:'post-vid',user_id:'actor-b'},
  {id:'c-text',message:'Mentioned here',post_id:'post-text',user_id:'actor-c'}
];
const tables = { notifications: rows, profiles: actors, posts: slimPosts, comments: slimComments, follows: [] };
class Query {
  constructor(table) { this.table = table; this.updating = false; this.filters = []; }
  select() { return this; }
  order() { return this; }
  limit() { return Promise.resolve({ data: rows, error: null }); }
  in(column, ids) {
    if (this.updating) { window.__calls.push(['markRead', ids]); return Promise.resolve({ error: null }); }
    return Promise.resolve({ data: (tables[this.table] || []).filter(r => ids.includes(r.id)), error: null });
  }
  update() { this.updating = true; return this; }
  eq(column, value) {
    this.filters.push([column, value]);
    if (this.updating) return Promise.resolve({ error: null });
    if (this.table === 'follows' && this.filters.length === 2) {
      const f = Object.fromEntries(this.filters);
      return Promise.resolve({ data: tables.follows.filter(r =>
        r.follower_id === f.follower_id && r.following_id === f.following_id), error: null });
    }
    return this;
  }
  insert(row) { tables[this.table].push(row); window.__calls.push(['insert', this.table, row]); return Promise.resolve({ error: null }); }
  delete() { this.deleting = true; return this; }
}
window.sb = {
  auth: { getSession: async () => ({ data: { session: null } }) },
  from: table => new Query(table),
  channel: () => { const ch = { on: () => ch, subscribe: cb => { cb('SUBSCRIBED'); return ch; } }; return ch; },
  removeChannel: () => {}
};
const creator = { id: 'creator', display_name: 'Creator', username: 'creator', verified_status: 'verified', avatar_url: '' };
const base = { user_id: 'creator', profile: creator, likes: 3, comments: 2,
  repostCount: 1, shareCount: 1, bookmarkCount: 1, views: 9,
  likedByMe: false, bookmarkedByMe: false, sharedByMe: false, repostedByMe: false };
window.__full = {
  'post-img': { ...base, id: 'post-img', title: 'Image post', content: 'img caption',
    media: [{ type: 'image', url: '/freeupper.png' }] },
  'post-vid': { ...base, id: 'post-vid', title: 'Video post', content: 'vid caption',
    media: [{ type: 'video', url: '/clip.mp4' }] },
  'post-text': { ...base, id: 'post-text', title: 'Text post', content: 'hello <b>text</b>', media: [] }
};
const commentProfile = { id: 'actor-b', display_name: 'Actor B', username: 'actorb', verified_status: null, avatar_url: '' };
window.__comments = {
  'post-vid': [
    ...Array.from({ length: 12 }, (_, i) => ({ id: 'c-fill-' + i, message: 'Filler ' + i,
      parentId: null, userId: 'actor-b', profile: commentProfile, time: iso(500000 + i * 1000),
      likeCount: 0, likedByMe: false })),
    { id: 'c-parent', message: 'Parent comment', parentId: null, userId: 'actor-b',
      profile: commentProfile, time: iso(400000), likeCount: 0, likedByMe: false },
    { id: 'c-target', message: 'Target reply', parentId: 'c-parent', userId: 'actor-b',
      profile: commentProfile, time: iso(390000), likeCount: 0, likedByMe: false }
  ],
  'post-text': [
    { id: 'c-text', message: 'Mentioned here', parentId: null, userId: 'actor-c',
      profile: { ...commentProfile, id: 'actor-c', display_name: 'Actor C' },
      time: iso(300000), likeCount: 0, likedByMe: false }
  ],
  'post-img': []
};
window.PostsAPI = {
  getFeedContext: () => null,
  loadPostById: async id => { window.__calls.push(['load', id]); return window.__full[id] || null; },
  loadComments: async id => window.__comments[id] || [],
  addComment: async (postId, parentId, message) => {
    window.__calls.push(['addComment', postId, parentId, message]);
    const c = { id: 'c-new-' + Date.now(), message, parentId: parentId || null,
      userId: 'me', profile: { id: 'me', display_name: 'Me', username: 'me', avatar_url: '' },
      time: new Date().toISOString(), likeCount: 0, likedByMe: false };
    (window.__comments[postId] = window.__comments[postId] || []).push(c);
    return c;
  },
  toggleLike: async id => { window.__calls.push(['like', id]); await new Promise(r => setTimeout(r, 400)); return { liked: true, count: 4 }; },
  toggleBookmark: async id => { window.__calls.push(['bookmark', id]); await new Promise(r => setTimeout(r, 400)); return { bookmarked: true, count: 2 }; },
  toggleRepostAPI: async id => { window.__calls.push(['repost', id]); return { reposted: true, count: 2 }; },
  recordShare: async id => { window.__calls.push(['share', id]); return { count: 2 }; },
  toggleFollow: async id => { window.__calls.push(['follow', id]); return { following: true }; },
  incrementView: async () => ({ success: true, counted: true })
};
window.FreeUpperProtectedMedia = { asset: async () => 'blob:protected-1', release: () => {} };
`;

test('Phase 4b: notification taps open Post System in place, comment focused, exact scroll return', { timeout: 120000 }, async () => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    try {
      let body = await readFile('.' + path, 'utf8');
      if (path === '/notification.html') {
        body = body
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script =>
            /src=["']\/?(?:js\/freeupper-routes|theme|js\/freeupper-time|post-media|post-card|post-data|post-engagement|post-viewer|post-runtime|notification)\.js(?:\?[^"']*)?["']/.test(script) ? script : '')
          .replace(/<link\b[^>]*https:[^>]*>/gi, '')
          .replace('<script src="notification.js?v=post-completeness-v1" defer></script>',
            `<script>${mockScript}</script><script src="notification.js?v=post-completeness-v1" defer></script>`);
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
    await page.goto(origin + '/notification.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.notif-row');
    await page.waitForFunction(() => window.FreeUpperPostSystem);
    const urlBefore = page.url();

    // Like (image): viewer in place, engagements, exact scroll + focus return.
    await page.evaluate(() => { document.getElementById('mainScroll').scrollTop = 260; });
    const scrollBefore = await page.evaluate(() => document.getElementById('mainScroll').scrollTop);
    assert.ok(scrollBefore > 0, 'list scrolled before tap');
    await page.locator('.notif-row[data-post-id="post-img"]').click();
    await page.waitForSelector('#lightbox.show');
    assert.equal(page.url(), urlBefore, 'no navigation on like tap');
    assert.ok(await page.locator('#galleryLightboxFooter .reaction-btn').count(), 'viewer engagements render');
    // Engagement parity at first paint (Mia 2026-12-29): original
    // buttons, bookmark + repost icons visible without Home's inline
    // --gold / icon font, counts present immediately (mapPost likes).
    const footerState = await page.evaluate(() => {
      const f = document.getElementById('galleryLightboxFooter');
      const bm = f.querySelector('.bookmark-badge svg');
      const rp = f.querySelector('[data-repost-btn] svg');
      const cs = el => el ? getComputedStyle(el) : null;
      return {
        like: f.querySelector('.reaction-count').textContent,
        comment: f.querySelector('.comment-count').textContent,
        repost: f.querySelector('.repost-count-num').textContent,
        share: f.querySelector('.share-count').textContent,
        bookmark: f.querySelector('.bookmark-count').textContent,
        bookmarkStroke: bm && bm.getAttribute('stroke'),
        bookmarkVisible: !!(bm && bm.getBoundingClientRect().width > 0),
        repostVisible: !!(rp && rp.getBoundingClientRect().width > 0),
        gold: getComputedStyle(document.documentElement).getPropertyValue('--gold').trim()
      };
    });
    assert.deepEqual(
      [footerState.like, footerState.comment, footerState.repost, footerState.share, footerState.bookmark],
      ['3', '2', '1', '1', '1'], 'counts at first paint, no zero flash');
    assert.equal(footerState.bookmarkStroke, '#FFD700', 'bookmark icon gold immediately');
    assert.equal(footerState.bookmarkVisible, true, 'bookmark icon visible');
    assert.equal(footerState.repostVisible, true, 'repost icon visible without icon font');
    assert.equal(footerState.gold, '#FFD700', 'standalone --gold token');
    await page.locator('#galleryLightboxFooter .reaction-btn').click();
    // Optimistic: count/state move immediately, API still in flight (400ms).
    assert.equal(await page.locator('#galleryLightboxFooter .reaction-count').textContent(), '4',
      'like count optimistic, no async lag');
    await page.locator('#galleryLightboxFooter .bookmark-badge').click();
    assert.equal(await page.locator('#galleryLightboxFooter .bookmark-count').textContent(), '2',
      'bookmark count optimistic, no async lag');
    await page.locator('#galleryLightboxFooter [data-repost-btn]').click();
    await page.locator('#fuRepostOverlay.open #fuRepostDo').click();
    await page.locator('#galleryLightboxFooter .share-btn').click();
    await page.locator('#share-modal.open [data-share="native"]').click();
    await page.waitForTimeout(600);
    let calls = await page.evaluate(() => window.__calls.map(c => c[0]));
    for (const kind of ['load', 'like', 'bookmark', 'repost', 'share', 'markRead']) {
      assert.ok(calls.includes(kind), kind + ' called: ' + calls.join(','));
    }
    const synced = await page.evaluate(() => {
      const f = document.getElementById('galleryLightboxFooter');
      return [f.querySelector('.reaction-count').textContent,
        f.querySelector('.repost-count-num').textContent,
        f.querySelector('.share-count').textContent,
        f.querySelector('.bookmark-count').textContent,
        f.querySelector('.bookmark-badge').classList.contains('bookmarked')];
    });
    assert.deepEqual(synced, ['4', '2', '2', '2', true], 'footer counts sync in place, no lag/reopen');
    const followBtn = page.locator('#galleryLightboxFooter .follow-btn[data-user-id="creator"]');
    if (await followBtn.count()) {
      await followBtn.click();
      await page.waitForTimeout(150);
      calls = await page.evaluate(() => window.__calls.map(c => c[0] + ':' + (c[1] || '')));
      assert.ok(calls.includes('follow:creator'), 'follow via PostsAPI: ' + calls.join(','));
    }
    await page.locator('#galleryLightboxClose').click();
    await page.waitForFunction(() => !document.querySelector('#lightbox.show'));
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.getElementById('mainScroll').scrollTop),
      scrollBefore, 'exact Notifications scroll restored');
    assert.equal(await page.evaluate(() =>
      document.activeElement && document.activeElement.dataset.postId), 'post-img', 'focus returns to row');
    assert.equal(page.url(), urlBefore);

    // Comment (video): comments sheet opens, target reply focused/highlighted.
    await page.locator('.notif-row[data-post-id="post-vid"]').click();
    await page.waitForSelector('#lightbox.show');
    await page.waitForSelector('#lightboxCommentsOverlay.open');
    await page.waitForSelector('[data-comment-id="c-target"].fu-comment-focus');
    assert.equal(page.url(), urlBefore, 'no navigation on comment tap');
    const focusedVisible = await page.evaluate(() => {
      const el = document.querySelector('[data-comment-id="c-target"]');
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight + 200;
    });
    assert.equal(focusedVisible, true, 'target comment scrolled into view');
    // Reply in place.
    await page.fill('#lightbox-comment-textarea', 'Reply from notifications');
    await page.locator('#lightbox-comment-submit-btn').click();
    await page.waitForTimeout(200);
    calls = await page.evaluate(() => window.__calls.map(c => c[0]));
    assert.ok(calls.includes('addComment'), 'comment posted in place');
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForFunction(() => !document.querySelector('#lightbox.show'));

    // Mention (text post): single mode card + focused comment, no navigation.
    await page.locator('.notif-row[data-post-id="post-text"]').click();
    await page.waitForSelector('#fuSinglePostOverlay.show');
    assert.match(await page.locator('#fuSinglePostBody').textContent(), /hello/);
    await page.waitForSelector('[data-comment-id="c-text"].fu-comment-focus');
    assert.equal(page.url(), urlBefore, 'no navigation on text mention tap');
    await page.evaluate(() => window.FreeUpperPostSystem.close());
    await page.waitForFunction(() => !document.querySelector('#fuSinglePostOverlay.show'));

    // Repost of deleted post: toast, stays on Notifications.
    await page.locator('.notif-row[data-post-id="post-gone"]').click();
    await page.waitForTimeout(200);
    assert.equal(page.url(), urlBefore, 'deleted post does not navigate');
    assert.match(await page.locator('#tw').textContent(), /no longer available/);

    // Follow still opens profile (not a post tap).
    await page.locator('.notif-row[data-type="follow"] .view-btn').click();
    assert.deepEqual(await page.evaluate(() => window.__profileOpens), ['actor-e']);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('Phase 4b boundaries: Notifications installs Post System, Search/Profile untouched, release pins', async () => {
  const [html, js, sw, settings] = await Promise.all([
    readFile('notification.html', 'utf8'), readFile('notification.js', 'utf8'),
    readFile('service-worker.js', 'utf8'), readFile('settings.html', 'utf8')
  ]);
  for (const file of ['post-media.js', 'post-data.js',
    'post-engagement.js', 'post-viewer.js']) {
    assert.match(html, new RegExp(file.replace('.', '\\.') + '\\?v=post-completeness-v1'), file);
  }
  assert.match(html, /post-card\.js\?v=post-completeness-v1/);
  assert.match(html, /post-runtime\.js\?v=post-completeness-v1/);
  assert.match(html, /post-card\.css\?v=post-completeness-v1/);
  assert.match(html, /post-viewer\.css\?v=post-completeness-v1/);
  assert.match(html, /posts\.js\?v=notes-gallery-v1" data-fu-quotes/);
  assert.match(html, /protected-media-client\.js\?v=clean-urls-v1/);
  assert.match(js, /FreeUpperPostSystem\.init\(\{\s*surface: 'notifications'/);
  assert.match(js, /FreeUpperPostSystem\.open\(postId/);
  assert.match(js, /commentId/);
  assert.doesNotMatch(js, /\/home\?post=/, 'no Home routing for post taps');
  const search = await readFile('search.js', 'utf8');
  assert.match(search, /FreeUpperPostSystem\.open/, 'Search migrated in 4c');
  assert.match(sw, /APP_VERSION = '2\.5\.10'/);
  assert.match(sw, /freeupper-pwa-v77-post-completeness-v1/);
  assert.match(sw, /notification\.js\?v=post-completeness-v1/);
  assert.match(settings, /id="fuAppVersionBadge">v2\.5\.10</);
});
