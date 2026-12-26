import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const HOUR = 3600000;

function loadAlgorithm() {
  const window = { console };
  const context = vm.createContext({ window, console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON });

  // Load v5 first when available, exactly as the browser would.
  const v5Candidates = [
    path.join(__dirname, '..', 'index-algorithm.js')
  ];
  const v5Path = v5Candidates.find(p => fs.existsSync(p));
  if (v5Path) {
    vm.runInContext(fs.readFileSync(v5Path, 'utf8'), context, { filename: 'index-algorithm.js' });
  }

  const v6Path = path.join(__dirname, '..', 'index-algorithm-v6.js');
  vm.runInContext(fs.readFileSync(v6Path, 'utf8'), context, { filename: 'index-algorithm-v6.js' });
  return window.FreeUpperAlgorithm;
}

const Algorithm = loadAlgorithm();

let seq = 0;
function post(overrides = {}) {
  seq += 1;
  return Object.assign({
    id: 'post-' + seq,
    user_id: 'creator-' + seq,
    title: 'Music performance',
    content: 'A music performance',
    description: '',
    category: 'music',
    tags: ['music'],
    mediaType: 'video',
    timestamp: new Date(NOW - 6 * HOUR).toISOString(),
    views: 1000,
    likes: 50,
    comments: 5,
    shareCount: 5,
    bookmarkCount: 5,
    repostCount: 2,
    profile: { is_private: false, verified_status: 'none' }
  }, overrides);
}

function clone(posts) {
  return JSON.parse(JSON.stringify(posts));
}

const profile = { interests: { music: { sources: ['onboarding'], strength: 0.9 } } };
const options = { now: NOW, sessionId: 'test-session', viewerId: 'viewer-1' };

test('v6 preserves the v5 public API', () => {
  assert.equal(typeof Algorithm.rank, 'function');
  assert.equal(typeof Algorithm.explain, 'function');
  assert.equal(typeof Algorithm.updateInterests, 'function');
  assert.equal(typeof Algorithm.updateCreatorScore, 'function');
  assert.equal(typeof Algorithm.markSeen, 'function');
  assert.match(Algorithm.version, /^6\./);
});

test('satisfaction rate beats raw popularity', () => {
  const viralButWeak = post({
    id: 'viral-weak', user_id: 'big-creator',
    views: 100000, likes: 1000, comments: 100, shareCount: 100, bookmarkCount: 100, repostCount: 50,
    rankingSignals: { impressions: 100000, watchCompletionRate: 0.10, avgDwellMs: 1200, quickSkips: 60000 }
  });
  const smallerButLoved = post({
    id: 'smaller-loved', user_id: 'small-creator',
    views: 1000, likes: 220, comments: 45, shareCount: 85, bookmarkCount: 65, repostCount: 30,
    rankingSignals: { impressions: 1000, watchCompletionRate: 0.85, avgDwellMs: 14000, quickSkips: 60 }
  });

  const ranked = Algorithm.rank(clone([viralButWeak, smallerButLoved]), profile, new Map(), options);
  assert.equal(ranked[0].id, 'smaller-loved');
});

test('Bayesian smoothing stops one like looking perfect', () => {
  const tiny = post({
    id: 'tiny', views: 1, likes: 1, comments: 0, shareCount: 0, bookmarkCount: 0, repostCount: 0,
    rankingSignals: { impressions: 1 }
  });
  const proven = post({
    id: 'proven', views: 1000, likes: 300, comments: 40, shareCount: 60, bookmarkCount: 50, repostCount: 20,
    rankingSignals: { impressions: 1000, watchCompletionRate: 0.8, avgDwellMs: 12000 }
  });

  const tinyExplain = Algorithm.explain(clone([tiny])[0], profile, new Map(), options);
  const provenExplain = Algorithm.explain(clone([proven])[0], profile, new Map(), options);
  assert.ok(provenExplain.components.satisfaction > tinyExplain.components.satisfaction);
});

test('MMR prevents one creator flooding the final sequence', () => {
  const posts = [];
  for (let i = 0; i < 5; i++) {
    posts.push(post({
      id: 'same-' + i, user_id: 'same-creator',
      views: 5000, likes: 600, comments: 60, shareCount: 80, bookmarkCount: 70, repostCount: 30,
      rankingSignals: { impressions: 5000, watchCompletionRate: 0.8, avgDwellMs: 12000 }
    }));
  }
  const topics = ['comedy', 'sports', 'food_drink', 'travel', 'gaming'];
  topics.forEach((topic, i) => {
    posts.push(post({
      id: 'other-' + i, user_id: 'other-creator-' + i,
      title: topic, content: topic, category: topic, tags: [topic],
      views: 5000, likes: 520, comments: 50, shareCount: 70, bookmarkCount: 60, repostCount: 25,
      rankingSignals: { impressions: 5000, watchCompletionRate: 0.76, avgDwellMs: 11000 }
    }));
  });

  const ranked = Algorithm.rank(clone(posts), profile, new Map(), options);
  const firstFiveCreators = ranked.slice(0, 5).map(p => p.user_id);
  assert.ok(firstFiveCreators.filter(id => id === 'same-creator').length <= 2,
    'first five should contain at most two posts from the flooding creator: ' + firstFiveCreators.join(','));
  for (let i = 1; i < ranked.length; i++) {
    assert.notEqual(ranked[i].user_id, ranked[i - 1].user_id, 'adjacent posts should not share a creator');
  }
});

test('cold start redistributes affinity weight instead of scoring zero', () => {
  const fresh = post({ id: 'cold-fresh', timestamp: new Date(NOW - HOUR).toISOString() });
  const explanation = Algorithm.explain(clone([fresh])[0], { interests: {} }, new Map(), options);
  assert.equal(explanation.components.affinity, null);
  assert.ok(explanation.finalScore > 30);
});

