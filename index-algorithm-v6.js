// =====================================================================
// index-algorithm-v6.js
// FreeUpper Ranking Engine — v6.0.0
// =====================================================================
//
// Load AFTER index-algorithm.js (v5). This file wraps v5, preserves its
// public API, and replaces rank() with:
//
//   mixed-candidate friendly scoring
//   + normalised satisfaction rates (not raw popularity counts)
//   + Bayesian smoothing for small samples
//   + MMR diversity re-ranking of the final sequence
//   + deterministic exploration
//   + session-stable snapshots for smooth pagination
//
// It does not fetch posts and does not render HTML. Candidate retrieval
// belongs in posts.js / Supabase; rendering belongs in the feed UI.
//
// Backward-compatible call:
//   FreeUpperAlgorithm.rank(posts, profile, creatorScores)
//
// v6 call:
//   FreeUpperAlgorithm.rank(posts, profile, creatorScores, {
//     viewerId, sessionId, followingIds, blockedIds, hiddenIds, seenIds,
//     sessionTopics, mediaAffinity, excludeOwn
//   })
//
// Optional per-post ranking signals (from post_ranking_stats):
//   post.rankingSignals = {
//     impressions, avgDwellMs, watchCompletionRate, avgWatchRatio,
//     completions, quickSkips, hides, reports,
//     engagement1h, engagement6h,
//     creatorPostCount, creatorFollowerCount, isNewCreator
//   }
//
// =====================================================================

