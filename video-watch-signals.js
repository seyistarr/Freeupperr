// =====================================================================
// video-watch-signals.js — Phase 2b shadow instrumentation (flag OFF)
// =====================================================================
// Measures watch duration / completion / replays / fast-skip for a
// video card and reports through FreeUpperImpressions (delivery-
// validated server-side). Not loaded by video.html yet; enablement
// is a separate approved rollout. When the flag is off every entry
// point is a no-op, so shipping this file changes no behavior.
// Privacy: post id + aggregate watch metrics only.
// =====================================================================
(function (global) {
  'use strict';

  function enabled() {
    return global.FreeUpperPhase2bVideoSignals === true;
  }

  // Pure session accumulator (unit-testable without a DOM).
  function createWatchSession(opts) {
    opts = opts || {};
    var durationMs = typeof opts.durationMs === 'number' && opts.durationMs > 0
      ? opts.durationMs : null;
    var watchMs = 0;
    var maxPositionMs = 0;
    var replays = 0;
    var lastPositionMs = null;
    var playingSince = null;

    return {
      play: function (nowMs) {
        if (playingSince === null) playingSince = nowMs;
      },
      pause: function (nowMs) {
        if (playingSince !== null) {
          watchMs += Math.max(0, nowMs - playingSince);
          playingSince = null;
        }
      },
      position: function (positionMs) {
        if (typeof positionMs !== 'number' || positionMs < 0) return;
        // Loop wrap: position jumps back near zero after near-end.
        if (durationMs && lastPositionMs !== null
            && lastPositionMs > durationMs * 0.8
            && positionMs < durationMs * 0.2) {
          replays += 1;
          maxPositionMs = durationMs;
        }
        lastPositionMs = positionMs;
        if (positionMs > maxPositionMs) maxPositionMs = positionMs;
      },
      finish: function (nowMs) {
        this.pause(nowMs);
        var completion = durationMs
          ? Math.min(1000, Math.round((maxPositionMs / durationMs) * 100))
          : null;
        return {
          watch_ms: Math.round(watchMs),
          completion_pct: completion,
          replay_count: replays,
          // D12: watched = >=3s or >=25% completion; skip = <2s.
          kind: (watchMs >= 3000 || (completion !== null && completion >= 25))
            ? 'watched'
            : (watchMs < 2000 ? 'skipped' : 'seen')
        };
      }
    };
  }

  // Attach to a <video> element; reports once on detach/hide.
  function attach(videoEl, postId, opts) {
    if (!enabled() || !videoEl || !postId) return null;
    opts = opts || {};
    var surface = opts.surface === 'video_following'
      ? 'video_following' : 'video_foryou';
    var session = createWatchSession({
      durationMs: videoEl.duration ? videoEl.duration * 1000 : null
    });
    var reported = false;
    function now() { return Date.now(); }
    function onPlay() { session.play(now()); }
    function onPause() { session.pause(now()); }
    function onTime() { session.position((videoEl.currentTime || 0) * 1000); }
    function report() {
      if (reported) return;
      reported = true;
      var result = session.finish(now());
      var reporter = global.FreeUpperImpressions;
      if (reporter && typeof reporter.report === 'function') {
        reporter.report(postId, result.kind, {
          surface: surface,
          dwellMs: result.watch_ms,
          watchMs: result.watch_ms,
          completionPct: result.completion_pct,
          replayCount: result.replay_count,
          position: opts.position
        });
      }
    }
    videoEl.addEventListener('play', onPlay);
    videoEl.addEventListener('pause', onPause);
    videoEl.addEventListener('timeupdate', onTime);
    return {
      detach: function () {
        report();
        videoEl.removeEventListener('play', onPlay);
        videoEl.removeEventListener('pause', onPause);
        videoEl.removeEventListener('timeupdate', onTime);
      },
      report: report
    };
  }

  var api = { enabled: enabled, createWatchSession: createWatchSession, attach: attach };
  global.FreeUpperVideoWatch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
