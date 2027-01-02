// v2.5.23 engagement sounds — Mia's chosen set, one button at a time:
// Like = Bubble Like, Bookmark = Folder Tap, Repost = Bubble Loop,
// Quote = Compose Bubble. Same sounds on the Post Card System and
// video.html, gated by the existing Settings "Interaction sounds"
// toggle. Unlike / unbookmark / undo-repost / menu-open stay silent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('ui-sounds synthesizes Mia\'s four chosen sounds, quote accepted', () => {
  const src = read('ui-sounds.js');
  // Bubble Like: 420 -> 860 Hz bubble pop with quiet harmonics.
  assert.match(src, /like: \[\[420, 0, \.18, 'sine', 860\], \[840, 0, \.14, 'sine', 1720, \.12\], \[1260, 0, \.10, 'sine', 2580, \.03\]\]/);
  // Folder Tap: 800 -> 620 tap, then 300 -> 240 soft thud at +60ms.
  assert.match(src, /save: \[\[800, 0, \.10, 'sine', 620, \.9\]/);
  assert.match(src, /\[300, \.06, \.18, 'sine', 240\]/);
  // Bubble Loop: 430 -> 860 up, then 760 -> 500 back down at +130ms.
  assert.match(src, /repost: \[\[430, 0, \.17, 'sine', 860\]/);
  assert.match(src, /\[760, \.13, \.18, 'sine', 500\]/);
  // Compose Bubble: one slow 380 -> 820 opening, slower attack.
  assert.match(src, /quote: \[\[380, 0, \.24, 'sine', 820, 1, \.03\]/);
  // Quote is a whitelisted interaction type, gated like the rest.
  assert.match(src, /\['like', 'repost', 'quote', 'share', 'comment', 'save', 'follow', 'tap'\]/);
  assert.match(src, /!interactionsEnabled/);
  assert.match(src, /const VERSION = '5';/);
});

test('incoming notification tones and other interaction tones unchanged', () => {
  const src = read('ui-sounds.js');
  assert.match(src, /notify: \[\[660, 0, \.13, 'sine'\], \[880, \.10, \.18, 'sine'\]\]/);
  assert.match(src, /like: \[\[880, 0, \.10, 'triangle'\], \[1320, \.06, \.14, 'sine'\]\]/);
  assert.match(src, /repost: \[\[523, 0, \.10, 'triangle'\], \[659, \.08, \.10, 'sine'\], \[784, \.16, \.13, 'sine'\]\]/);
  assert.match(src, /save: \[\[784, 0, \.06, 'triangle'\], \[1175, \.045, \.09, 'sine'\]\]/);
  assert.match(src, /share: \[\[480, 0, \.09, 'sine', 1000\], \[1000, \.012, \.065, 'sine', 650\]\]/);
  assert.match(src, /comment: \[\[620, 0, \.045, 'sine'\]\]/);
  assert.match(src, /follow: \[\[600, 0, \.055, 'sine'\], \[800, \.025, \.065, 'sine'\]\]/);
  assert.match(src, /tap: \[\[640, 0, \.04, 'sine'\]\]/);
});

test('Post System owns all four triggers, turning-on only', () => {
  const eng = read('post-engagement.js');
  // Central ownership before injected hooks, auth-gated.
  assert.match(eng, /signedIn\(\) && knownLike && knownLike\.likedByMe === false\) sound\('like'\)/);
  assert.match(eng, /signedIn\(\) && knownBookmark && knownBookmark\.bookmarkedByMe === false\) sound\('save'\)/);
  assert.ok(eng.indexOf("sound('like')") < eng.indexOf('if (hooks.toggleLike)'), 'like sounds before hook');
  assert.ok(eng.indexOf("sound('save')") < eng.indexOf('if (hooks.toggleBookmark)'), 'bookmark sounds before hook');
  // Repost: prepared in the tap, played only on server confirmation.
  assert.match(eng, /const repostSound = optimistic \? prepareRepostSound\(postId\) : null/);
  assert.match(eng, /if \(reposted\) confirmRepostSound\(repostSound, postId\)/);
  assert.match(eng, /discardRepostSound\(repostSound\)/);
  assert.doesNotMatch(eng, /sound\('repost'\)/);
  // Quote: Compose Bubble only for an already signed-in tap.
  assert.match(eng, /if \(signedIn\(\)\) \{ sound\('quote'\); goQuote\(\); \}/);
  // Menu open itself is silent: repost() opens the sheet, no sound there.
  const repostFn = eng.slice(eng.indexOf('function repost(postId, source)'), eng.indexOf('async function toggleRepost'));
  assert.doesNotMatch(repostFn, /sound\(/);
  // Bundle carries the same ownership (generated entry).
  const bundle = read('post-system.js');
  for (const t of ['like', 'save', 'quote']) {
    assert.match(bundle, new RegExp(`sound\\('${t}'\\)`), 'bundle ' + t);
  }
  assert.match(bundle, /prepareRepostSound/, 'bundle repost prepare');
  assert.doesNotMatch(bundle, /sound\('repost'\)/);
  // Comment like in the viewer sounds only when liking, signed in.
  assert.match(read('post-viewer.js'), /if \(!wasLiked && window\.AuthUser\?\.getCurrentUser\?\.\(\)\?\.isLoggedIn\) window\.FUSound\?\.interaction\?\.\('like'\)/);
});

