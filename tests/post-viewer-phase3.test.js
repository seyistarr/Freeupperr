import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Post system Phase 3: one lazily-created singleton fu-post-viewer +
// fu-post-comments overlay extracted from index.html. Behaviour (swipe,
// dots/counter, scrubber/mute, caption expand, comments sort/replies/
// pin/edit/delete/like/image, scroll lock, protected hydration) is
// preserved; search/profile/notifications/shared surfaces are untouched.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/post-card.css">
<link rel="stylesheet" href="/post-viewer.css"></head><body>
<div id="feed"></div><div id="comments-list"></div>
<div class="confirm-modal-backdrop" id="commentSortModal">
  <div class="report-reason-option" data-sort="top">Top</div>
  <div class="report-reason-option" data-sort="recent">Recent</div>
</div>
<script>
window.__calls = [];
window.fuT = s => s;
window.escapeHtml = s => { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; };
window.truncateName = (s, m) => { s = s || ''; return s.length > m ? s.slice(0, m) + '…' : s; };
window.formatRelativeTime = () => '1m ago';
window.getCurrentUser = () => ({ id: 'viewer', isLoggedIn: true });
window.getAuthorFromProfile = p => ({ id: p.id, name: p.display_name, username: p.username, avatar: p.avatar_url || '', verified_status: p.verified_status });
window.getVerifiedBadgeHTML = s => s === 'verified' ? '<span>VERIFIED</span>' : '';
window.Router = { openProfile: id => __calls.push(['author', id]), openHashtag: t => __calls.push(['hashtag', t]) };
const profile = { id: 'creator', display_name: 'Original <Creator>', username: 'original', verified_status: 'verified', avatar_url: '' };
const longCaption = 'Caption line '.repeat(40);
window.__posts = [
  { id: 'p1', user_id: 'creator', title: longCaption, content: '', profile, views: 12,
    media: [
      { type: 'image', url: '/freeupper.png' },
      { type: 'video', url: '/clip.mp4' },
      { type: 'image', protected: true, assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', url: 'https://secret.example/never.png' },
    ],
    reactions: { like: 7 }, comments: 3, repostCount: 1, shareCount: 3, bookmarkCount: 4, likedByMe: false },
  { id: 'p2', user_id: 'creator', title: 'Next video', content: '', profile, views: 5,
    media: [{ type: 'video', url: '/clip2.mp4' }],
    reactions: { like: 1 }, comments: 0, repostCount: 0, shareCount: 0, bookmarkCount: 0 },
];
window.__comments = [
  { id: 'c1', userId: 'viewer', profile: { id: 'viewer', display_name: 'Viewer', username: 'viewer' },
    message: 'Mine <script>alert(1)</' + 'script>', parentId: null, time: '2026-12-28T10:00:00Z', likeCount: 2, likedByMe: false, pinned: false },
  { id: 'c2', userId: 'creator', profile, message: 'Owner reply', parentId: 'c1',
    time: '2026-12-28T10:01:00Z', likeCount: 0, likedByMe: false },
  { id: 'c3', userId: 'other', profile: { id: 'other', display_name: 'Other', username: 'other' },
    message: 'Recent one', parentId: null, time: '2026-12-28T11:00:00Z', likeCount: 0, likedByMe: false },
];
window.PostsAPI = {
  getFeedContext: () => null,
  incrementView: async id => { __calls.push(['view', id]); return { success: true, counted: true, views: 13 }; },
  loadComments: async () => structuredClone(window.__comments),
  addComment: async (postId, parentId, message, mentions, imageUrl) => {
    __calls.push(['addComment', postId, parentId, message, imageUrl]);
    const c = { id: 'c-new', userId: 'viewer', profile: { id: 'viewer', display_name: 'Viewer', username: 'viewer' },
      message, imageUrl, parentId, time: new Date().toISOString(), likeCount: 0, likedByMe: false };
    window.__comments.push(c); return c;
  },
  editComment: async (id, text) => { __calls.push(['editComment', id, text]); },
  deleteComment: async id => { __calls.push(['deleteComment', id]); },
  togglePinComment: async id => { __calls.push(['pinComment', id]); return { pinned: true }; },
  reportComment: async (id, reason) => { __calls.push(['reportComment', id, reason]); },
  toggleCommentLike: async id => { __calls.push(['likeComment', id]); return { liked: true, count: 3 }; },
};
window.AuthUser = {
  requireAuth: cb => cb(),
  uploadCommentMedia: async file => { __calls.push(['upload', file.name]); return 'https://cdn.example/comment.png'; },
};
window.FreeUpperProtectedMedia = {
  asset: async (id, kind) => { __calls.push(['protectedAsset', id, kind]); return 'blob:protected-1'; },
  release: url => __calls.push(['protectedRelease', url]),
};
const sharedCtx = {
  escapeHtml: window.escapeHtml, truncateName: window.truncateName,
  formatCount: n => String(Number(n) || 0), formatRelativeTime: window.formatRelativeTime,
  getCurrentUser: window.getCurrentUser, getRelationshipState: () => 'follow',
  isBookmarked: () => false, isShared: () => false, getUiPage: () => 'home',
  findPost: id => window.__posts.find(p => p.id === id),
  showToast: msg => __calls.push(['toast', msg]),
};
window.FreeUpperPostContext = sharedCtx;
window.FreeUpperPostViewerContext = {
  ...sharedCtx,
  lockBodyScroll: () => __calls.push(['lock']),
  unlockBodyScroll: () => __calls.push(['unlock']),
  pauseAllVideos: () => __calls.push(['pauseAll']),
  toggleReaction: id => __calls.push(['like', id]),
  toggleBookmarkUI: a => __calls.push(['bookmark', a.dataset.postId]),
  openShareModal: id => __calls.push(['share', id]),
  triggerRepostFromFeed: (btn, id) => __calls.push(['repost', id]),
  buildActionsRow: post => window.FreeUpperPostBuilders.buildActionsRow(post),
  buildFollowButton: () => '<button class="follow-btn">Follow</button>',
  svgEye: () => '<svg></svg>',
  getPosts: () => window.__posts,
  getAppPosts: () => window.__posts,
};
window.initPlayers = () => {};
window.spawnRipple = () => {}; window.haptic = () => {};
window.toggleReaction = id => __calls.push(['like', id]);
window.toggleBookmarkUI = a => __calls.push(['bookmark', a.dataset.postId]);
window.openShareModal = id => __calls.push(['share', id]);
window.triggerRepostFromFeed = (btn, id) => __calls.push(['repost', id]);
window.openExplorePost = (id, page, comments) => __calls.push(['comment', id, comments]);
window.openInAppWebView = url => __calls.push(['link', url]);
window.toggleFollowPlusHandler = (e, id) => __calls.push(['follow', id]);
window.openRepostersSheet = id => __calls.push(['reposters', id]);
window.getAllPosts = () => window.__posts;
</script>
<script src="/post-media.js"></script>
<script src="/post-card.js"></script>
<script src="/post-viewer.js"></script>
<script src="/foryou.js"></script>
</body></html>`;

test('fu-post-viewer/comments singleton: open/swipe/scrubber/caption/protected/comments/close', { timeout: 60000 }, async () => {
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
    await page.waitForFunction(() => window.FreeUpperPostViewer && FreeUpperPostViewer.registered);

    const result = await page.evaluate(async () => {
      const out = {};
      const wait = ms => new Promise(r => setTimeout(r, ms));
      out.lazyBeforeOpen = document.querySelectorAll('fu-post-viewer').length;
      const post = __posts[0];
      FreeUpperPostViewer.open(getMediaItems(post), 0, post.id);
      FreeUpperPostViewer.open(getMediaItems(post), 0, post.id);
      out.viewerCount = document.querySelectorAll('fu-post-viewer').length;
      out.commentsCount = document.querySelectorAll('fu-post-comments').length;
      out.shown = document.getElementById('lightbox').classList.contains('show');
      out.counter = document.getElementById('galleryLightboxCounter').textContent;
      out.dots = document.querySelectorAll('#galleryLightboxDots .gallery-dot').length;
      out.slides = document.querySelectorAll('.gallery-lightbox-slide').length;
      out.secretLeaked = document.getElementById('lightbox').innerHTML.includes('secret.example');
      out.captionEscaped = !document.querySelector('.lightbox-author-name').innerHTML.includes('<Creator>');
      // Caption expand
      document.querySelector('.lightbox-caption-seemore').click();
      out.captionExpanded = document.getElementById('lightboxCaptionText').classList.contains('expanded');
      // Swipe to video slide
      const track = document.getElementById('galleryLightboxTrack');
      const touch = (type, x, y) => new TouchEvent(type, {
        bubbles: true, cancelable: true,
        touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: track, clientX: x, clientY: y })],
        changedTouches: [new Touch({ identifier: 1, target: track, clientX: x, clientY: y })],
      });
      track.dispatchEvent(touch('touchstart', 300, 400));
      track.dispatchEvent(touch('touchend', 120, 400));
      out.afterSwipeIndex = FreeUpperPostViewer.state._galleryState.index;
      out.counterAfterSwipe = document.getElementById('galleryLightboxCounter').textContent;
      out.transform = track.style.transform;
      // Scrubber + mute + play/pause on the active video
      const vid = document.querySelector('[data-lb-index="1"] [data-lb-video]');
      let paused = true, currentTime = 25;
      Object.defineProperties(vid, {
        duration: { get: () => 100 },
        currentTime: { get: () => currentTime, set: v => { currentTime = v; } },
        paused: { get: () => paused },
      });
      vid.play = () => { paused = false; return Promise.resolve(); };
      vid.pause = () => { paused = true; };
      vid.dispatchEvent(new Event('timeupdate'));
      out.scrubberActive = document.getElementById('lbScrubberWrap').classList.contains('active');
      out.scrubberFill = document.getElementById('lbScrubberFill').style.width;
      document.getElementById('lbMuteBtn').click();
      out.mutedAfterToggle = vid.muted;
      document.getElementById('lbPlayPauseBtn').click();
      out.playingAfterToggle = !paused;
      // Keyboard next -> protected slide hydrates via authorized client
      out.keyHandled = FreeUpperPostViewer.handleKeydown({ key: 'ArrowRight', target: document.body, preventDefault() {} });
      await wait(20);
      out.protectedIndex = FreeUpperPostViewer.state._galleryState.index;
      const protectedImg = document.querySelector('[data-protected-slide="2"]');
      out.protectedSrc = protectedImg && protectedImg.getAttribute('src');
      // Comments sheet: render, hostile escape, sort, reply, like
      FreeUpperPostViewer.openComments('p1');
      await wait(30);
      out.sheetOpen = document.getElementById('lightboxCommentsOverlay').classList.contains('open');
      const list = document.getElementById('lightbox-comments-list');
      out.commentItems = list.querySelectorAll('.comment-item').length;
      out.hostileEscaped = !list.innerHTML.includes('<script>alert(1)</' + 'script>');
      list.querySelector('.comment-like-btn').click();
      await wait(10);
      list.querySelector('.comment-reply-btn').click();
      out.replyPrefill = document.getElementById('lightbox-comment-textarea').value;
      // Submit reply with image attachment
      const input = document.getElementById('lightbox-comment-media-input');
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'pic.png', { type: 'image/png' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      out.previewShown = document.getElementById('lightbox-comment-media-preview').style.display;
      document.getElementById('lightbox-comment-submit-btn').click();
      await wait(40);
      out.afterSubmitItems = list.querySelectorAll('.comment-item').length;
      // Sort modal -> recent
      document.getElementById('lightboxCommentSortBtn').click();
      document.querySelector('#commentSortModal [data-sort="recent"]').click();
      await wait(20);
      out.sortLabel = document.getElementById('lightboxCommentSortLabel').textContent;
      out.firstAfterSort = list.querySelector('.comment-item')?.dataset.commentId;
      // Edit/delete/pin/report via actions menu (single-post list path)
      FreeUpperPostViewer.state.currentPostId = 'p1';
      await FreeUpperPostViewer.refreshCommentsList('p1', 'comments-list');
      const single = document.getElementById('comments-list');
      FreeUpperPostViewer.openCommentActionsMenu({ stopPropagation() {} }, 'c1', true, false, false);
      document.querySelector('.action-sheet [data-action="edit"]').click();
      const editBox = single.querySelector('.comment-edit-box textarea');
      editBox.value = 'Edited text';
      single.querySelector('.comment-edit-save').click();
      await wait(20);
      FreeUpperPostViewer.openCommentActionsMenu({ stopPropagation() {} }, 'c1', true, true, false);
      document.querySelector('.action-sheet [data-action="pin"]').click();
      await wait(20);
      FreeUpperPostViewer.openCommentActionsMenu({ stopPropagation() {} }, 'c3', false, false, false);
      document.querySelector('.action-sheet [data-action="report"]').click();
      document.querySelector('.report-modal-backdrop .report-reason-option').click();
      document.querySelector('.report-modal-submit').click();
      await wait(20);
      FreeUpperPostViewer.openCommentActionsMenu({ stopPropagation() {} }, 'c1', true, false, false);
      document.querySelector('.action-sheet [data-action="delete"]').click();
      document.querySelector('.confirm-modal-confirm').click();
      await wait(20);
      // Comment image viewer + Escape
      FreeUpperPostViewer.openCommentImageViewer('/freeupper.png');
      out.cimgShown = document.getElementById('commentImageViewer').classList.contains('show');
      out.cimgKey = FreeUpperPostViewer.handleKeydown({ key: 'Escape', target: document.body, preventDefault() {} });
      out.cimgClosed = !document.getElementById('commentImageViewer').classList.contains('show');
      // Close: releases track/footer/protected blob, unlocks scroll
      FreeUpperPostViewer.close();
      out.closed = !document.getElementById('lightbox').classList.contains('show');
      out.trackCleared = document.getElementById('galleryLightboxTrack').innerHTML === '';
      out.footerCleared = document.getElementById('galleryLightboxFooter').innerHTML === '';
      out.sheetClosed = !document.getElementById('lightboxCommentsOverlay').classList.contains('open');
      // Reels swipe to next post (video feed)
      FreeUpperPostViewer.open(getMediaItems(__posts[0]), 1, 'p1');
      const area = document.getElementById('lightboxMediaArea');
      const rtouch = (type, x, y) => new TouchEvent(type, {
        bubbles: true, cancelable: true,
        touches: type === 'touchend' ? [] : [new Touch({ identifier: 2, target: area, clientX: x, clientY: y })],
        changedTouches: [new Touch({ identifier: 2, target: area, clientX: x, clientY: y })],
      });
      const modal = document.getElementById('lightbox');
      modal.dispatchEvent(rtouch('touchstart', 200, 600));
      modal.dispatchEvent(rtouch('touchmove', 200, 350));
      modal.dispatchEvent(rtouch('touchend', 200, 350));
      await wait(400);
      out.nextPostId = FreeUpperPostViewer.state._galleryState.postId;
      FreeUpperPostViewer.close();
      out.calls = __calls.splice(0);
      return out;
    });

    assert.equal(result.lazyBeforeOpen, 0);
    assert.equal(result.viewerCount, 1);
    assert.equal(result.commentsCount, 1);
    assert.equal(result.shown, true);
    assert.equal(result.counter, '1 / 3');
    assert.equal(result.dots, 3);
    assert.equal(result.slides, 3);
    assert.equal(result.secretLeaked, false);
    assert.equal(result.captionEscaped, true);
    assert.equal(result.captionExpanded, true);
    assert.equal(result.afterSwipeIndex, 1);
    assert.equal(result.counterAfterSwipe, '2 / 3');
    assert.equal(result.transform, 'translateX(-100%)');
    assert.equal(result.scrubberActive, true);
    assert.equal(result.scrubberFill, '25%');
    assert.equal(result.mutedAfterToggle, true);
    assert.equal(result.playingAfterToggle, true);
    assert.equal(result.keyHandled, true);
    assert.equal(result.protectedIndex, 2);
    assert.equal(result.protectedSrc, 'blob:protected-1');
    assert.equal(result.sheetOpen, true);
    assert.equal(result.commentItems, 2);
    assert.equal(result.hostileEscaped, true);
    assert.match(result.replyPrefill, /^@Viewer /);
    assert.equal(result.previewShown, 'inline-flex');
    assert.equal(result.sortLabel, 'Recent');
    assert.equal(result.firstAfterSort, 'c3');
    assert.equal(result.cimgShown, true);
    assert.equal(result.cimgKey, true);
    assert.equal(result.cimgClosed, true);
    assert.equal(result.closed, true);
    assert.equal(result.trackCleared, true);
    assert.equal(result.footerCleared, true);
    assert.equal(result.sheetClosed, true);
    assert.equal(result.nextPostId, 'p2');
    const calls = result.calls;
    assert.ok(calls.some(c => c[0] === 'lock'));
    assert.ok(calls.some(c => c[0] === 'unlock'));
    assert.ok(calls.some(c => c[0] === 'protectedAsset' && c[2] === 'image'));
    assert.ok(calls.some(c => c[0] === 'protectedRelease' && c[1] === 'blob:protected-1'));
    assert.ok(calls.some(c => c[0] === 'likeComment' && c[1] === 'c1'));
    assert.ok(calls.some(c => c[0] === 'upload' && c[1] === 'pic.png'));
    assert.ok(calls.some(c => c[0] === 'addComment' && c[2] === 'c1' && c[4] === 'https://cdn.example/comment.png'));
    assert.ok(calls.some(c => c[0] === 'editComment' && c[2] === 'Edited text'));
    assert.ok(calls.some(c => c[0] === 'pinComment'));
    assert.ok(calls.some(c => c[0] === 'reportComment'));
    assert.ok(calls.some(c => c[0] === 'deleteComment'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
  }
});

test('viewer/comments extracted; Phase 4 surfaces untouched', async () => {
  const index = await readFile('index.html', 'utf8');
  assert.doesNotMatch(index, /id="lightbox"/);
  assert.doesNotMatch(index, /function openGalleryLightbox/);
  assert.doesNotMatch(index, /function renderCommentThread/);
  assert.match(index, /post-system\.js\?v=post-independence-complete-v1/);
  assert.doesNotMatch(index, /window\.FreeUpperPostViewerContext =/);
  assert.match(index, /FreeUpperPostSystemConfig/);
  const viewer = await readFile('post-viewer.js', 'utf8');
  assert.match(viewer, /customElements\.define\('fu-post-viewer'/);
  assert.match(viewer, /customElements\.define\('fu-post-comments'/);
  assert.match(viewer, /FreeUpperProtectedMedia/);
  assert.doesNotMatch(viewer, /supabase\.from|sb\.from/);
  const css = await readFile('post-viewer.css', 'utf8');
  assert.match(css, /fu-post-viewer, fu-post-comments \{ display: contents; \}/);
  assert.match(css, /\.comment-item \{/);
  const foryou = await readFile('foryou.js', 'utf8');
  assert.doesNotMatch(foryou, /FU_EVENT_HANDLERS/);
  for (const file of ['search.js', 'notification.js']) {
    const src = await readFile(file, 'utf8');
    assert.doesNotMatch(src, /fu-post-viewer|FreeUpperPostViewer/, file);
  }
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.14'/);
  assert.match(sw, /freeupper-pwa-v81-post-independence-complete-v1/);
  assert.match(sw, /post-system\.js\?v=post-independence-complete-v1/);
});
