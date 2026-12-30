// Builds the ONE public Post System entry point (post-system.js/css)
// from the internal module sources. Consumers load only the entry;
// they never assemble Plyr, fonts, styles or modules themselves.
// Run after editing any post-*.js/css module: node scripts/build-post-system.mjs
// tests/post-system-entry.test.js fails if the bundle drifts.
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = f => readFile(new URL(f, root), 'utf8');

const JS_MODULES = ['post-media.js', 'post-card.js', 'post-data.js',
  'post-engagement.js', 'post-viewer.js', 'post-runtime.js'];
const CSS_MODULES = ['post-card.css', 'post-viewer.css'];

const jsHeader = `// FreeUpper Post System — ONE independent entry point (generated).
// Source modules: ${JS_MODULES.join(', ')} (edit those, then run
// scripts/build-post-system.mjs). Consumers load ONLY this file plus
// post-system.css, then FreeUpperPostSystem.init/mount/open/close.
// The entry owns Plyr JS/CSS, fonts and module order internally.
// Explicit adapters (app infrastructure, not Post System internals):
// PostsAPI (posts.js) and the protected-media client; if a consumer
// has not loaded them, the entry loads them itself so a blank page
// with only this entry still works. Await
// window.FreeUpperPostSystemReady before data-dependent calls when
// relying on that fallback.
(function () {
  if (window.__fuPostSystemLoaded) return;
  window.__fuPostSystemLoaded = true;
  var scriptEl = document.currentScript;
  var base = scriptEl && scriptEl.src ? scriptEl.src.replace(/[^/]*$/, '') : '/';
  var pending = [];
  function loadScript(src, isReady) {
    if (isReady()) return;
    pending.push(new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = resolve;
      document.head.appendChild(s);
    }));
  }
  function loadStyle(href) {
    if (document.querySelector('link[href="' + href + '"]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = href;
    document.head.appendChild(l);
  }
  // Plyr chrome styling is owned here — a consumer can never again
  // load Plyr JS without its CSS (the Profile Notes defect).
  loadStyle('https://cdn.plyr.io/3.7.8/plyr.css');
  loadStyle('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Poppins:wght@600;700;800&display=swap');
  loadScript('https://cdn.plyr.io/3.7.8/plyr.js', function () { return typeof window.Plyr !== 'undefined'; });
  loadScript(base + 'posts.js?v=notes-gallery-v1', function () { return !!window.PostsAPI; });
  loadScript(base + 'protected-media-client.js?v=clean-urls-v1', function () {
    return !!window.FreeUpperProtectedMedia || !!document.querySelector('script[src*="protected-media-client"]');
  });
  window.FreeUpperPostSystemReady = Promise.all(pending).then(function () {
    document.dispatchEvent(new CustomEvent('fu:plyr-ready'));
    return window.FreeUpperPostSystem;
  });
})();
`;

const parts = [jsHeader];
for (const f of JS_MODULES) {
  parts.push(`\n/* ===== ${f} ===== */\n` + await read(f));
}
await writeFile(new URL('post-system.js', root), parts.join('\n'));

const cssHeader = `/* FreeUpper Post System — ONE independent entry stylesheet (generated).
   Source modules: ${CSS_MODULES.join(', ')} (edit those, then run
   scripts/build-post-system.mjs). Owns Plyr CSS + Inter/Poppins fonts
   so every consumer renders identical cards/viewer/share modal.
   Plyr CSS + fonts are injected by post-system.js (no render-blocking
   import chain); this file carries the card/viewer styles only. */
`;
const cssParts = [cssHeader];
for (const f of CSS_MODULES) {
  cssParts.push(`\n/* ===== ${f} ===== */\n` + await read(f));
}
await writeFile(new URL('post-system.css', root), cssParts.join('\n'));
console.log('post-system.js/css built from', JS_MODULES.length, 'JS +', CSS_MODULES.length, 'CSS modules');
