import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Phase 1a instant switching: optimistic pill + revert, guarded Search
// pre-warm, shaped cold skeletons, tap-to-content metrics. Real
// bottom-nav/side-nav/profile-shell code; backend and tab documents are
// minimal fixtures so latency and guards are deterministic.
const bootstrap = `
window.actor=localStorage.getItem('test-actor')==='guest'?null:localStorage.getItem('test-actor')||'viewer';window.authListeners=[];window.userListeners=[];
window.getCurrentUser=()=>({id:window.actor,isLoggedIn:!!window.actor,username:window.actor,avatar:''});
window.AuthUser={getCurrentUser,onChange:f=>userListeners.push(f)};
window.sb={auth:{getSession:async()=>({data:{session:window.actor?{user:{id:window.actor},expires_at:Date.now()/1000+3600}:null}}),
 onAuthStateChange:f=>{authListeners.push(f);return{data:{subscription:{unsubscribe(){}}}};}}};
window.FreeUpperScreen={kind:document.documentElement.dataset.kind,suspend(){},resume(){},dispose(){},isReady:()=>true};
window.switchActor=id=>{window.actor=id;localStorage.setItem('test-actor',id||'guest');authListeners.forEach(f=>f(id?'SIGNED_IN':'SIGNED_OUT',id?{user:{id},expires_at:Date.now()/1000+3600}:null));};
`;
function page(kind, body, extra = '') {
  return `<!doctype html><html data-theme="light" data-kind="${kind}"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--bg:#ffffff;--text:#111111;--surface-2:#e8e8ee}html[data-theme=dark]{--bg:#0b0b10;--text:#f5f5f7;--surface-2:#23232c}body{margin:0;font-family:sans-serif}</style>
<script src="/js/freeupper-routes.js"></script><script>${bootstrap}</script>${extra}</head><body>${body}</body></html>`;
}
async function harness({ saveData = false, offline = false, searchDelay = 0, videoDelay = 0 } = {}) {
  const errors = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    try {
      if (url.pathname === '/home' || url.pathname === '/index.html') {
        res.setHeader('Content-Type', 'text/html');
        res.end(page('home', `<link rel="stylesheet" href="/bottom-nav.css"><link rel="stylesheet" href="/side-nav.css"><main><h1>Home feed</h1><div class="post-card">Post</div></main>
          <side-nav show-chat></side-nav><bottom-nav></bottom-nav>
          <script>window.__fuInitialHydrated=true;addEventListener('DOMContentLoaded',()=>dispatchEvent(new Event('fu-app-hydrated')));</script>
          <script src="/nav-icons.js"></script><script src="/side-nav.js"></script><script src="/bottom-nav.js"></script>`));
        return;
      }
      const docs = {
        '/search.html': page('search', `<input id="searchInput"><div id="resultsContainer"></div>
          <script>setTimeout(()=>{document.getElementById('resultsContainer').innerHTML='<div class="search-result">Result</div>';},60);</script>`),
        '/video.html': page('video', `<div class="v-card">Video</div>`),
        '/create.html': page('create', `<textarea id="postContent"></textarea>`),
        '/profile.html': page('profile', `<div class="profile-header">Profile</div>`)
      };
      if (docs[url.pathname]) {
        const delay = url.pathname === '/search.html' ? searchDelay : url.pathname === '/video.html' ? videoDelay : 0;
        setTimeout(() => { res.setHeader('Content-Type', 'text/html'); res.end(docs[url.pathname]); }, delay);
        return;
      }
      const body = await readFile('.' + url.pathname);
      res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css');
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.FREEUPPER_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox'] })
    .catch(async e => { await new Promise(r => server.close(r)); throw e; });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  if (saveData) await context.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true, effectiveType: '4g' } }));
  if (offline) await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
  const pageObj = await context.newPage();
  pageObj.setDefaultTimeout(12000);
  pageObj.on('pageerror', e => errors.push(e.message));
  await pageObj.goto(origin + '/home');
  await pageObj.waitForFunction(() => !!window.FreeUpperProfileShell?.getSession());
  return { page: pageObj, errors, origin, close: async () => { await browser.close(); await new Promise(r => server.close(r)); } };
}
const activeKey = page => page.evaluate(() => document.querySelector('bottom-nav [aria-current=page]')?.dataset.navKey);

