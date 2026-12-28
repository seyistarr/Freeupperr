// =====================================================================
// impression-reporter.js — Recommendation Engine Phase 1
// =====================================================================
// Queues post impression events (rendered / seen / opened / engaged)
// and batches them to the record_impressions() RPC, which validates
// delivery/readability/engagement corroboration, deduplicates
// (client_event_id), rate-limits and materializes user_seen_posts
// server-side. Seen exclusion is enforced by get_home_candidates();
// this file only reports.
//
// Account binding: queues are stored PER AUTHENTICATED USER
// (freeupper_impression_queue_v2:<userId>). Events are only ever
// uploaded under the account that generated them: flush re-checks the
// live session user against the queue owner and parks the queue
// (never sends it) on mismatch. On logout/account switch the previous
// account's queue stays parked under its own key until that account
// signs in again. The pre-fix browser-global queue key is deleted
// unattributed — its events cannot be safely assigned to an account.
//
// Privacy: events carry post id, surface, kind, action, dwell and
// position — never location, DOB, or any private signal. Guests are
// not logged server-side (no auth session → events dropped, local
// seen state in index-algorithm.js still applies).
//
// Failure mode: if the RPC does not exist yet (migration not applied)
// or the network is down, events stay in the owner's capped
// localStorage queue and retry on the next flush trigger. Nothing
// here blocks rendering.
// =====================================================================
(function () {
  'use strict';
  if (window.FreeUpperImpressions) return;

  var QUEUE_PREFIX = 'freeupper_impression_queue_v2:';
  var LEGACY_QUEUE_KEY = 'freeupper_impression_queue_v1';
  var UPLOADED_PREFIX = 'freeupper_seen_upload_v2:';
  var MAX_QUEUE = 200;
  var BATCH_SIZE = 20;
  var FLUSH_MS = 5000;
  var SURFACES = { home: 1, explore: 1, gallery: 1, trending: 1, search: 1, market: 1, profile: 1, shared: 1, video_foryou: 1, video_following: 1, campus: 1 };
  var KINDS = { rendered: 1, seen: 1, opened: 1, engaged: 1, watched: 1, skipped: 1 };
  var ACTIONS = { like: 1, comment: 1, share: 1, bookmark: 1, repost: 1 };

  var boundUserId = null;   // account that owns `queue`
  var queue = [];           // bound account's pending events
  var unbound = [];         // events reported before the account is known
  var binding = null;       // in-flight session lookup promise
  var flushing = false;
  var flushTimer = null;
  var sessionId = makeId();
  // Dedupe within this page session: one rendered + one seen per
  // post+surface; opened/engaged may repeat (server caps their effect).
  var sentMarks = {};

  // The old browser-global queue cannot be attributed to an account.
  try { window.localStorage.removeItem(LEGACY_QUEUE_KEY); } catch (e) {}

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function loadQueueFor(userId) {
    try {
      var raw = window.localStorage.getItem(QUEUE_PREFIX + userId);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(-MAX_QUEUE) : [];
    } catch (e) { return []; }
  }

  function saveQueue() {
    if (!boundUserId) return;
    try {
      if (queue.length) {
        window.localStorage.setItem(QUEUE_PREFIX + boundUserId,
          JSON.stringify(queue.slice(-MAX_QUEUE)));
      } else {
        window.localStorage.removeItem(QUEUE_PREFIX + boundUserId);
      }
    } catch (e) {}
  }

  function supabase() {
    return window.sb || window.supabaseClient || null;
  }

  async function sessionUserId() {
    var sb = supabase();
    if (!sb || !sb.auth || typeof sb.auth.getSession !== 'function') return null;
    try {
      var res = await sb.auth.getSession();
      var session = res && res.data ? res.data.session : null;
      return session && session.user ? session.user.id : null;
    } catch (e) { return null; }
  }

  // Bind the in-memory queue to an account. Switching accounts parks
  // the previous queue under its owner's key and loads the new
  // account's own parked queue; unbound events (reported before the
  // account was known, this page session only) join the first bound
  // account and are discarded on any later switch.
  function setUser(userId) {
    userId = userId || null;
    if (userId === boundUserId) return boundUserId;
    saveQueue(); // park previous account's queue under its own key
    boundUserId = userId;
    sentMarks = {};
    queue = userId ? loadQueueFor(userId) : [];
    if (userId && unbound.length) {
      queue = queue.concat(unbound).slice(-MAX_QUEUE);
      saveQueue();
    }
    unbound = [];
    if (userId && queue.length) scheduleFlush();
    return boundUserId;
  }

  function ensureBound() {
    if (boundUserId) return Promise.resolve(boundUserId);
    if (!binding) {
      binding = sessionUserId().then(function (userId) {
        binding = null;
        if (userId) setUser(userId);
        else unbound = []; // guest: no server history (D9)
        return boundUserId;
      });
    }
    return binding;
  }

  function inferSurface() {
    try {
      var path = (window.location && window.location.pathname) || '';
      var search = (window.location && window.location.search) || '';
      if (/[?&]post=/.test(search)) return 'shared';
      if (/profile/.test(path)) return 'profile';
      if (/search|explore/.test(path)) return 'search';
      if (/gallery|studio/.test(path)) return 'gallery';
      if (/market/.test(path)) return 'market';
      if (/trending/.test(path)) return 'trending';
    } catch (e) {}
    return 'home';
  }

  function report(postId, kind, opts) {
    opts = opts || {};
    if (!postId || !KINDS[kind]) return false;
    if (kind === 'engaged' && !ACTIONS[opts.action]) return false;
    var surface = SURFACES[opts.surface] ? opts.surface : inferSurface();
    if (kind === 'rendered' || kind === 'seen') {
      var mark = kind + ':' + surface + ':' + postId;
      if (sentMarks[mark]) return false;
      sentMarks[mark] = 1;
    }
    var event = {
      post_id: String(postId),
      surface: surface,
      kind: kind,
      action: kind === 'engaged' ? opts.action : null,
      dwell_ms: typeof opts.dwellMs === 'number' ? Math.max(0, Math.min(3600000, Math.round(opts.dwellMs))) : null,
      position: typeof opts.position === 'number' ? Math.max(0, Math.min(1000, Math.round(opts.position))) : null,
      watch_ms: typeof opts.watchMs === 'number' ? Math.max(0, Math.min(3600000, Math.round(opts.watchMs))) : null,
      completion_pct: typeof opts.completionPct === 'number' ? Math.max(0, Math.min(1000, Math.round(opts.completionPct))) : null,
      replay_count: typeof opts.replayCount === 'number' ? Math.max(0, Math.min(100, Math.round(opts.replayCount))) : null,
      session_id: sessionId,
      client_event_id: makeId()
    };
    if (boundUserId) {
      queue.push(event);
      if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
      saveQueue();
      scheduleFlush();
    } else {
      unbound.push(event);
      if (unbound.length > MAX_QUEUE) unbound = unbound.slice(-MAX_QUEUE);
      ensureBound();
    }
    return true;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () { flushTimer = null; flush(); }, FLUSH_MS);
  }

  async function flush() {
    if (flushing) return 0;
    var sb = supabase();
    if (!sb || typeof sb.rpc !== 'function') return 0;
    flushing = true;
    var accepted = 0;
    try {
      await ensureBound();
      if (!boundUserId || !queue.length) return 0;
      // Never upload under a different account than the queue owner:
      // if the live session changed, park this queue and rebind.
      var liveUserId = await sessionUserId();
      if (!liveUserId) { saveQueue(); return 0; } // signed out: park
      if (liveUserId !== boundUserId) {
        setUser(liveUserId); // parks old queue, loads this account's
        if (!queue.length) return 0;
      }
      var owner = boundUserId;
      while (queue.length && boundUserId === owner) {
        var batch = queue.slice(0, BATCH_SIZE);
        var out = await sb.rpc('record_impressions', { p_events: batch });
        if (out && out.error) break; // keep queue for retry (e.g. migration not applied yet)
        queue = queue.slice(batch.length);
        saveQueue();
        accepted += batch.length;
        if (batch.length < BATCH_SIZE) break;
      }
    } catch (e) {
      // Network failure: keep the queue; next trigger retries.
    } finally {
      flushing = false;
    }
    return accepted;
  }

  // One-time upload of pre-Phase-1 local seen/hidden state so
  // cross-device exclusion starts from what this device already saw.
  // Server-side import_local_seen() is one-time per account and capped;
  // the local flag here is also per account.
  async function uploadLocalSeenOnce() {
    var sb = supabase();
    if (!sb || typeof sb.rpc !== 'function') return false;
    await ensureBound();
    if (!boundUserId) return false;
    var uploadedKey = UPLOADED_PREFIX + boundUserId;
    try {
      if (window.localStorage.getItem(uploadedKey)) return false;
    } catch (e) { return false; }
    var seen = [], hidden = [];
    try { seen = JSON.parse(window.localStorage.getItem('freeupper_seen_posts') || '[]'); } catch (e) {}
    try { hidden = JSON.parse(window.localStorage.getItem('freeupper_hidden_posts') || '[]'); } catch (e) {}
    if (!Array.isArray(seen)) seen = [];
    if (!Array.isArray(hidden)) hidden = [];
    // Entries may be ids or {id,...} objects depending on writer version.
    var ids = function (list) {
      return list.map(function (x) { return x && typeof x === 'object' ? x.id : x; })
        .filter(function (x) { return typeof x === 'string' && x.length >= 32; })
        .slice(0, 500);
    };
    var out = await sb.rpc('import_local_seen', {
      p_seen_ids: ids(seen), p_hidden_ids: ids(hidden)
    });
    if (out && out.error) return false; // retry next trigger (migration pending)
    try { window.localStorage.setItem(uploadedKey, '1'); } catch (e) {}
    return true;
  }

  function hide(postId) {
    var sb = supabase();
    if (!sb || typeof sb.rpc !== 'function' || !postId) return Promise.resolve(false);
    return sb.rpc('hide_post', { p_post_id: String(postId) })
      .then(function (out) { return !(out && out.error); })
      .catch(function () { return false; });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', function () { flush(); });
  window.addEventListener('online', function () { flush(); });

  window.FreeUpperImpressions = {
    report: report,
    rendered: function (postId, opts) { return report(postId, 'rendered', opts); },
    seen: function (postId, opts) { return report(postId, 'seen', opts); },
    opened: function (postId, opts) { return report(postId, 'opened', opts); },
    engaged: function (postId, opts) { return report(postId, 'engaged', opts); },
    watched: function (postId, opts) { return report(postId, 'watched', opts); },
    skipped: function (postId, opts) { return report(postId, 'skipped', opts); },
    hide: hide,
    flush: flush,
    setUser: setUser,
    uploadLocalSeenOnce: uploadLocalSeenOnce,
    _queueLength: function () { return queue.length + unbound.length; },
    _boundUserId: function () { return boundUserId; }
  };
})();
