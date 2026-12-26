/* FreeUpper three-step profile setup — Mia's UI/UX mock-up, wired to
   production. Order: identity -> date of birth -> gender -> interests.
   Backend contract: get_onboarding_state, save_onboarding_identity,
   save_onboarding_dob(p_dob) RPCs and the trusted complete-profile-setup
   function. Detected country/state/IP are never fetched or shown here:
   the Cloudflare gateway injects them server-side at completion and
   session registration, hidden, for recommendations and Active Sessions.
   If the backend is not deployed yet, this fails open so existing users
   are not blocked by a frontend-only rollout. */
(function () {
  'use strict';

  var state = null;
  var statePromise = null;
  var overlay = null;
  var photoFile = null;

  var MONTHS = Array.from({ length: 12 }, function (_, i) {
    return new Date(2000, i).toLocaleString('en', { month: 'short' });
  });
  var ICON = {
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="7" r="4"/><path d="M4 21c0-4 3-7 8-7s8 3 8 7z"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2 4 5v6c0 5 3.400 9 8 11 4.600-2 8-6 8-11V5z"/><path fill="var(--s-bg)" d="M9 11v-1a3 3 0 0 1 6 0v1h1v5H8v-5zm1.500 0h3v-1a1.500 1.500 0 0 0-3 0z"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7z"/></svg>'
  };
  var GENDERS = [
    ['female', 'Female', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><circle cx="12" cy="8" r="6"/><path d="M12 14v8M8 18h8"/></svg>', '#7c1fe0'],
    ['male', 'Male', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="14" r="6"/><path d="M14.5 9.5 21 3m-6 0h6v6"/></svg>', '#2b7cf0'],
    ['other', 'Other', '⚥', '#a434ee'],
    ['prefer_not_to_say', 'Prefer not to say', ICON.user, 'var(--s-text)']
  ];
  // Inline art replacing the mock-up's missing image assets,
  // same layout box via .art.
  var CALENDAR_ART = '<svg class="art" viewBox="0 0 320 200" aria-hidden="true">' +
    '<ellipse cx="160" cy="104" rx="132" ry="76" fill="var(--s-soft)"/>' +
    '<rect x="86" y="34" width="148" height="132" rx="22" fill="var(--s-card)" stroke="var(--s-p)" stroke-width="9"/>' +
    '<path d="M86 76h148" stroke="var(--s-p)" stroke-width="9"/>' +
    '<path d="M122 20v30M198 20v30" stroke="var(--s-p)" stroke-width="11" stroke-linecap="round"/>' +
    '<circle cx="122" cy="104" r="10" fill="#a855f7"/><circle cx="160" cy="104" r="10" fill="#2b7cf0"/><circle cx="198" cy="104" r="10" fill="#a855f7"/>' +
    '<circle cx="122" cy="138" r="10" fill="#2b7cf0"/><circle cx="160" cy="138" r="10" fill="#e879f9"/><circle cx="198" cy="138" r="10" fill="#2b7cf0"/></svg>';
  var GENDER_ART = '<svg class="art" viewBox="0 0 320 200" aria-hidden="true">' +
    '<defs><linearGradient id="fuFemaleGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e879f9"/><stop offset=".55" stop-color="#a855f7"/><stop offset="1" stop-color="#6d28e8"/></linearGradient>' +
    '<linearGradient id="fuMaleGrad" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#2563eb"/><stop offset=".6" stop-color="#0ea5e9"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs>' +
    '<ellipse cx="160" cy="104" rx="132" ry="76" fill="var(--s-soft)"/>' +
    '<circle cx="122" cy="76" r="42" fill="none" stroke="url(#fuFemaleGrad)" stroke-width="22"/>' +
    '<path d="M122 118v54M98 146h48" stroke="url(#fuFemaleGrad)" stroke-width="22" stroke-linecap="round"/>' +
    '<circle cx="204" cy="116" r="42" fill="none" stroke="url(#fuMaleGrad)" stroke-width="22"/>' +
    '<path d="M234 86l40-40M240 44h36v36" fill="none" stroke="url(#fuMaleGrad)" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M268 18l5 13M288 14l-3 14M304 28l-14 5" stroke="var(--s-p2)" stroke-width="6" stroke-linecap="round" fill="none"/></svg>';

  function isGeneratedUsername(value) {
    return /^fu[0-9a-f]{12}$/i.test(String(value || '').trim());
  }
  function cleanDisplayName(value) {
    var name = String(value || '').trim();
    return name === 'FreeUpper User' ? '' : name;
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
    if (!current) return true;
    return !current.setup_required || ['interests', 'done'].includes(current.next_step);
  }

  var CSS = `
  #fu-setup{--s-bg:#fbf9ff;--s-card:#fff;--s-text:#170d3d;--s-muted:#655a92;--s-line:#d5bdfc;--s-soft:#efe7fe;color-scheme:light;--s-p:#5714da;--s-p2:#8b4cf5;--s-off:#d3cfe0;--s-ok:#078a1b;--s-okbg:#d9f8df;
    position:fixed;inset:0;z-index:2147483000;overflow:auto;background:var(--s-bg);color:var(--s-text);font-family:Figtree,Inter,system-ui,sans-serif}
  [data-theme="dark"] #fu-setup{color-scheme:dark;--s-bg:#0c0717;--s-card:#171028;--s-text:#f4f0ff;--s-muted:#b0a4d6;--s-line:#44307a;--s-soft:#2a1b52;--s-p:#7130ee;--s-p2:#b08cff;--s-off:#342b4d;--s-ok:#5ee07a;--s-okbg:#0f2d1a}
  #fu-setup *{box-sizing:border-box;margin:0;padding:0}
  #fu-setup [hidden]{display:none!important}
  #fu-setup .wave{position:absolute;pointer-events:none;fill:var(--s-p2)}
  #fu-setup form{position:relative;max-width:430px;min-height:100%;margin:0 auto;padding:calc(env(safe-area-inset-top,0px) + 28px) 24px calc(env(safe-area-inset-bottom,0px) + 36px);display:flex;flex-direction:column;align-items:center;text-align:center}
  #fu-setup .brand{display:flex;align-items:center;gap:10px;font-size:32px;font-weight:800}
  #fu-setup .brand svg{width:46px;height:50px;color:var(--s-p)}
  #fu-setup ol{display:flex;align-items:center;list-style:none;width:82%;margin:24px 0}
  #fu-setup li{width:38px;height:38px;flex:none;border-radius:50%;display:grid;place-items:center;font-weight:700;background:var(--s-off);color:#fff}
  #fu-setup li.on{background:var(--s-p)}
  #fu-setup ol i{flex:1;height:3px;margin:0 6px;background:var(--s-off)}
  #fu-setup ol i.on{background:var(--s-p)}
  #fu-setup section{width:100%;display:flex;flex-direction:column;align-items:center}
  #fu-setup h2{font-size:clamp(22px,6.8vw,30px);font-weight:800;line-height:1.2;margin:14px 0 10px}
  #fu-setup p.sub{font-size:18px;color:var(--s-muted);max-width:310px;margin-bottom:20px;font-weight:600}
  #fu-setup .art{width:80%;max-height:200px;object-fit:contain}
  #fu-setup .avatar{position:relative;width:122px;height:122px;border-radius:50%;cursor:pointer;background:linear-gradient(150deg,var(--s-p2),var(--s-p));color:#fff;display:grid;place-items:center}
  #fu-setup .avatar>svg{width:68px}
  #fu-setup .avatar img{position:absolute;inset:0;width:100%;height:100%;border-radius:50%;object-fit:cover}
  #fu-setup .avatar b{position:absolute;right:-10px;bottom:0;width:42px;height:42px;border-radius:50%;background:var(--s-card);color:var(--s-text);display:grid;place-items:center;box-shadow:0 3px 12px #3b14802e}
  #fu-setup .avatar b svg{width:20px}
  #fu-setup .avatar input{position:absolute;opacity:0;width:1px;height:1px}
  #fu-setup .field{width:100%;text-align:left;font-weight:800;font-size:17px;margin-bottom:18px}
  #fu-setup .box{display:flex;align-items:center;gap:14px;margin-top:8px;padding:0 18px;height:58px;border:2px solid var(--s-line);border-radius:14px;background:var(--s-card);color:var(--s-muted)}
  #fu-setup .box:focus-within{border-color:var(--s-p)}
  #fu-setup .box svg{width:26px;flex:none}
  #fu-setup .box input{flex:1;min-width:0;border:0;outline:0;background:none;color:var(--s-text);font-size:17px;font-weight:500;font-family:inherit}
  #fu-setup .status{width:100%;margin:-8px 0 16px;padding:12px 16px;border-radius:14px;text-align:left;font-weight:700;background:var(--s-soft)}
  #fu-setup .status.ok{background:var(--s-okbg);color:var(--s-ok)}
  #fu-setup .wheel{position:relative;width:100%;display:grid;grid-template-columns:1fr 1fr 1fr;height:220px}
  #fu-setup .wheel:before{content:"";position:absolute;left:0;right:0;top:44px;height:44px;border-radius:16px;background:var(--s-soft)}
  #fu-setup .col{position:relative;height:220px;overflow-y:auto;scroll-snap-type:y mandatory;scrollbar-width:none;padding:44px 0 132px}
  #fu-setup .col+.col{border-left:1px solid var(--s-line)}
  #fu-setup .col div{height:44px;line-height:44px;scroll-snap-align:start;font-size:21px;color:var(--s-muted);cursor:pointer;scroll-margin-top:44px}
  #fu-setup .col div.sel{color:var(--s-text);font-weight:800;font-size:25px}
  #fu-setup .link{border:0;background:none;color:var(--s-p2);font-weight:700;font-size:15px;cursor:pointer;padding:8px}
  #fu-setup .g{width:100%;display:flex;align-items:center;gap:18px;padding:0 22px;height:58px;margin-bottom:12px;border:2px solid var(--s-soft);border-radius:18px;background:var(--s-card);font-weight:700;cursor:pointer;text-align:left}
  #fu-setup .g span{width:34px;font-size:40px;line-height:1;display:grid;place-items:center}
  #fu-setup .g span svg{width:30px}
  #fu-setup .g input{margin-left:auto;width:24px;height:24px;accent-color:var(--s-p)}
  #fu-setup .g:has(:checked){border-color:var(--s-p);background:var(--s-soft)}
  #fu-setup .err{color:#e5484d;font-weight:700;min-height:22px;margin-top:auto;padding-top:8px}
  #fu-setup .go{width:100%;height:60px;border:0;border-radius:32px;background:var(--s-p);color:#fff;font-size:20px;font-weight:800;cursor:pointer}
  #fu-setup .go:disabled{opacity:.5;cursor:default}
  #fu-setup .safe{display:flex;align-items:center;gap:8px;margin-top:18px;font-size:14px;color:var(--s-muted);font-weight:600}
  #fu-setup .safe svg{width:24px;color:var(--s-p)}
  #fu-setup :focus-visible{outline:3px solid var(--s-p2);outline-offset:2px}`;

  function markup(draftName, draftUsername, avatarUrl, selectedGender) {
    return `
  <svg class="wave" style="top:0;right:0;width:55%;opacity:.35" viewBox="0 0 200 130"><path d="M0 0h200v130C150 85 120 100 80 70S20 45 0 0z"/></svg>
  <svg class="wave" style="bottom:0;left:0;width:100%;height:60px;opacity:.22" viewBox="0 0 400 60" preserveAspectRatio="none"><path d="M0 60C90-5 180 50 270 38S370 0 400 5v55z"/></svg>
  <form novalidate>
    <div class="brand"><svg viewBox="0 0 46 50" fill="none" stroke="currentColor" stroke-width="10" stroke-linejoin="round"><path d="M6 6 40 25 6 44z"/></svg>FreeUpper</div>
    <ol aria-label="Progress"><li>1</li><i></i><li>2</li><i></i><li>3</li></ol>

    <section>
      <label class="avatar" aria-label="Choose profile photo">${ICON.user}<img alt="" ${avatarUrl ? 'src="' + esc(avatarUrl) + '"' : 'hidden'}><b>${ICON.pencil}</b><input type="file" accept="image/*" name="photo"></label>
      <h2>Let’s get to know you 👋</h2>
      <p class="sub">Tell us your display name and choose a username.</p>
      <label class="field">Display Name<div class="box">${ICON.user}<input name="name" maxlength="40" autocomplete="name" value="${esc(draftName)}"></div></label>
      <label class="field">Username<div class="box">@<input name="username" maxlength="30" autocapitalize="none" autocomplete="username" spellcheck="false" value="${esc(draftUsername)}"></div></label>
      <div class="status" role="status" hidden></div>
    </section>

    <section hidden>
      ${CALENDAR_ART}
      <h2>When were you born?</h2>
      <p class="sub">Select your date of birth.</p>
      <div class="wheel"><div class="col" tabindex="0" aria-label="Month"></div><div class="col" tabindex="0" aria-label="Day"></div><div class="col" tabindex="0" aria-label="Year"></div></div>
    </section>

    <section hidden>
      ${GENDER_ART}
      <h2>Select your gender</h2>
      <p class="sub">This helps us personalise your experience.</p>
      ${GENDERS.map(function (g) {
        return '<label class="g"><span style="color:' + g[3] + '">' + g[2] + '</span>' + g[1] +
          '<input type="radio" name="gender" value="' + g[0] + '"' + (selectedGender === g[0] ? ' checked' : '') + '></label>';
      }).join('')}
    </section>

    <div class="err" role="alert"></div>
    <button class="go" type="submit">Continue →</button>
    <div class="safe">${ICON.lock} Your information is safe with FreeUpper.</div>
    <button type="button" class="link" data-back hidden>Back</button>
    <button type="button" class="link" data-out>Sign out</button>
  </form>`;
  }

  // Scroll-snap column. get() reads whichever row sits in the highlight band.
  function wheel(el, labels, onPick) {
    el.innerHTML = labels.map(function (l) { return '<div>' + l + '</div>'; }).join('');
    var get = function () {
      return Math.max(0, Math.min(el.children.length - 1, Math.round(el.scrollTop / 44)));
    };
    var mark = function () {
      Array.prototype.forEach.call(el.children, function (c, i) { c.classList.toggle('sel', i === get()); });
    };
    el.onscroll = function () { mark(); onPick(); };
    el.onclick = function (e) {
      var i = Array.prototype.indexOf.call(el.children, e.target);
      if (i >= 0) { el.scrollTop = i * 44; onPick(true); }
    };
    el.onkeydown = function (e) {
      var d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (d) { e.preventDefault(); el.scrollTop = (get() + d) * 44; onPick(true); }
    };
    return { get: get, set: function (i) { el.scrollTop = i * 44; mark(); } };
  }

  async function show(startStep) {
    if (overlay) return true;
    await waitForLegalModal();
    var sessionResult = await window.sb.auth.getSession();
    var user = sessionResult.data && sessionResult.data.session && sessionResult.data.session.user;
    if (!user) return false;
    var meta = user.user_metadata || {};
    var profile = (state && state.profile) || {};
    var draftName = cleanDisplayName((state && state.draft_display_name) || profile.display_name) ||
      meta.full_name || meta.name || '';
    var draftUsername = (state && state.draft_username) ||
      (!isGeneratedUsername(profile.username) ? profile.username : '') || '';
    var avatarUrl = profile.avatar_url || meta.avatar_url || '';

    overlay = document.createElement('div');
    overlay.id = 'fu-setup';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = '<style>' + CSS + '</style>' +
      markup(draftName, draftUsername, avatarUrl, (state && state.gender) || '');
    if (!document.body) {
      await new Promise(function (done) {
        document.addEventListener('DOMContentLoaded', done, { once: true });
      });
    }
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';

    var $ = function (q) { return overlay.querySelector(q); };
    var form = $('form'), f = form.elements, error = $('.err'), go = $('.go'), status = $('.status');
    var steps = overlay.querySelectorAll('section');
    var step = startStep;

    var preview = function (src) {
      var img = $('.avatar img'); img.src = src; img.hidden = false;
    };
    f.photo.onchange = function () {
      var file = f.photo.files[0];
      if (!file) return;
      if (!file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) {
        error.textContent = 'Choose an image smaller than 5MB.';
        return;
      }
      error.textContent = '';
      photoFile = file;
      preview(URL.createObjectURL(file));
    };

    // Username availability
    var available = false, timer;
    var say = function (text, ok) {
      status.hidden = !text; status.textContent = text;
      status.classList.toggle('ok', !!ok);
    };
    var checkName = function () {
      clearTimeout(timer);
      available = false;
      var name = f.username.value = f.username.value.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (name.length < 3) return say(name ? 'Use at least 3 characters.' : '');
      say('Checking…');
      timer = setTimeout(async function () {
        var res = await window.sb.from('profiles').select('id').eq('username', name).maybeSingle();
        if (name !== f.username.value) return;
        if (res.error) return say('Could not check. Edit the username to try again.');
        available = !res.data || res.data.id === user.id;
        say(available ? '✓ Username is available!' : 'That username is taken.', available);
      }, 400);
    };
    f.username.oninput = checkName;
    if (f.username.value) checkName();

    // Date of birth wheel. No location is asked, fetched or shown:
    // detection is server-side at completion (trusted gateway).
    var now = new Date().getFullYear();
    var draftDob = state && state.date_of_birth ? String(state.date_of_birth).split('-').map(Number) : null;
    var picked = !!draftDob, cols = null, birthDate = draftDob ? state.date_of_birth : '';
    var setupWheel = function () {
      var els = overlay.querySelectorAll('.col');
      var make = function (i, labels) {
        return wheel(els[i], labels, function (force) {
          if (force || els[i].dataset.user) picked = true;
        });
      };
      cols = [
        make(0, MONTHS),
        make(1, Array.from({ length: 31 }, function (_, i) { return i + 1; })),
        make(2, Array.from({ length: now - 1899 }, function (_, i) { return 1900 + i; }))
      ];
      if (draftDob) {
        cols[0].set(draftDob[1] - 1); cols[1].set(draftDob[2] - 1); cols[2].set(draftDob[0] - 1900);
      } else {
        cols[0].set(0); cols[1].set(0); cols[2].set(100);
      }
      els.forEach(function (el) {
        ['pointerdown', 'wheel', 'touchstart'].forEach(function (type) {
          el.addEventListener(type, function () { el.dataset.user = '1'; }, { passive: true });
        });
      });
    };
    var dob = function () {
      var m = cols[0].get(), d = cols[1].get() + 1, y = 1900 + cols[2].get();
      var date = new Date(Date.UTC(y, m, d));
      return date.getUTCMonth() === m ? date : null;
    };

    var render = function () {
      steps.forEach(function (s, i) { s.hidden = i !== step; });
      overlay.querySelectorAll('li').forEach(function (li, i) {
        li.className = i <= step ? 'on' : '';
        li.textContent = i < step ? '✓' : i + 1;
      });
      overlay.querySelectorAll('ol i').forEach(function (line, i) {
        line.className = i < step ? 'on' : '';
      });
      $('[data-back]').hidden = step === 0;
      error.textContent = '';
      if (step === 1 && !cols) {
        // Wheel needs the section visible before scroll positions stick.
        requestAnimationFrame(setupWheel);
      } else if (step === 1 && birthDate && cols) {
        var parts = birthDate.split('-').map(Number);
        cols[0].set(parts[1] - 1); cols[1].set(parts[2] - 1); cols[2].set(parts[0] - 1900);
      }
      overlay.scrollTop = 0;
    };
    $('[data-back]').onclick = function () { step--; render(); };
    $('[data-out]').onclick = async function () {
      await window.sb.auth.signOut();
      close();
      location.reload();
    };

    form.onsubmit = async function (event) {
      event.preventDefault();
      error.textContent = '';
      var fail = function (text) { error.textContent = text; };
      if (step === 0) {
        if (f.name.value.trim().length < 2) return fail('Enter a display name of at least 2 characters.');
        if (!available) return fail('Choose an available username.');
      } else if (step === 1) {
        if (!cols || !picked) return fail('Scroll to your date of birth.');
        var date = dob(), limit = new Date();
        limit.setFullYear(limit.getFullYear() - 13);
        if (!date) return fail('That date does not exist.');
        if (date > limit) return fail('You must be at least 13 to use FreeUpper.');
        birthDate = date.toISOString().slice(0, 10);
      } else if (!f.gender.value) {
        return fail('Choose an option.');
      }

      go.disabled = true;
      try {
        if (step === 0) {
          var identity = await window.sb.rpc('save_onboarding_identity', {
            p_display_name: f.name.value.trim(), p_username: f.username.value
          });
          if (identity.error) throw identity.error;
          if (photoFile && window.AuthUser) {
            await window.AuthUser.getAuthenticatedUser();
            await window.AuthUser.uploadAvatar(photoFile);
            photoFile = null;
          }
          await fetchState(true);
        } else if (step === 1) {
          // DOB only. Home location is set server-side from trusted
          // detection at completion; the client never supplies it.
          var dobResult = await window.sb.rpc('save_onboarding_dob', { p_dob: birthDate });
          if (dobResult.error) throw dobResult.error;
          await fetchState(true);
        } else {
          var complete = await window.sb.functions.invoke('complete-profile-setup', {
            body: { gender: f.gender.value }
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
          return;
        }
        step++;
        render();
      } catch (e) {
        console.warn('[profile-setup]', e);
        if (e && e.code === '23505') { step = 0; render(); checkName(); fail('That username was just taken.'); }
        else fail((e && e.message) || 'Could not save. Please try again.');
      } finally {
        go.disabled = false;
      }
    };

    render();
    return true;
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
    var step = current.next_step === 'dob' ? 1 : current.next_step === 'gender' ? 2 : 0;
    return show(step);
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
