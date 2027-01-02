// Regression: Home like count reset to 0 after reacting (v2.5.20).
// Root cause: PostsAPI.toggleLike fires GalleryAPI.changed, Home's
// fu-content-change handler reloads the post via loadPostById/mapPost
// and replaced the post in allPosts. mapPost carried the count only
// in `likes`, while Home's updateReactionsUI read only
// `reactions.like`, so a missing field rendered as 0 even though the
// database count had correctly increased (screenshot: 5 likes -> 0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { postsFixture, id } from './helpers/quote-posts-api-fixture.js';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

function row(overrides = {}) {
  return {
    id: id(1), user_id: id(2), title: '', description: '', content: 'hi',
    visibility: 'public', is_hidden: false, is_deleted: false,
    publishing_state: 'published', created_at: '2026-10-23T00:00:00Z',
    views: 10, comment_count: 0, like_count: 5, repost_count: 0,
    bookmark_count: 0, share_count: 1,
    profiles: { id: id(2), username: 'archangelstr', display_name: 'Archangel' },
    ...overrides
  };
}

// The exact display expression Home must use (reactions first, likes fallback).
const displayedLikeCount = post => post.reactions?.like ?? post.likes ?? 0;

test('loadPostById (mapPost) carries canonical reactions.like, not only likes', async () => {
  const { api } = postsFixture({ rows: [row()] });
  const fresh = await api.loadPostById(id(1), { requireLive: true });
  assert.equal(fresh.likes, 5);
  assert.equal(fresh.reactions?.like, 5,
    'reloaded post must carry reactions.like or Home renders 0');
  assert.equal(displayedLikeCount(fresh), 5);
});

test('like -> GalleryAPI.changed reload -> merge keeps server count (not 0)', async () => {
  const { api } = postsFixture({ rows: [row()] });
  // Home feed post before tap: 4 likes, then optimistic 5.
  const existing = { id: id(1), likes: 4, reactions: { like: 4 }, likedByMe: false, recTier: 'local' };
  existing.likedByMe = true;
  existing.reactions.like = 5;
  existing.likes = 5;
  assert.equal(displayedLikeCount(existing), 5, 'optimistic count');

  // Background fu-content-change reload after the successful RPC.
  const fresh = await api.loadPostById(id(1), { requireLive: true });
  const merged = Object.assign(existing, fresh);
  assert.equal(merged, existing, 'merge preserves object identity for captured references');
  assert.equal(merged.recTier, 'local', 'merge preserves fields fresh lacks');
  assert.equal(displayedLikeCount(merged), 5, 'count stays at server count after reload');
});

test('unlike reload shows decremented count; bookmark/repost reload keeps like count', async () => {
  const unliked = postsFixture({ rows: [row({ like_count: 4 })] });
  const afterUnlike = await unliked.api.loadPostById(id(1), { requireLive: true });
  assert.equal(displayedLikeCount(afterUnlike), 4);

  for (const overrides of [{ bookmark_count: 1 }, { repost_count: 1 }]) {
    const { api } = postsFixture({ rows: [row(overrides)] });
    const fresh = await api.loadPostById(id(1), { requireLive: true });
    assert.equal(displayedLikeCount(fresh), 5,
      'bookmark/repost-triggered reload must not zero the like count');
  }
});

test('genuine zero likes still displays 0', async () => {
  const { api } = postsFixture({ rows: [row({ like_count: 0 })] });
  const fresh = await api.loadPostById(id(1), { requireLive: true });
  assert.equal(fresh.reactions?.like, 0);
  assert.equal(displayedLikeCount(fresh), 0);
});

test('Home readers fall back to post.likes and handler merges instead of replacing', () => {
  const html = read('index.html');
  // updateReactionsUI, single-post viewer footer, applyLivePostCounts patch.
  assert.match(html, /formatCount\(post\.reactions\?\.like \?\? post\.likes \?\? 0\)/);
  assert.doesNotMatch(html, /formatCount\(post\.reactions\?\.like \|\| 0\)/);
  assert.doesNotMatch(html, /post\.reactions \? post\.reactions\?\.like \|\| 0 : 0/);
  // fu-content-change: merge into existing, keep appData.posts in sync.
  const handler = html.slice(html.indexOf("addEventListener('fu-content-change'"));
  assert.match(handler.slice(0, 900), /Object\.assign\(allPosts\[index\], ?post\)/);
  assert.doesNotMatch(handler.slice(0, 900), /allPosts\[index\]=post/);
  // toggleReaction reconcile sets both fields.
  assert.match(html, /post\.reactions\.like = count;\s*\n\s*post\.likes = count;/);
});

test('Explore and For You sorts tolerate a post without reactions', () => {
  for (const file of ['explore.js', 'foryou.js']) {
    const src = read(file);
    assert.doesNotMatch(src, /(?<!\?)\.reactions\.like/,
      file + ' must not read reactions.like unguarded');
    assert.match(src, /reactions\?\.like \?\? [abp]\.likes \?\? 0/,
      file + ' sort falls back to likes');
  }
});

test('release version pins: 2.5.24 / v91 profile-header-birthday, changed assets precached', () => {
  const sw = read('service-worker.js');
  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1'/);
  for (const asset of ['posts.js', 'explore.js', 'foryou.js']) {
    assert.ok(sw.includes(`./${asset}?v=like-count-fix-v1`), asset + ' precache pin');
  }
  const html = read('index.html');
  for (const asset of ['posts.js', 'explore.js', 'foryou.js']) {
    assert.ok(html.includes(`${asset}?v=like-count-fix-v1`), asset + ' script pin');
  }
  assert.match(read('settings.html'), /fuAppVersionBadge">v2\.5\.24</);
});
