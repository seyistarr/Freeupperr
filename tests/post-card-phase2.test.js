import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Post system Phase 2: fu-post-card / fu-post-media / fu-post-engagements
// light-DOM elements on Home + Profile Notes. The render shim must stay
// byte-identical; the element wraps media/engagements, emits fu:* events,
// patches counts via update() without recreating media, and releases
// players on destroy/disconnect.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css"></head><body>
<div id="feed"></div><div id="notes"></div>
<script>
window.__calls = [];
window.fuT = s => s;
window.escapeHtml = s => { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; };
window.truncateName = (s, m) => { s = s || ''; return s.length > m ? s.slice(0, m) + '…' : s; };
window.formatRelativeTime = () => '1m ago';
window.getCurrentUser = () => ({ id: 'viewer', isLoggedIn: true });
window.getAuthorFromProfile = p => ({ id: p.id, name: p.display_name, username: p.username, avatar: p.avatar_url || '', verified_status: p.verified_status });
window.getVerifiedBadgeHTML = s => s === 'verified' ? '<span>VERIFIED</span>' : '';
window.PostsAPI = { getFeedContext: () => null };
window.FreeUpperPostContext = {
  escapeHtml: window.escapeHtml, truncateName: window.truncateName,
  formatCount: n => String(Number(n) || 0), formatRelativeTime: window.formatRelativeTime,
  getCurrentUser: window.getCurrentUser, getRelationshipState: () => 'follow',
  isBookmarked: () => false, isShared: () => false, getUiPage: () => 'home',
  findPost: id => (window.__posts || []).find(p => p.id === id), showToast: () => {},
};
window.initPlayers = () => {};
window.spawnRipple = () => {}; window.haptic = () => {};
window.toggleReaction = id => __calls.push(['like', id]);
window.toggleBookmarkUI = a => __calls.push(['bookmark', a.dataset.postId]);
window.openShareModal = id => __calls.push(['share', id]);
window.triggerRepostFromFeed = (btn, id) => __calls.push(['repost', id]);
window.openExplorePost = (id, page, comments) => __calls.push(['comment', id, comments]);
window.openGalleryLightbox = (media, idx, id) => __calls.push(['media', id, idx]);
window.openInAppWebView = url => __calls.push(['link', url]);
window.toggleFollowPlusHandler = (e, id) => __calls.push(['follow', id, !!e.currentTarget]);
window.openRepostersSheet = id => __calls.push(['reposters', id]);
window.getAllPosts = () => window.__posts || [];
window.Router = { openProfile: id => __calls.push(['author', id]), openHashtag: t => __calls.push(['hashtag', t]) };
const profile = { id: 'creator', display_name: 'Original Creator', username: 'original', verified_status: 'verified', avatar_url: '' };
window.__posts = [
  { id: 'p1', user_id: 'creator', title: 'Hello', content: 'Text post', tags: ['freeupper'], profile,
    media: [{ type: 'image', url: '/freeupper.png' }], reactions: { like: 7 }, comments: 2,
    repostCount: 1, shareCount: 3, bookmarkCount: 4, views: 10, likedByMe: false },
  { id: 'p2', user_id: 'creator', title: 'Video', content: '', profile,
    media: [{ type: 'video', url: '/clip.mp4' }], reactions: { like: 1 }, comments: 0,
    repostCount: 0, shareCount: 0, bookmarkCount: 0, views: 5 },
  { id: 'p3', user_id: 'creator', title: 'Protected', content: '', profile,
    media: [{ type: 'image', protected: true, assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', url: 'https://secret.example/never.png' }],
    reactions: { like: 0 }, comments: 0, repostCount: 0, shareCount: 0, bookmarkCount: 0, views: 1 },
];
</script>
<script src="/post-media.js"></script>
<script src="/post-card.js"></script>
<script src="/post-data.js"></script>
<script src="/post-engagement.js"></script>
<script src="/post-viewer.js"></script>
<script src="/post-runtime.js"></script>
<script src="/foryou.js"></script>
<script>
FreeUpperPostSystem.init({ surface: 'home', engagements: {
  toggleLike: id => __calls.push(['like', id]),
  share: id => __calls.push(['share', id]),
  commentOpen: id => __calls.push(['comment', id, true]),
  mediaOpen: (id, idx) => __calls.push(['media', id, idx]),
  follow: (authorId, source) => __calls.push(['follow', authorId, !!source]),
} });
</script>
</body></html>`;

test('fu-post-card element: registration, wrappers, shim parity, events, update, destroy', { timeout: 60000 }, async () => {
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
    await page.waitForFunction(() => window.FreeUpperPostCard && FreeUpperPostCard.registered && window.FreeUpperPostSystem);

    const result = await page.evaluate(async () => {
      const out = {};
      out.registered = ['fu-post-card', 'fu-post-media', 'fu-post-engagements']
        .map(name => !!customElements.get(name));
      const feed = document.getElementById('feed');
      const cards = __posts.map((p, i) => FreeUpperPostCard.create(p, i, { mode: 'full' }));
      cards.forEach(c => feed.appendChild(c));
      out.cardCount = feed.querySelectorAll('fu-post-card').length;
      out.mediaWrappers = feed.querySelectorAll('fu-post-card fu-post-media').length;
      out.engagementWrappers = feed.querySelectorAll('fu-post-card fu-post-engagements').length;
      out.articleIds = [...feed.querySelectorAll('article.feed-post')].map(a => a.dataset.postId);
      out.protectedPlaceholder = !!feed.querySelector('[data-protected-asset="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]');
      out.protectedUrlLeaked = feed.innerHTML.includes('secret.example');
      // Shim parity: unwrapping the two component wrappers reproduces
      // the exact shim markup for the same post.
      const clone = cards[0].querySelector('article').cloneNode(true);
      clone.querySelectorAll('fu-post-media, fu-post-engagements').forEach(w => w.replaceWith(...w.childNodes));
      clone.querySelectorAll('.tag-badge, .follow-plus-btn').forEach(el => el.removeAttribute('onclick'));
      const shim = document.createElement('template');
      shim.innerHTML = FreeUpperPostCard.render(__posts[0], 0);
      const shimArticle = shim.content.firstElementChild;
      shimArticle.querySelectorAll('.tag-badge, .follow-plus-btn').forEach(el => el.removeAttribute('onclick'));
      out.shimParity = clone.outerHTML === shimArticle.outerHTML;

      // Events through the direct Notes mount (same documented API
      // Profile uses; no Home renderer).
      const notes = document.getElementById('notes');
      FreeUpperPostSystem.mount(notes, { posts: [__posts[0]], mode: 'full', context: 'notes' });
      out.notesCards = notes.querySelectorAll('fu-post-card').length;
      notes.querySelector('.reaction-btn').click();
      notes.querySelector('.share-btn').click();
      out.shareModalOpen = !!document.querySelector('#share-modal.open');
      document.getElementById('share-close-btn')?.click();
      notes.querySelector('[data-gallery-post]').click();
      notes.querySelector('.tag-badge').click();
      notes.querySelector('.follow-plus-btn').click();
      notes.querySelector('.comment-btn').click();
      out.calls = __calls.splice(0);

      // update() patches counts/state without recreating media.
      const mediaBefore = cards[1].querySelector('fu-post-media video');
      const updated = FreeUpperPostCard.updateById('p2', {
        ...__posts[1], reactions: { like: 42 }, comments: 9, repostCount: 5,
        shareCount: 6, bookmarkCount: 7, likedByMe: true, bookmarkedByMe: true,
      });
      out.updatedCards = updated;
      out.mediaSameNode = cards[1].querySelector('fu-post-media video') === mediaBefore;
      out.likeCount = cards[1].querySelector('.reaction-count').textContent;
      out.commentCount = cards[1].querySelector('.comment-count').textContent;
      out.reacted = cards[1].querySelector('.reaction-btn').classList.contains('reacted');
      out.bookmarked = cards[1].querySelector('.bookmark-badge').classList.contains('bookmarked');

      // destroy() releases Plyr/video; disconnect unregisters.
      let plyrDestroyed = 0;
      const vid = cards[1].querySelector('video');
      vid.plyr = { destroy: () => { plyrDestroyed++; } };
      vid.dataset.plyrInit = 'true';
      out.registryBefore = FreeUpperPostCard.cardsFor('p2').length;
      cards[1].destroy();
      out.plyrDestroyed = plyrDestroyed;
      out.plyrCleared = vid.plyr === null && !vid.dataset.plyrInit;
      cards[1].remove();
      out.registryAfter = FreeUpperPostCard.cardsFor('p2').length;
      // Feed recycling: replacing container content disconnects cards.
      feed.innerHTML = '';
      out.feedCardsAfterRecycle = feed.querySelectorAll('fu-post-card').length;
      // Only the Notes card for p1 remains registered.
      out.registryAfterRecycle = FreeUpperPostCard.cardsFor('p1').length;
      return out;
    });

    assert.deepEqual(result.registered, [true, true, true]);
    assert.equal(result.cardCount, 3);
    assert.equal(result.mediaWrappers, 3);
    assert.equal(result.engagementWrappers, 3);
    assert.deepEqual(result.articleIds, ['p1', 'p2', 'p3']);
    assert.equal(result.protectedPlaceholder, true);
    assert.equal(result.protectedUrlLeaked, false);
    assert.equal(result.shimParity, true);
    assert.equal(result.notesCards, 1);
    assert.equal(result.shareModalOpen, true, 'canonical share sheet opens (no host hook)');
    assert.deepEqual(result.calls, [
      ['like', 'p1'], ['media', 'p1', 0],
      ['hashtag', 'freeupper'], ['follow', 'creator', true], ['comment', 'p1', true],
    ]);
    assert.equal(result.updatedCards, 1);
    assert.equal(result.mediaSameNode, true);
    assert.equal(result.likeCount, '42');
    assert.equal(result.commentCount, '9');
    assert.equal(result.reacted, true);
    assert.equal(result.bookmarked, true);
    assert.equal(result.registryBefore, 1);
    assert.equal(result.plyrDestroyed, 1);
    assert.equal(result.plyrCleared, true);
    assert.equal(result.registryAfter, 0);
    assert.equal(result.feedCardsAfterRecycle, 0);
    assert.equal(result.registryAfterRecycle, 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('Home creates elements, Notes mounts Post System directly, viewer extracted Phase 3', async () => {
  const foryou = await readFile('foryou.js', 'utf8');
  assert.match(foryou, /FreeUpperPostCard\.create\(post, index/);
  assert.doesNotMatch(foryou, /renderProfileNotes/, 'Notes no longer renders through Home');
  assert.doesNotMatch(foryou, /FU_EVENT_HANDLERS/);
  const index = await readFile('index.html', 'utf8');
  assert.match(index, /FreeUpperPostCard\.updateById\(row\.id, post/);
  assert.match(index, /post-system\.js\?v=post-independence-complete-v1/);
  assert.match(index, /post-system\.js\?v=post-independence-complete-v1/);
  const search = await readFile('search.js', 'utf8');
  assert.match(search, /data-search-card/, 'Search trending posts mount full fu-post-cards (v2.5.14)');
});
