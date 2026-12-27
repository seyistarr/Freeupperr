// =====================================================================
// impression-reporter.js — Recommendation Engine Phase 1
// =====================================================================
// Queues post impression events (rendered / seen / opened / engaged)
// and batches them to the record_impressions() RPC, which validates,
// deduplicates (client_event_id), rate-limits and materializes
// user_seen_posts server-side. Seen exclusion is enforced by
// get_home_candidates(); this file only reports.
//
// Privacy: events carry post id, surface, kind, dwell and position —
// never location, DOB, or any private signal. Guests are not logged
// server-side (no auth session → queue is dropped, localStorage seen
// state in index-algorithm.js still applies).
//
// Failure mode: if the RPC does not exist yet (migration not applied)
// or the network is down, events stay in a capped localStorage queue
// and retry on the next flush trigger. Nothing here blocks rendering.
// =====================================================================
(function () {
  'use strict';
  if (window.FreeUpperImpressions) return;

  var QUEUE_KEY = 'freeupper_impression_queue_v1';
  var UPLOADED_KEY = 'freeupper_seen_upload_v1';
  var MAX_QUEUE = 200;
  var BATCH_SIZE = 20;
  var FLUSH_MS = 5000;
  var SURFACES = { home: 1, explore: 1, gallery: 1, trending: 1, search: 1, market: 1, profile: 1, shared: 1 };
  var KINDS = { rendered: 1, seen: 1, opened: 1, engaged: 1 };

  var queue = loadQueue();
  var flushing = false;
  var flushTimer = null;
  var sessionId = makeId();
  // Dedupe within this page session: one rendered + one seen per
  // post+surface; opened/engaged may repeat (server caps their effect).
  var sentMarks = {};

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function loadQueue() {
    try {
      var raw = window.localStorage.getItem(QUEUE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(-MAX_QUEUE) : [];
    } catch (e) { return []; }
  }

  function saveQueue() {
    try { window.localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE))); } catch (e) {}
  }

  function supabase() {
    return window.sb || window.supabaseClient || null;
  }

  function report(postId, kind, opts) {
    opts = opts || {};
    if (!postId || !KINDS[kind]) return false;
    var surface = SURFACES[opts.surface] ? opts.surface : 'home';
    if (kind === 'rendered' || kind === 'seen') {
      var mark = kind + ':' + surface + ':' + postId;
      if (sentMarks[mark]) return false;
      sentMarks[mark] = 1;
    }
    queue.push({
      post_id: String(postId),
      surface: surface,
      kind: kind,
      dwell_ms: typeof opts.dwellMs === 'number' ? Math.max(0, Math.min(3600000, Math.round(opts.dwellMs))) : null,
      position: typeof opts.position === 'number' ? Math.max(0, Math.min(1000, Math.round(opts.position))) : null,
      session_id: sessionId,
      client_event_id: makeId()
    });
    if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
    saveQueue();
    scheduleFlush();
    return true;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () { flushTimer = null; flush(); }, FLUSH_MS);
  }

  async function flush() {
    if (flushing || !queue.length) return 0;
    var sb = supabase();
    if (!sb || typeof sb.rpc !== 'function') return 0;
    flushing = true;
    var accepted = 0;
    try {
      // Guests: no server history (D9). Drop queue rather than
      // attributing guest events to whoever signs in next.
      var session = null;
      try {
        var res = await sb.auth.getSession();
        session = res && res.data ? res.data.session : null;
      } catch (e) { session = null; }
      if (!session) { queue = []; saveQueue(); return 0; }

      while (queue.length) {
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
  async function uploadLocalSeenOnce() {
    try {
      if (window.localStorage.getItem(UPLOADED_KEY)) return false;
    } catch (e) { return false; }
    var sb = supabase();
    if (!sb || typeof sb.rpc !== 'function') return false;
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
    var seenIds = ids(seen), hiddenIds = ids(hidden);
    if (!seenIds.length && !hiddenIds.length) {
      try { window.localStorage.setItem(UPLOADED_KEY, '1'); } catch (e) {}
      return true;
    }
    var session = null;
    try {
      var res = await sb.auth.getSession();
      session = res && res.data ? res.data.session : null;
    } catch (e) {}
    if (!session) return false;
    for (var i = 0; i < seenIds.length; i += BATCH_SIZE) {
      var batch = seenIds.slice(i, i + BATCH_SIZE).map(function (id) {
        return { post_id: id, surface: 'home', kind: 'seen', dwell_ms: null, position: null, session_id: sessionId, client_event_id: makeId() };
      });
      var out = await sb.rpc('record_impressions', { p_events: batch });
      if (out && out.error) return false;
    }
    for (var j = 0; j < hiddenIds.length; j++) {
      var h = await sb.rpc('hide_post', { p_post_id: hiddenIds[j] });
      if (h && h.error) return false;
    }
    try { window.localStorage.setItem(UPLOADED_KEY, '1'); } catch (e) {}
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
    hide: hide,
    flush: flush,
    uploadLocalSeenOnce: uploadLocalSeenOnce,
    _queueLength: function () { return queue.length; }
  };
})();
