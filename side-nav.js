/* ══════════════════════════════════════════
   <side-nav> — shared custom element (desktop rail)
   Drop <side-nav></side-nav> where the old
   <nav class="side-nav" aria-label="Main navigation">...</nav> block was.

   Usage:
     <link rel="stylesheet" href="side-nav.css">
     ...
     <side-nav></side-nav>
     ...
     <script src="nav-icons.js" defer></script>
     <script src="side-nav.js" defer></script>

   Optional: add a Chat link by adding the attribute:
     <side-nav show-chat></side-nav>
   The Chat unread dot is driven only by real counts:
   header-badges.js calls sideNavEl.setBadge('chat', count > 0).
   It never renders on its own.
══════════════════════════════════════════ */

(function () {
  'use strict';

  const BASE_ITEMS = [
    { key: 'home', href: '/home', label: 'Home', icon: 'home' },
    { key: 'search', href: '/search', label: 'Search', icon: 'search' },
    { key: 'chat', href: '/messages', label: 'Chat', icon: 'chat', optional: true, badge: true },
    { key: 'create', href: '/create', label: 'Create', icon: 'create', isCreate: true },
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
    return ['home', 'search', 'create', 'video', 'profile'].includes(key) || key === 'messages' ? (key === 'messages' ? 'chat' : key) : '';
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

  class SideNav extends HTMLElement {
    connectedCallback() {
      if (this._built) return;
      this._built = true;
      // The launch document owns one rail throughout cold and warm switches.
      // Standalone/legacy hosts without a rail keep their existing local UI.
      try {
        if(document.documentElement.hasAttribute('data-fu-screen-child') && parent.document.querySelector('side-nav')){this.remove();return;}
      } catch (_) {}
      this.render();
      this.updateAvatar();
      this.setActive(window.FreeUpperProfileShell?.getActive() || currentPageKey());
      this.addEventListener('click',event=>{
        const link=event.target.closest('[data-side-key]');
        if(!link || event.defaultPrevented || event.button>0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)return;
        window.FUSound?.interaction?.('tap', event);
        const key=link.dataset.sideKey;
        if(!['home','search','create','video','profile'].includes(key))return;
        const intent=Symbol();
        if(window.FreeUpperScreen)window.FreeUpperScreen.navigationIntent=intent;
        if(window.FreeUpperProfileShell?.request(key)){event.preventDefault();return;}
        if(!window.FreeUpperProfileShell && getUser()?.isLoggedIn && window.sb?.auth?.getSession && window.FreeUpperScreen?.ensureCoordinator){
          event.preventDefault();
          // A new intent replaces the old one while the shared bootstrap loads.
          this._pendingLink=link;this._pendingIntent=intent;
          if(this._loading)return;
          this._loading=true;
          window.FreeUpperScreen.ensureCoordinator().then(shell=>{
            if(this._pendingIntent!==window.FreeUpperScreen.navigationIntent)return;
            const next=this._pendingLink;
            if(!shell?.request(next.dataset.sideKey))window.top.location.href=next.href;
          }).catch(()=>{if(this._pendingIntent===window.FreeUpperScreen.navigationIntent)window.top.location.href=this._pendingLink.href;}).finally(()=>{this._loading=false;});
        }
      });

      document.addEventListener('profileUpdated', () => this.updateAvatar());
      window.AuthUser?.onChange?.(() => this.updateAvatar());
      window.addEventListener('storage', (e) => {
        if (e.key === 'freeupper_user_profile') this.updateAvatar();
      });
    }

    render() {
      const showChat = this.hasAttribute('show-chat');
      const activeKey = currentPageKey();

      const itemsHtml = BASE_ITEMS.map((item) => {
        if (item.optional && !showChat) return '';

        const isActive = item.key === activeKey;
        const labelAttrs = `aria-label="${item.label}" title="${item.label}" data-i18n="${item.label}" data-i18n-attr="aria-label"`;
        const badgeHtml = item.badge ? '<div class="side-badge" hidden></div>' : '';

        if (item.isAvatar) {
          return `
            <a href="${item.href}" target="_top" class="side-btn${isActive ? ' active' : ''}" data-side-key="${item.key}" ${labelAttrs}>
              <img class="side-av" data-side-avatar src="" alt=""
                   onerror="this.style.background='linear-gradient(135deg,#1a1035,#3b1a6b)'">
            </a>`;
        }
        if (item.isCreate) {
          return `
            <a href="${item.href}" target="_top" class="side-btn side-create${isActive ? ' active' : ''}" data-side-key="${item.key}" ${labelAttrs}>
              <span class="add-post-circle" aria-hidden="true"><svg viewBox="0 0 24 24" data-fu-nav-icon="${item.icon}">${icon(item.icon)}</svg></span>
            </a>`;
        }
        return `
          <a href="${item.href}" target="_top" class="side-btn${isActive ? ' active' : ''}" data-side-key="${item.key}" ${labelAttrs}>
            <svg viewBox="0 0 24 24" data-fu-nav-icon="${item.icon}" aria-hidden="true">${icon(item.icon)}</svg>
            ${badgeHtml}
          </a>`;
      }).join('');

      this.innerHTML = `
        <nav class="side-nav" aria-label="Main navigation">
          <div class="side-logo"><a href="/home" target="_top" data-side-key="home" aria-label="Home" title="Home" data-i18n="Home" data-i18n-attr="aria-label">◈</a></div>
          ${itemsHtml}
        </nav>`;
      ensureIcons(this);
      if (this._chatUnread) this.setBadge('chat', true);
    }

    // Real unread only: header-badges.js drives this from the server count.
    setBadge(key, on) {
      if (key === 'chat') this._chatUnread = !!on;
      const item = this.querySelector(`[data-side-key="${key}"]`);
      const dot = item?.querySelector('.side-badge');
      if (dot) dot.hidden = !on;
    }

    setActive(key) {
      for(const link of this.querySelectorAll('.side-btn[data-side-key]')){
        const active=link.dataset.sideKey===key;
        link.classList.toggle('active',active);
        if(active)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
      }
    }

    updateAvatar() {
      const user = getUser();
      const img = this.querySelector('[data-side-avatar]');
      if(img){if(user?.avatar)img.src=user.avatar;else img.removeAttribute('src');}
    }
  }

  customElements.define('side-nav', SideNav);
})();