test('seen, blocked, hidden, and own posts are handled explicitly', () => {
  const seen = post({ id: 'seen-one' });
  const unseen = post({ id: 'unseen-one' });
  const ranked = Algorithm.rank(clone([seen, unseen]), profile, new Map(),
    Object.assign({}, options, { seenIds: ['seen-one'] }));
  assert.equal(ranked[0].id, 'unseen-one');

  const blocked = post({ id: 'blocked-one', user_id: 'blocked-creator' });
  const hidden = post({ id: 'hidden-one' });
  const own = post({ id: 'own-one', user_id: 'viewer-1' });
  const filtered = Algorithm.rank(clone([blocked, hidden, own, unseen]), profile, new Map(),
    Object.assign({}, options, { blockedIds: ['blocked-creator'], hiddenIds: ['hidden-one'], excludeOwn: true }));
  assert.deepEqual([...filtered.map(p => p.id)], ['unseen-one']);
});

test('ranking is deterministic inside a session', () => {
  const posts = Array.from({ length: 12 }, (_, i) => post({
    id: 'det-' + i,
    views: 500 + i * 100,
    likes: 40 + i * 7,
    rankingSignals: { impressions: 500 + i * 100, watchCompletionRate: 0.4 + i * 0.02, avgDwellMs: 5000 + i * 300 }
  }));
  const first = Algorithm.rank(clone(posts), profile, new Map(), options).map(p => p.id);
  const second = Algorithm.rank(clone(posts), profile, new Map(), options).map(p => p.id);
  assert.deepEqual(first, second);
});

test('snapshot pagination is stable and appends never move existing posts', () => {
  const posts = Array.from({ length: 10 }, (_, i) => post({ id: 'snap-' + i, likes: 30 + i * 10 }));
  const snapshot = Algorithm.createSnapshot(clone(posts), profile, new Map(), options);
  const before = snapshot.postIds.slice();

  const page1 = Algorithm.getSnapshotPage(snapshot, 0, 5);
  assert.equal(page1.posts.length, 5);
  assert.equal(page1.hasMore, true);

  const added = Algorithm.appendToSnapshot(
    snapshot,
    clone([post({ id: 'snap-new', likes: 9999 }), post({ id: before[0], likes: 9999 })]),
    profile, new Map(), options
  );

  assert.deepEqual([...snapshot.postIds.slice(0, before.length)], [...before], 'existing order must not move');
  assert.deepEqual([...added.map(p => p.id)], ['snap-new'], 'duplicates must not be appended twice');
});

test('candidate pools merge, dedupe, keep sources, and respect quotas', () => {
  const a = post({ id: 'pool-a' });
  const b = post({ id: 'pool-b' });
  const c = post({ id: 'pool-c' });
  const d = post({ id: 'pool-d' });

  const merged = Algorithm.mergeCandidatePools(
    { fresh: clone([a, b]), following: clone([b, c]), exploration: clone([d]) },
    { fresh: 1, following: 2, exploration: 1 },
    4
  );

  assert.equal(merged.length, 4);
  const mergedB = merged.find(p => p.id === 'pool-b');
  assert.deepEqual([...mergedB.candidateSources].sort(), ['following', 'fresh']);
});

test('an exploration post gets a slot in the first seven', () => {
  const strong = Array.from({ length: 9 }, (_, i) => post({
    id: 'strong-' + i,
    user_id: 'strong-creator-' + i,
    category: ['music', 'comedy', 'sports', 'travel', 'gaming', 'food_drink', 'education', 'fashion_beauty', 'movies_tv'][i],
    tags: [],
    title: 'Strong post ' + i,
    content: 'Strong post ' + i,
    timestamp: new Date(NOW - 30 * HOUR).toISOString(),
    views: 20000, likes: 3000, comments: 300, shareCount: 500, bookmarkCount: 400, repostCount: 200,
    rankingSignals: { impressions: 20000, watchCompletionRate: 0.82, avgDwellMs: 13000 }
  }));
  const newcomer = post({
    id: 'newcomer', user_id: 'new-creator',
    timestamp: new Date(NOW - 2 * HOUR).toISOString(),
    views: 12, likes: 3, comments: 1, shareCount: 1, bookmarkCount: 1, repostCount: 0,
    rankingSignals: { impressions: 12, isNewCreator: true, creatorPostCount: 1 }
  });

  const ranked = Algorithm.rank(clone([...strong, newcomer]), profile, new Map(), options);
  const position = ranked.findIndex(p => p.id === 'newcomer');
  assert.ok(position >= 0 && position < 7, 'newcomer should appear in first seven, got position ' + position);
});


test('v6 is wired into the home feed in load order', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const v5At = html.indexOf('src="index-algorithm.js"');
  const v6At = html.indexOf('src="index-algorithm-v6.js?v=algorithm-v6"');
  const feedAt = html.indexOf('src="index-feed.js"');
  assert.ok(v5At >= 0 && v6At > v5At && feedAt > v6At,
    'index-algorithm-v6.js must load after v5 and before index-feed.js');

  const forYou = fs.readFileSync(path.join(__dirname, '..', 'foryou.js'), 'utf8');
  assert.match(forYou, /createSnapshot/);
  assert.match(forYou, /appendToSnapshot/);
  assert.match(forYou, /followingIds/);

  const feed = fs.readFileSync(path.join(__dirname, '..', 'index-feed.js'), 'utf8');
  assert.match(feed, /createSnapshot/);
  assert.match(feed, /appendToSnapshot/);
  assert.match(feed, /getRankingOptions/);
});
