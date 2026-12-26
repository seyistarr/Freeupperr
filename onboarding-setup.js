/* FreeUpper three-step profile setup.
   Order: identity -> date of birth/home location -> gender -> interests.
   Backend contract: get_onboarding_state, save_onboarding_identity,
   save_onboarding_dob RPCs and the trusted complete-profile-setup function.
   If the backend is not deployed yet, this fails open so existing users are
   not blocked by a frontend-only rollout. */
(function () {
  'use strict';

  var state = null;
  var statePromise = null;
  var overlay = null;
  var currentStep = 'identity';
  var selectedGender = '';
  var photoFile = null;
  var usernameTimer = null;
  var usernameAvailable = false;

  function isGeneratedUsername(value) {
    return /^fu[0-9a-f]{12}$/i.test(String(value || '').trim());
  }
  function cleanDisplayName(value) {
    var name = String(value || '').trim();
    return name === 'FreeUpper User' ? '' : name;
  }
  function countryName(code) {
    if (!code) return '';
    try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; }
    catch (_) { return code; }
  }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function waitForLegalModal() {
    return new Promise(function (resolve) {
      var started = Date.now();
      (function check() {
        var legal = document.getElementById('fu-legal-update-overlay');
        var auth = document.getElementById('fu-auth-overlay');
        var blocked = legal || (auth && auth.classList.contains('open'));
        if (!blocked || Date.now() - started > 30000) return resolve();
        setTimeout(check, 400);
      })();
    });
  }
  async function fetchState(force) {
    if (state && !force) return state;
    if (statePromise && !force) return statePromise;
    statePromise = (async function () {
      if (!window.sb) return null;
      var sessionResult = await window.sb.auth.getSession();
      if (!sessionResult.data || !sessionResult.data.session) return null;
      var result = await window.sb.rpc('get_onboarding_state');
      if (result.error) {
        console.warn('[profile-setup] state unavailable; failing open:', result.error.message);
        return null;
      }
      state = result.data || null;
      return state;
    })().finally(function () { statePromise = null; });
    return statePromise;
  }
  async function readyForInterests() {
    var current = await fetchState(false);
    if (!current) return true; // backend not deployed / signed out: do not break app
    return !current.setup_required || ['interests', 'done'].includes(current.next_step);
  }

  function styles() {
    if (document.getElementById('fu-setup-styles')) return;
    var style = document.createElement('style');
    style.id = 'fu-setup-styles';
    style.textContent = [
      '#fu-setup{position:fixed;inset:0;z-index:21000;overflow:auto;background:linear-gradient(180deg,#f3edff,#fcfbff 34%,#f3edff);color:#17112b;font-family:Inter,system-ui,sans-serif}',
      '#fu-setup *{box-sizing:border-box}#fu-setup .wrap{max-width:430px;min-height:100%;margin:0 auto;padding:34px 24px 40px;display:flex;flex-direction:column;align-items:center;text-align:center}',
      '#fu-setup .brand{font-size:32px;font-weight:900;letter-spacing:-.04em}#fu-setup .brand span{color:#6d28e8}',
      '#fu-setup ol{display:flex;align-items:center;list-style:none;width:82%;margin:26px 0;padding:0}#fu-setup li{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:#d8d0ea;color:#fff;font-weight:800}#fu-setup li.on{background:#6d28e8}#fu-setup ol i{flex:1;height:3px;background:#d8d0ea;margin:0 6px}#fu-setup ol i.on{background:#6d28e8}',
      '#fu-setup h2{font-size:34px;line-height:1.08;letter-spacing:-.04em;margin:12px 0 10px}#fu-setup .sub{color:#756a96;font-size:18px;font-weight:600;line-height:1.4;margin:0 0 24px}',
      '#fu-setup section{width:100%}#fu-setup label.field{display:block;text-align:left;font-weight:800;margin:0 0 16px}#fu-setup input[type=text],#fu-setup select{width:100%;height:58px;border:2px solid #e0d4fb;border-radius:16px;padding:0 16px;font-size:17px;background:#fff;color:#17112b;margin-top:8px}',
      '#fu-setup .status{min-height:22px;text-align:left;font-weight:700;color:#756a96}#fu-setup .status.ok{color:#078a1b}#fu-setup .err{color:#dc2626;font-weight:700;min-height:24px;margin-top:auto;padding-top:14px}',
      '#fu-setup .go{width:100%;height:64px;border:0;border-radius:999px;background:#6d28e8;color:#fff;font-size:20px;font-weight:850;box-shadow:0 16px 34px rgba(109,40,232,.3);cursor:pointer}#fu-setup .go:disabled{opacity:.55}',
      '#fu-setup .link{border:0;background:none;color:#6d28e8;font-weight:750;padding:10px;cursor:pointer}#fu-setup .safe{color:#756a96;font-weight:600;font-size:14px;margin-top:16px}',
      '#fu-setup .avatar{position:relative;width:118px;height:118px;border-radius:50%;background:linear-gradient(145deg,#a855f7,#5b16d6);display:grid;place-items:center;color:#fff;cursor:pointer;margin:4px auto 8px}#fu-setup .avatar img{position:absolute;inset:0;width:100%;height:100%;border-radius:50%;object-fit:cover}#fu-setup .avatar input{position:absolute;opacity:0;width:1px;height:1px}',
      '#fu-setup .dob{display:grid;grid-template-columns:1.2fr .8fr 1fr;gap:10px}#fu-setup .place{background:#f1eaff;border-radius:16px;padding:14px;font-weight:700;color:#4c3a78;margin:4px 0 16px}',
      '#fu-setup .gender{display:flex;align-items:center;gap:16px;width:100%;height:70px;border:2px solid #e7def8;border-radius:20px;background:#fff;padding:0 20px;margin:0 0 12px;font-size:19px;font-weight:800;cursor:pointer;text-align:left}#fu-setup .gender.sel{border-color:#6d28e8;background:#f1eaff}#fu-setup .gender .radio{margin-left:auto;width:28px;height:28px;border:2px solid #cbd5e1;border-radius:50%}#fu-setup .gender.sel .radio{background:#6d28e8;box-shadow:inset 0 0 0 4px #fff;border-color:#6d28e8}',
      '#fu-setup .symbols{display:flex;justify-content:center;align-items:center;margin:2px 0 4px}#fu-setup .symbols svg{width:150px;height:118px}'
    ].join('');
    document.head.appendChild(style);
  }

  function genderIcon(value) {
    if (value === 'female') return '<svg width="34" height="42" viewBox="0 0 48 64" fill="none" stroke="#7c1fe0" stroke-width="6" stroke-linecap="round"><circle cx="24" cy="20" r="14"/><path d="M24 34v24M13 47h22"/></svg>';
    if (value === 'male') return '<svg width="42" height="42" viewBox="0 0 64 64" fill="none" stroke="#2b7cf0" stroke-width="6" stroke-linecap="round"><circle cx="25" cy="39" r="15"/><path d="M36 28 54 10M40 9h15v15"/></svg>';
    if (value === 'other') return '<svg width="46" height="36" viewBox="0 0 72 56" fill="none" stroke="#a434ee" stroke-width="5" stroke-linecap="round"><circle cx="25" cy="28" r="17"/><circle cx="47" cy="28" r="17"/><path d="M58 17l8-8M58 9h8v8"/></svg>';
    return '<svg width="38" height="38" viewBox="0 0 64 64" fill="#334155"><circle cx="32" cy="20" r="12"/><path d="M10 58c2-14 11-21 22-21s20 7 22 21H10Z"/></svg>';
  }

  async function detectedGeo() {
    if (state && (state.detected_country_code || state.detected_region)) {
      return { country_code: state.detected_country_code || '', region: state.detected_region || '', city: state.detected_city || '' };
    }
    try {
      var response = await fetch('/api/geo', { headers: { Accept: 'application/json' } });
      if (response.ok) return await response.json();
    } catch (_) {}
    return { country_code: '', region: '', city: '' };
  }

  async function render(step) {
    currentStep = step;
    styles();
    await waitForLegalModal();
    var sessionResult = await window.sb.auth.getSession();
    var user = sessionResult.data && sessionResult.data.session && sessionResult.data.session.user;
    if (!user) return false;
    var meta = user.user_metadata || {};
    var profile = (state && state.profile) || {};
    var draftName = cleanDisplayName((state && state.draft_display_name) || profile.display_name) || meta.full_name || meta.name || '';
    var draftUsername = (state && state.draft_username) || (!isGeneratedUsername(profile.username) ? profile.username : '') || '';
    var geo = await detectedGeo();
    var homeCode = (state && state.home_country_code) || geo.country_code || '';
    var homeRegion = (state && state.home_region) || geo.region || '';
    var dob = state && state.date_of_birth ? String(state.date_of_birth).split('-') : ['', '', ''];
    var stepIndex = step === 'identity' ? 0 : step === 'dob' ? 1 : 2;
    var months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    var years = [];
    for (var y = new Date().getFullYear(); y >= 1900; y--) years.push(y);

    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'fu-setup';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      document.body.appendChild(overlay);
    }
    overlay.innerHTML =
      '<form class="wrap" novalidate>' +
      '<div class="brand">▶ <span>Free</span>Upper</div>' +
      '<ol aria-label="Profile setup progress">' + [1,2,3].map(function (n, i) {
        return (i ? '<i class="' + (i <= stepIndex ? 'on' : '') + '"></i>' : '') +
          '<li class="' + (i <= stepIndex ? 'on' : '') + '">' + (i < stepIndex ? '✓' : n) + '</li>';
      }).join('') + '</ol>' +

      '<section data-step="identity" ' + (step !== 'identity' ? 'hidden' : '') + '>' +
        '<label class="avatar" aria-label="Choose profile photo"><svg width="58" height="58" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="7" r="4"/><path d="M4 21c0-4 3-7 8-7s8 3 8 7z"/></svg>' +
        (meta.avatar_url || profile.avatar_url ? '<img alt="" src="' + esc(meta.avatar_url || profile.avatar_url) + '">' : '<img alt="" hidden>') +
        '<input type="file" name="photo" accept="image/*"></label>' +
        '<h2>Let’s get to know you</h2><p class="sub">Tell us your display name and choose a username.</p>' +
        '<label class="field">Display name<input type="text" name="displayName" maxlength="40" autocomplete="name" value="' + esc(draftName) + '"></label>' +
        '<label class="field">Username<input type="text" name="username" maxlength="30" autocapitalize="none" autocomplete="username" spellcheck="false" placeholder="@username" value="' + esc(draftUsername) + '"></label>' +
        '<div class="status" role="status"></div></section>' +

      '<section data-step="dob" ' + (step !== 'dob' ? 'hidden' : '') + '>' +
        '<div class="symbols"><svg viewBox="0 0 160 120"><rect x="28" y="18" width="104" height="88" rx="18" fill="#ede9fe" stroke="#6d28e8" stroke-width="7"/><path d="M28 44h104M56 8v24M104 8v24" stroke="#6d28e8" stroke-width="7" stroke-linecap="round"/><circle cx="58" cy="68" r="7" fill="#a855f7"/><circle cx="84" cy="68" r="7" fill="#2b7cf0"/><circle cx="110" cy="68" r="7" fill="#a855f7"/></svg></div>' +
        '<h2>When were you born?</h2><p class="sub">Select your date of birth.</p>' +
        '<div class="dob"><select name="month" aria-label="Month"><option value="">Month</option>' + months.map(function (m, i) { return '<option value="' + (i + 1) + '"' + (Number(dob[1]) === i + 1 ? ' selected' : '') + '>' + m + '</option>'; }).join('') + '</select>' +
        '<select name="day" aria-label="Day"><option value="">Day</option>' + Array.from({ length: 31 }, function (_, i) { return '<option value="' + (i + 1) + '"' + (Number(dob[2]) === i + 1 ? ' selected' : '') + '>' + (i + 1) + '</option>'; }).join('') + '</select>' +
        '<select name="year" aria-label="Year"><option value="">Year</option>' + years.map(function (year) { return '<option value="' + year + '"' + (Number(dob[0]) === year ? ' selected' : '') + '>' + year + '</option>'; }).join('') + '</select></div>' +
        '<div class="place">' + (geo.country_code || geo.region
          ? 'We detected ' + esc([geo.city, geo.region, countryName(geo.country_code)].filter(Boolean).join(', ')) + '. This becomes your home location for recommendations.'
          : 'Confirm your home location for recommendations.') + '</div>' +
        '<label class="field">Home country code<input type="text" name="homeCountry" maxlength="2" autocapitalize="characters" value="' + esc(homeCode) + '" placeholder="NG"></label>' +
        '<label class="field">Home state or region<input type="text" name="homeRegion" maxlength="80" value="' + esc(homeRegion) + '" placeholder="Lagos"></label>' +
        '</section>' +

      '<section data-step="gender" ' + (step !== 'gender' ? 'hidden' : '') + '>' +
        '<div class="symbols"><svg viewBox="0 0 190 130"><ellipse cx="95" cy="68" rx="82" ry="48" fill="#ede9fe"/><circle cx="72" cy="48" r="30" fill="none" stroke="#a855f7" stroke-width="17"/><path d="M72 78v34M54 96h36" stroke="#a855f7" stroke-width="17" stroke-linecap="round"/><circle cx="122" cy="76" r="30" fill="none" stroke="#2b7cf0" stroke-width="17"/><path d="M143 55l28-28M146 25h25v25" fill="none" stroke="#2b7cf0" stroke-width="17" stroke-linecap="round"/></svg></div>' +
        '<h2>Select your gender</h2><p class="sub">This helps us personalise your experience.</p>' +
        [['female','Female'],['male','Male'],['other','Other'],['prefer_not_to_say','Prefer not to say']].map(function (item) {
          return '<button type="button" class="gender' + (selectedGender === item[0] ? ' sel' : '') + '" data-gender="' + item[0] + '">' + genderIcon(item[0]) + '<span>' + item[1] + '</span><span class="radio"></span></button>';
        }).join('') + '</section>' +

      '<div class="err" role="alert"></div>' +
      '<button class="go" type="submit">Continue →</button>' +
      '<div class="safe">Your information is safe with FreeUpper.</div>' +
      (step !== 'identity' ? '<button type="button" class="link" data-back>Back</button>' : '') +
      '<button type="button" class="link" data-signout>Sign out</button></form>';
    document.body.style.overflow = 'hidden';
    bind(user);
    return true;
  }

  function bind(user) {
    var form = overlay.querySelector('form');
    var error = overlay.querySelector('.err');
    var go = overlay.querySelector('.go');
    var status = overlay.querySelector('.status');
    var usernameInput = form.elements.username;
    usernameAvailable = !!usernameInput.value;
    function fail(message) { error.textContent = message; }
    function checkUsername() {
      clearTimeout(usernameTimer);
      var value = usernameInput.value = usernameInput.value.toLowerCase().replace(/[^a-z0-9_]/g, '');
      usernameAvailable = false;
      if (!status) return;
      if (value.length < 3) { status.textContent = value ? 'Use at least 3 characters.' : ''; status.className = 'status'; return; }
      status.textContent = 'Checking…'; status.className = 'status';
      usernameTimer = setTimeout(async function () {
        var result = await window.sb.from('profiles').select('id').eq('username', value).maybeSingle();
        if (value !== usernameInput.value) return;
        if (result.error) { status.textContent = 'Could not check. Edit the username to try again.'; return; }
        usernameAvailable = !result.data || result.data.id === user.id;
        status.textContent = usernameAvailable ? '✓ Username is available!' : 'That username is taken.';
        status.className = 'status' + (usernameAvailable ? ' ok' : '');
      }, 350);
    }
    if (usernameInput) {
      usernameInput.addEventListener('input', checkUsername);
      if (usernameInput.value) checkUsername();
    }
    var photoInput = form.elements.photo;
    if (photoInput) photoInput.addEventListener('change', function () {
      var file = photoInput.files[0];
      if (!file) return;
      if (!file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) return fail('Choose an image smaller than 5MB.');
      photoFile = file;
      var img = overlay.querySelector('.avatar img');
      img.src = URL.createObjectURL(file); img.hidden = false;
    });
    overlay.querySelectorAll('[data-gender]').forEach(function (button) {
      button.addEventListener('click', function () {
        selectedGender = button.dataset.gender;
        overlay.querySelectorAll('[data-gender]').forEach(function (b) { b.classList.toggle('sel', b === button); });
      });
    });
    var back = overlay.querySelector('[data-back]');
    if (back) back.addEventListener('click', function () { render(currentStep === 'gender' ? 'dob' : 'identity'); });
    overlay.querySelector('[data-signout]').addEventListener('click', async function () {
      await window.sb.auth.signOut();
      close();
      location.reload();
    });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      error.textContent = '';
      go.disabled = true;
      try {
        if (currentStep === 'identity') {
          var displayName = form.elements.displayName.value.trim();
          var username = form.elements.username.value.trim();
          if (displayName.length < 2) throw new Error('Enter a display name of at least 2 characters.');
          if (!usernameAvailable) throw new Error('Choose an available username.');
          var identity = await window.sb.rpc('save_onboarding_identity', {
            p_display_name: displayName, p_username: username
          });
          if (identity.error) throw identity.error;
          if (photoFile && window.AuthUser) {
            await window.AuthUser.getAuthenticatedUser();
            await window.AuthUser.uploadAvatar(photoFile);
            photoFile = null;
          }
          await fetchState(true);
          await render('dob');
        } else if (currentStep === 'dob') {
          var month = Number(form.elements.month.value);
          var day = Number(form.elements.day.value);
          var year = Number(form.elements.year.value);
          if (!month || !day || !year) throw new Error('Select your full date of birth.');
          var date = new Date(Date.UTC(year, month - 1, day));
          if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error('That date does not exist.');
          var limit = new Date(); limit.setFullYear(limit.getFullYear() - 13);
          if (date > limit) throw new Error('You must be at least 13 to use FreeUpper.');
          var homeCountry = form.elements.homeCountry.value.trim().toUpperCase();
          var homeRegion = form.elements.homeRegion.value.trim();
          if (!/^[A-Z]{2}$/.test(homeCountry) || !homeRegion) throw new Error('Confirm your home country and state or region.');
          var dobResult = await window.sb.rpc('save_onboarding_dob', {
            p_dob: date.toISOString().slice(0, 10),
            p_home_country_code: homeCountry,
            p_home_region: homeRegion
          });
          if (dobResult.error) throw dobResult.error;
          await fetchState(true);
          await render('gender');
        } else {
          if (!selectedGender) throw new Error('Choose an option.');
          var complete = await window.sb.functions.invoke('complete-profile-setup', {
            body: { gender: selectedGender }
          });
          if (complete.error) throw complete.error;
          if (complete.data && complete.data.status === 'already_completed_conflict') {
            throw new Error('Your profile setup was already completed with different details. Contact support if this is wrong.');
          }
          await fetchState(true);
          if (window.AuthUser) await window.AuthUser.getAuthenticatedUser();
          close();
          if (state && state.next_step === 'interests' && window.FreeUpperOnboarding) {
            window.FreeUpperOnboarding.showOnboarding({ force: true });
          }
        }
      } catch (err) {
        console.warn('[profile-setup]', err);
        fail(err && err.code === '23505' ? 'That username was just taken.' : (err.message || 'Could not save. Please try again.'));
        go.disabled = false;
      }
    });
  }
  function close() {
    if (overlay) overlay.remove();
    overlay = null;
    document.body.style.overflow = '';
  }
  async function ensureSetup() {
    if (/admin/i.test(location.pathname)) return true;
    var current = await fetchState(false);
    if (!current || !current.setup_required) return true;
    if (['interests', 'done'].includes(current.next_step)) return true;
    selectedGender = current.gender || selectedGender;
    return render(['identity', 'dob', 'gender'].includes(current.next_step) ? current.next_step : 'identity');
  }

  window.FreeUpperSetup = {
    ensureSetup: ensureSetup,
    showSetup: ensureSetup,
    getState: function () { return fetchState(false); },
    readyForInterests: readyForInterests,
    _helpers: { isGeneratedUsername: isGeneratedUsername, cleanDisplayName: cleanDisplayName }
  };

  function start() {
    if (!window.sb) return setTimeout(start, 200);
    window.sb.auth.onAuthStateChange(function (_event, session) {
      if (session) setTimeout(ensureSetup, 0);
    });
    window.sb.auth.getSession().then(function (result) {
      if (result.data && result.data.session) ensureSetup();
    });
  }
  start();
})();
