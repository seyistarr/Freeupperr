window.fuCommentsCount = function(node, count) {
  if (!node) return;
  const total = Math.max(0, Number(count) || 0);
  node.removeAttribute('data-i18n');
  node.dataset.i18nCount = String(total);
  node.textContent = window.FreeUpperI18n ? window.FreeUpperI18n.commentsCount(total) : total + (total === 1 ? ' comment' : ' comments');
};
window.fuT = window.fuT || function(key, values) { return window.FreeUpperI18n ? window.FreeUpperI18n.t(key, values) : key; };
// Register once in the outer document. Preserve a Firebase-owned root scope.
// FreeUpper Smart Updates: check for a new release on open, periodically while
// the app is active, and when the user returns to it. A downloaded update
// waits until the user taps Update — activation is never silent, so retained
// drafts, the login session and encryption data stay intact. No reinstalling.
if (window === window.top && window.isSecureContext && 'serviceWorker' in navigator) {
  const CHECK_INTERVAL_MS = 30 * 60 * 1000;
  const RETURN_CHECK_AFTER_MS = 5 * 60 * 1000;
  const DISMISSED_KEY = 'freeupper_smart_update_dismissed';
  let registration = null;
  let waitingWorker = null;
  let pendingVersion = '';
  let updateReady = false;
  let applyingUpdate = false;
  let reloadingForUpdate = false;
  let lastCheckAt = 0;
  let progressSeen = 0;
  let card = null;

  const storageGet = key => { try { return window.localStorage.getItem(key); } catch (e) { return null; } };
  const storageSet = (key, value) => { try { window.localStorage.setItem(key, value); } catch (e) { /* private mode */ } };

  function workerVersion(worker) {
    return new Promise(resolve => {
      if (!worker || typeof MessageChannel === 'undefined') return resolve(null);
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 800);
      channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data || null); };
      try { worker.postMessage({ type: 'FU_GET_VERSION' }, [channel.port2]); }
      catch (e) { clearTimeout(timer); resolve(null); }
    });
  }

  function ensureCard() {
    if (card || !document.body) return card;
    const style = document.createElement('style');
    style.textContent = [
      '#fuSmartUpdate{position:fixed;left:12px;right:12px;bottom:calc(84px + env(safe-area-inset-bottom,0px));z-index:2147483000;max-width:440px;margin:0 auto;background:#fff;color:#111827;border:1px solid rgba(17,24,39,.08);border-radius:20px;box-shadow:0 18px 50px rgba(0,0,0,.28);padding:16px;font-family:Plus Jakarta Sans,-apple-system,BlinkMacSystemFont,Segoe UI,system-ui,sans-serif;transform:translateY(16px);opacity:0;pointer-events:none;transition:transform .25s ease,opacity .25s ease}',
      '#fuSmartUpdate.show{transform:none;opacity:1;pointer-events:auto}',
      '#fuSmartUpdate .fu-su-head{display:flex;gap:12px;align-items:center}',
      '#fuSmartUpdate img{width:44px;height:44px;border-radius:12px;flex:none}',
      '#fuSmartUpdate h3{margin:0;font-size:16px;font-weight:800}',
      '#fuSmartUpdate p{margin:3px 0 0;font-size:13px;line-height:1.45;color:#6b7280}',
      '#fuSmartUpdate .fu-su-bar{height:6px;border-radius:99px;background:rgba(17,24,39,.1);overflow:hidden;margin:14px 0 4px;display:none}',
      '#fuSmartUpdate .fu-su-fill{height:100%;width:0;border-radius:99px;background:#7c3aed;transition:width .2s ease}',
      '#fuSmartUpdate .fu-su-status{font-size:12px;color:#6b7280;min-height:16px}',
      '#fuSmartUpdate .fu-su-actions{display:flex;gap:10px;margin-top:12px}',
      '#fuSmartUpdate button{flex:1;border:0;border-radius:14px;padding:13px 14px;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit}',
      '#fuSmartUpdate .fu-su-later{background:rgba(17,24,39,.06);color:#111827}',
      '#fuSmartUpdate .fu-su-go{background:#7c3aed;color:#fff}',
      '#fuSmartUpdate .fu-su-go:disabled{opacity:.55;cursor:default}',
      '@media (prefers-color-scheme:dark){#fuSmartUpdate{background:#1f2430;color:#f9fafb;border-color:rgba(255,255,255,.1)}#fuSmartUpdate p,#fuSmartUpdate .fu-su-status{color:#9ca3af}#fuSmartUpdate .fu-su-later{background:rgba(255,255,255,.09);color:#f9fafb}#fuSmartUpdate .fu-su-bar{background:rgba(255,255,255,.12)}}'
    ].join('');
    document.head.appendChild(style);
    card = document.createElement('div');
    card.id = 'fuSmartUpdate';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-live', 'polite');
    card.setAttribute('aria-label', 'FreeUpper update available');
    card.innerHTML =
      '<div class="fu-su-head"><img src="/freeupper.png" alt="">' +
      '<div><h3 id="fuSuTitle">Update available</h3>' +
      '<p id="fuSuText">FreeUpper has an update ready. New features, improvements and bug fixes — your account and installed app stay intact.</p></div></div>' +
      '<div class="fu-su-bar" id="fuSuBar"><div class="fu-su-fill" id="fuSuFill"></div></div>' +
      '<div class="fu-su-status" id="fuSuStatus"></div>' +
      '<div class="fu-su-actions"><button type="button" class="fu-su-later" id="fuSuLater">Later</button>' +
      '<button type="button" class="fu-su-go" id="fuSuGo" disabled>Downloading…</button></div>';
    document.body.appendChild(card);
    card.querySelector('#fuSuLater').addEventListener('click', dismissCard);
    card.querySelector('#fuSuGo').addEventListener('click', applyUpdate);
    return card;
  }

  function renderCard() {
    const el = ensureCard();
    if (!el) return;
    const title = el.querySelector('#fuSuTitle');
    const go = el.querySelector('#fuSuGo');
    title.textContent = pendingVersion ? 'FreeUpper ' + pendingVersion + ' is available' : 'Update available';
    go.disabled = !updateReady || applyingUpdate;
    go.textContent = applyingUpdate ? 'Updating…' : (updateReady ? 'Download and update' : 'Downloading…');
    el.classList.add('show');
  }

  function hideCard() { if (card) card.classList.remove('show'); }

  function dismissCard() {
    if (pendingVersion) storageSet(DISMISSED_KEY, pendingVersion);
    hideCard();
  }

  function setProgress(completed, total) {
    const el = ensureCard();
    if (!el || !total) return;
    // Progress broadcasts can arrive out of order; never move backwards.
    progressSeen = Math.max(progressSeen, completed / total);
    const pct = Math.min(100, Math.round(progressSeen * 100));
    el.querySelector('#fuSuBar').style.display = 'block';
    el.querySelector('#fuSuFill').style.width = pct + '%';
    el.querySelector('#fuSuStatus').textContent =
      pct >= 100 ? 'Download complete — ready when you are.' : 'Downloading update… ' + pct + '%';
  }

  function hasUnsavedText() {
    const scan = doc => {
      try {
        for (const field of doc.querySelectorAll('textarea,[contenteditable="true"]')) {
          const value = field.value !== undefined ? field.value : field.textContent;
          if (value && value.trim()) return true;
        }
        for (const frame of doc.querySelectorAll('iframe')) {
          if (frame.contentDocument && scan(frame.contentDocument)) return true;
        }
      } catch (e) { /* cross-origin frame: nothing to protect there */ }
      return false;
    };
    return scan(document);
  }

  function applyUpdate() {
    if (!waitingWorker || !updateReady || applyingUpdate) return;
    if (hasUnsavedText() &&
        !window.confirm('You have unsaved text. Updating will reload FreeUpper and that text may be lost. Update anyway?')) return;
    applyingUpdate = true;
    renderCard();
    try { waitingWorker.postMessage({ type: 'FU_SKIP_WAITING' }); } catch (e) { /* fall through to reload */ }
    // iOS can occasionally drop controllerchange; one guarded reload is the
    // fallback so the user is never stuck on the old version after tapping.
    setTimeout(() => { if (applyingUpdate && !reloadingForUpdate) { reloadingForUpdate = true; window.location.reload(); } }, 4000);
  }

  async function noteWaitingWorker(worker, forceShow) {
    if (!worker || !navigator.serviceWorker.controller) return; // first install is not an update
    waitingWorker = worker;
    updateReady = true;
    const info = await workerVersion(worker);
    if (info && info.version) pendingVersion = info.version;
    setProgress(1, 1);
    if (forceShow || !pendingVersion || storageGet(DISMISSED_KEY) !== pendingVersion) renderCard();
  }

  function watchInstallingWorker(worker) {
    if (!worker) return;
    if (navigator.serviceWorker.controller) { updateReady = false; renderCard(); }
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') noteWaitingWorker(worker, false);
      else if (worker.state === 'redundant' && !updateReady) {
        hideCard();
        if (window.showToast) window.showToast('Update download did not finish. FreeUpper will try again later.');
      }
    });
  }

  async function checkForUpdate(manual) {
    if (!registration) return false;
    lastCheckAt = Date.now();
    try {
      await registration.update();
    } catch (e) {
      if (manual && window.showToast) window.showToast('Could not check for updates. Check your connection and try again.');
      return false;
    }
    if (registration.waiting) { await noteWaitingWorker(registration.waiting, !!manual); return true; }
    if (registration.installing) { watchInstallingWorker(registration.installing); return true; }
    if (manual && window.showToast) window.showToast('FreeUpper is up to date ✓');
    return false;
  }

  // Settings "App Version" row + manual check, reachable from mounted frames.
  window.FreeUpperSmartUpdates = {
    check: () => checkForUpdate(true),
    version: async () => {
      const info = await workerVersion(navigator.serviceWorker.controller);
      return info ? info.version : null;
    }
  };

  navigator.serviceWorker.addEventListener('message', event => {
    const data = event.data || {};
    if (data.type !== 'FU_UPDATE_PROGRESS') return;
    if (data.version && data.version !== pendingVersion) { pendingVersion = data.version; progressSeen = 0; }
    if (updateReady) { setProgress(1, 1); return; }
    if (navigator.serviceWorker.controller && storageGet(DISMISSED_KEY) !== pendingVersion) {
      renderCard();
      setProgress(data.completed, data.total);
    }
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!applyingUpdate || reloadingForUpdate) return; // never reload unasked
    reloadingForUpdate = true;
    window.location.reload();
  });

  const installWorker = async () => {
    try {
      const existing = await navigator.serviceWorker.getRegistration('/');
      // Chat already uses this root registration. Its script also imports the
      // offline policy, so a first chat visit does not replace an app-only worker.
      registration = existing || await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/', updateViaCache: 'none' });
      registration.addEventListener('updatefound', () => watchInstallingWorker(registration.installing));
      if (registration.waiting) await noteWaitingWorker(registration.waiting, false);
      await checkForUpdate(false);
      if (typeof setInterval !== 'undefined') {
        setInterval(() => { if (document.visibilityState === 'visible') checkForUpdate(false); }, CHECK_INTERVAL_MS);
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - lastCheckAt > RETURN_CHECK_AFTER_MS) checkForUpdate(false);
      });
      window.addEventListener('online', () => checkForUpdate(false));
    } catch (error) { console.warn('FreeUpper offline support unavailable', error); }
  };
  if (document.readyState === 'complete') installWorker();
  else window.addEventListener('load', installWorker, { once: true });
}
// Fill the Settings App Version row from the worker actually controlling the
// page (works standalone and inside the mounted shell). Static text remains
// the fallback when no worker answers yet.
if (window.isSecureContext && 'serviceWorker' in navigator && typeof MessageChannel !== 'undefined') {
  const fillVersionRow = () => {
    const badge = document.getElementById('fuAppVersionBadge');
    const sub = document.getElementById('fuAppVersionSub');
    const controller = navigator.serviceWorker.controller;
    if (!badge || !controller) return;
    const channel = new MessageChannel();
    const timer = setTimeout(() => {}, 800);
    channel.port1.onmessage = event => {
      clearTimeout(timer);
      if (event.data && event.data.version) {
        badge.textContent = 'v' + event.data.version;
        badge.removeAttribute('data-i18n');
        if (sub) { sub.textContent = 'Up to date — tap to check for updates'; sub.removeAttribute('data-i18n'); }
      }
    };
    try { controller.postMessage({ type: 'FU_GET_VERSION' }, [channel.port2]); } catch (e) { clearTimeout(timer); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fillVersionRow);
  else fillVersionRow();
}
// ============================================================
// GLOBAL UTILITIES – THEME, TOAST, USER CACHE, AUTHOR HELPERS
// Marketplace helpers: currency, time, badges, listings
// Used across all Freeupper pages
// ============================================================

(function() {
  'use strict';

  // ─── CONSTANTS ───────────────────────────────────────────────
  const USER_KEY = 'freeupper_user_profile';
  const DEFAULT_AVATAR = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="50" fill="#E5E7EB"/><circle cx="50" cy="38" r="16" fill="#9CA3AF"/><ellipse cx="50" cy="75" rx="30" ry="22" fill="#9CA3AF"/></svg>'
  );

  // The early shared controller owns theme state; global utilities only render controls.
  function updateThemeButton() {
    const theme = window.getCurrentTheme();
    document.querySelectorAll('.theme-toggle').forEach(btn => {
      btn.setAttribute('aria-pressed', String(theme === 'dark'));
      const svg = btn.querySelector('svg');
      if (svg) svg.innerHTML = theme === 'dark'
        ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
        : '<circle cx="12" cy="12" r="5"/><path d="M12 1v2m0 18v2M1 12h2m18 0h2M4.2 4.2l1.4 1.4m12.8 12.8 1.4 1.4M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>';
    });
  }
  document.addEventListener('themeChanged', updateThemeButton);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateThemeButton);
  else updateThemeButton();

  // ─── TOAST ────────────────────────────────────────────────────
  window.showToast = function(msg, type) {
    type = type || 'p';
    const w = document.getElementById('tw');
    if (!w) return;
    const el = document.createElement('div');
    el.className = 'toast';
    const colorMap = { p: 'tp', g: 'tg', r: 'tr', o: 'to' };
    el.innerHTML = '<div class="td ' + (colorMap[type] || 'tp') + '"></div>' + msg;
    w.appendChild(el);
    setTimeout(function() {
      el.classList.add('out');
      setTimeout(function() { if (el.parentNode) el.parentNode.removeChild(el); }, 260);
    }, 2600);
  };

  // ─── USER SESSION CACHE ──────────────────────────────────────
  // Caches only the current user's session info (for UI state like avatar in navbar)
  // All post/comment author data comes from Supabase profiles join – NOT from this cache.
  function getDefaultUser() {
    return {
      id: 'GUEST-' + Math.random().toString(36).substr(2, 9).toUpperCase(),
      username: '',
      displayName: 'Guest',
      bio: '',
      avatar: DEFAULT_AVATAR,
      isLoggedIn: false,
      verified: false,
      verificationStatus: 'none'
    };
  }

  window.getCurrentUser = function() {
    let user = JSON.parse(localStorage.getItem(USER_KEY));
    if (!user) {
      user = getDefaultUser();
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    }
    return user;
  };

  window.saveCurrentUser = function(user) {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        key: USER_KEY,
        newValue: JSON.stringify(user)
      }));
    } catch (e) { /* ignore */ }
  };

  // ─── AVATAR / NAV UPDATES ────────────────────────────────────
  window.updateNavAvatar = function() {
    const user = getCurrentUser();
    const avatars = document.querySelectorAll('.side-av, .nav-av');
    avatars.forEach(el => {
      el.src = user.avatar || DEFAULT_AVATAR;
      el.onerror = function() { this.style.display = 'none'; };
    });
  };

  // ─── AUTHOR HELPER ───────────────────────────────────────────
  // Given a profile object (from a post or comment join), return a clean author object.
  // Supports both new verified_status and old verified boolean columns.
  window.getAuthorFromProfile = function(profile) {
    if (!profile || !profile.id) {
      return {
        id: '',
        name: 'Anonymous',
        username: '',
        avatar: DEFAULT_AVATAR,
        verified_status: 'none',
        verified: false,
        is_private: false,
      };
    }

    let verifiedStatus = profile.verified_status || 'none';
    if (verifiedStatus === 'none' && profile.verified === true) {
      verifiedStatus = 'verified';
    }

    return {
      id: profile.id,
      name: profile.display_name || 'Anonymous',
      username: profile.username || '',
      avatar: profile.avatar_url || DEFAULT_AVATAR,
      verified_status: verifiedStatus,
      verified: verifiedStatus !== 'none' && verifiedStatus !== 'pending',
      is_private: profile.is_private || false,
    };
  };

  // ─── VERIFIED BADGE HTML ─────────────────────────────────────
  // Default size is now 'sm' (small). Pass 'std' for the standard badge
  // or 'lg' for the large profile-page badge.
  window.getVerifiedBadgeHTML = function(verifiedStatus, size) {
    if (!verifiedStatus || verifiedStatus === 'none' || verifiedStatus === 'pending') return '';
    const sizeClass = size === 'lg' ? 'verified-badge-lg' :
                      size === 'std' ? 'verified-badge' :
                      'verified-badge-sm';
    const label = verifiedStatus === 'official' ? 'Official' :
                  verifiedStatus === 'staff' ? 'Staff' :
                  verifiedStatus === 'business' ? 'Business' : 'Verified';
    return `<span class="${sizeClass}" title="${label}"><svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg></span>`;
  };

  // ─── UPDATE ALL VERIFIED BADGES IN A CONTAINER ──────────────
  // Scans all [data-author-badge-wrapper] elements and updates them
  window.updateVerifiedBadges = function(container) {
    if (!container) container = document.body;
    const wrappers = container.querySelectorAll('[data-author-badge-wrapper]');
    wrappers.forEach(wrapper => {
      const status = wrapper.dataset.verificationStatus || 'none';
      const size = wrapper.dataset.badgeSize || 'sm';
      wrapper.innerHTML = window.getVerifiedBadgeHTML(status, size);
      // Show/hide based on status
      if (status && status !== 'none' && status !== 'pending') {
        wrapper.style.display = 'inline-flex';
      } else {
        wrapper.style.display = 'none';
      }
    });
  };

  // ─── UPDATE AUTHOR UI ────────────────────────────────────────
  // Updates all DOM elements belonging to a specific user when their profile changes.
  window.updateAuthorUI = function(updatedProfile) {
    const avatar = updatedProfile.avatar_url || DEFAULT_AVATAR;
    const displayName = updatedProfile.display_name || 'Anonymous';
    const verifiedStatus = updatedProfile.verified_status || 'none';
    const isVerified = verifiedStatus !== 'none' && verifiedStatus !== 'pending';

    document.querySelectorAll(`[data-author-id="${updatedProfile.id}"]`).forEach(el => {
      // Avatar
      const avatarEl = el.querySelector('[data-author-avatar]');
      if (avatarEl) avatarEl.src = avatar;
      // Display name
      const nameEl = el.querySelector('[data-author-name]');
      if (nameEl) {
        const isHomeFeed = !!el.closest('.feed-post');
        nameEl.textContent = isHomeFeed && typeof window.truncateName === 'function'
          ? window.truncateName(displayName, 15) : displayName;
        if (isHomeFeed) nameEl.title = displayName;
      }
      // Keep the Home feed's inline handle consistent after profile updates.
      if (el.closest('.feed-post') && updatedProfile.username !== undefined) {
        const handleEl = el.querySelector('[data-author-handle]');
        const username = updatedProfile.username || '';
        if (handleEl) {
          handleEl.textContent = username ? '@' + (typeof window.truncateName === 'function'
            ? window.truncateName(username, 5) : username.slice(0, 5) + (username.length > 5 ? '…' : '')) : '';
          handleEl.title = username ? '@' + username : '';
          handleEl.style.display = username ? '' : 'none';
        }
      }
      // Verified badge wrapper
      const badgeWrapper = el.querySelector('[data-author-badge-wrapper]');
      if (badgeWrapper) {
        if (isVerified) {
          badgeWrapper.innerHTML = window.getVerifiedBadgeHTML(verifiedStatus, badgeWrapper.dataset.badgeSize || 'sm');
          badgeWrapper.style.display = '';
        } else {
          badgeWrapper.innerHTML = '';
          badgeWrapper.style.display = 'none';
        }
      }
    });
  };

  // ─── PROFILE UPDATE HELPER ──────────────────────────────────
  window.updateUserProfile = function(updates) {
    const user = getCurrentUser();
    Object.assign(user, updates);
    saveCurrentUser(user);
    updateNavAvatar();
    // Update own profile badge (if displayed)
    const badges = document.querySelectorAll('.verified-badge, .verified-badge-sm, .verified-badge-lg');
    badges.forEach(badge => {
      if (user && user.verified) {
        badge.classList.remove('hidden');
        badge.style.display = 'inline-flex';
      } else {
        badge.classList.add('hidden');
        badge.style.display = 'none';
      }
    });
    document.dispatchEvent(new CustomEvent('profileUpdated', {
      detail: { user: user }
    }));
    return user;
  };

  // ─── CROSS‑TAB PROFILE SYNC ─────────────────────────────────
  window.setupProfileSync = function(refreshCallback) {
    window.addEventListener('storage', function(e) {
      if (e.key === USER_KEY) {
        const user = getCurrentUser();
        updateNavAvatar();
        if (typeof refreshCallback === 'function') {
          refreshCallback(user);
        }
      }
    });

    document.addEventListener('profileUpdated', function(e) {
      if (e.detail && e.detail.user) {
        updateNavAvatar();
        if (typeof refreshCallback === 'function') {
          refreshCallback(e.detail.user);
        }
      }
    });
  };

  // ─── MARKETPLACE HELPERS ─────────────────────────────────────

  /**
   * Format a number as Nigerian Naira (₦) with commas.
   * @param {number|string} amount - The amount to format.
   * @returns {string} Formatted currency string.
   */
  window.formatCurrency = function(amount) {
    if (amount == null) return '₦0';
    const num = Number(amount);
    if (isNaN(num)) return '₦0';
    return window.FreeUpperI18n ? window.FreeUpperI18n.number(num, {style:'currency',currency:'NGN'}) : '₦' + num.toLocaleString('en-US');
  };

  /**
   * Get a human-readable relative time (e.g., "2h", "3d").
   * @param {string|Date} date - The date to compare.
   * @returns {string} Relative time string.
   */
  window.timeAgo = function(date) {
    const now = new Date();
    const diff = now - new Date(date);
    if (diff < 0) return 'just now';
    const seconds = Math.floor(diff / 1000);
    if (seconds < 60) return 'just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h';
    const days = Math.floor(hours / 24);
    if (days < 7) return days + 'd';
    const weeks = Math.floor(days / 7);
    if (weeks < 4) return weeks + 'w';
    const months = Math.floor(days / 30);
    if (months < 12) return months + 'mo';
    const years = Math.floor(days / 365);
    return years + 'y';
  };

  /**
   * Generate skeleton loader HTML for a listing card.
   * @param {number} count - Number of skeleton cards to generate.
   * @returns {string} HTML string of skeleton cards.
   */
  window.getListingSkeletons = function(count) {
    let html = '';
    for (let i = 0; i < count; i++) {
      html += `
        <div class="skeleton-card fade-in">
          <div class="skeleton skeleton-image"></div>
          <div class="skeleton skeleton-text w-75 mt-2"></div>
          <div class="skeleton skeleton-text w-50"></div>
          <div class="skeleton skeleton-text w-25 mt-1"></div>
        </div>
      `;
    }
    return html;
  };

  /**
   * Render a single listing card (for use in market tab or profile).
   * @param {Object} listing - Listing data from API.
   * @param {Object} options - { showSeller, showActions, onSave, onSelect }
   * @returns {string} HTML string.
   */
  window.renderListingCard = function(listing, options) {
    options = options || {};
    const cover = listing.images && listing.images.length > 0 ? listing.images[0].url : '';
    const price = window.formatCurrency(listing.price);
    const time = window.timeAgo(listing.created_at);
    const status = listing.status || 'active';
    const statusClass = status === 'active' ? 'active' :
                        status === 'sold' ? 'sold' :
                        status === 'archived' ? 'archived' : 'deleted';
    const seller = listing.profiles || {};
    const sellerName = seller.display_name || 'Anonymous';
    const sellerAvatar = seller.avatar_url || DEFAULT_AVATAR;
    const isVerified = seller.verified_status && seller.verified_status !== 'none' && seller.verified_status !== 'pending';
    const badgeHTML = isVerified ? window.getVerifiedBadgeHTML(seller.verified_status, 'sm') : '';

    const showSeller = options.showSeller !== false;
    const showActions = options.showActions !== false;

    let actionsHTML = '';
    if (showActions) {
      const isSaved = listing.saved || false;
      actionsHTML = `
        <button class="fav-btn ${isSaved ? 'saved' : ''}" data-listing-id="${listing.id}" onclick="event.stopPropagation();${options.onSave ? `window.${options.onSave}('${listing.id}')` : ''}">
          <svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
        </button>
      `;
    }

    return `
      <div class="listing-card fade-in" data-listing-id="${listing.id}" onclick="${options.onSelect ? `window.${options.onSelect}('${listing.id}')` : ''}">
        <div class="relative">
          ${cover ? `<img class="cover-image" src="${cover}" alt="${listing.title}" loading="lazy" />` : `<div class="cover-image skeleton" style="aspect-ratio:16/9;"></div>`}
          ${actionsHTML}
        </div>
        <div class="title">${listing.title}</div>
        <div class="price">${price}</div>
        ${showSeller ? `
          <div class="seller">
            <img class="avatar" src="${sellerAvatar}" alt="" />
            <span class="name">${sellerName} ${badgeHTML}</span>
          </div>
        ` : ''}
        <div class="meta">
          <span class="status-badge ${statusClass}">${status}</span>
          <span>${listing.location || 'Campus'}</span>
          <span>${time}</span>
          ${listing.views_count ? `<span>${listing.views_count}</span>` : ''}
        </div>
      </div>
    `;
  };

  // ─── INIT ────────────────────────────────────────────────────
  function initGlobal() {
    updateNavAvatar();
    // Update all badges on the page
    window.updateVerifiedBadges(document.body);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initGlobal);
  } else {
    initGlobal();
  }

  console.log('global.js loaded (full version with marketplace helpers)');
})();
