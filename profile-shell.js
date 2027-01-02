// One coordinator for authenticated tabs. Keep the legacy public name for the
// Profile integration; Router still owns post, profile and modal deep links.
(function () {
  'use strict';
  if (window.FreeUpperProfileShell) return;
  if (window.parent !== window) {
    try { window.FreeUpperProfileShell = window.parent.FreeUpperProfileShell; } catch (_) {}
    return;
  }
  const pages = {home:'index', search:'search', create:'create', video:'video', profile:'profile'};
  const path = location.pathname;
  const routeKey = window.FreeUpperRoutes.screen(path);
  const host = Object.hasOwn(pages, routeKey) ? routeKey : 'root';
  // Settings/chat/detail documents keep their established native routing.
  // Entering a primary tab creates its shell rather than retaining a sixth page.
  if(host==='root')return;
  const baseURL = location.href;
  const publicBaseURL = path.endsWith('.html') && window.FreeUpperRoutes.key(path)
    ? window.FreeUpperRoutes.href(path) + location.search + location.hash : baseURL;
  const frames = new Map(), screens = new Map(), snapshots = new Map(), rootState = new Map();
  const MAX_FRAMES = 4; // all five tab documents live until the authenticated session ends
  let active = host, desired = host, session = null, bound = null, authKnown = false;
  let resetting=false;
  let pendingKind = null, idle = null, searchIdle = null, expiry = null, generation = 0, prefetchedOwn = false, prewarmedSearch = false;
  let status = null;
  const user = () => window.AuthUser?.getCurrentUser?.();
  const valid = () => !resetting && !!session && session.viewer === user()?.id && !!user()?.isLoggedIn && session.expiresAt > Date.now();
  const sessionValid = () => !resetting && !!session && session.expiresAt > Date.now();
  const winFor = kind => kind === host ? window : frames.get(kind)?.contentWindow;
  const stateFor = kind => {
    if (!screens.has(kind)) screens.set(kind, {state:'Uninitialized', visits:0});
    return screens.get(kind);
  };
  stateFor(host).state = 'Active';stateFor(host).visits=1;
  function announce(kind) {
    document.querySelectorAll('bottom-nav, side-nav').forEach(nav => nav.setActive?.(kind));
  }
  // Phase 1a tap-to-content measurement. A fast pill is not instant
  // navigation: record pointerdown -> pill paint (nav components) ->
  // cold-shell paint -> tab-active -> first meaningful content, per tap.
  // In-memory only, tab kind + warm/cold + ms; no personal data, no beacon.
  const navMetrics = [];
  function recordMetric(kind, phase, extra = {}) {
    const entry = stateFor(kind);
    const tapAt = entry.tapAt || entry.requestedAt || performance.now();
    const metric = { kind, phase, mode: entry.wasWarm ? 'warm' : 'cold', ms: Math.max(0, performance.now() - tapAt), ...extra };
    navMetrics.push(metric); if (navMetrics.length > 50) navMetrics.shift();
    try { performance.mark('fu-nav-' + phase + '-' + kind); } catch (_) {}
    window.dispatchEvent(new CustomEvent('fu-nav-metric', { detail: metric }));
    return metric;
  }
  const CONTENT_SELECTORS = {
    home: '.post-card, [data-post-id], .feed-post',
    search: '#resultsContainer > *, .search-result, .trending-item',
    create: '#postContent',
    video: '.v-card, video',
    profile: '.profile-header, #profileHeader, main > *'
  };
  function measureContent(kind) {
    const entry = stateFor(kind);
    if (entry.contentMeasuredFor === entry.tapAt) return;
    const win = winFor(kind); if (!win) return;
    const selector = CONTENT_SELECTORS[kind]; if (!selector) return;
    const check = () => {
      try { return !!win.document.querySelector(selector); } catch (_) { return false; }
    };
    const done = () => {
      if (entry.contentMeasuredFor === entry.tapAt) return;
      entry.contentMeasuredFor = entry.tapAt;
      recordMetric(kind, 'content-ready');
    };
    if (check()) { requestAnimationFrame(done); return; }
    let observer = null;
    try {
      observer = new MutationObserver(() => { if (check()) { observer.disconnect(); done(); } });
      observer.observe(win.document.documentElement, { childList: true, subtree: true });
    } catch (_) { return; }
    setTimeout(() => observer?.disconnect(), 10000);
  }
  function message(text, failed = false) {
    if (!status) {
      status = document.createElement('div'); status.dataset.fuMounted = 'status';
      status.className = 'fu-navigation-status'; status.setAttribute('role','status');
      document.body.append(status);
    }
    status.textContent = text; status.hidden = !text;
    status.setAttribute('aria-live', failed ? 'assertive' : 'polite');
    document.querySelector('bottom-nav')?.setAttribute('aria-busy',String(!!text && !failed));
  }
  function pause(win) {
    try {
      win.FreeUpperScreen?.suspend();
      win.pauseAllVideos?.();
      win.document.querySelectorAll('video,audio').forEach(v => v.pause());
      win.VideoRender?.stopSoundPlayback?.();
    } catch (_) {}
  }
  function rootVisible(visible) {
    // The component may be nested in .layout. Move it once to the outer body,
    // retaining its node identity and all shared sizing/safe-area CSS.
    const nav = document.querySelector('bottom-nav');
    if (nav && nav.parentElement !== document.body) document.body.append(nav);
    nav?.setAttribute('data-fu-shell-nav','');
    const side=document.querySelector('side-nav');
    if(side && side.parentElement!==document.body)document.body.append(side);
    side?.setAttribute('data-fu-shell-side','');
    document.documentElement.setAttribute('data-fu-shell','');
    for (const el of document.body.children) {
      if (el === nav || el === side || el.hasAttribute('data-fu-mounted') || /^(SCRIPT|STYLE|LINK)$/.test(el.tagName)) continue;
      if (!visible && !rootState.has(el)) rootState.set(el, {inert:el.inert, aria:el.getAttribute('aria-hidden'), visibility:el.style.visibility});
      if (!visible) { el.inert = true; el.setAttribute('aria-hidden','true'); el.style.visibility='hidden'; }
      else if (rootState.has(el)) {
        const old = rootState.get(el); el.inert=old.inert; el.style.visibility=old.visibility;
        if (old.aria === null) el.removeAttribute('aria-hidden'); else el.setAttribute('aria-hidden',old.aria);
        rootState.delete(el);
      }
    }
  }
  function frameVisible(frame, visible) {
    frame.style.visibility=visible?'visible':'hidden'; frame.style.pointerEvents=visible?'auto':'none';
    frame.inert=!visible; frame.setAttribute('aria-hidden',String(!visible));
  }
  function syncLayout(frame) {
    try{
      // Footprint-based: the floating pill's rect height excludes the float
      // offset below it, so derive the offset from the distance between the
      // pill top and the screen bottom, minus the pill height. The child's
      // float is max(12px, safe-area / 2), so hand it twice the host offset
      // and its clearance equals the host footprint, not just the pill.
      const nav=document.querySelector('bottom-nav .bottom-nav');
      const contentHeight=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bottom-nav-height')) || 60;
      const rect=nav?.getBoundingClientRect();
      const footprint=rect && rect.height ? window.innerHeight-rect.top : 0;
      const inset=Math.max(0,(footprint-contentHeight)*2)+'px';
      const root=frame.contentDocument?.documentElement;
      if(root && root.style.getPropertyValue('--bottom-safe-area')!==inset)root.style.setProperty('--bottom-safe-area',inset);
    }catch(_){}
  }
  function syncTheme(frame) {
    try { frame.contentWindow.applyTheme?.(document.documentElement.dataset.theme,false); } catch (_) {}
    syncLayout(frame);
  }
  function evict(kind) {
    const win=winFor(kind), entry=stateFor(kind);
    try {
      const data=win.FreeUpperScreen?.snapshot?.();
      if (data) {
        // No references to a detached Window/DOM, no disk or SW private cache.
        const copy=structuredClone(data);
        if (JSON.stringify(copy).length <= 2*1024*1024) snapshots.set(kind,{viewer:session.viewer, expiresAt:Math.min(session.expiresAt,Date.now()+60000), data:copy});
      }
      win.FreeUpperScreen?.dispose();
    } catch (_) { snapshots.delete(kind); }
    pause(win); frames.get(kind)?.remove(); frames.delete(kind);
    clearTimeout(entry.timeout); entry.state='Uninitialized'; entry.loaded=false;
  }
  function makeRoom() { return frames.size < MAX_FRAMES; }

  // A cold document can be delayed by HTML, scripts or the network. These
  // controls belong to this coordinator and hand their state to the real page.
  // They are never populated with invented feed/profile data.
  let coldShell=null;
  function hideColdShell() { if(coldShell)coldShell.hidden=true; }
  // Destination-shaped cold skeleton (Phase 1a). Shown only while a tab
  // document is genuinely cold — warm switches never see it, and usable
  // retained content is never replaced by a skeleton. Decorative blocks
  // are aria-hidden; the status line and Search/Create inputs stay real
  // and keep handing their state to the loaded page.
  function skeletonBlocks(kind) {
    const wrap=document.createElement('div');wrap.className='fu-skeleton';wrap.setAttribute('aria-hidden','true');
    const block=(cls)=>{const el=document.createElement('div');el.className='fu-skel '+cls;wrap.append(el);return el;};
    if(kind==='video'){
      block('fu-skel-video');
      const rail=block('fu-skel-rail');for(let i=0;i<4;i++){const dot=document.createElement('div');dot.className='fu-skel fu-skel-dot';rail.append(dot);}
    } else if(kind==='profile'){
      const head=block('fu-skel-profile-head');
      const avatar=document.createElement('div');avatar.className='fu-skel fu-skel-avatar';head.append(avatar);
      const lines=document.createElement('div');lines.className='fu-skel-lines';
      for(const w of ['55%','35%']){const line=document.createElement('div');line.className='fu-skel fu-skel-line';line.style.width=w;lines.append(line);}
      head.append(lines);
      const grid=block('fu-skel-grid');for(let i=0;i<6;i++){const cell=document.createElement('div');cell.className='fu-skel fu-skel-cell';grid.append(cell);}
    } else if(kind==='search'){
      for(let i=0;i<5;i++){
        const row=block('fu-skel-row');
        const avatar=document.createElement('div');avatar.className='fu-skel fu-skel-avatar fu-skel-avatar-sm';row.append(avatar);
        const lines=document.createElement('div');lines.className='fu-skel-lines';
        for(const w of ['60%','40%']){const line=document.createElement('div');line.className='fu-skel fu-skel-line';line.style.width=w;lines.append(line);}
        row.append(lines);
      }
    } else if(kind==='create'){
      block('fu-skel-composer');block('fu-skel-line');block('fu-skel-line fu-skel-line-short');
    } else {
      for(let i=0;i<3;i++){block('fu-skel-card');}
    }
    return wrap;
  }
  function ensureSkeletonStyles() {
    if(document.getElementById('fu-cold-shell-styles'))return;
    const style=document.createElement('style');style.id='fu-cold-shell-styles';
    style.textContent=`
      .fu-skeleton{display:flex;flex-direction:column;gap:16px;margin-top:20px}
      .fu-skel{background:var(--surface-2,var(--card,#e8e8ee));border-radius:14px;animation:fu-skel-pulse 1.4s ease-in-out infinite}
      @keyframes fu-skel-pulse{0%,100%{opacity:.55}50%{opacity:1}}
      @media (prefers-reduced-motion:reduce){.fu-skel{animation:none}}
      .fu-skel-card{height:220px}.fu-skel-composer{height:150px}
      .fu-skel-line{height:14px;border-radius:7px}.fu-skel-line-short{width:45%}
      .fu-skel-row{display:flex;gap:12px;align-items:center;background:none;animation:none}
      .fu-skel-avatar{width:72px;height:72px;border-radius:50%;flex:none}
      .fu-skel-avatar-sm{width:46px;height:46px}
      .fu-skel-lines{flex:1;display:flex;flex-direction:column;gap:8px}
      .fu-skel-profile-head{display:flex;gap:16px;align-items:center;background:none;animation:none}
      .fu-skel-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;background:none;animation:none}
      .fu-skel-cell{aspect-ratio:1;border-radius:6px}
      .fu-skel-video{height:min(62vh,560px);border-radius:18px;background:#1a1a22}
      .fu-skel-rail{position:absolute;right:22px;bottom:120px;display:flex;flex-direction:column;gap:16px;background:none;animation:none}
      .fu-skel-dot{width:46px;height:46px;border-radius:50%;background:#26262f}
    `;
    document.head.append(style);
  }
  function showColdShell(kind) {
    ensureSkeletonStyles();
    if (!coldShell) {
      coldShell=document.createElement('section');coldShell.dataset.fuMounted='shell';
      coldShell.style.cssText='position:fixed;inset:0;z-index:19001;background:var(--bg,#fff);color:var(--text,#111);padding:24px 20px calc(var(--bottom-nav-clearance,84px) + 24px);overflow:auto';
      document.body.append(coldShell);
    }
    const entry=stateFor(kind);
    // Video is always dark, including its cold skeleton, in both themes.
    const dark=kind==='video';
    coldShell.style.background=dark?'#000':'var(--bg,#fff)';
    coldShell.style.color=dark?'#fff':'var(--text,#111)';
    coldShell.dataset.fuColdKind=kind;
    coldShell.replaceChildren();coldShell.hidden=false;
    const title=document.createElement('h1');title.textContent=kind==='video'?'Video':kind[0].toUpperCase()+kind.slice(1);coldShell.append(title);
    const hint=document.createElement('p');hint.setAttribute('role','status');hint.textContent='Loading content…';coldShell.append(hint);
    if(kind==='search' || kind==='create') {
      const input=document.createElement(kind==='search'?'input':'textarea');
      input.setAttribute('aria-label',kind==='search'?'Search':'Content');
      input.placeholder=kind==='search'?'Search FreeUpper':"What's on your mind?";
      input.style.cssText='display:block;width:100%;box-sizing:border-box;padding:16px;font:inherit;background:var(--bg,#fff);color:inherit;border:1px solid #888;border-radius:12px';
      input.value=entry.pendingText || '';input.oninput=()=>{entry.pendingText=input.value;};coldShell.append(input);
      if(kind==='create') {
        input.rows=6;
        const files=document.createElement('input');files.type='file';files.multiple=true;files.accept='image/*,video/*';files.setAttribute('aria-label','Add attachments');
        files.onchange=()=>{entry.pendingFiles=files.files;};coldShell.append(files);
        if(entry.pendingFiles?.length){const count=document.createElement('p');count.textContent=entry.pendingFiles.length+' attachment(s) selected';coldShell.append(count);}
        hint.textContent='Loading publishing tools. Your draft stays here while they load.';
      } else hint.textContent='Type a search. Results load when the search service is ready.';
    }
    coldShell.append(skeletonBlocks(kind));
    requestAnimationFrame(()=>recordMetric(kind,'cold-shell'));
  }
  function transferColdState(kind,win) {
    const entry=stateFor(kind),doc=win.document;
    if(entry.pendingText!==undefined) {
      const input=doc.getElementById(kind==='create'?'postContent':'searchInput');
      if(input){input.value=entry.pendingText;input.dispatchEvent(new win.Event('input',{bubbles:true}));delete entry.pendingText;}
    }
    if(entry.pendingFiles?.length && typeof win.handlePostUpload==='function') {
      win.handlePostUpload({target:{files:entry.pendingFiles,value:''}});delete entry.pendingFiles;
    }
  }
  function ready(kind, win) {
    if (!valid() || win !== winFor(kind)) return;
    try { if(window.FreeUpperRoutes.key(win.location.pathname)!==kind){fail(kind);return;} } catch(_){fail(kind);return;}
    const entry=stateFor(kind); if(entry.loaded)return; entry.loaded=true; clearTimeout(entry.timeout);
    const frame=frames.get(kind); if (frame) { frame.dataset.loaded='true'; syncTheme(frame); }
    transferColdState(kind,win);
    if (desired===kind) { activate(kind); measureContent(kind); } else { pause(win); entry.state='Suspended'; }
  }
  function makeFrame(kind) {
    if (frames.has(kind)) return frames.get(kind);
    if (!makeRoom()) return null;
    const frame=document.createElement('iframe');
    frame.dataset.fuMounted=kind; frame.title=kind[0].toUpperCase()+kind.slice(1);
    frame.style.cssText='position:fixed;inset:0;width:100%;height:100%;border:0;z-index:19000;background:var(--bg);visibility:hidden;pointer-events:none';
    frame.allow='autoplay; fullscreen; encrypted-media; picture-in-picture';
    frameVisible(frame,false); frames.set(kind,frame);
    const entry=stateFor(kind); entry.state='Initializing'; entry.started=performance.now();
    frame.addEventListener('load',() => {
      if (frames.get(kind)!==frame || !valid()) return;
      syncTheme(frame);
      try {
        // The standalone HTML must really be this screen (auth redirects and
        // offline Home fallbacks must never masquerade as a ready destination).
        if (window.FreeUpperRoutes.key(frame.contentWindow.location.pathname) !== kind) { fail(kind); return; }
        ready(kind,frame.contentWindow);

      } catch (_) { fail(kind); }
    });
    entry.timeout=setTimeout(() => fail(kind),20000);
    // Keep hidden document endpoints compatible with an older active PWA worker.
    // Commit the cold shell before creating the browsing context or starting
    // document work. Neither operation belongs on the tab's first paint path.
    setTimeout(()=>{
      if(frames.get(kind)!==frame || !valid())return;
      frame.src='/'+pages[kind]+'.html?fuMounted=1';document.body.append(frame);
    },0);
    return frame;
  }
  function fail(kind) {
    // A failed background pre-warm must not leave a broken hidden frame
    // that blocks the real tap later; evict it and allow recreation.
    if (kind==='search' && desired!==kind && frames.has(kind)) {
      clearTimeout(stateFor(kind).timeout); evict(kind); prewarmedSearch=false; return;
    }
    if (desired!==kind || !valid()) return;
    const entry=stateFor(kind);clearTimeout(entry.timeout);
    if(coldShell && !coldShell.hidden){
      const hint=coldShell.querySelector('[role=status]');if(hint)hint.textContent='This screen could not load. Your input is preserved.';
      const retry=document.createElement('button');retry.textContent='Retry';retry.onclick=()=>{if(frames.has(kind))evict(kind);makeFrame(kind);showColdShell(kind);};coldShell.append(retry);
    }
    message('Unable to load content. Please retry.',true);
    if (frames.has(kind)) evict(kind);
    history.replaceState({...history.state,fuMountedView:{kind:active,viewer:session.viewer}},'',active===host?publicBaseURL:window.FreeUpperRoutes.pages[active].path);
  }
  function activate(kind) {
    if (!valid() || desired!==kind) return;
    const win=winFor(kind), target=kind===host?null:frames.get(kind), entry=stateFor(kind);
    const loading=kind!==host && !entry.loaded;
    const handoff=!loading && active===kind && entry.state==='InitializingVisible';
    const profile=winFor('profile');
    if (active!==kind) {
      if (active==='profile') profile?.ProfileMounted?.beforeHide();
      pause(winFor(active)); stateFor(active).state='Suspended';
    }
    if (!loading && kind==='profile') {
      // Validate the retained lease and redact foreign data before revealing
      // Profile. Its refresh requests remain asynchronous; privacy cannot wait
      // for a later task, which may run after activation or the first paint.
      profile?.ProfileMounted?.prepareVisible(session,{own:entry.own!==false,history:active==='profile' && !handoff?'push':profile===window?'none':'replace'});
    }
    rootVisible(!target);
    for (const [key,frame] of frames) frameVisible(frame,key===kind && !loading);
    if(loading)showColdShell(kind);else hideColdShell();
    active=kind;
    document.documentElement.removeAttribute('data-nav-overlay');
    document.querySelectorAll('bottom-nav, side-nav').forEach(nav=>{nav.inert=false;});
    entry.state=loading?'InitializingVisible':entry.visits?'Restored':'Active'; if(!handoff)++entry.visits;
    if(!loading)try { win.FreeUpperScreen?.resume(); } catch (_) {}
    announce(kind); message('');
    document.documentElement.toggleAttribute('data-nav-keyboard',!loading && !!win?.document?.documentElement.hasAttribute('data-nav-keyboard'));
    const activeMetric=recordMetric(kind,'tab-active');
    window.dispatchEvent(new CustomEvent(handoff?'fu-tab-content-ready':'fu-tab-active',{detail:{kind,state:entry.state,mode:entry.wasWarm?'warm':'cold',ms:performance.now()-(entry.requestedAt || performance.now()),tapToActiveMs:activeMetric.ms}}));
    if(!loading)measureContent(kind);
  }
  // WebKit limits History API writes to 100 / 10 seconds. Normal taps keep
  // their entries; sustained bursts coalesce to the latest tab at most every
  // 300ms after 50 writes, reserving room for existing detail/modal history.
  // Only history is paced: visibility and lifecycle changes stay synchronous.
  let historyTimes=[], pendingHistory=null, historyTimer=null, lastHistory=-Infinity, historyBlockedUntil=0;
  function cancelTabHistory() { clearTimeout(historyTimer);historyTimer=null;pendingHistory=null; }
  function flushTabHistory() {
    clearTimeout(historyTimer);historyTimer=null;
    const next=pendingHistory;
    if(!next || !valid() || next.viewer!==session.viewer || next.version!==generation || next.kind!==desired || next.from!==location.href){pendingHistory=null;return;}
    const now=performance.now();historyTimes=historyTimes.filter(time=>now-time<10000);
    const wait=Math.max(0,historyBlockedUntil-now,historyTimes.length>=50?300-(now-lastHistory):0);
    if(wait>0){historyTimer=setTimeout(flushTabHistory,Math.ceil(wait));return;}
    pendingHistory=null;
    const url=next.kind===host?publicBaseURL:window.FreeUpperRoutes.pages[next.kind].path;
    if(history.state?.fuMountedView?.kind===next.kind && history.state.fuMountedView.viewer===session.viewer && new URL(url,location.href).href===location.href)return;
    try {
      if(!history.state?.fuMountedView)history.replaceState({...history.state,fuMountedView:{kind:active,viewer:session.viewer}},'',location.href);
      history.pushState({fuMountedView:{kind:next.kind,viewer:session.viewer}},'',url);
      lastHistory=now;historyTimes.push(now);
    } catch(error) {
      if(error.name!=='SecurityError')throw error;
      // Other native history owners may already have consumed WebKit's quota.
      // Keep the screen usable and retry the latest intent when it resets.
      pendingHistory=next;historyBlockedUntil=now+10001;
      historyTimer=setTimeout(flushTabHistory,10001);
    }
  }
  function recordTabHistory(kind) {
    pendingHistory={kind,viewer:session.viewer,version:generation,from:location.href};flushTabHistory();
  }
  function request(kind,push=true) {
    if (!Object.hasOwn(pages,kind) && kind!==host) return false;
    if (!valid()) { if (!authKnown && user()?.isLoggedIn) { pendingKind=kind; return true; } return false; }
    if (desired===kind && (active===kind || stateFor(kind).state==='Initializing')) {
      if(kind==='profile' && active===kind)winFor(kind)?.ProfileMounted?.prepareVisible(session,{own:push,history:'push'});
      return true;
    }
    desired=kind; stateFor(kind).own=push;
    stateFor(kind).requestedAt=performance.now();stateFor(kind).wasWarm=kind===host || !!stateFor(kind).loaded;
    const tap=window.__fuNavTap;
    stateFor(kind).tapAt=(tap && tap.key===kind && performance.now()-tap.at<5000)?tap.at:stateFor(kind).requestedAt;
    stateFor(kind).contentMeasuredFor=null;
    announce(kind); // the persistent bar responds in the tap task
    if(push)recordTabHistory(kind);
    const frame=kind===host?null:makeFrame(kind);
    if (kind!==host && !frame) { fail(kind); return true; }
    activate(kind);
    return true;
  }
  function clear(resetRoot=false) {
    if(resetting)return;
    if(resetRoot && window.FreeUpperScreen)resetting=true;
    cancelTabHistory();
    ++generation; pendingKind=null; prefetchedOwn=false; prewarmedSearch=false;
    clearTimeout(idle); idle=null; if(searchIdle!==null && typeof cancelIdleCallback==='function')cancelIdleCallback(searchIdle); clearTimeout(searchIdle); searchIdle=null; clearTimeout(expiry); expiry=null;
    for (const [kind,frame] of frames) { clearTimeout(stateFor(kind).timeout); pause(frame.contentWindow); try{frame.contentWindow.FreeUpperScreen?.dispose();}catch(_){} frame.remove(); }
    frames.clear(); snapshots.clear(); screens.clear(); coldShell?.replaceChildren();coldShell?.remove();coldShell=null;
    if (host==='profile') window.ProfileMounted?.suspend();
    document.documentElement.removeAttribute('data-nav-overlay');
    document.querySelectorAll('bottom-nav, side-nav').forEach(nav=>{nav.inert=false;});
    rootVisible(true); active=desired=host; stateFor(host).state='Active'; announce(host); message('');
    if (!resetRoot && history.state?.fuMountedView) history.replaceState({...history.state,fuMountedView:null},'',baseURL);
    // The launch page cannot be removed like a child. Reset its JS heap as
    // well as DOM on account boundaries; never reveal the previous user's feed.
    if (resetRoot && window.FreeUpperScreen) {
      window.FreeUpperScreen.dispose();
      for (const el of document.body.children) if (!/^(SCRIPT|STYLE|LINK|BOTTOM-NAV)$/.test(el.tagName)) el.remove();
      // Let queued auth callbacks finish before replacing their document.
      setTimeout(()=>location.replace(baseURL),0);
    }
  }
  function schedulePrefetch() {
    if (!valid() || frames.has('profile') || idle!==null || prefetchedOwn) return;
    if (host==='home' && !window.__fuInitialHydrated || host==='profile' && !window.__fuProfileHydrated) return;
    const version=generation;
    idle=setTimeout(() => {
      idle=null;
      if (version!==generation || !valid()) return;
      prefetchedOwn=true;
      if (host==='profile') window.ProfileMounted?.prefetchOwn(); else makeFrame('profile');
    },250);
  }
  // Phase 1a: idle pre-warm of Search only (Video/Create are Phase 1b,
  // not approved). Respects offline, Save-Data and slow connections;
  // never for guests (valid() requires an authenticated session), never
  // while hidden or typing, and clear() destroys the frame on logout /
  // account switch like every retained tab.
  function searchPrewarmAllowed() {
    if (!valid() || host==='search' || frames.has('search') || prewarmedSearch) return false;
    if (navigator.onLine===false) return false;
    const connection=navigator.connection;
    if (connection?.saveData) return false;
    if (connection?.effectiveType && /^(slow-2g|2g)$/.test(connection.effectiveType)) return false;
    if (document.visibilityState==='hidden') return false;
    return true;
  }
  function scheduleSearchPrewarm(attempt=0) {
    if (searchIdle!==null || prewarmedSearch || host==='search') return;
    if (host==='home' && !window.__fuInitialHydrated) return;
    const version=generation;
    const run=() => {
      searchIdle=null;
      if (version!==generation || !valid()) return;
      const typing=document.activeElement?.matches?.('input, textarea, [contenteditable="true"]');
      if (typing || document.visibilityState==='hidden') {
        if (attempt<4) scheduleSearchPrewarm(attempt+1);
        return;
      }
      if (!searchPrewarmAllowed()) return;
      prewarmedSearch=true;
      makeFrame('search');
    };
    if (typeof requestIdleCallback==='function') searchIdle=requestIdleCallback(run,{timeout:2500});
    else searchIdle=setTimeout(run,1200);
  }
  function expireLease() {
    if(!sessionValid()){clear(true);return;}
    expiry=setTimeout(expireLease,Math.min(2147483647,Math.max(1,Math.ceil(session.expiresAt-Date.now()))));
  }
  function accept(next,event) {
    if(resetting)return;
    authKnown=true;
    const nextSession=next?.user?.id && Number.isFinite(next.expires_at)?{viewer:next.user.id,expiresAt:next.expires_at*1000}:null;
    const boundary=!!session && (session.viewer!==nextSession?.viewer || nextSession.expiresAt<=Date.now());
    // A real sign-out / account switch resets the launch heap. A session
    // that merely becomes unavailable (refresh failure, expiry) clears
    // private screens without reloading the public document or losing
    // native history (gallery Forward restore).
    if (boundary) clear(event==='SIGNED_OUT' || (!!nextSession && session.viewer!==nextSession.viewer));
    session=nextSession; clearTimeout(expiry);
    if (!sessionValid()) { if (frames.size) clear(true); return; }
    expiry=setTimeout(expireLease,Math.min(2147483647,Math.max(1,Math.ceil(session.expiresAt-Date.now()))));
    rootVisible(active===host);
    if (host==='profile' && !window.__freeupperProfileLoading && !window.ProfileMounted?.status().loaded) window.ProfileMounted?.prepareVisible(session,{own:false});
    schedulePrefetch(); scheduleSearchPrewarm();
    if (pendingKind) { const next=pendingKind; pendingKind=null; request(next); }
  }
  async function bind() {
    if(resetting)return;
    const sb=window.sb; if (!sb?.auth?.getSession) return;
    if (bound!==sb) { bound=sb; sb.auth.onAuthStateChange((event,next) => queueMicrotask(() => accept(next,event))); }
    try { const result=await sb.auth.getSession(); if (bound===sb) accept(result.data?.session); } catch (_) { if (!sessionValid()) clear(true); }
  }
  window.FreeUpperProfileShell={
    request, clear, ready,
    setOverlay(win,covered){
      if(!valid() || win!==winFor(active))return;
      document.documentElement.toggleAttribute('data-nav-overlay',!!covered);
      document.querySelectorAll('bottom-nav, side-nav').forEach(nav=>{nav.inert=!!covered;});
    },
    profileReady(win) {
      if (!valid() || win!==winFor('profile')) return;
      if (desired==='profile') win.ProfileMounted?.prepareVisible(session,{own:false});
    },
    takeSnapshot(kind) {
      const entry=snapshots.get(kind); snapshots.delete(kind);
      if(!valid() || entry?.viewer!==session.viewer)return null;
      return entry.expiresAt>Date.now()?entry.data:{controls:entry.data.controls,...(kind==='video'?entry.data:{})};
    },
    getSession:() => valid()?{...session}:null,
    getActive:() => active,
    metrics:() => navMetrics.map(m=>({...m})),
    status:() => ({active,desired,documents:frames.size+1,limit:MAX_FRAMES+1,snapshots:snapshots.size,screens:Object.fromEntries([...screens].map(([k,v])=>[k,v.state]))})
  };
  window.addEventListener('popstate',e => {
    cancelTabHistory();
    const state=e.state?.fuMountedView;
    if (!state) return; // Profile/modal/detail keeps its native history
    if (!sessionValid() || state.viewer!==session.viewer) { e.stopImmediatePropagation(); clear(true); return; }
    // A Profile relationship/modal entry may also carry a shell marker.
    // Let the existing Profile listener restore it when already on that screen.
    if (state.kind===active && desired===active) return;
    e.stopImmediatePropagation(); request(state.kind,false);
  },true);
  window.addEventListener('pageshow',event=>{
    if(event.persisted && window.FreeUpperScreen?.isDisposed()){location.replace(baseURL);return;}
    if(session && !sessionValid())clear(true);else bind();
  });
  document.addEventListener('themeChanged',() => { for (const frame of frames.values()) syncTheme(frame); });
  const resize=()=>{for(const frame of frames.values())syncLayout(frame);};
  window.addEventListener('resize',resize);window.visualViewport?.addEventListener('resize',resize);
  window.addEventListener('fu-app-hydrated',()=>{schedulePrefetch();scheduleSearchPrewarm();});
  window.addEventListener('fu-profile-view-ready',()=>{schedulePrefetch();scheduleSearchPrewarm();});
  document.addEventListener('profileUpdated',bind); document.addEventListener('userRefreshed',bind);
  // Owned guest renderers refresh the local profile mirror too. With no
  // authenticated lease/screens, that is not an account boundary to reset.
  // The profile mirror can refresh independently of the authenticated
  // session (owned frames rewrite it). Only the Supabase session decides
  // an account boundary via accept(); a mirror mismatch alone must never
  // reset/reload the launch document. Rebind to recheck the real session.
  window.addEventListener('storage',e => { if (e.key==='freeupper_user_profile' || /auth-token/.test(e.key||'')) bind(); });
  document.addEventListener('visibilitychange',() => { if (!valid() && session) bind(); else if (document.visibilityState==='visible') scheduleSearchPrewarm(); });
  window.addEventListener('online',scheduleSearchPrewarm);
  window.AuthUser?.onChange?.(() => bind());
  if (document.readyState==='loading') document.addEventListener('DOMContentLoaded',bind,{once:true}); else bind();
})();