(function (root) {
  'use strict';

  const base = root.FreeUpperAlgorithm || {};

  const CONFIG = {
    VERSION: '6.0.0',
    WEIGHTS: {
      affinity: 35,
      satisfaction: 25,
      freshnessVelocity: 15,
      quality: 10,
      exploration: 10,
      context: 5
    },
    MMR_LAMBDA: 0.78,
    EXPLORATION_EVERY: 7,
    EXPLORATION_SLOT_LIMIT: 35,
    MAX_CREATOR_IN_WINDOW: 2,
    CREATOR_WINDOW: 10,
    // MMR only needs a shortlist per position. This bounds phone CPU
    // when candidate retrieval grows beyond the current feed size.
    MMR_CANDIDATE_LIMIT: 80,
    FRESHNESS_HALF_LIFE_HOURS: 18,
    JITTER_POINTS: 1.5,
    PENALTIES: {
      seenThisSession: 35,
      seenRecently: 12,
      alreadyLiked: 5,
      alreadyBookmarked: 4,
      alreadyReposted: 4,
      ownPost: 18
    },
    RATE_PRIORS: {
      like:     { priorRate: 0.040, priorStrength: 50, saturation: 0.080, weight: 0.08 },
      comment:  { priorRate: 0.008, priorStrength: 50, saturation: 0.020, weight: 0.10 },
      share:    { priorRate: 0.006, priorStrength: 50, saturation: 0.015, weight: 0.15 },
      bookmark: { priorRate: 0.010, priorStrength: 50, saturation: 0.025, weight: 0.12 },
      repost:   { priorRate: 0.005, priorStrength: 50, saturation: 0.012, weight: 0.10 }
    }
  };

  const sessionSeenIds = new Set();

  // -------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------
  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : (fallback || 0);
  }

  function toSet(value) {
    if (!value) return new Set();
    if (value instanceof Set) return value;
    if (Array.isArray(value)) return new Set(value);
    if (typeof value === 'object') return new Set(Object.keys(value).filter(k => value[k]));
    return new Set([value]);
  }

  function hashString(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 4294967295; // 0..1, deterministic
  }

  function ageHours(post, now) {
    const raw = post.timestamp || post.createdAt || post.date || post.created_at;
    const time = raw ? new Date(raw).getTime() : NaN;
    if (!Number.isFinite(time)) return null; // unknown age must not look brand-new
    return Math.max(0, ((now || Date.now()) - time) / 3600000);
  }

  function signalsOf(post) {
    return post.rankingSignals || post.ranking_signals || {};
  }

  function countOf(post, names) {
    for (const name of names) {
      if (post[name] !== undefined && post[name] !== null) {
        if (Array.isArray(post[name])) return post[name].filter(c => c && c.approved !== false).length;
        return Math.max(0, num(post[name]));
      }
    }
    return 0;
  }

  function likeCount(post) {
    if (post.reactions && typeof post.reactions.like === 'number') return Math.max(0, post.reactions.like);
    return countOf(post, ['likes', 'like_count', 'likeCount']);
  }

  function impressionsOf(post) {
    const s = signalsOf(post);
    const explicit = s.impressions ?? post.impressions;
    if (explicit !== undefined && explicit !== null) return Math.max(0, num(explicit));
    // Fallback until impression logging ships: views are exposure, not approval.
    return Math.max(0, num(post.views ?? post.view_count ?? post.viewCount));
  }

  function getTopics(post) {
    if (typeof base.getPostTopics === 'function') {
      try { return base.getPostTopics(post) || []; } catch (_) { /* fall through */ }
    }
    const topics = [];
    if (post.category) topics.push(String(post.category).toLowerCase().trim());
    (Array.isArray(post.tags) ? post.tags : []).forEach(tag => {
      const clean = String(tag).toLowerCase().replace(/^#/, '').trim();
      if (clean && !topics.includes(clean)) topics.push(clean);
    });
    return topics;
  }

  function interestStrength(interests, topic) {
    const entry = interests ? interests[topic] : undefined;
    if (entry === undefined || entry === null) return 0;
    if (typeof entry === 'number') return clamp(entry, 0, 1);
    return clamp(num(entry.strength), 0, 1);
  }

  function creatorScoreOf(creatorScores, userId) {
    if (!creatorScores || !userId) return 0;
    if (typeof creatorScores.get === 'function') return clamp(num(creatorScores.get(userId)), 0, 1);
    return clamp(num(creatorScores[userId]), 0, 1);
  }

  function creatorScoreCount(creatorScores) {
    if (!creatorScores) return 0;
    if (typeof creatorScores.size === 'number') return creatorScores.size;
    return Object.keys(creatorScores).length;
  }

  function bayesianRate(events, impressions, priorRate, priorStrength) {
    const denom = Math.max(0, impressions) + priorStrength;
    if (!denom) return priorRate;
    return clamp((Math.max(0, events) + priorRate * priorStrength) / denom, 0, 1);
  }

  function saturate(rate, saturationPoint) {
    if (!rate) return 0;
    return clamp(rate / (rate + saturationPoint), 0, 1);
  }

  function shrinkRate(rate, impressions, priorRate, priorStrength) {
    const r = rate > 1 ? rate / 100 : rate; // tolerate percentages
    const imp = Math.max(0, impressions);
    return clamp((clamp(r, 0, 1) * imp + priorRate * priorStrength) / (imp + priorStrength), 0, 1);
  }

  function weightedAverage(parts) {
    // parts: [{value: 0..1|null, weight}] — null means unavailable.
    let totalWeight = 0;
    let total = 0;
    parts.forEach(part => {
      if (part.value === null || part.value === undefined || !Number.isFinite(part.value)) return;
      total += clamp(part.value, 0, 1) * part.weight;
      totalWeight += part.weight;
    });
    return totalWeight ? total / totalWeight : null;
  }

  // -------------------------------------------------------------------
  // Score components. Each returns 0..1, or null when unavailable so
  // its weight can be redistributed instead of silently scoring zero.
  // -------------------------------------------------------------------
  function affinityComponent(post, profile, creatorScores, options) {
    const interests = (profile && profile.interests) || {};
    const followingIds = toSet(options.followingIds);
    const hasSignal =
      Object.keys(interests).length > 0 ||
      creatorScoreCount(creatorScores) > 0 ||
      followingIds.size > 0 ||
      post.isFollowing === true ||
      !!(post.profile && post.profile.isFollowing);

    if (!hasSignal) return null;

    const topics = getTopics(post);
    let topicAffinity = null;
    if (Object.keys(interests).length > 0) {
      if (!topics.length) {
        topicAffinity = 0.15; // unknown topic: weak, not zero
      } else {
        const strengths = topics.map(t => interestStrength(interests, t));
        const strongest = Math.max.apply(null, strengths);
        const mean = strengths.reduce((a, b) => a + b, 0) / strengths.length;
        topicAffinity = 0.65 * strongest + 0.35 * mean;
      }
    }

    const creatorAffinity = creatorScoreCount(creatorScores) > 0
      ? creatorScoreOf(creatorScores, post.user_id)
      : null;

    const isFollowing = followingIds.has(post.user_id) || post.isFollowing === true ||
      !!(post.profile && post.profile.isFollowing);
    const followingAffinity = (followingIds.size > 0 || post.isFollowing !== undefined)
      ? (isFollowing ? 1 : 0.12)
      : null;

    return weightedAverage([
      { value: topicAffinity, weight: 0.55 },
      { value: creatorAffinity, weight: 0.25 },
      { value: followingAffinity, weight: 0.20 }
    ]);
  }

  function satisfactionComponent(post) {
    const s = signalsOf(post);
    const impressions = impressionsOf(post);
    const counts = {
      like: likeCount(post),
      comment: countOf(post, ['comments', 'comment_count', 'commentCount']),
      share: countOf(post, ['shareCount', 'share_count', 'shares']),
      bookmark: countOf(post, ['bookmarkCount', 'bookmark_count', 'bookmarks']),
      repost: countOf(post, ['repostCount', 'repost_count', 'reposts'])
    };
    const positiveEvents = counts.like + counts.comment + counts.share + counts.bookmark + counts.repost;
    const denominator = Math.max(impressions, positiveEvents);

    const parts = [];

    // Watch completion / ratio: strongest satisfaction evidence.
    const completionRate = s.watchCompletionRate ?? s.completionRate ??
      (s.completions !== undefined && impressions > 0 ? num(s.completions) / impressions : undefined);
    if (completionRate !== undefined && completionRate !== null) {
      parts.push({ value: shrinkRate(num(completionRate), impressions, 0.35, 30), weight: 0.30 });
    } else if (s.avgWatchRatio !== undefined && s.avgWatchRatio !== null) {
      parts.push({ value: shrinkRate(num(s.avgWatchRatio), impressions, 0.35, 30), weight: 0.30 });
    }

    // Dwell, normalised by media type.
    let avgDwellMs = s.avgDwellMs ?? s.averageDwellMs;
    if ((avgDwellMs === undefined || avgDwellMs === null) && s.dwellMsTotal !== undefined && impressions > 0) {
      avgDwellMs = num(s.dwellMsTotal) / impressions;
    }
    if (avgDwellMs !== undefined && avgDwellMs !== null) {
      const scale = post.mediaType === 'video' ? 9000 : 5500;
      parts.push({ value: 1 - Math.exp(-Math.max(0, num(avgDwellMs)) / scale), weight: 0.15 });
    }

    // Engagement rates. A brand-new post with no exposure has no
    // satisfaction evidence yet; exploration handles its first chance.
    if (denominator > 0) {
      Object.keys(CONFIG.RATE_PRIORS).forEach(key => {
        const prior = CONFIG.RATE_PRIORS[key];
        const rate = bayesianRate(counts[key], denominator, prior.priorRate, prior.priorStrength);
        parts.push({ value: saturate(rate, prior.saturation), weight: prior.weight });
      });
    }

    return weightedAverage(parts);
  }

  function freshnessVelocityComponent(post, options) {
    const s = signalsOf(post);
    const hours = ageHours(post, options.now);
    const freshness = hours === null
      ? 0.25
      : 1 / Math.pow(1 + hours / CONFIG.FRESHNESS_HALF_LIFE_HOURS, 0.7);

    let velocity = null;
    if (s.velocityScore !== undefined && s.velocityScore !== null) {
      velocity = clamp(num(s.velocityScore), 0, 1);
    } else if (s.engagement1h !== undefined || s.engagement6h !== undefined) {
      const perHour1 = num(s.engagement1h);
      const perHour6 = num(s.engagement6h) / 6;
      const v1 = Math.log1p(Math.max(0, perHour1)) / Math.log1p(100);
      const v6 = Math.log1p(Math.max(0, perHour6)) / Math.log1p(100);
      velocity = clamp(0.7 * v1 + 0.3 * v6, 0, 1);
    }

    return weightedAverage([
      { value: freshness, weight: 0.65 },
      { value: velocity, weight: 0.35 }
    ]);
  }

  function qualityComponent(post) {
    const s = signalsOf(post);
    const impressions = impressionsOf(post);
    let quality = 0.58; // neutral prior when there is no evidence

    if (impressions > 0) {
      const hideRate = bayesianRate(num(s.hides ?? post.hideCount), impressions, 0.002, 100);
      const reportRate = bayesianRate(num(s.reports ?? post.reportCount), impressions, 0.001, 100);
      const skipRate = bayesianRate(num(s.quickSkips), impressions, 0.25, 50);
      quality -= saturate(hideRate, 0.02) * 0.35;
      quality -= saturate(reportRate, 0.01) * 0.45;
      if (s.quickSkips !== undefined) quality -= saturate(skipRate, 0.45) * 0.18;
    }

    const completion = s.watchCompletionRate ?? s.avgWatchRatio;
    if (completion !== undefined && completion !== null) {
      quality += (shrinkRate(num(completion), impressions, 0.35, 30) - 0.35) * 0.18;
    }

    if (post.profile && (post.profile.verified || post.profile.verified_status === 'verified')) {
      quality += 0.03; // small trust signal only
    }

    return clamp(quality, 0, 1);
  }

  function explorationComponent(post, options) {
    const s = signalsOf(post);
    const impressions = impressionsOf(post);
    const uncertainty = 1 / Math.sqrt(1 + impressions / 25);

    const hours = ageHours(post, options.now);
    const newness = hours === null ? 0.25 : Math.exp(-hours / 72);

    let smallCreator = null;
    if (s.isNewCreator !== undefined) smallCreator = s.isNewCreator ? 1 : 0.25;
    else if (s.creatorPostCount !== undefined) smallCreator = 1 / Math.sqrt(1 + num(s.creatorPostCount) / 10);
    else if (s.creatorFollowerCount !== undefined) smallCreator = 1 / Math.sqrt(1 + num(s.creatorFollowerCount) / 500);

    return weightedAverage([
      { value: uncertainty, weight: 0.55 },
      { value: newness, weight: 0.20 },
      { value: smallCreator, weight: 0.25 }
    ]);
  }

  function contextComponent(post, options) {
    const parts = [];

    const sessionTopics = options.sessionTopics || {};
    const sessionTopicNames = Array.isArray(sessionTopics) ? sessionTopics : Object.keys(sessionTopics);
    if (sessionTopicNames.length) {
      const topics = getTopics(post);
      const overlap = topics.filter(t => sessionTopicNames.includes(t));
      const strength = overlap.length
        ? Math.max.apply(null, overlap.map(t => Array.isArray(sessionTopics) ? 0.8 : clamp(num(sessionTopics[t], 0.8), 0, 1)))
        : 0.1;
      parts.push({ value: strength, weight: 0.55 });
    }

    if (options.mediaAffinity && post.mediaType && options.mediaAffinity[post.mediaType] !== undefined) {
      parts.push({ value: clamp(num(options.mediaAffinity[post.mediaType]), 0, 1), weight: 0.25 });
    }

    // Location blend: locked first-signup (home) location + currently
    // detected session location, matched only against the author's
    // public display location. Other users' private home location is
    // never available to the client; server candidate pools remain
    // future work.
    const viewerLocations = options.viewerLocations || {};
    const authorCode = post.profile && post.profile.profile_country_code;
    const authorRegion = post.profile && post.profile.profile_region;
    const matchLocation = (loc) => {
      if (!loc || !loc.countryCode || !authorCode) return null;
      if (String(authorCode).toUpperCase() !== String(loc.countryCode).toUpperCase()) return 0.08;
      if (loc.region && authorRegion &&
          String(authorRegion).toLowerCase() === String(loc.region).toLowerCase()) return 1;
      return 0.72;
    };
    const homeMatch = matchLocation(viewerLocations.home);
    const currentMatch = matchLocation(viewerLocations.current);
    const locationMatches = [homeMatch, currentMatch].filter(v => v !== null);
    if (locationMatches.length) {
      // Blend, not replace: travelling mixes current-location posts in
      // alongside home-location posts.
      const blended = locationMatches.length === 2
        ? 0.55 * Math.max(homeMatch, currentMatch) + 0.45 * Math.min(homeMatch, currentMatch)
        : locationMatches[0];
      parts.push({ value: blended, weight: 0.45 });
    }

    if (post.repostByFollowing !== undefined) {
      parts.push({ value: post.repostByFollowing ? 1 : 0.2, weight: 0.20 });
    } else if (Array.isArray(post.candidateSources) && post.candidateSources.includes('following')) {
      parts.push({ value: 0.85, weight: 0.20 });
    }

    return weightedAverage(parts);
  }

  function penaltiesFor(post, options) {
    const penalties = [];
    const seenIds = toSet(options.seenIds);
    const recentlySeenIds = toSet(options.recentlySeenIds);

    if (sessionSeenIds.has(post.id) || seenIds.has(post.id) ||
        (typeof base.hasSeen === 'function' && base.hasSeen(post.id))) {
      penalties.push({ name: 'seenThisSession', points: CONFIG.PENALTIES.seenThisSession });
    } else if (recentlySeenIds.has(post.id)) {
      penalties.push({ name: 'seenRecently', points: CONFIG.PENALTIES.seenRecently });
    }
    if (post.likedByMe) penalties.push({ name: 'alreadyLiked', points: CONFIG.PENALTIES.alreadyLiked });
    if (post.bookmarkedByMe) penalties.push({ name: 'alreadyBookmarked', points: CONFIG.PENALTIES.alreadyBookmarked });
    if (post.myRepost) penalties.push({ name: 'alreadyReposted', points: CONFIG.PENALTIES.alreadyReposted });
    if (options.viewerId && post.user_id === options.viewerId) {
      penalties.push({ name: 'ownPost', points: CONFIG.PENALTIES.ownPost });
    }
    return penalties;
  }

  function reasonsFor(post, components, options) {
    const reasons = [];
    const followingIds = toSet(options.followingIds);
    if (followingIds.has(post.user_id)) reasons.push('From someone you follow');
    if (components.affinity !== null && components.affinity >= 0.65) reasons.push('Matches your interests');
    if (components.satisfaction !== null && components.satisfaction >= 0.65) reasons.push('People finish and share this');
    if (components.freshnessVelocity >= 0.75) reasons.push('Fresh and gaining attention');
    if (components.exploration >= 0.7) reasons.push('New creator to discover');
    if (Array.isArray(post.candidateSources) && post.candidateSources.includes('exploration') && !reasons.length) {
      reasons.push('Suggested to explore');
    }
    if (!reasons.length) reasons.push('Suggested for you');
    return reasons;
  }

  // -------------------------------------------------------------------
  // Scoring
  // -------------------------------------------------------------------
  function scorePost(post, profile, creatorScores, options) {
    options = options || {};
    if (!post || !post.id || post.is_hidden || post.isDeleted || post.is_deleted) {
      return { post, score: -Infinity, components: {}, penalties: [], reasons: [], eligible: false };
    }
    if (toSet(options.blockedIds).has(post.user_id) || toSet(options.hiddenIds).has(post.id)) {
      return { post, score: -Infinity, components: {}, penalties: [], reasons: [], eligible: false };
    }
    if (options.excludeOwn && options.viewerId && post.user_id === options.viewerId) {
      return { post, score: -Infinity, components: {}, penalties: [], reasons: [], eligible: false };
    }

    const components = {
      affinity: affinityComponent(post, profile, creatorScores, options),
      satisfaction: satisfactionComponent(post),
      freshnessVelocity: freshnessVelocityComponent(post, options),
      quality: qualityComponent(post),
      exploration: explorationComponent(post, options),
      context: contextComponent(post, options)
    };

    // Renormalise weights over available components (cold-start safe).
    let availableWeight = 0;
    let weighted = 0;
    Object.keys(CONFIG.WEIGHTS).forEach(key => {
      if (components[key] === null || components[key] === undefined) return;
      availableWeight += CONFIG.WEIGHTS[key];
      weighted += components[key] * CONFIG.WEIGHTS[key];
    });
    let score = availableWeight ? (weighted / availableWeight) * 100 : 0;

    // Deterministic tie-breaking exploration: stable within a session,
    // different across sessions. Never Math.random() during ranking.
    const jitter = (hashString((options.sessionId || 'default') + ':' + post.id) - 0.5) * 2 * CONFIG.JITTER_POINTS;
    score += jitter;

    const penalties = penaltiesFor(post, options);
    penalties.forEach(p => { score -= p.points; });
    score = clamp(score, 0, 100);

    const reasons = reasonsFor(post, components, options);
    const topics = getTopics(post);
    return {
      post,
      score,
      components,
      penalties,
      jitter,
      reasons,
      topics,
      topicSet: new Set(topics),
      eligible: true
    };
  }

  function explain(post, profile, creatorScores, options) {
    const result = scorePost(post, profile, creatorScores, options || {});
    return {
      version: CONFIG.VERSION,
      eligible: result.eligible,
      finalScore: result.score,
      components: result.components,
      weights: CONFIG.WEIGHTS,
      penalties: result.penalties,
      jitter: result.jitter,
      topics: result.topics || getTopics(post),
      candidateSources: post.candidateSources || [],
      denominator: impressionsOf(post) > 0 && signalsOf(post).impressions === undefined
        ? 'views (fallback until impression logging ships)'
        : 'impressions',
      reasons: result.reasons
    };
  }

  // -------------------------------------------------------------------
  // MMR diversity re-ranking
  // -------------------------------------------------------------------
  function similarity(a, b) {
    let sim = 0;
    if (a.post.user_id && a.post.user_id === b.post.user_id) sim += 0.55;

    const aTopics = a.topicSet || new Set(a.topics || []);
    const bTopics = b.topicSet || new Set(b.topics || []);
    if (aTopics.size && bTopics.size) {
      let intersection = 0;
      const smaller = aTopics.size <= bTopics.size ? aTopics : bTopics;
      const larger = smaller === aTopics ? bTopics : aTopics;
      smaller.forEach(topic => { if (larger.has(topic)) intersection += 1; });
      const union = aTopics.size + bTopics.size - intersection;
      sim += 0.30 * (intersection / union);
    }

    if (a.post.sound_id && a.post.sound_id === b.post.sound_id) sim += 0.15;
    if (a.post.mediaType && a.post.mediaType === b.post.mediaType) sim += 0.08;
    return clamp(sim, 0, 1);
  }

  function mmrRank(scored, options) {
    const lambda = options.mmrLambda !== undefined ? clamp(num(options.mmrLambda), 0, 1) : CONFIG.MMR_LAMBDA;
    const candidateLimit = Math.max(1, Math.floor(num(options.mmrCandidateLimit, CONFIG.MMR_CANDIDATE_LIMIT)));
    // Score order is the shortlist order; MMR then chooses for diversity
    // inside that shortlist instead of scanning every candidate at
    // every position.
    const remaining = scored.slice().sort((a, b) => b.score - a.score);
    const selected = [];
    const remainingByCreator = new Map();
    remaining.forEach(entry => {
      const creator = entry.post.user_id || '__unknown__';
      remainingByCreator.set(creator, (remainingByCreator.get(creator) || 0) + 1);
    });

    while (remaining.length) {
      const position = selected.length;
      const explorationSlot =
        position > 0 &&
        position < CONFIG.EXPLORATION_SLOT_LIMIT &&
        (position + 1) % CONFIG.EXPLORATION_EVERY === 0;

      // Dominant-creator lookahead: if one creator has more posts left
      // than all other creators combined, those posts must start being
      // interleaved now or adjacency becomes unavoidable later.
      let dominantCreator = null;
      let dominantCount = 0;
      remainingByCreator.forEach((count, creator) => {
        if (count > dominantCount) { dominantCount = count; dominantCreator = creator; }
      });
      const lastCreator = selected.length ? selected[selected.length - 1].post.user_id : null;
      const urgentDominant =
        dominantCreator !== null &&
        dominantCreator !== lastCreator &&
        dominantCount >= (remaining.length - dominantCount) + 1;

      let pool = remaining.slice(0, candidateLimit);
      if (urgentDominant) {
        pool = remaining
          .filter(entry => (entry.post.user_id || '__unknown__') === dominantCreator)
          .slice(0, candidateLimit);
      } else if (explorationSlot) {
        const qualifying = remaining.filter(entry =>
          entry.components.exploration >= 0.55 && entry.score >= 35);
        if (qualifying.length) pool = qualifying.slice(0, candidateLimit);
      }

      // Hard adjacency guardrail: never place the same creator twice in
      // a row while any other creator remains available.
      if (selected.length) {
        const nonAdjacent = pool.filter(entry => entry.post.user_id !== lastCreator);
        if (nonAdjacent.length) {
          pool = nonAdjacent;
        } else {
          // An exploration slot must not force an adjacent repeat when
          // another creator is available outside the qualifying pool.
          const fallback = remaining
            .filter(entry => entry.post.user_id !== lastCreator)
            .slice(0, candidateLimit);
          if (fallback.length) pool = fallback;
        }
      }

      // Only the latest picks matter for diversity. Computing these once
      // per position keeps ranking O(n^2) instead of O(n^3).
      const recent = selected.slice(-(CONFIG.CREATOR_WINDOW - 1));
      const recentCounts = new Map();
      recent.forEach(entry => {
        const creator = entry.post.user_id || '__unknown__';
        recentCounts.set(creator, (recentCounts.get(creator) || 0) + 1);
      });
      const recentCount = entry => recentCounts.get(entry.post.user_id || '__unknown__') || 0;
      const allBreakWindow = pool.every(entry => recentCount(entry) >= CONFIG.MAX_CREATOR_IN_WINDOW);

      let best = null;
      let bestObjective = -Infinity;

      pool.forEach(entry => {
        // Creator-window guardrail, relaxed only if every candidate breaks it.
        const breaksWindow = recentCount(entry) >= CONFIG.MAX_CREATOR_IN_WINDOW;
        if (breaksWindow && !allBreakWindow && !urgentDominant) return;

        const maxSimilarity = selected.length
          ? Math.max.apply(null, recent.map(s => similarity(entry, s)))
          : 0;
        let objective = lambda * (entry.score / 100) - (1 - lambda) * maxSimilarity;

        if (selected.length && selected[selected.length - 1].post.user_id === entry.post.user_id) {
          objective -= 0.18; // avoid adjacent same-creator posts
        }

        if (objective > bestObjective ||
            (objective === bestObjective && best && entry.score > best.score)) {
          best = entry;
          bestObjective = objective;
        }
      });

      if (!best) best = remaining[0];
      selected.push(best);
      remaining.splice(remaining.indexOf(best), 1);
      const bestCreator = best.post.user_id || '__unknown__';
      remainingByCreator.set(bestCreator, (remainingByCreator.get(bestCreator) || 1) - 1);
    }

    return selected;
  }

  function rankDetailed(posts, profile, creatorScores, options) {
    options = options || {};
    if (!Array.isArray(posts) || !posts.length) return [];

    // Dedupe defensively: retrieval pools may overlap.
    const byId = new Map();
    posts.forEach(post => {
      if (post && post.id && !byId.has(post.id)) byId.set(post.id, post);
    });

    const scored = [...byId.values()]
      .map(post => scorePost(post, profile, creatorScores, options))
      .filter(entry => entry.eligible && entry.score !== -Infinity);

    const ranked = mmrRank(scored, options);

    if (options.annotate !== false) {
      ranked.forEach((entry, index) => {
        entry.post.algorithmScore = Math.round(entry.score * 10) / 10;
        entry.post.recommendationReason = entry.reasons[0] || null;
        entry.post.algorithmExplanation = {
          version: CONFIG.VERSION,
          position: index,
          components: entry.components,
          penalties: entry.penalties,
          reasons: entry.reasons
        };
      });
    }

    return ranked;
  }

  function rank(posts, profile, creatorScores, options) {
    return rankDetailed(posts, profile, creatorScores, options).map(entry => entry.post);
  }

  // -------------------------------------------------------------------
  // Candidate pool merging
  // pools: { fresh: [...], following: [...], interest: [...], exploration: [...] }
  //     or [{ source: 'fresh', posts: [...] }, ...]
  // quotas: optional { fresh: 120, following: 75, ... } maximums for the
  // first pass; unused quota is filled from overflow so the pool stays full.
  // -------------------------------------------------------------------
  function mergeCandidatePools(pools, quotas, limit) {
    const entries = Array.isArray(pools)
      ? pools.map(p => [p.source || 'unknown', p.posts || []])
      : Object.keys(pools || {}).map(source => [source, pools[source] || []]);

    const byId = new Map();
    const overflow = [];

    function add(post, source, enforceQuota, counts) {
      if (!post || !post.id) return;
      const existing = byId.get(post.id);
      if (existing) {
        existing.candidateSources = [...new Set([...(existing.candidateSources || []), source])];
        return;
      }
      if (enforceQuota && quotas && quotas[source] !== undefined && counts[source] >= quotas[source]) {
        overflow.push([post, source]);
        return;
      }
      post.candidateSources = [...new Set([...(post.candidateSources || []), source])];
      byId.set(post.id, post);
      counts[source] = (counts[source] || 0) + 1;
    }

    const counts = {};
    entries.forEach(([source, posts]) => posts.forEach(post => add(post, source, true, counts)));

    const max = limit || Infinity;
    overflow.forEach(([post, source]) => {
      // Always merge source metadata for an already-kept post, even
      // when the pool is full; only new posts are subject to the limit.
      if (byId.has(post.id) || byId.size < max) add(post, source, false, counts);
    });

    return [...byId.values()].slice(0, max);
  }

  // -------------------------------------------------------------------
  // Session-stable snapshots: visible posts never move.
  // -------------------------------------------------------------------
  function createSnapshot(posts, profile, creatorScores, options) {
    options = options || {};
    const ranked = rank(posts, profile, creatorScores, options);
    return {
      id: 'feed-' + Math.round(hashString((options.sessionId || 'default') + ':' + Date.now()) * 1e9).toString(36),
      sessionId: options.sessionId || null,
      createdAt: new Date(options.now || Date.now()).toISOString(),
      posts: ranked.slice(),
      postIds: ranked.map(p => p.id)
    };
  }

  function getSnapshotPage(snapshot, cursor, pageSize) {
    const start = Math.max(0, Math.floor(num(cursor)));
    const size = Math.max(1, Math.floor(num(pageSize, 5)) || 5);
    const posts = snapshot.posts.slice(start, start + size);
    const nextCursor = start + posts.length;
    return {
      posts,
      cursor: start,
      nextCursor,
      hasMore: nextCursor < snapshot.posts.length
    };
  }

  function appendToSnapshot(snapshot, newPosts, profile, creatorScores, options) {
    const existingIds = new Set(snapshot.postIds);
    const fresh = (newPosts || []).filter(post => post && post.id && !existingIds.has(post.id));
    const rankedFresh = rank(fresh, profile, creatorScores, options || {});
    snapshot.posts.push.apply(snapshot.posts, rankedFresh);
    snapshot.postIds.push.apply(snapshot.postIds, rankedFresh.map(p => p.id));
    return rankedFresh;
  }

  // -------------------------------------------------------------------
  // Seen tracking + learning: delegate to v5 where possible.
  // -------------------------------------------------------------------
  function markSeen(postId) {
    if (!postId) return;
    sessionSeenIds.add(postId);
    if (sessionSeenIds.size > 3000) {
      sessionSeenIds.delete(sessionSeenIds.values().next().value);
    }
    if (typeof base.markSeen === 'function') base.markSeen(postId);
  }

  function markManySeen(ids) {
    (ids || []).forEach(markSeen);
  }

  function hasSeen(postId) {
    return sessionSeenIds.has(postId) ||
      (typeof base.hasSeen === 'function' && base.hasSeen(postId));
  }

  function resetSeen() {
    sessionSeenIds.clear();
    if (typeof base.resetSeen === 'function') base.resetSeen();
  }

  const api = Object.assign({}, base, {
    CONFIG,
    version: CONFIG.VERSION,
    rank,
    rankDetailed,
    scorePost,
    explain,
    mergeCandidatePools,
    createSnapshot,
    getSnapshotPage,
    appendToSnapshot,
    markSeen,
    markManySeen,
    hasSeen,
    resetSeen,
    // Preserved from v5 when present; harmless fallbacks otherwise.
    getPostTopics: base.getPostTopics || getTopics,
    inferTopicsFromText: base.inferTopicsFromText || function () { return []; },
    updateInterests: base.updateInterests || function (interests) { return interests || {}; },
    updateCreatorScore: base.updateCreatorScore || function (scores) { return scores || new Map(); }
  });

  root.FreeUpperAlgorithmV6 = api;
  root.FreeUpperAlgorithm = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