test('Phase 1a: Search pre-warms idle, tap is warm with content, metrics measure tap-to-content', { timeout: 60000 }, async t => {
  const h = await harness();
  try {
    // Pre-warmed without any tap, hidden and suspended.
    await h.page.waitForFunction(() => !!document.querySelector('iframe[data-fu-mounted=search]'));
    await h.page.waitForFunction(() => document.querySelector('iframe[data-fu-mounted=search]')?.dataset.loaded === 'true');
    assert.equal(await h.page.evaluate(() => getComputedStyle(document.querySelector('iframe[data-fu-mounted=search]')).visibility), 'hidden');
    assert.equal(await activeKey(h.page), 'home');
    const tap = await h.page.evaluate(async () => {
      const start = performance.now();
      document.querySelector('[data-nav-key=search]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      const pillAt = document.querySelector('bottom-nav [aria-current=page]')?.dataset.navKey;
      document.querySelector('[data-nav-key=search]').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { pillAt, ms: performance.now() - start,
        skeletonVisible: !!document.querySelector('[data-fu-mounted=shell]:not([hidden])'),
        frameVisible: getComputedStyle(document.querySelector('iframe[data-fu-mounted=search]')).visibility };
    });
    assert.equal(tap.pillAt, 'search', 'pill moves on pointerdown');
    assert.equal(tap.skeletonVisible, false, 'no skeleton when usable content is already available');
    assert.equal(tap.frameVisible, 'visible');
    await h.page.waitForFunction(() => FreeUpperProfileShell.metrics().some(m => m.kind === 'search' && m.phase === 'content-ready'));
    const metrics = await h.page.evaluate(() => FreeUpperProfileShell.metrics().filter(m => m.kind === 'search'));
    const phases = metrics.map(m => m.phase);
    assert(phases.includes('tab-active') && phases.includes('content-ready'), JSON.stringify(metrics));
    const content = metrics.find(m => m.phase === 'content-ready');
    assert.equal(content.mode, 'warm');
    t.diagnostic(`pre-warmed Search tap-to-content ${content.ms.toFixed(1)}ms (lab fixture); phases ${phases.join(' -> ')}`);
    // State retention: type, leave, return — query and document retained, no skeleton.
    const search = h.page.frames().find(f => f.url().includes('/search.html'));
    await search.locator('#searchInput').fill('retained query');
    await h.page.locator('[data-nav-key=home]').click();
    await h.page.locator('[data-nav-key=search]').click();
    assert.equal(await search.locator('#searchInput').inputValue(), 'retained query');
    assert.equal(await h.page.evaluate(() => !!document.querySelector('[data-fu-mounted=shell]:not([hidden])')), false);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('Phase 1a: optimistic pill reverts on pointercancel; rapid taps are last-wins', { timeout: 60000 }, async () => {
  const h = await harness({ saveData: true });
  try {
    const cancelled = await h.page.evaluate(async () => {
      const link = document.querySelector('[data-nav-key=video]');
      link.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2 }));
      const during = document.querySelector('bottom-nav [aria-current=page]')?.dataset.navKey;
      link.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2 }));
      await new Promise(r => setTimeout(r, 50));
      return { during, after: document.querySelector('bottom-nav [aria-current=page]')?.dataset.navKey,
        active: FreeUpperProfileShell.getActive() };
    });
    assert.equal(cancelled.during, 'video');
    assert.equal(cancelled.after, 'home', 'cancelled tap reverts the pill');
    assert.equal(cancelled.active, 'home');
    await h.page.evaluate(() => {
      for (const key of ['search', 'video', 'profile', 'home']) {
        const link = document.querySelector(`[data-nav-key=${key}]`);
        link.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 3 }));
        link.click();
      }
    });
    await h.page.waitForFunction(() => FreeUpperProfileShell.getActive() === 'home');
    assert.equal(await activeKey(h.page), 'home');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('Phase 1a: Save-Data and offline block Search pre-warm; cold tap shows shaped skeleton', { timeout: 60000 }, async t => {
  for (const guards of [{ saveData: true }, { offline: true }]) {
    const h = await harness({ ...guards, searchDelay: 900 });
    try {
      await h.page.waitForTimeout(1800);
      assert.equal(await h.page.locator('iframe[data-fu-mounted=search]').count(), 0,
        `no background pre-warm under ${JSON.stringify(guards)}`);
      await h.page.locator('[data-nav-key=search]').click();
      const shell = await h.page.evaluate(() => {
        const el = document.querySelector('[data-fu-mounted=shell]');
        return { hidden: el.hidden, kind: el.dataset.fuColdKind,
          rows: el.querySelectorAll('.fu-skel-row').length,
          input: !!el.querySelector('input[aria-label=Search]'),
          status: el.querySelector('[role=status]')?.textContent };
      });
      assert.equal(shell.hidden, false);
      assert.equal(shell.kind, 'search');
      assert(shell.rows >= 4, 'destination-shaped Search skeleton rows');
      assert.equal(shell.input, true, 'usable Search input preserved in cold shell');
      await h.page.waitForFunction(() => document.querySelector('iframe[data-fu-mounted=search]')?.dataset.loaded === 'true');
      assert.equal(await h.page.evaluate(() => document.querySelector('[data-fu-mounted=shell]').hidden), true);
      await h.page.waitForFunction(() => FreeUpperProfileShell.metrics().some(m => m.kind === 'search' && m.phase === 'content-ready'));
      const cold = await h.page.evaluate(() => FreeUpperProfileShell.metrics().filter(m => m.kind === 'search'));
      const coldContent = cold.find(m => m.phase === 'content-ready');
      assert.equal(coldContent.mode, 'cold');
      assert(cold.some(m => m.phase === 'cold-shell'), 'cold-shell paint measured: ' + JSON.stringify(cold));
      t.diagnostic(`cold Search tap-to-content ${coldContent.ms.toFixed(1)}ms with 900ms document fixture (lab baseline vs pre-warmed warm tap)`);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  }
});

test('Phase 1a: Video cold skeleton is always dark; logout destroys pre-warmed Search', { timeout: 60000 }, async () => {
  const h = await harness({ videoDelay: 900 });
  try {
    await h.page.waitForFunction(() => document.querySelector('iframe[data-fu-mounted=search]')?.dataset.loaded === 'true');
    await h.page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await h.page.locator('[data-nav-key=video]').click();
    const videoShell = await h.page.evaluate(() => {
      const el = document.querySelector('[data-fu-mounted=shell]');
      return { kind: el.dataset.fuColdKind, bg: getComputedStyle(el).backgroundColor,
        frame: !!el.querySelector('.fu-skel-video') };
    });
    assert.equal(videoShell.kind, 'video');
    assert.equal(videoShell.bg, 'rgb(0, 0, 0)', 'Video skeleton dark in light theme');
    assert.equal(videoShell.frame, true);
    await h.page.waitForFunction(() => document.querySelector('iframe[data-fu-mounted=video]')?.dataset.loaded === 'true');
    await h.page.evaluate(() => switchActor(null));
    await h.page.waitForFunction(() => document.querySelectorAll('iframe[data-fu-mounted]').length === 0);
    assert.equal(await h.page.evaluate(() => window.FreeUpperProfileShell?.status().snapshots ?? 0), 0);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('Phase 1a: version, cache and nav asset pins move together', async () => {
  const sw = await readFile('service-worker.js', 'utf8');
  assert.match(sw, /APP_VERSION = '2\.5\.23'/); // v2.5.23 sounds release on top of Phase 1a
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v90-engagement-sounds-v1'/);
  for (const asset of ['bottom-nav.js', 'side-nav.js', 'profile-shell.js', 'js/screen-lifecycle.js']) {
    assert(sw.includes(`./${asset}?v=instant-switch-v1`), asset + ' precache pin');
  }
  const settings = await readFile('settings.html', 'utf8');
  assert.match(settings, /fuAppVersionBadge">v2\.5\.23</);
});
