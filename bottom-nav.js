/* ══════════════════════════════════════════
   <bottom-nav> — shared custom element
   Drop <bottom-nav></bottom-nav> where the old
   <nav class="bottom-nav">...</nav> block was.

   Usage:
     <link rel="stylesheet" href="bottom-nav.css">
     ...
     <bottom-nav></bottom-nav>
     ...
     <script src="nav-icons.js" defer></script>
     <script src="bottom-nav.js" defer></script>

   Notes:
   - Reads active tab from location.pathname.
   - Reads avatar from window.getCurrentUser() (global.js),
     falls back gracefully if not loaded yet.
   - Re-syncs avatar on 'profileUpdated' event, same event
     your pages already dispatch after saves.
   - Has a public badge API: bottom-nav.setBadge('search', true)
     if you ever want unread dots on other tabs (video/chat).
══════════════════════════════════════════ */

(function () {
  'use strict';

  const NAV_ITEMS = [
    { key: 'home', href: '/home', label: 'Home', icon: 'home' },
    { key: 'search', href: '/search', label: 'Search', icon: 'search' },
    { key: 'create', isCreateButton: true, href: '/create', label: 'Create', icon: 'create' },
    { key: 'video', href: '/videos', label: 'Video', icon: 'video' },
    { key: 'profile', href: '/profile', label: 'Profile', isAvatar: true }
  ];

  // Icons come from the one shared definition (nav-icons.js). If a page
  // loads this component without it, fetch it once and fill the glyphs in;
  // the anchors, labels and routing never wait on it.
  const icon = name => window.FreeUpperNavIcons?.[name] || '';
  let iconsLoading = null;
  function ensureIcons(root) {
    const patch = () => root.querySelectorAll('svg[data-fu-nav-icon]').forEach(svg => {
      svg.innerHTML = icon(svg.dataset.fuNavIcon);
    });
    if (window.FreeUpperNavIcons) { patch(); return; }
    if (!iconsLoading) iconsLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/nav-icons.js?v=floating-pill-nav-v1';
      script.onload = resolve;
      script.onerror = () => { iconsLoading = null; reject(new Error('Navigation icons unavailable')); };
      document.head.appendChild(script);
    });
    iconsLoading.then(patch).catch(() => {});
  }

  function currentPageKey() {
    const key = window.FreeUpperRoutes.screen(location.pathname);
    return ['home', 'search', 'create', 'video', 'profile'].includes(key) ? key : '';
  }

  function getUser() {
    try {
      if (window.AuthUser && typeof window.AuthUser.getCurrentUser === 'function') {
        return window.AuthUser.getCurrentUser();
      }
      if (typeof window.getCurrentUser === 'function') {
        return window.getCurrentUser();
      }
    } catch (e) {}
    return { avatar: '' };
  }


  // Phase 1a instant tap feedback: move the pill on pointerdown, before
  // shell/auth bootstrap resolves. Shared state across bottom+side nav so
  // rapid taps are last-wins and an unconfirmed (cancelled) tap reverts to
  // the tab that is actually active. Visual design is untouched: this only
  // calls the existing setActive() earlier.
  function navAnnounce(key) {
    document.querySelectorAll('bottom-nav, side-nav').forEach(nav => nav.setActive?.(key));
  }
  function navRevertOptimistic(force) {
    const state = window.__fuNavOptimistic;
    if (!state || (state.confirmed && !force)) return;
    clearTimeout(state.timer); window.__fuNavOptimistic = null;
    const actual = window.FreeUpperProfileShell?.getActive?.() || state.prev;
    if (actual) navAnnounce(actual);
  }
  function navOptimistic(key) {
    const existing = window.__fuNavOptimistic;
    const prev = existing && !existing.confirmed ? existing.prev
      : (window.FreeUpperProfileShell?.getActive?.() || currentPageKey());
    if (existing) clearTimeout(existing.timer);
    window.__fuNavTap = { key, at: performance.now() };
    if (key === prev) { window.__fuNavOptimistic = null; return; }
    const state = { key, prev, confirmed: false, timer: null };
    state.timer = setTimeout(() => navRevertOptimistic(false), 900);
    window.__fuNavOptimistic = state;
    navAnnounce(key);
    requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent('fu-nav-metric', { detail: { kind: key, phase: 'pill-paint', ms: performance.now() - window.__fuNavTap.at } }));
    });
  }
  function navConfirm(key) {
    let state = window.__fuNavOptimistic;
    if (!state || state.key !== key) {
      window.__fuNavTap = { key, at: performance.now() };
      state = { key, prev: window.FreeUpperProfileShell?.getActive?.() || currentPageKey(), confirmed: false, timer: null };
      window.__fuNavOptimistic = state;
      if (key !== state.prev) navAnnounce(key);
    }
    state.confirmed = true; clearTimeout(state.timer);
    // If we are still on this document seconds later and the shell never
    // accepted the destination (failed/cancelled/auth-gated navigation),
    // put the pill back on the tab that is actually showing.
    state.timer = setTimeout(() => {
      const shell = window.FreeUpperProfileShell;
      if (window.__fuNavOptimistic === state && shell?.getActive && shell.getActive() !== key) navRevertOptimistic(true);
      else if (window.__fuNavOptimistic === state) window.__fuNavOptimistic = null;
    }, 4000);
  }

  let shellLoading=null;
  function loadProfileShell() {
    if(window.FreeUpperScreen?.ensureCoordinator)return window.FreeUpperScreen.ensureCoordinator();
    if(window.FreeUpperProfileShell)return Promise.resolve(window.FreeUpperProfileShell);
    if(!shellLoading)shellLoading=new Promise((resolve,reject)=>{
      const script=document.createElement('script');script.src='/profile-shell.js?v=instant-switch-v1';
      script.onload=()=>resolve(window.FreeUpperProfileShell);script.onerror=()=>{shellLoading=null;reject(new Error('Profile navigation unavailable'));};
      document.head.appendChild(script);
    });
    return shellLoading;
  }

  class BottomNav extends HTMLElement {
    connectedCallback() {
      if (this._built) return;
      this._built = true;
      this._badges = {};
      const markLeaving = () => { this._leaving = true; setTimeout(() => { this._leaving = false; }, 400); };
      this._markLeaving = markLeaving;
      const childScreen=document.documentElement.hasAttribute('data-fu-screen-child');
      if(!childScreen)this.render();
      this.updateAvatar();
      // Visual viewport shrinks for an iOS keyboard even when 100dvh does not.
      const viewport = window.visualViewport;
      const syncViewport = () => {
        if (!viewport) return;
        let owner=window, tab=window, root=window;
        try {
          if(window.parent!==window && window.parent.FreeUpperProfileShell){
            if(!childScreen || window.parent.FreeUpperProfileShell.getActive()!==window.FreeUpperScreen?.kind)return;
            root=window.parent;
          }else if(window.FreeUpperProfileShell && window.FreeUpperScreen && window.FreeUpperProfileShell.getActive()!==window.FreeUpperScreen.kind){
            tab=document.querySelector('iframe[data-fu-mounted="'+window.FreeUpperProfileShell.getActive()+'"]')?.contentWindow || window;
            owner=tab;
          }
          // Focus events do not bubble out of a retained document or a Profile
          // detail renderer. Use the active leaf and the outer visual viewport.
          while(owner.document.activeElement?.tagName==='IFRAME')owner=owner.document.activeElement.contentWindow;
          const height=Math.min(viewport.height,root.visualViewport?.height || Infinity,owner.visualViewport?.height || Infinity);
          const typing=owner.document.activeElement?.matches('input, textarea, [contenteditable="true"]');
          const keyboard=!!typing && Math.max(root.innerHeight,tab.innerHeight)-height>100;
          for(const doc of new Set([document,root.document,tab.document,owner.document])){
            doc.documentElement.toggleAttribute('data-nav-keyboard',keyboard);
            if(keyboard)doc.documentElement.style.setProperty('--visual-viewport-height',height+'px');
            else doc.documentElement.style.removeProperty('--visual-viewport-height');
          }
        }catch(_){}
      };
      viewport?.addEventListener('resize', syncViewport);
      document.addEventListener('focusin', syncViewport);
      document.addEventListener('focusout', () => requestAnimationFrame(syncViewport));
      window.addEventListener('pageshow', () => { this._leaving = false; syncViewport(); });
      if(childScreen){this.remove();return;}
      try{if(window.parent!==window && window.parent.FreeUpperProfileShell)window.FreeUpperProfileShell=window.parent.FreeUpperProfileShell;}catch(_){}
      // Native anchors remain the fallback for guests, modified clicks, and
      // environments without authenticated session support.
      this.addEventListener('pointerdown',event=>{
        const link=event.target.closest('[data-nav-key]');
        if (!link || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        navOptimistic(link.dataset.navKey);
      });
      this.addEventListener('pointercancel',()=>navRevertOptimistic(false));
      this.addEventListener('click',event=>{
        const link=event.target.closest('[data-nav-key]');
        const key=link?.dataset.navKey;
        if (!link || event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        navConfirm(key);
        window.FUSound?.interaction?.('tap', event);
        // A later click in either component supersedes an unfinished bootstrap.
        const intent=Symbol();
        if(window.FreeUpperScreen)window.FreeUpperScreen.navigationIntent=intent;
        if (key === currentPageKey() && !window.FreeUpperProfileShell) { navRevertOptimistic(true); event.preventDefault(); return; }
        if (this._leaving) { event.preventDefault(); return; }
        if(!getUser()?.isLoggedIn || !window.sb?.auth?.getSession){navRevertOptimistic(true);markLeaving();if(key==='create'){event.preventDefault();window.location.href='/create';}return;}
        const shell=window.FreeUpperProfileShell;
        if(shell?.request(key)){event.preventDefault();return;}
        if(shell && key==='create'){navRevertOptimistic(true);event.preventDefault();window.location.href='/create';return;}
        if(!shell){
          event.preventDefault();
          this._pendingLink=link;this._pendingIntent=intent;
          if (this._shellPending) return;
          this._shellPending = true;
          const latest=()=>!window.FreeUpperScreen || this._pendingIntent===window.FreeUpperScreen.navigationIntent;
          loadProfileShell().then(next=>{
            if(!latest())return;
            const target=this._pendingLink;
            if(!next?.request(target.dataset.navKey)){navRevertOptimistic(true);window.location.href=target.href || '/create';}
          }).catch(()=>{if(latest()){navRevertOptimistic(true);window.location.href=this._pendingLink.href || '/create';}}).finally(()=>{this._shellPending=false;});
        }
      });
      const start=()=>{if(getUser()?.isLoggedIn && window.sb?.auth?.getSession)loadProfileShell().catch(()=>{});};
      if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
      document.addEventListener('profileUpdated',start);
      window.AuthUser?.onChange?.(start);

      // Keep avatar in sync when profile/theme changes elsewhere on the page
      document.addEventListener('profileUpdated', () => this.updateAvatar());
      window.addEventListener('storage', (e) => {
        if (e.key === 'freeupper_user_profile') this.updateAvatar();
      });
    }

    render() {
      const activeKey = currentPageKey();

      const itemsHtml = NAV_ITEMS.map((item) => {
        const isActive = item.key === activeKey;
        const labelAttrs = `aria-label="${item.label}" data-i18n="${item.label}" data-i18n-attr="aria-label"`;
        if (item.isCreateButton) {
          return `
            <button class="add-post-btn" ${labelAttrs} data-nav-create data-nav-key="create"${isActive ? ' aria-current="page"' : ''}>
              <span class="add-post-circle" aria-hidden="true"><svg viewBox="0 0 24 24" data-fu-nav-icon="${item.icon}">${icon(item.icon)}</svg></span>
            </button>`;
        }
        if (item.isAvatar) {
          return `
            <a href="${item.href}" class="nav-item${isActive ? ' active' : ''}" data-nav-key="${item.key}" ${labelAttrs}${isActive ? ' aria-current="page"' : ''}>
              <img class="nav-av" data-nav-avatar src="" alt=""
                   onerror="this.style.background='linear-gradient(135deg,#1a1035,#3b1a6b)'">
            </a>`;
        }
        return `
          <a href="${item.href}" class="nav-item${isActive ? ' active' : ''}" data-nav-key="${item.key}" ${labelAttrs}${isActive ? ' aria-current="page"' : ''}>
            <svg viewBox="0 0 24 24" data-fu-nav-icon="${item.icon}" aria-hidden="true">${icon(item.icon)}</svg>
          </a>`;
      }).join('');

      this.innerHTML = `<nav class="bottom-nav" aria-label="Main navigation">${itemsHtml}</nav>`;
      ensureIcons(this);
    }

    setActive(key) {
      this.querySelectorAll('[data-nav-key]').forEach(item => {
        const active = item.dataset.navKey === key;
        item.classList.toggle('active', active);
        if (active) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
      });
    }

    updateAvatar() {
      const user = getUser();
      const img = this.querySelector('[data-nav-avatar]');
      if (img && user && user.avatar) img.src = user.avatar;
    }

    // Optional: bottomNavEl.setBadge('search', true)
    setBadge(key, on) {
      const item = this.querySelector(`[data-nav-key="${key}"]`);
      if (!item) return;
      let dot = item.querySelector('.nav-badge');
      if (on && !dot) {
        dot = document.createElement('div');
        dot.className = 'nav-badge';
        item.appendChild(dot);
      } else if (!on && dot) {
        dot.remove();
      }
    }
  }

  customElements.define('bottom-nav', BottomNav);
})();
