import '../js/freeupper-routes.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {readFile} from './helpers/read-page.js';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

// Use real page styles and the shared components, isolating backend/account work.
test('bottom navigation follows persisted themes, live switches and page navigation', { timeout: 120000 }, async () => {
  const pages = [];
  for (const name of await readdir('.')) {
    if (name.endsWith('.html') && name!=='gallery-viewer.html' && (await readFile(name, 'utf8')).includes('bottom-nav.css')) pages.push(name);
  }
  for (const required of ['index.html', 'profile.html', 'search.html', 'video.html']) assert.ok(pages.includes(required));
  const server = createServer(async (req, res) => {
    const requested = new URL(req.url, 'http://local').pathname;
    const path = globalThis.FreeUpperRoutes.documentPath(requested) || requested;
    try {
      let body = await readFile('.' + path, 'utf8');
      if (path.endsWith('.html')) {
        body = body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script =>
          /src=["']\/?(?:js\/freeupper-routes|theme|nav-icons|bottom-nav|side-nav)\.js(?:\?[^"']*)?["']/.test(script) ? script : '');
        body = body.replace(/<link\b[^>]*https:[^>]*>/gi, '');
      }
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ ...(process.env.FREEUPPER_CHROMIUM ? { executablePath: process.env.FREEUPPER_CHROMIUM } : {}), args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    async function check(theme, path = '') {
      await page.waitForFunction(() => !document.documentElement.classList.contains('theme-initializing'));
      await page.waitForTimeout(350);
      await page.waitForFunction(() => !!document.querySelector('.bottom-nav .nav-item'));
      const result = await page.evaluate(() => {
        const nav = document.querySelector('.bottom-nav');
        const probe = document.createElement('div');
        nav.append(probe);
        const token = (name, property = 'color') => { probe.style[property] = `var(${name})`; return getComputedStyle(probe)[property]; };
        const style = getComputedStyle(nav);
        const active = nav.querySelector('.nav-item.active, .add-post-btn.active');
        const inactive = nav.querySelector('.nav-item:not(.active)');
        const result = {
          theme: document.documentElement.dataset.theme,
          background: style.backgroundColor, expectedBackground: token('--fu-nav-surface', 'backgroundColor'),
          icon: getComputedStyle(inactive.querySelector('svg')).stroke, expectedIcon: token('--fu-nav-icon'),
          activeBackground: active && getComputedStyle(active).backgroundColor,
          expectedActiveBackground: token('--fu-nav-active-bg', 'backgroundColor'),
          activeIcon: active?.querySelector('svg') && getComputedStyle(active.querySelector('svg')).stroke,
          height: nav.getBoundingClientRect().height,
          radius: style.borderTopLeftRadius,
          extension: getComputedStyle(nav, '::after').content,
          labels: [...nav.querySelectorAll('[data-nav-key]')].map(el => el.getAttribute('aria-label')),
          visibleLabels: nav.querySelectorAll('span:not(.add-post-circle)').length,
        };
        probe.remove(); return result;
      });
      assert.equal(result.theme, theme);
      // Theme-aware pill: light translucent surface with dark icons in
      // light mode, dark surface with light icons in dark mode. Video
      // page exception: always dark-styled, even in light mode.
      assert.equal(result.background, result.expectedBackground, page.url());
      assert.equal(result.background, theme === 'dark' || path === 'video.html' ? 'rgba(32, 32, 40, 0.72)' : 'rgba(255, 255, 255, 0.88)', page.url());
      assert.equal(result.extension, 'none');
      assert.equal(result.icon, result.expectedIcon);
      if (result.activeBackground) assert.equal(result.activeBackground, result.expectedActiveBackground);
      if (result.activeIcon) assert.equal(result.activeIcon, theme === 'dark' || path === 'video.html' ? 'rgb(255, 255, 255)' : 'rgb(124, 58, 237)');
      assert.equal(result.height, 60);
      assert.equal(result.radius, '999px');
      assert.deepEqual(result.labels, ['Home', 'Search', 'Create', 'Video', 'Profile']);
      assert.equal(result.visibleLabels, 0);
    }
    for (const theme of ['dark', 'light']) {
      await context.addInitScript(value => localStorage.setItem('freeupper_theme', value), theme);
      for (const path of pages) {
        await page.goto(`${origin}/${path}`);
        await check(theme, path);
        await page.waitForFunction(() => !document.documentElement.classList.contains('theme-initializing'));
        await page.evaluate(() => window.navigationMarker = true);
        await page.evaluate(() => toggleTheme());
        await page.waitForTimeout(350);
        await check(theme === 'dark' ? 'light' : 'dark', path);
        assert.equal(await page.evaluate(() => window.navigationMarker), true);
        await page.evaluate(() => toggleTheme());
        await page.waitForTimeout(350);
        await check(theme, path);
      }
    }
    // Real anchor navigation retains storage preference and selects the new tab.
    const fresh = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await fresh.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const linked = await fresh.newPage();
    for (const theme of ['light', 'dark']) {
      await linked.goto(`${origin}/index.html`);
      await linked.evaluate(value => applyTheme(value), theme);
      for (const key of ['search', 'video', 'profile', 'home']) {
        await linked.locator(`[data-nav-key="${key}"]`).click();
        await linked.waitForFunction(value => document.documentElement.dataset.theme === value && !!document.querySelector('.nav-item.active'), theme);
        assert.equal(await linked.locator('.nav-item.active').getAttribute('data-nav-key'), key);
        assert.equal(await linked.locator('.bottom-nav').evaluate(el => getComputedStyle(el).backgroundColor), await linked.locator('.bottom-nav').evaluate(el => { const probe = document.createElement('div'); el.append(probe); probe.style.backgroundColor = 'var(--fu-nav-surface)'; const color = getComputedStyle(probe).backgroundColor; probe.remove(); return color; }));
      }
    }
    // Cross-tab updates and bfcache-style restores use the shared controller.
    const other = await fresh.newPage();
    await other.goto(`${origin}/search.html`);
    await linked.evaluate(() => applyTheme('light'));
    await other.waitForFunction(() => getCurrentTheme() === 'light');
    await other.waitForTimeout(350);
    assert.equal(await other.locator('.bottom-nav').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(255, 255, 255, 0.88)');
    await other.evaluate(() => { localStorage.setItem('freeupper_theme', 'dark'); window.dispatchEvent(new Event('pageshow')); });
    await other.waitForTimeout(350);
    assert.equal(await other.locator('.bottom-nav').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(32, 32, 40, 0.72)');
    await other.reload();
    assert.equal(await other.evaluate(() => getCurrentTheme()), 'dark');
    await other.setViewportSize({ width: 1024, height: 768 });
    assert.equal(await other.locator('.bottom-nav').evaluate(el => getComputedStyle(el).display), 'none');
    // Side pill follows the same theme tokens as the bottom pill.
    for (const [theme, surface, activeIcon] of [['dark', 'rgba(32, 32, 40, 0.72)', 'rgb(255, 255, 255)'], ['light', 'rgba(255, 255, 255, 0.88)', 'rgb(124, 58, 237)']]) {
      await other.evaluate(value => applyTheme(value), theme);
      await other.waitForTimeout(350);
      const side = await other.locator('.side-nav').evaluate(el => ({
        display: getComputedStyle(el).display,
        background: getComputedStyle(el).backgroundColor,
        activeIcon: getComputedStyle(el.querySelector('.side-btn.active svg')).stroke,
        width: el.getBoundingClientRect().width,
      }));
      assert.equal(side.display, 'flex');
      assert.equal(side.background, surface);
      assert.equal(side.activeIcon, activeIcon);
      assert.equal(side.width, 64);
    }
    // Video exception: light theme + Video page = dark pill on both navs;
    // leaving to Home restores the light pill.
    await other.setViewportSize({ width: 390, height: 844 });
    await other.goto(`${origin}/video.html`);
    await other.evaluate(() => applyTheme('light'));
    await other.waitForTimeout(350);
    assert.equal(await other.locator('.bottom-nav').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(32, 32, 40, 0.72)');
    await other.setViewportSize({ width: 1024, height: 768 });
    assert.equal(await other.locator('.side-nav').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(32, 32, 40, 0.72)');
    await other.goto(`${origin}/index.html`);
    await other.waitForTimeout(350);
    assert.equal(await other.locator('.side-nav').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(255, 255, 255, 0.88)');
    await fresh.close();
    await context.close();
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
});
