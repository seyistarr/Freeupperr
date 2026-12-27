/* ============================================================
   FreeUpper — settings.js (final)
   Requires auth.js to run first (window.sb + window.AuthUser).
   Uses the 'blocks' table and RPC functions: block_user, unblock_user.
   ============================================================ */
(function () {
  'use strict';

  if (!window.sb) {
    console.error('settings.js: auth.js must load first (window.sb missing).');
    return;
  }
  var sb = window.sb;

  function bindInteractionToggle() {
    var toggle = document.getElementById('interactionSoundsToggle');
    var errorLabel = document.getElementById('interactionSoundsError');
    if (!toggle) return;
    function reflect() {
      var state = window.FreeUpperSounds?.preferenceState();
      toggle.checked = state?.interactionsEnabled !== false;
      toggle.disabled = !state?.authenticated;
    }
    window.addEventListener('fu-sound-preference', reflect);
    reflect();
    toggle.addEventListener('change', function () {
      errorLabel.textContent = '';
      try { window.FUSound.setInteractionsEnabled(toggle.checked); }
      catch (_) { errorLabel.textContent = 'Could not save interaction sounds. Please try again.'; }
      reflect();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindInteractionToggle);
  else bindInteractionToggle();

  function bindSoundToggle() {
    var toggle = document.getElementById('notificationSoundsToggle');
    var errorLabel = document.getElementById('notificationSoundsError');
    if (!toggle) return;
    var testButton = document.getElementById('notificationTestSound');
    var testResult = document.getElementById('notificationTestResult');
    var diagnosticsLabel = document.getElementById('notificationSoundDiagnostics');
    var preferenceSyncError = false;
    function showDiagnostics() {
      if (diagnosticsLabel && window.FUSound) {
        diagnosticsLabel.textContent = JSON.stringify(window.FUSound.diagnostics(), null, 2);
      }
    }
    function reflect(event) {
      var state = event.detail;
      toggle.checked = state.enabled;
      toggle.disabled = !state.authenticated || !state.ready || state.saving;
      if (testButton) testButton.disabled = !state.authenticated;
      if (window.FUSound?.diagnostics().preferenceStatus === 'error') {
        preferenceSyncError = true;
        errorLabel.textContent = window.fuT('Sound preference could not be synchronized. Automatic sounds are paused. Test sound still checks audio directly.');
      } else if (preferenceSyncError && state.ready) {
        preferenceSyncError = false;
        errorLabel.textContent = '';
      }
      showDiagnostics();
    }
    window.addEventListener('fu-sound-preference', reflect);
    window.addEventListener('fu-sound-diagnostics', showDiagnostics);
    if (window.FreeUpperSounds) reflect({ detail: window.FreeUpperSounds.preferenceState() });
    if (testResult) testResult.textContent = window.FUSound
      ? 'Tap Test sound to check audio independently of notifications.'
      : 'Sound manager did not load. Reopen this page while online.';
    if (testButton) testButton.addEventListener('click', function (event) {
      // Keep this call in the original tap: no settings fetch or Realtime wait.
      var playback = window.FUSound.play('notify', { preview: true, event: event });
      testButton.disabled = true;
      testResult.textContent = 'Testing audio…';
      playback.then(function (scheduled) {
        var status = window.FUSound.diagnostics();
        testResult.textContent = scheduled
          ? 'Sound scheduled. If you heard it, audio works; silent notifications point to the event path. If you heard nothing, check device audio/output. This test does not use Realtime.'
          : 'Test sound was not scheduled: ' + (status.lastPlay?.reason || 'audio unavailable') + '. See the diagnostics below.';
      }).catch(function () {
        testResult.textContent = 'Audio test failed. See the diagnostics below.';
      }).finally(function () {
        testButton.disabled = !window.FreeUpperSounds.preferenceState().authenticated;
        showDiagnostics();
      });
    });
    toggle.addEventListener('change', async function () {
      var previous = window.FUSound.isEnabled();
      toggle.disabled = true;
      errorLabel.textContent = '';
      try {
        await window.FUSound.setEnabled(toggle.checked);
      } catch (_) {
        toggle.checked = previous;
        errorLabel.textContent = window.fuT('Could not save notification sounds. Please try again.');
      } finally {
        // The manager owns availability after sign-out/account changes.
        if (window.FreeUpperSounds) reflect({ detail: window.FreeUpperSounds.preferenceState() });
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindSoundToggle);
  else bindSoundToggle();

  // ─── HELPERS ──────────────────────────────────────────────
  function getCurrentUser() {
    if (window.AuthUser && window.AuthUser.getCurrentUser) {
      return window.AuthUser.getCurrentUser();
    }
    return null;
  }

  function updateLocalCache(updates) {
    var user = getCurrentUser();
    if (!user) return;
    Object.assign(user, updates);
    if (window.AuthUser && window.AuthUser.updateCurrentUser) {
      window.AuthUser.updateCurrentUser(user);
    }
    document.dispatchEvent(new CustomEvent('profileUpdated', { detail: { user: user } }));
  }

  // ─── UPDATE PROFILE FLAGS ──────────────────────────────────
  async function updateFlags(updates) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in to update settings.');

    var payload = {};
    if (updates.isPrivate !== undefined) payload.is_private = updates.isPrivate;
    if (updates.hideFollowerCount !== undefined) payload.hide_follower_count = updates.hideFollowerCount;
    if (updates.activityStatus !== undefined) payload.activity_status = updates.activityStatus;
    if (updates.displayName !== undefined) payload.display_name = updates.displayName;
    if (updates.username !== undefined) payload.username = updates.username;
    if (updates.bio !== undefined) payload.bio = updates.bio;
    if (updates.website !== undefined) payload.website = updates.website;
    // DOB/gender are private profile_setup data. Gender goes through RPC below;
    // DOB is read-only after signup and is never written from settings.
    if (updates.country !== undefined) payload.country = updates.country;
    if (updates.countryCode !== undefined) payload.profile_country_code = updates.countryCode || null;
    if (updates.region !== undefined) payload.profile_region = updates.region || null;
    if (updates.avatar !== undefined) payload.avatar_url = updates.avatar;
    if (updates.tags !== undefined) payload.tags = updates.tags;
    if (updates.showInSuggestions !== undefined) payload.show_in_suggestions = updates.showInSuggestions;
    if (updates.hiddenTabs !== undefined) payload.hidden_tabs = updates.hiddenTabs;
    if (updates.tabAudiences !== undefined) payload.tab_audiences = updates.tabAudiences;
    if (updates.city !== undefined) payload.city = updates.city;
    if (updates.hideAllPosts !== undefined) payload.hide_all_posts = updates.hideAllPosts;

    if (updates.gender) {
      var genderResult = await sb.rpc('update_my_gender', { p_gender: updates.gender });
      if (genderResult.error) throw genderResult.error;
    }
    if (Object.keys(payload).length) {
      var { data, error } = await sb.from('profiles').update(payload).eq('id', user.id).select('id').single();
      if (error) throw error;
      if (!data || data.id !== user.id) throw new Error('Settings were not saved. Please try again.');
    }
    if (updates.phone !== undefined) {
      // Phone is not client-readable/writable on profiles (D10).
      var phoneResult = await sb.rpc('update_my_phone', { p_phone: updates.phone });
      if (phoneResult.error) throw phoneResult.error;
    }

    updateLocalCache(updates);
  }

  // ─── CHANGE PASSWORD ──────────────────────────────────────
  async function changePassword(currentPassword, newPassword) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in.');

    var { error: signInError } = await sb.auth.signInWithPassword({
      email: user.email,
      password: currentPassword
    });
    if (signInError) throw new Error('Current password is incorrect');

    var { error } = await sb.auth.updateUser({ password: newPassword });
    if (error) throw error;
  }

  // ─── SAVE PROFILE (used by settings.html) ──────────────────
  async function saveProfile() {
    var dn = document.getElementById('eDN')?.value?.trim();
    var un = document.getElementById('eUN')?.value?.trim();
    var bio = document.getElementById('eBio')?.value?.trim();

    var updates = {
      displayName: dn || 'Guest',
      username: un || 'user',
      bio: bio || '',
      tags: window._pendingPills || [],
      gender: window._selGender || '',
      country: window._selCountryName || window._selCountry || '',
      countryCode: window._selCountryCode || '',
      region: window._selRegion || '',
    };

    try {
      await updateFlags(updates);
      if (typeof updateNavAvatar === 'function') updateNavAvatar();
      if (typeof closeFS === 'function') closeFS('editProfileModal');
      if (typeof showToast === 'function') showToast(window.fuT('Profile updated!'), 'g');
    } catch (err) {
      if (typeof showToast === 'function') showToast(err.message, 'r');
      else console.error(err);
    }
  }

  // ─── VERIFICATION (SIMPLE ORIGINAL VERSION) ──────────────
  // getAccountTypes has been removed – no longer needed.
  async function submitVerification({ category, reason, link }) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in to request verification.');

    var { data: existing } = await sb
      .from('verification_requests')
      .select('id')
      .eq('user_id', user.id)
      .eq('status', 'pending')
      .maybeSingle();

    if (existing) throw new Error('You already have a pending request');

    var { data, error } = await sb
      .from('verification_requests')
      .insert({ user_id: user.id, category: category, reason: reason, link: link || '' })
      .select()
      .single();

    if (error) throw error;
    updateLocalCache({ verificationStatus: 'pending' });
    return data;
  }

  async function withdrawVerification() {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in.');

    var { error } = await sb
      .from('verification_requests')
      .delete()
      .eq('user_id', user.id)
      .eq('status', 'pending');

    if (error) throw error;
    updateLocalCache({ verificationStatus: 'none' });
  }

  async function getVerificationStatus() {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return { status: 'none' };

    var { data, error } = await sb
      .from('verification_requests')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(1);

    if (error || !data || data.length === 0) return { status: 'none' };
    return data[0];
  }

  // ─── BLOCKED USERS ────────────────────────────────────────
  async function listBlockedUsers() {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return [];

    var { data, error } = await sb
      .from('blocks')
      .select(`
        blocked_id,
        profiles:blocked_id (
          id,
          display_name,
          username,
          avatar_url,
          verified_status
        )
      `)
      .eq('blocker_id', user.id);

    if (error) throw error;

    return (data || []).map(function(row) {
      var p = row.profiles || {};
      return {
        id: p.id,
        name: p.display_name || 'Unknown',
        username: p.username || '',
        avatar: p.avatar_url || null,
        handle: p.username ? '@' + p.username : '',
        verified_status: p.verified_status || 'none'
      };
    });
  }

  async function blockUser(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in.');
    if (userId === user.id) throw new Error('You cannot block yourself.');

    var { data, error } = await sb.rpc('block_user', { p_blocked_id: userId });
    if (error) throw error;
    return data;
  }

  async function unblockUser(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in.');

    var { data, error } = await sb.rpc('unblock_user', { p_blocked_id: userId });
    if (error) throw error;
    return data;
  }

  async function isBlocked(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return false;

    var { data, error } = await sb
      .from('blocks')
      .select('blocked_id')
      .eq('blocker_id', user.id)
      .eq('blocked_id', userId)
      .maybeSingle();

    if (error) throw error;
    return !!data;
  }

  // ─── FOLLOWS ──────────────────────────────────────────────
  async function followUser(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in to follow.');
    if (userId === user.id) throw new Error('You cannot follow yourself.');

    var { error } = await sb
      .from('follows')
      .insert({ follower_id: user.id, following_id: userId });

    if (error) throw error;
  }

  async function unfollowUser(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in.');

    var { error } = await sb
      .from('follows')
      .delete()
      .eq('follower_id', user.id)
      .eq('following_id', userId);

    if (error) throw error;
  }

  async function getFollowCounts(userId) {
    var { count: followers } = await sb
      .from('follows')
      .select('*', { count: 'exact', head: true })
      .eq('following_id', userId);

    var { count: following } = await sb
      .from('follows')
      .select('*', { count: 'exact', head: true })
      .eq('follower_id', userId);

    return { followers: followers || 0, following: following || 0 };
  }

  async function isFollowing(userId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return false;

    var { count } = await sb
      .from('follows')
      .select('*', { count: 'exact', head: true })
      .eq('follower_id', user.id)
      .eq('following_id', userId);

    return count > 0;
  }

  // ─── BOOKMARKS ─────────────────────────────────────────────
  async function toggleBookmark(postId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in to bookmark.');

    var { data: existing } = await sb
      .from('bookmarks')
      .select('*')
      .eq('user_id', user.id)
      .eq('post_id', postId)
      .maybeSingle();

    if (existing) {
      await sb.from('bookmarks').delete().eq('user_id', user.id).eq('post_id', postId);
      return false;
    } else {
      await sb.from('bookmarks').insert({ user_id: user.id, post_id: postId });
      return true;
    }
  }

  async function getBookmarks() {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return [];

    var { data, error } = await sb
      .from('bookmarks')
      .select('post_id')
      .eq('user_id', user.id);

    if (error) throw error;
    return (data || []).map(function(b) { return b.post_id; });
  }

  // ─── SHARES ────────────────────────────────────────────────
  async function toggleShare(postId) {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) throw new Error('Please sign in to share.');

    var { data: existing } = await sb
      .from('shares')
      .select('*')
      .eq('user_id', user.id)
      .eq('post_id', postId)
      .maybeSingle();

    if (existing) {
      await sb.from('shares').delete().eq('user_id', user.id).eq('post_id', postId);
      return false;
    } else {
      await sb.from('shares').insert({ user_id: user.id, post_id: postId });
      return true;
    }
  }

  async function getShares() {
    var user = getCurrentUser();
    if (!user || !user.isLoggedIn) return [];

    var { data, error } = await sb
      .from('shares')
      .select('post_id')
      .eq('user_id', user.id);

    if (error) throw error;
    return (data || []).map(function(s) { return s.post_id; });
  }

  // ─── SESSIONS (Edge Function) ──────────────────────────────
  async function _extractFunctionError(error, fallback) {
    if (error && error.context && typeof error.context.json === 'function') {
      try {
        var body = await error.context.json();
        if (body && body.error) return body.error;
      } catch (e) { /* ignore */ }
    }
    return (error && error.message) || fallback;
  }

  async function listSessions() {
    var { data, error } = await sb.functions.invoke('manage-sessions', {
      body: { action: 'list' }
    });
    if (error) throw new Error(await _extractFunctionError(error, 'Failed to load sessions'));
    return data.sessions || [];
  }

  async function revokeSession(sessionId) {
    var { data, error } = await sb.functions.invoke('manage-sessions', {
      body: { action: 'revoke', session_id: sessionId }
    });
    if (error) throw new Error(await _extractFunctionError(error, 'Failed to revoke session'));
    return data;
  }

  async function revokeOtherSessions(currentSessionId) {
    if (!currentSessionId) throw new Error('Current session ID is required');
    var { data, error } = await sb.functions.invoke('manage-sessions', {
      body: { action: 'revoke_others', current_session_id: currentSessionId }
    });
    if (error) throw new Error(await _extractFunctionError(error, 'Failed to revoke other sessions'));
    return data;
  }

  async function getCurrentSessionId() {
    var { data } = await sb.auth.getSession();
    if (data && data.session) {
      try {
        var payload = JSON.parse(atob(data.session.access_token.split('.')[1]));
        return payload.session_id || null;
      } catch (e) {
        console.warn('Could not decode session_id', e);
        return null;
      }
    }
    return null;
  }

  // ─── DELETE ACCOUNT ──────────────────────────────────────
  async function deleteAccount() {
    var { data, error } = await sb.functions.invoke('delete-account', {
      method: 'POST',
      body: {}
    });
    if (error) throw new Error(error.message || 'Failed to delete account');
    return data;
  }

  // ─── SIGN OUT ─────────────────────────────────────────────
  async function signOut() {
    await sb.auth.signOut();
  }


  // ─── ENCRYPTED BACKUP (optional recovery kit) ─────────────
  // Private 1:1 text is encrypted by default; this panel is the only
  // user-facing encryption surface. Logic is account-scoped: it covers all
  // of the user's 1:1 conversations, not one chat.
  function privateTextApi() {
    if (window.FreeUpperPrivateText) return Promise.resolve(window.FreeUpperPrivateText);
    return new Promise(function (resolve, reject) {
      var settled = false;
      function finish(fn, value) { if (!settled) { settled = true; fn(value); } }
      // A stale/mixed-version module graph fails to link silently; retry
      // with a fresh versioned import and surface the real module error
      // instead of a generic offline message.
      var timer = setTimeout(function () {
        import('/chat-private-text-bridge.js?v=e2ee-default-v13').then(function () {
          if (window.FreeUpperPrivateText) finish(resolve, window.FreeUpperPrivateText);
          else finish(reject, new Error('Encryption module failed to initialize.'));
        }, function (error) {
          console.error('Encryption module failed to load:', error);
          finish(reject, new Error('Encryption module failed to load: ' +
            (error && error.message || error)));
        });
      }, 8000);
      window.addEventListener('freeupper-private-text-ready', function () {
        clearTimeout(timer);
        finish(resolve, window.FreeUpperPrivateText);
      }, { once: true });
      if (window.FreeUpperPrivateText) {
        clearTimeout(timer);
        finish(resolve, window.FreeUpperPrivateText);
      }
    });
  }
  function bindEncryptedBackupPanel() {
    var panel = document.getElementById('fuE2EERecoveryPanel');
    if (!panel || panel.dataset.bound) return;
    panel.dataset.bound = '1';
    var status = panel.querySelector('#fuE2EERecoveryStatus');
    function currentUserId() {
      var user = getCurrentUser();
      return user && user.id;
    }
    // Never surface raw storage/clone errors (Safari IndexedDB abort text
    // reached users verbatim); keep only known safe, actionable messages.
    function friendlyBackupError(error, action) {
      console.error('Encrypted backup ' + action + ' failed:', error);
      var message = error && error.message || '';
      if (/^No private chats/.test(message) ||
          /^Sign in again/.test(message) ||
          /^No encrypted private-text messages/.test(message) ||
          /recovery kit is incorrect/i.test(message) ||
          /Invalid FreeUpper recovery kit/i.test(message) ||
          /^Encrypted recovery backup was not found/.test(message) ||
          /^Encryption module failed to load/.test(message) ||
          /^Too many recovery attempts/.test(message) ||
          /^Enter a valid recovery code/.test(message) ||
          /^No encrypted backup was found/.test(message) ||
          /recovery code is incorrect/i.test(message) ||
          /^This backup generation is not the registered one/.test(message) ||
          /^Recovery authority on this device does not match/.test(message) ||
          /^This backup belongs to a different account/.test(message) ||
          /enter your recovery code again/.test(message))
        return message;
      var diagnostic = error && /^BK-\d+[a-z]?$/.test(error.code || '') &&
          /^[a-z-]+$/.test(error.stage || '')
        ? ' (' + error.code + ': ' + error.stage + ')' : '';
      if (action === 'restore')
        return 'Restore could not be completed on this device' + diagnostic + '. Check the backup ID and recovery kit, then try again.';
      if (action === 'approve')
        return 'Approval could not be completed on this device' + diagnostic + '. Please try again.';
      if (action === 'auto-restore')
        return 'Restore could not be completed on this device' + diagnostic + '. Check your recovery code, then try again.';
      return 'Backup could not be created' + diagnostic + '. Please try again; if it keeps happening, reopen FreeUpper and retry.';
    }
    async function fetchRecoveryConversationIds(userId) {
      var ids = [];
      for (var offset = 0; ; offset += 500) {
        var result = await sb.from('conversations')
          .select('id')
          .eq('is_group', false).eq('is_note', false)
          .or('user1_id.eq.' + userId + ',user2_id.eq.' + userId)
          .order('id', { ascending: true })
          .range(offset, offset + 499);
        if (result.error) throw result.error;
        ids.push.apply(ids, (result.data || []).map(function (item) { return item.id; }));
        if (!result.data || result.data.length < 500) break;
      }
      return ids;
    }
    async function refreshPendingDevices() {
      var container = panel.querySelector('#fuE2EEPendingDevices');
      var userId = currentUserId();
      if (!container || !userId) return;
      try {
        var security = await privateTextApi();
        var listed = await security.listDevices({ sb: sb, userId: userId });
        var pending = (listed.devices || []).filter(function (item) {
          return item.status === 'pending' && item.device_id !== listed.ownDeviceId;
        });
        container.innerHTML = '';
        if (!pending.length) return;
        var heading = document.createElement('div');
        heading.style.cssText = 'font-size:13px;font-weight:700;margin:16px 0 8px';
        heading.textContent = 'Devices awaiting approval (' + pending.length + ')';
        container.appendChild(heading);
        pending.forEach(function (item) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:12px;align-items:center;margin-top:8px;padding:12px;border:1px solid rgba(128,128,128,.22);border-radius:14px;background:rgba(128,128,128,.07)';
          var info = document.createElement('div');
          info.style.cssText = 'flex:1 1 auto;min-width:0;text-align:left';
          var label = document.createElement('div');
          label.style.cssText = 'font-size:13.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
          label.textContent = item.label || 'Recovered device';
          var fingerprint = document.createElement('div');
          fingerprint.style.cssText = 'font-size:11px;opacity:.6;margin-top:2px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
          fingerprint.textContent = 'Key ' + String(item.fingerprint || '').slice(0, 16);
          info.append(label, fingerprint);
          var approve = document.createElement('button');
          approve.type = 'button';
          approve.style.cssText = 'width:auto;flex:none;padding:9px 16px;border-radius:10px;border:none;background:var(--p);color:#fff;font-size:13px;font-weight:650;cursor:pointer';
          approve.textContent = 'Approve';
          approve.onclick = async function () {
            approve.disabled = true;
            try {
              await security.approveDevice({ sb: sb, userId: userId, targetDeviceId: item.device_id });
              status.textContent = 'Device approved. It can now use its restored encrypted history.';
              await refreshPendingDevices();
            } catch (error) {
              status.textContent = friendlyBackupError(error, 'approve');
              approve.disabled = false;
            }
          };
          row.append(info, approve);
          container.appendChild(row);
        });
      } catch (e) { /* Device list is best-effort in this panel. */ }
    }
    var autoStatusEl = panel.querySelector('#fuAutoBackupStatus');
    var setupButton = panel.querySelector('#fuSetupAutoBackup');
    var summaryEl = document.getElementById('fuAutoBackupSummary');
    var autoBackupState = null;
    function formatBackupTime(value) {
      if (!value) return '';
      var date = new Date(value);
      return isNaN(date.getTime()) ? '' : date.toLocaleString();
    }
    async function refreshAutoBackupStatus() {
      var userId = currentUserId();
      if (!userId || !autoStatusEl) return;
      try {
        var security = await privateTextApi();
        autoBackupState = await security.autoBackupStatus({ sb: sb, userId: userId });
        if (!autoBackupState.hasBackup) {
          autoStatusEl.textContent = 'Encrypted backup is off. Turn it on to protect your history if you lose this device.';
          if (summaryEl) summaryEl.textContent = 'Off — set up a recovery code';
          setupButton.textContent = 'Turn on encrypted backup';
        } else if (autoBackupState.enabledOnThisDevice) {
          autoStatusEl.textContent = 'Encrypted backup is on for this device.' +
            (autoBackupState.lastBackedUpAt
              ? ' Last backed up ' + formatBackupTime(autoBackupState.lastBackedUpAt) + '.' : '') +
            (autoBackupState.truncated
              ? ' Only your most recent history fits one snapshot; older history still syncs from your other devices.' : '');
          if (summaryEl) summaryEl.textContent = 'On' +
            (autoBackupState.lastBackedUpAt
              ? ' — last backed up ' + formatBackupTime(autoBackupState.lastBackedUpAt) : '');
          setupButton.textContent = 'Regenerate recovery code';
        } else {
          autoStatusEl.textContent = 'An encrypted backup exists, but automatic backup is not enabled on this device. Enter your recovery code below to restore your history and resume automatic backup here.';
          if (summaryEl) summaryEl.textContent = 'Backup found — enter recovery code on this device';
          setupButton.textContent = 'Regenerate recovery code';
          var input = panel.querySelector('#fuRecoveryCodeInput');
          if (input && window.location.hash === '#encrypted-backup') input.focus();
        }
        if (autoBackupState.lastError)
          autoStatusEl.textContent += ' Last attempt: ' +
            (/IDBTransaction|DataCloneError|AbortError|ConstraintError|QuotaExceededError/i.test(autoBackupState.lastError)
              ? 'could not be saved on this device; it will retry automatically.'
              : autoBackupState.lastError);
      } catch (e) {
        autoStatusEl.textContent = 'Encrypted backup status is unavailable right now.';
      }
    }
    setupButton.onclick = async function () {
      var userId = currentUserId();
      if (!userId) { status.textContent = 'Sign in again to set up encrypted backup.'; return; }
      var regenerate = !!(autoBackupState && autoBackupState.hasBackup);
      if (regenerate && !window.confirm('Regenerate your recovery code?\n\nYour old code will stop working once the new backup is saved. Save the new code somewhere safe.'))
        return;
      setupButton.disabled = true;
      status.textContent = 'Creating your encrypted backup…';
      try {
        var security = await privateTextApi();
        await security.prepare({ sb: sb, userId: userId });
        var result = await security.setupAutoBackup({
          sb: sb, userId: userId, regenerate: regenerate
        });
        status.textContent = '';
        var heading = document.createElement('div');
        heading.style.cssText = 'font-size:13px;font-weight:700';
        heading.textContent = 'Save your recovery code now — it is shown only once.';
        status.appendChild(heading);
        var note = document.createElement('div');
        note.style.cssText = 'margin-top:6px';
        note.textContent = result.warning +
          ' Backed up ' + result.messageCount + ' message keys and ' +
          result.groupEpochCount + ' group keys.' +
          (result.skippedCount ? ' ' + result.skippedCount + ' not readable on this device yet and skipped.' : '') +
          (result.enabledOnThisDevice ? '' : ' Automatic backup could not be enabled on this device; enter the code below to enable it.');
        status.appendChild(note);
        var codeBox = document.createElement('textarea');
        codeBox.readOnly = true;
        codeBox.value = result.recoveryCode;
        codeBox.setAttribute('aria-label', 'Your one-time recovery code');
        codeBox.style.cssText = 'width:100%;min-height:56px;margin-top:8px;padding:10px;border-radius:8px;user-select:all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;box-sizing:border-box';
        status.appendChild(codeBox);
        var copy = document.createElement('button');
        copy.type = 'button'; copy.textContent = 'Copy recovery code';
        copy.style.cssText = 'width:100%;margin-top:6px;padding:10px;border-radius:10px;font-weight:600;cursor:pointer';
        copy.onclick = async function () {
          try { await navigator.clipboard.writeText(result.recoveryCode); copy.textContent = 'Copied'; }
          catch (e) { codeBox.focus(); codeBox.select(); }
        };
        status.appendChild(copy);
        var download = document.createElement('button');
        download.type = 'button'; download.textContent = 'Download recovery code';
        download.style.cssText = 'width:100%;margin-top:6px;padding:10px;border-radius:10px;font-weight:600;cursor:pointer';
        download.onclick = function () {
          var blob = new Blob([
            'FreeUpper recovery code\n\n' + result.recoveryCode +
            '\n\nKeep this somewhere safe. Anyone with this code and access to your account can restore your encrypted chat history. FreeUpper cannot retrieve it.\n'
          ], { type: 'text/plain' });
          var url = URL.createObjectURL(blob);
          var link = document.createElement('a');
          link.href = url;
          link.download = 'freeupper-recovery-code.txt';
          link.click();
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        };
        status.appendChild(download);
        var saved = document.createElement('button');
        saved.type = 'button'; saved.textContent = 'I saved my recovery code';
        saved.style.cssText = 'width:100%;margin-top:6px;padding:10px;border-radius:10px;font-weight:650;cursor:pointer';
        saved.onclick = function () {
          codeBox.value = '';
          status.textContent = 'Encrypted backup is on. New snapshots upload automatically after you send or open chats.';
          refreshAutoBackupStatus();
        };
        status.appendChild(saved);
        await refreshAutoBackupStatus();
      } catch (error) {
        status.textContent = friendlyBackupError(error, 'create');
      } finally { setupButton.disabled = false; }
    };
    panel.querySelector('#fuRestoreAutoBackup').onclick = async function () {
      var input = panel.querySelector('#fuRecoveryCodeInput');
      var recoveryCode = (input.value || '').trim();
      var userId = currentUserId();
      if (!recoveryCode) { status.textContent = 'Enter your recovery code first.'; input.focus(); return; }
      if (!userId) { status.textContent = 'Sign in again to restore your encrypted backup.'; return; }
      var button = panel.querySelector('#fuRestoreAutoBackup');
      button.disabled = true;
      status.textContent = 'Decrypting your encrypted backup on this device…';
      try {
        var security = await privateTextApi();
        var result;
        try {
          // Trusted/auto-trusted device: enable + restore history keys.
          result = await security.enableAutoBackup({
            sb: sb, userId: userId, recoveryCode: recoveryCode
          });
          status.textContent = 'History restored (' + result.restoredMessageCount +
            ' message keys, ' + result.groupEpochCount + ' group keys). ' +
            'Automatic encrypted backup is now on for this device.';
        } catch (enableError) {
          if (!/awaiting approval|revoked|pending|trusted device/i.test(enableError?.message || ''))
            throw enableError;
          // Pending/revoked device: the code is the explicit approval
          // factor that trusts a fresh device identity.
          result = await security.restoreAutoBackup({
            sb: sb, userId: userId, recoveryCode: recoveryCode
          });
          status.textContent = result.deviceApprovalStillRequired
            ? 'Restored ' + result.restoredMessageCount + ' message keys locally. This device is pending approval by an existing trusted device.'
            : 'History restored and this device is now trusted for encryption (' +
              result.restoredMessageCount + ' message keys, ' +
              result.restoredGroupEpochCount + ' group keys).';
        }
        input.value = '';
        await refreshAutoBackupStatus();
        await refreshPendingDevices();
      } catch (error) {
        status.textContent = friendlyBackupError(error, 'auto-restore');
      } finally { button.disabled = false; }
    };
    panel.querySelector('#fuRestoreE2EEBackup').onclick = async function () {
      var backupId = window.prompt('Enter the backup ID from your recovery record:');
      if (!backupId) return;
      var recoveryKit = window.prompt('Enter your recovery kit. It is never sent to FreeUpper:');
      if (!recoveryKit) return;
      var button = panel.querySelector('#fuRestoreE2EEBackup');
      var userId = currentUserId();
      if (!userId) { status.textContent = 'Sign in again to restore an encrypted backup.'; return; }
      button.disabled = true;
      status.textContent = 'Decrypting and validating the backup…';
      try {
        var security = await privateTextApi();
        var conversationIds = await fetchRecoveryConversationIds(userId);
        if (!conversationIds.length)
          throw new Error('No private chats were found for this account.');
        var result = await security.restoreRecoveryBackup({
          sb: sb, userId: userId, backupId: backupId,
          recoveryKit: recoveryKit, conversationIds: conversationIds
        });
        status.textContent = result.deviceApprovalStillRequired
          ? 'Restored ' + result.restoredMessageCount + ' historical message keys locally. This device is pending approval by an existing trusted device.'
          : 'History restored and this device is now trusted for encryption (' + result.restoredMessageCount + ' historical message keys).';
        await refreshPendingDevices();
      } catch (error) {
        status.textContent = friendlyBackupError(error, 'restore');
      } finally { button.disabled = false; }
    };
    refreshPendingDevices();
    refreshAutoBackupStatus();
    if (window.location.hash === '#encrypted-backup')
      document.getElementById('encrypted-backup')?.scrollIntoView();
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', bindEncryptedBackupPanel);
  else bindEncryptedBackupPanel();

  // ─── EXPOSE ───────────────────────────────────────────────
  window.SettingsAPI = {
    updateFlags,
    changePassword,
    saveProfile,

    // Verification (simple version – getAccountTypes removed)
    submitVerification,
    withdrawVerification,
    getVerificationStatus,

    listBlockedUsers,
    unblockUser,
    blockUser,
    isBlocked,

    followUser,
    unfollowUser,
    getFollowCounts,
    isFollowing,

    toggleBookmark,
    getBookmarks,
    toggleShare,
    getShares,

    listSessions,
    revokeSession,
    revokeOtherSessions,
    getCurrentSessionId,

    deleteAccount,
    signOut
  };

  console.log('✅ settings.js loaded');
})();