test('video.html surface triggers all four, turning-on only', () => {
  const player = read('video-player.js');
  assert.match(player, /if \(!v\.liked && engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('like'\)/);
  assert.match(player, /if \(!v\.saved\) window\.FUSound\?\.interaction\?\.\('save'\)/);
  // Repost prepared in tap, confirmed only after server success.
  assert.match(player, /const repostSound = \(!v\.myRepost && !options\.silent\)\s*\n\s*\? prepareRepostSound\(v\.id\) : null/);
  assert.match(player, /if \(result\.reposted\) \{ try \{ window\.FUSound\?\.confirmInteraction\?\.\(repostSound, v\.id\)/);
  assert.doesNotMatch(player, /interaction\?\.\('repost'\)/);
  assert.match(player, /if \(!engagementSignedIn\(\)\) \{ showToast\(window\.fuT\('Please sign in to quote'\)/);
  assert.match(player, /window\.FUSound\?\.interaction\?\.\('quote'\);\s*\n\s*openSheet\('quoteSheet'\)/);
  // Quote submit does not also play the repost sound.
  assert.match(player, /toggleRepost\(idx, comment, \{ silent: true \}\)/);
  assert.match(read('video.html'), /ui-sounds\.js\?v=5/);
  assert.match(read('video.html'), /video-player\.js\?v=engagement-sounds-v1/);
});

test('Home and profile legacy handlers sound only when turning on', () => {
  const index = read('index.html');
  assert.match(index, /if \(willLike && engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('like'\)/);
  // Bookmark auth check precedes the save sound.
  const bookmarkFn = index.slice(index.indexOf('async function toggleBookmarkUI'), index.indexOf('// ─── SHARE MODAL'));
  assert.ok(bookmarkFn.indexOf('Please sign in to bookmark') < bookmarkFn.indexOf("interaction?.('save')"),
    'bookmark auth before sound');
  // Repost paths prepare in the tap and confirm on server success.
  assert.match(index, /const repostSound = editing \? null : prepareRepostSound\(targetId\)/);
  assert.match(index, /const repostSound = undoing \? null : prepareRepostSound\(id\)/);
  assert.match(index, /if \(result && result\.reposted\) confirmRepostSound\(repostSound, id\)/);
  assert.match(index, /confirmRepostSound\(repostSound, targetId\)/);
  assert.doesNotMatch(index, /interaction\?\.\('repost'\)/);
  assert.match(index, /if \(engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('quote'\)/);
  // Menu-open is silent.
  const trigger = index.slice(index.indexOf('function triggerRepostFromFeed'), index.indexOf('// ─── REACTIONS'));
  assert.doesNotMatch(trigger, /FUSound/);
  // Undo-remove path is silent.
  const remove = index.slice(index.indexOf("getElementById('repostRemoveBtn').addEventListener"), index.indexOf('window.closeRepostQuoteModal'));
  assert.doesNotMatch(remove, /FUSound/);
  const profile = read('profile.html');
  assert.match(profile, /if \(!post\.likedByMe && engagementSignedIn\(\)\) window\.FUSound\?\.interaction\?\.\('like'\)/);
  assert.match(profile, /if \(knownPost && !knownPost\.bookmarkedByMe\) window\.FUSound\?\.interaction\?\.\('save'\)/);
  assert.match(profile, /knownRepost && !\(knownRepost\.repostedByMe \?\? knownRepost\.myRepost\)/);
  assert.match(profile, /prepareRepostSound\(postId\)/);
  assert.match(profile, /confirmInteraction\?\.\(repostSound, postId\)/);
  assert.doesNotMatch(profile, /interaction\?\.\('repost'\)/);
});

test('existing Settings Interaction sounds toggle gates the set; no new toggle', () => {
  const settings = read('settings.html');
  assert.equal((settings.match(/id="interactionSoundsToggle"/g) || []).length, 1);
  assert.match(settings, /ui-sounds\.js\?v=5/);
  assert.match(settings, /v2\.5\.24/);
});

test('version/cache/asset pins bumped together to v2.5.24 (sounds asset pins retained)', () => {
  const sw = read('service-worker.js');
  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1'/);
  for (const asset of ['post-system.js?v=engagement-sounds-v1', 'post-system.css?v=engagement-sounds-v1',
    'video-player.js?v=engagement-sounds-v1', 'market.js?v=engagement-sounds-v1', 'ui-sounds.js?v=5']) {
    assert.ok(sw.includes('./' + asset), asset + ' precached');
  }
  for (const f of ['index.html', 'search.html', 'notification.html', 'profile.html']) {
    assert.match(read(f), /post-system\.js\?v=engagement-sounds-v1/, f);
  }
  for (const f of ['index.html', 'video.html', 'search.html', 'profile.html', 'notification.html', 'chat.html', 'gallery-viewer.html', 'settings.html']) {
    assert.match(read(f), /ui-sounds\.js\?v=5/, f + ' ui-sounds pin');
  }
  assert.match(read('auth.js'), /ui-sounds\.js\?v=5/);
});
