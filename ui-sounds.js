/* FreeUpper in-page sounds. Firebase/background push remains independent. */
(() => {
  'use strict';
  if (window.FUSound) return;

  const VERSION = '5';
  const INTERACTION_CACHE = 'fu-interaction-sound:';
  const CACHE = 'fu-sound:';
  const SEEN = 'fu-sound-events:';
  const tones = {
    // [frequency, start offset, duration, waveform]. Quiet sine/triangle envelopes.
    notify: [[660, 0, .13, 'sine'], [880, .10, .18, 'sine']],
    message: [[740, 0, .09, 'sine'], [988, .08, .13, 'sine'], [1175, .15, .12, 'sine']],
    like: [[880, 0, .10, 'triangle'], [1320, .06, .14, 'sine']],
    comment: [[587, 0, .12, 'sine'], [784, .11, .16, 'triangle']],
    repost: [[523, 0, .10, 'triangle'], [659, .08, .10, 'sine'], [784, .16, .13, 'sine']],
    share: [[698, 0, .065, 'sine'], [1047, .035, .09, 'sine']],
    save: [[784, 0, .06, 'triangle'], [1175, .045, .09, 'sine']],
    tap: [[640, 0, .045, 'sine']],
    follow: [[523, 0, .16, 'sine'], [659, .03, .17, 'sine'], [1047, .13, .19, 'sine']]
  };
  // Neutral activation cues, distinct from incoming notification melodies.
  // They acknowledge the control, never claim that a network mutation succeeded.
  // [frequency, offset, duration, waveform, endFrequency, gainScale, attack]
  // Like/save/repost/quote are Mia's chosen engagement sounds (v2.5.23):
  // Bubble Like, Folder Tap, Bubble Loop and Compose Bubble — one soft
  // social-pop family, synthesized here so no audio files load. Harmonics
  // ride at low gain so the pops stay round, not thin.
  const interactionTones = {
    like: [[420, 0, .18, 'sine', 860], [840, 0, .14, 'sine', 1720, .12], [1260, 0, .10, 'sine', 2580, .03]],
    repost: [[430, 0, .17, 'sine', 860], [860, 0, .13, 'sine', 1720, .12],
             [760, .13, .18, 'sine', 500], [1520, .13, .13, 'sine', 1000, .12]],
    quote: [[380, 0, .24, 'sine', 820, 1, .03], [760, 0, .20, 'sine', 1640, .12, .03]],
    share: [[480, 0, .09, 'sine', 1000], [1000, .012, .065, 'sine', 650]],
    comment: [[620, 0, .045, 'sine']],
    save: [[800, 0, .10, 'sine', 620, .9], [1600, 0, .07, 'sine', 1240, .15],
           [300, .06, .18, 'sine', 240], [600, .06, .12, 'sine', 480, .25]],
    follow: [[600, 0, .055, 'sine'], [800, .025, .065, 'sine']],
    tap: [[640, 0, .04, 'sine']]
  };
  let client, userId = null, enabled = true, ready = false;
  let epoch = 0, revision = 0, saving = false, syncPromise = Promise.resolve();
  let context = null, unlocked = false, lastPlay = -Infinity;
  let visibilityRevision = 0;
  let interactionsEnabled = true, activation = null, activationOwner = 0;
  const interactionEvents = new WeakSet(), interactionNodes = new Set(), navigationNodes = new Set();
  // Prepared (deferred) interaction sounds: see prepareInteraction below.
  // Closure-held registry keyed by an opaque token object; the record
  // (type/account/binding/expiry) never leaves this closure, so a token
  // cannot be forged from a string or replayed after use.
  const preparedInteractions = new Map();
  let unlockSource = null;
  const seen = new Set();
  const active = new Set();
  let preferenceStatus = 'waiting-auth';
  let resumePending = null, gestureSeen = false;
  let debug = freshDiagnostics();
  function freshDiagnostics() {
    return { unlockAttempts: 0, unlockError: null, playInvocations: 0, scheduled: 0,
      notificationEvents: 0, messageEvents: 0, lastPlay: null, lastEvent: null, channels: {}, previousPage: null };
  }
  function diagnostics() {
    return { version: VERSION, enabled, authenticated: !!userId, preferenceReady: ready,
      preferenceStatus, contextState: context?.state || 'not-created', unlocked,
      webAudioAvailable: !!(window.AudioContext || window.webkitAudioContext),
      displayMode: window.matchMedia?.('(display-mode: standalone)')?.matches || navigator.standalone ? 'standalone' : 'browser',
      audioSessionType: navigator.audioSession?.type || 'unavailable',
      visibility: document.visibilityState, ...JSON.parse(JSON.stringify(debug)) };
  }
  function debugChanged() {
    window.dispatchEvent(new CustomEvent('fu-sound-diagnostics', { detail: diagnostics() }));
  }
  function saveTrace() {
    if (!userId) return;
    try {
      // Only fixed labels/counters; never payloads, message IDs, account data or tokens.
      const { lastPlay, lastEvent, playInvocations, scheduled, notificationEvents, messageEvents, channels } = debug;
      sessionStorage.setItem('fu-sound-debug:' + userId,
        JSON.stringify({ version: VERSION, lastPlay, lastEvent, playInvocations, scheduled, notificationEvents, messageEvents, channels }));
    } catch (_) {}
  }
  function eventResult(source, reason) {
    debug.lastEvent = { source, reason };
    saveTrace(); debugChanged();
    return false;
  }
  function playResult(type, source, reason, scheduled = false) {
    debug.lastPlay = { type, source, reason, scheduled };
    if (scheduled) debug.scheduled++;
    saveTrace(); debugChanged();
    return scheduled;
  }
  function channel(source, status) {
    if (!['header-notifications', 'header-messages', 'chat-messages', 'notification-center'].includes(source)) return;
    if (!['SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) return;
    debug.channels[source] = status;
    saveTrace(); debugChanged();
  }

  function read(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* private browsing/quota */ }
  }
  function changed() {
    window.dispatchEvent(new CustomEvent('fu-sound-preference', {
      detail: preferenceState()
    }));
    debugChanged();
  }
  function preferenceState() { return { enabled, interactionsEnabled, ready, authenticated: !!userId, saving }; }
  function stop(nodes = active) {
    for (const oscillator of nodes) {
      try { oscillator.stop(); } catch (_) {}
      active.delete(oscillator);
      interactionNodes.delete(oscillator);
      navigationNodes.delete(oscillator);
    }
    nodes.clear();
    if (nodes === active) interactionNodes.clear();
  }
  function setInteractionsEnabled(value) {
    if (typeof value !== 'boolean') throw new Error('Invalid interaction sound preference.');
    if (!userId) throw new Error('Please sign in to update interaction sounds.');
    // Device preference, scoped to the authenticated account; no database writes.
    try { localStorage.setItem(INTERACTION_CACHE + userId, JSON.stringify(value)); }
    catch (_) { throw new Error('Could not save interaction sounds on this browser.'); }
    interactionsEnabled = value;
    if (!value) { stop(interactionNodes); preparedInteractions.clear?.(); }
    changed();
    return value;
  }
  function interaction(type = 'tap', event = activation) {
    // Feedback for an activation, not a server-success notification. Never await,
    // queue, retry or delay the action for audio (including a suspended iOS context).
    // The visible persistent navigation belongs to the launch document even
    // while its feed is suspended. This exception cannot authorize page actions.
    const shellNavigation = type === 'tap' && window.parent === window &&
      !!window.FreeUpperProfileShell && !!event?.target?.closest?.(
        'bottom-nav [data-nav-key], side-nav [data-side-key]');
    if (!event?.isTrusted || event.eventPhase === 0 || (event === activation && activationOwner !== epoch) ||
        interactionEvents.has(event) || !userId || !interactionsEnabled ||
        document.visibilityState !== 'visible' ||
        (window.FreeUpperScreen?.isActive?.() === false && !shellNavigation) ||
        !['like', 'repost', 'quote', 'share', 'comment', 'save', 'follow', 'tap'].includes(type)) return false;
    interactionEvents.add(event);
    try {
      if (!gestureSeen || context?.state !== 'running') void unlock(event);
      if (context?.state !== 'running') return false;
      synthesize(type, true, shellNavigation);
      return true;
    } catch (_) { return false; }
  }
  // ─── Prepared interaction sound (repost confirmation) ─────────────
  // Mia's rule: Bubble Loop plays only after the server confirms the
  // repost is active, yet audio may only be authorized by the trusted
  // tap itself. Sequence: trusted tap -> prepareInteraction() checks
  // EVERY interaction gate at preparation time (trusted in-dispatch
  // event, signed-in account, Interaction sounds toggle, visibility,
  // active screen, one-sound-per-tap dedupe) and unlocks audio inside
  // that tap, returning an opaque single-use token bound to this
  // account + action binding (post id); server confirms ->
  // confirmInteraction(token, expectedBinding) validates that the
  // expected post/action binding matches the one prepared (a
  // mismatch, or a missing/empty expected binding, is silent and
  // still consumes the token), re-checks toggle/account/visibility/
  // screen/expiry and plays through the tap-authorized path;
  // rejection, undo or timeout -> discardInteraction(token), silence.
  // No token (untrusted code, server events alone) can never play, and
  // only 'repost' may be prepared: every other engagement sound stays
  // an immediate trusted-tap interaction(). Tokens expire after 15s.
  const PREPARED_TTL_MS = 15000;
  function prepareInteraction(type, binding, event = activation) {
    if (type !== 'repost' || binding === undefined || binding === null || binding === '' ||
        !event?.isTrusted || event.eventPhase === 0 ||
        (event === activation && activationOwner !== epoch) ||
        interactionEvents.has(event) || !userId || !interactionsEnabled ||
        document.visibilityState !== 'visible' ||
        window.FreeUpperScreen?.isActive?.() === false) return null;
    interactionEvents.add(event);
    try {
      if (!gestureSeen || context?.state !== 'running') void unlock(event);
      if (!audioContext()) return null;
    } catch (_) { return null; }
    const token = Object.freeze(Object.create(null));
    const record = { type, binding: String(binding), userId, epoch,
      expiresAt: Date.now() + PREPARED_TTL_MS, timer: null };
    record.timer = setTimeout(() => preparedInteractions.delete(token), PREPARED_TTL_MS);
    if (record.timer && typeof record.timer.unref === 'function') record.timer.unref();
    preparedInteractions.set(token, record);
    return token;
  }
  function takePrepared(token) {
    if (!token || (typeof token !== 'object' && typeof token !== 'function')) return null;
    const record = preparedInteractions.get(token);
    if (!record) return null;
    preparedInteractions.delete(token); // single-use, whatever happens next
    if (record.timer) clearTimeout(record.timer);
    return record;
  }
  function discardInteraction(token) { return !!takePrepared(token); }
  function confirmInteraction(token, expectedBinding) {
    const record = takePrepared(token); // consumed even on mismatch
    if (!record || record.type !== 'repost' ||
        expectedBinding === undefined || expectedBinding === null ||
        expectedBinding === '' || String(expectedBinding) !== record.binding ||
        Date.now() > record.expiresAt ||
        record.epoch !== epoch || record.userId !== userId || !userId ||
        !interactionsEnabled || document.visibilityState !== 'visible' ||
        window.FreeUpperScreen?.isActive?.() === false) return false;
    try {
      const ctx = audioContext();
      if (!ctx) return false;
      if (ctx.state === 'running') { synthesize(record.type, true); return true; }
      // The tap already authorized/unlocked audio; a context still
      // settling (iOS) may finish resuming, then every gate is
      // re-checked before anything sounds.
      void Promise.resolve(ctx.resume()).then(() => {
        if (Date.now() > record.expiresAt || record.epoch !== epoch ||
            record.userId !== userId || !interactionsEnabled ||
            document.visibilityState !== 'visible' ||
            window.FreeUpperScreen?.isActive?.() === false ||
            ctx.state !== 'running') return;
        synthesize(record.type, true);
      }).catch(() => {});
      return true;
    } catch (_) { return false; }
  }
  function captureActivation(event) {
    if (!event.isTrusted || (event.type === 'keydown' && !['Enter', ' '].includes(event.key))) return;
    activation = event;
    activationOwner = epoch;
    // eventPhase becomes NONE after dispatch. Do not clear in a microtask:
    // Safari may run it between capture and the existing target/bubble handler.
  }
  for (const name of ['click', 'touchend', 'keydown']) {
    document.addEventListener(name, captureActivation, { capture: true, passive: true });
  }

  function setLocal(value) {
    enabled = value !== false;
    if (!enabled) stop(new Set([...active].filter(node => !interactionNodes.has(node))));
    if (userId) write(CACHE + userId, enabled);
    changed();
  }
  function audioContext() {
    if (context?.state === 'closed') {
      try { unlockSource?.disconnect(); } catch (_) {}
      unlockSource = null;
      context = null;
    }
    if (!context) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return null;
      context = new Audio();
      context.onstatechange = () => {
        unlocked = gestureSeen && context.state === 'running';
        debugChanged();
      };
    }
    return context;
  }
  // resume() and the silent buffer start happen inside the original trusted tap.
  // Unlocking a silent context is safe before auth; audible playback still requires auth.
  function unlock(event) {
    if (!event?.isTrusted) return Promise.resolve(false);
    gestureSeen = true;
    debug.unlockAttempts++;
    try {
      const ctx = audioContext();
      if (!ctx) { debug.unlockError = 'web-audio-unavailable'; debugChanged(); return Promise.resolve(false); }
      debug.unlockError = null;
      if (ctx.state === 'running') { unlocked = true; return Promise.resolve(true); }
      const resumed = ctx.resume();
      // At most one silent buffer may wait behind a suspended iOS context.
      if (!unlockSource) {
        const source = ctx.createBufferSource();
        unlockSource = source;
        source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        source.connect(ctx.destination);
        source.onended = () => { source.disconnect(); if (unlockSource === source) unlockSource = null; };
        source.start();
      }
      unlocked = gestureSeen && ctx.state === 'running';
      // A pending iOS resume must not leave Test sound waiting indefinitely.
      resumePending = Promise.resolve(resumed).then(() => {
        unlocked = gestureSeen && ctx.state === 'running';
        debugChanged();
        return unlocked;
      }, () => {
        unlocked = false;
        debug.unlockError = 'resume-rejected';
        debugChanged();
        return false;
      });
      debugChanged();
      return resumePending;
    } catch (_) {
      unlocked = false;
      debug.unlockError = 'audio-initialization-failed';
      debugChanged();
      return Promise.resolve(false);
    }
  }
  for (const event of ['pointerdown', 'touchend', 'keydown', 'click']) {
    document.addEventListener(event, unlock, { capture: true, passive: true });
  }
  function boundedResume(promise) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 900);
      Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); },
        () => { clearTimeout(timer); resolve(false); });
    });
  }
  function gateReason() {
    if (!userId) return 'not-authenticated';
    if (!ready) return preferenceStatus === 'error' ? 'preference-sync-error' : 'preference-pending';
    if (!enabled) return 'preference-off';
    if (document.visibilityState !== 'visible') return 'page-hidden';
    return null;
  }
  async function play(type = 'notify', options = {}) {
    type = Object.prototype.hasOwnProperty.call(tones, type) ? type : 'notify';
    const owner = epoch, visible = visibilityRevision, started = Date.now();
    const preview = options.preview === true && options.event?.isTrusted === true;
    const source = preview ? 'test-button' : 'automatic';
    debug.playInvocations++;
    // Manual preview isolates the audio engine from the saved preference and Realtime.
    // It never changes the preference and still requires an authenticated, visible page.
    const reason = preview ? (!userId ? 'not-authenticated' : document.visibilityState !== 'visible' ? 'page-hidden' : null) : gateReason();
    if (reason) return playResult(type, source, reason);
    try {
      const ctx = audioContext();
      if (!ctx) return playResult(type, source, 'web-audio-unavailable');
      if (options.event?.isTrusted) {
        // No network operation or await before this call.
        const attempt = unlock(options.event);
        if (ctx.state !== 'running') await boundedResume(attempt);
      } else {
        if (!gestureSeen) return playResult(type, source, 'interaction-required');
        if (ctx.state !== 'running') {
          unlocked = false;
          await boundedResume(Promise.resolve(ctx.resume()).catch(() => {
            debug.unlockError = 'resume-rejected';
            return false;
          }));
          unlocked = gestureSeen && ctx.state === 'running';
          if (unlocked) debug.unlockError = null;
        }
      }
      if (owner !== epoch) return playResult(type, source, 'account-changed');
      if (visible !== visibilityRevision || document.visibilityState !== 'visible') return playResult(type, source, 'page-hidden');
      if (!preview && gateReason()) return playResult(type, source, gateReason());
      if (ctx.state !== 'running') return playResult(type, source, debug.unlockError || 'context-not-running');
      if (Date.now() - started > 1000) return playResult(type, source, 'resume-too-late');
      if (!preview && Date.now() - lastPlay < 180) return playResult(type, source, 'rate-limited');
      lastPlay = Date.now();
      synthesize(type);
      return playResult(type, source, 'scheduled', true);
    } catch (_) { stop(); return playResult(type, source, 'audio-operation-failed'); }
  }

  function synthesize(type, isInteraction = false, isNavigation = false) {
    const ctx = context;
    const sequence = isInteraction ? interactionTones[type] : (tones[type] || tones.notify);
    for (const [frequency, offset, duration, wave, endFrequency, gainScale = 1, attack = .012] of sequence) {
      const oscillator = ctx.createOscillator(), gain = ctx.createGain();
      const time = ctx.currentTime + offset;
      oscillator.type = wave;
      oscillator.frequency.setValueAtTime(frequency, time);
      if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, time + duration);
      gain.gain.setValueAtTime(0, time);
      gain.gain.linearRampToValueAtTime((isInteraction ? .022 : .035) * gainScale, time + attack);
      gain.gain.exponentialRampToValueAtTime(.0001, time + duration);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      active.add(oscillator);
      if (isInteraction) interactionNodes.add(oscillator);
      if (isNavigation) navigationNodes.add(oscillator);
      oscillator.onended = () => { active.delete(oscillator); interactionNodes.delete(oscillator); navigationNodes.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(time);
      oscillator.stop(time + duration + .015);
    }
  }

  async function sync() {
    if (!client || !userId || saving) return;
    const owner = epoch, version = ++revision;
    preferenceStatus = 'syncing'; debugChanged();
    try {
      let { data, error } = await client.rpc('get_user_settings');
      // Two fresh devices may race to initialize the existing settings row.
      if (error?.code === '23505') ({ data, error } = await client.rpc('get_user_settings'));
      if (error) throw error;
      if (owner !== epoch || version !== revision || saving) return;
      ready = true;
      preferenceStatus = 'saved';
      setLocal(data?.notification_settings?.sound !== false);
    } catch (_) {
      // Keep the cache for the UI, but stay quiet until the saved preference is known.
      if (owner === epoch && version === revision) { ready = false; preferenceStatus = 'error'; changed(); }
    }
  }

  function account(id) {
    if (id === userId) return;
    const previousId = userId;
    userId = id;
    epoch++;
    revision++;
    ready = false;
    saving = false;
    if (previousId) { unlocked = false; gestureSeen = false; }
    preferenceStatus = id ? 'syncing' : 'signed-out';
    if (previousId) debug = freshDiagnostics();
    try {
      if (previousId && !id) sessionStorage.removeItem('fu-sound-debug:' + previousId);
      if (id) debug.previousPage = JSON.parse(sessionStorage.getItem('fu-sound-debug:' + id));
    } catch (_) {}
    enabled = id ? read(CACHE + id) !== false : true;
    interactionsEnabled = id ? read(INTERACTION_CACHE + id) !== false : true;
    activation = null;
    preparedInteractions.clear();
    seen.clear();
    stop();
    changed();
    // Do not await SDK calls inside an auth callback (Supabase auth lock).
    syncPromise = new Promise(resolve => setTimeout(resolve, 0)).then(sync);
  }
  function bindClient(sb) {
    if (!sb || client) return;
    client = sb;
    let authEvent = false;
    client.auth.onAuthStateChange((_event, session) => {
      authEvent = true;
      account(session?.user?.is_anonymous ? null : session?.user?.id || null);
    });
    client.auth.getSession().then(({ data, error }) => {
      if (!error && !authEvent) account(data?.session?.user?.is_anonymous ? null : data?.session?.user?.id || null);
    }).catch(() => {});
  }

  async function setEnabled(value) {
    if (typeof value !== 'boolean') throw new Error('Invalid sound preference.');
    if (!client || !userId) throw new Error('Please sign in to update notification sounds.');
    if (saving) throw new Error('Please wait for your sound preference to save.');
    const owner = epoch;
    await syncPromise;
    if (owner !== epoch) throw new Error('Your account changed. Please try again.');
    if (saving) throw new Error('Please wait for your sound preference to save.');
    const previous = enabled;
    saving = true;
    revision++;
    setLocal(value);
    try {
      // Existing RPC is the only settings write boundary in production.
      // This key merges sound inside the database; no read/replace JSON race.
      const { data, error } = await client.rpc('update_user_setting', {
        p_key: 'notification_sound', p_value: String(value)
      });
      if (error) throw error;
      if (data !== true) throw new Error('Settings were not saved. Please try again.');
      if (owner === epoch) { ready = true; preferenceStatus = 'saved'; setLocal(value); }
      return value;
    } catch (error) {
      if (owner === epoch) setLocal(previous);
      throw error;
    } finally {
      if (owner === epoch) { saving = false; changed(); }
    }
  }

  // Shared by existing callbacks. No new Realtime subscriptions.
  async function once(key, type, owner, source) {
    const reason = gateReason();
    if (owner !== epoch) return eventResult(source, 'account-changed');
    if (reason) return eventResult(source, reason);
    const id = userId;
    async function claim() {
      if (owner !== epoch) return eventResult(source, 'account-changed');
      const now = Date.now();
      const stored = read(SEEN + id);
      const recent = (Array.isArray(stored) ? stored : []).filter(item => now - item.time < 300000);
      if (recent.some(item => item.key === key)) return eventResult(source, 'duplicate-persistent');
      eventResult(source, 'play-invoked');
      const played = await window.FUSound.play(type);
      // A blocked context must not claim the event for another foreground tab.
      if (played) write(SEEN + id, [...recent.slice(-127), { key, time: now }]);
      return played;
    }
    try {
      return navigator.locks ? await navigator.locks.request('fu-sound-' + id, claim) : await claim();
    } catch (_) { return eventResult(source, 'event-claim-failed'); }
  }
  function reserve(key) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 512) seen.delete(seen.values().next().value);
    return true;
  }
  function notification(row, recipient, source = 'notification') {
    debug.notificationEvents++;
    eventResult(source, 'callback-received');
    if (!row?.id) return eventResult(source, 'missing-event');
    if (!userId || recipient !== userId || row.receiver_id !== userId) return eventResult(source, 'recipient-mismatch');
    if (row.actor_id === userId) return eventResult(source, 'own-notification');
    if (row.read) return eventResult(source, 'already-read');
    if (['message', 'chat', 'new_message'].includes(row.type)) return eventResult(source, 'message-uses-chat-path');
    if (!reserve('notification:' + row.id)) return eventResult(source, 'duplicate-memory');
    const type = { like: 'like', comment: 'comment', reply: 'comment', mention: 'comment',
      repost: 'repost', follow: 'follow' }[row.type] || 'notify';
    void once('notification:' + row.id, type, epoch, source);
  }
  async function message(row, recipient, source = 'message') {
    debug.messageEvents++;
    eventResult(source, 'callback-received');
    if (!row?.id || !row.sender_id) return eventResult(source, 'missing-event');
    if (!userId || recipient !== userId) return eventResult(source, 'recipient-mismatch');
    if (row.sender_id === userId) return eventResult(source, 'own-message');
    const reason = gateReason();
    if (reason) return eventResult(source, reason);
    if (!reserve('message:' + row.id)) return eventResult(source, 'duplicate-memory');
    const id = userId, owner = epoch, visible = visibilityRevision, started = Date.now();
    try {
      const { data: msg, error } = await client.from('messages')
        .select('id, sender_id, conversation_id, deleted_for, expires_at, message_type')
        .eq('id', row.id).maybeSingle();
      if (error || !msg) return eventResult(source, 'message-read-denied-or-failed');
      if (msg.sender_id === id || msg.message_type === 'system' || (msg.deleted_for || []).includes(id) ||
          (msg.expires_at && Date.parse(msg.expires_at) <= Date.now())) return eventResult(source, 'message-not-eligible');
      const { data: conv, error: convError } = await client.from('conversations')
        .select('id, user1_id, user2_id, is_group, is_note, hidden_by, muted_by').eq('id', msg.conversation_id).maybeSingle();
      if (convError || !conv) return eventResult(source, 'conversation-read-denied-or-failed');
      if (conv.is_note || (conv.hidden_by || []).includes(id) || (conv.muted_by || []).includes(id)) return eventResult(source, 'conversation-muted-hidden-or-note');
      if (conv.is_group) {
        const { data: membership, error: memberError } = await client.from('conversation_members')
          .select('user_id').eq('conversation_id', conv.id).eq('user_id', id).maybeSingle();
        if (memberError || !membership) return eventResult(source, 'not-a-group-member');
      } else if (conv.user1_id !== id && conv.user2_id !== id) return eventResult(source, 'not-a-participant');
      if (visible !== visibilityRevision || Date.now() - started > 3000) return eventResult(source, 'event-stale');
      await once('message:' + msg.id, 'message', owner, source);
    } catch (_) { return eventResult(source, 'message-check-failed'); }
  }

  window.FUSound = { play, interaction, prepareInteraction, confirmInteraction, discardInteraction,
    isEnabled: () => enabled, setEnabled,
    isInteractionsEnabled: () => interactionsEnabled, setInteractionsEnabled, diagnostics };
  window.FreeUpperSounds = { notification, message, bindClient, preferenceState, channel };
  window.addEventListener('storage', event => {
    if (userId && (event.key === INTERACTION_CACHE + userId || event.key === null)) {
      interactionsEnabled = read(INTERACTION_CACHE + userId) !== false;
      if (!interactionsEnabled) { stop(interactionNodes); preparedInteractions.clear(); }
      changed();
    }
    if (userId && event.key === CACHE + userId && !saving) {
      revision++;
      setLocal(read(CACHE + userId) !== false);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { visibilityRevision++; stop(); }
    else void sync();
  });
  window.addEventListener('pageshow', () => { void sync(); });
  window.addEventListener('online', () => { void sync(); });
  // Older PWA caches may serve auth.js without the explicit bindClient call.
  // Its defer/body script still creates window.sb before DOMContentLoaded.
  document.addEventListener('DOMContentLoaded', () => bindClient(window.sb), { once: true });
  window.FreeUpperScreen?.register?.({ suspend() {
    visibilityRevision++; activation = null; preparedInteractions.clear();
    // Tab changes stop content feedback, not the visible shell's navigation cue.
    // Document hiding, logout and the mute control still stop every category.
    stop(new Set([...active].filter(node => !navigationNodes.has(node))));
  } });
  bindClient(window.sb);
})();
