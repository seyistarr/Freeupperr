// v2.5.22 engagement FX — Mia's chosen animations:
// like = Sparkle Burst, bookmark = Sparkle Save + exact demo toast,
// comment success = silent. Errors still toast.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

class El {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.parent = null;
    this._classes = new Set(); this.style = { setProperty() {} };
    this._span = null; this.textContent = ''; this.id = '';
    const self = this;
    this.classList = {
      add: (...c) => c.forEach(x => self._classes.add(x)),
      remove: (...c) => c.forEach(x => self._classes.delete(x)),
      toggle: (c, on) => { on ? self._classes.add(c) : self._classes.delete(c); },
      contains: c => self._classes.has(c),
    };
  }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(' '); }
  set innerHTML(v) { this._html = v; if (v.includes('<span')) this._span = new El('span'); }
  get innerHTML() { return this._html || ''; }
  get offsetWidth() { return 10; }
  setAttribute() {}
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); }
  querySelector(sel) {
    if (sel === 'span') return this._span;
    return this._wrap || null;
  }
  querySelectorAll(sel) {
    if (sel === '.fu-sparkle') return this.children.filter(c => c._classes.has('fu-sparkle'));
    return [];
  }
}

function loadFx({ reduced = false } = {}) {
  const likeBtn = new El('button'); likeBtn._wrap = new El('span');
  const bmBtn = new El('span'); bmBtn._wrap = new El('span');
  const byId = {};
  const document = {
    createElement: tag => new El(tag),
    getElementById: id => byId[id] || null,
    body: { appendChild(el) { if (el.id) byId[el.id] = el; } },
    querySelectorAll(sel) {
      if (sel.includes('.reaction-btn')) return [likeBtn];
      if (sel.includes('data-bookmark')) return [bmBtn];
      return [];
    },
  };
  const window = { matchMedia: () => ({ matches: reduced }) };
  const ctx = vm.createContext({ window, document, console, setTimeout, clearTimeout, CustomEvent: class {} });
  vm.runInContext(read('post-engagement.js'), ctx);
  return { fx: window.FreeUpperPostEngagement.fx, likeBtn, bmBtn, byId };
}

test('like bursts 12 gold/red sparkles; unlike bursts none', () => {
  const { fx, likeBtn } = loadFx();
  fx.animateLike('p1', true);
  const sparks = likeBtn._wrap.children.filter(c => c._classes.has('fu-sparkle'));
  assert.equal(sparks.length, 12);
  assert.ok(sparks.some(s => s.innerHTML.includes('#f59e0b')));
  assert.ok(sparks.some(s => s.innerHTML.includes('#e0245e')));
  assert.ok(likeBtn._classes.has('fu-like-pop'));

  const fresh = loadFx();
  fresh.fx.animateLike('p1', false);
  assert.equal(fresh.likeBtn._wrap.children.length, 0, 'unlike: no burst');
});

test('rapid like taps do not stack particles', () => {
  const { fx, likeBtn } = loadFx();
  fx.animateLike('p1', true); fx.animateLike('p1', true); fx.animateLike('p1', true);
  assert.equal(likeBtn._wrap.children.filter(c => c._classes.has('fu-sparkle')).length, 12);
});

test('bookmark save sparkles gold/purple; unbookmark none', () => {
  const { fx, bmBtn } = loadFx();
  fx.animateBookmark('p1', true);
  const sparks = bmBtn._wrap.children.filter(c => c._classes.has('fu-sparkle'));
  assert.equal(sparks.length, 12);
  assert.ok(sparks.some(s => s.innerHTML.includes('#f59e0b')));
  assert.ok(sparks.some(s => s.innerHTML.includes('#7c3aed')));
  const fresh = loadFx();
  fresh.fx.animateBookmark('p1', false);
  assert.equal(fresh.bmBtn._wrap.children.length, 0);
});

test('bookmark toast is the exact demo pill, singleton, exact text', () => {
  const { fx, byId } = loadFx();
  fx.bookmarkToast(true);
  const toast = byId['fu-bookmark-toast'];
  assert.ok(toast, 'toast element created');
  assert.ok(toast._classes.has('fu-bookmark-toast'));
  assert.ok(toast._classes.has('show'));
  assert.equal(toast._span.textContent, 'Saved to your bookmarks');
  assert.match(toast.innerHTML, /#fbbf24/, 'gold filled bookmark icon');
  fx.bookmarkToast(false);
  assert.equal(byId['fu-bookmark-toast'], toast, 'exactly one toast element');
  assert.equal(toast._span.textContent, 'Removed from bookmarks');
});

test('exact toast CSS: dark pill, radius, padding, shadow, slide-up, above nav', () => {
  const css = read('post-card.css');
  const block = css.match(/\.fu-bookmark-toast \{([^}]*)\}/)[1];
  assert.match(block, /background: #171321/);
  assert.match(block, /border-radius: 999px/);
  assert.match(block, /padding: 11px 16px/);
  assert.match(block, /font-size: 13\.5px/);
  assert.match(block, /font-weight: 600/);
  assert.match(block, /color: #fff/);
  assert.match(block, /gap: 8px/);
  assert.match(block, /box-shadow: 0 10px 26px rgba\(0, 0, 0, \.3\)/);
  assert.match(block, /translate\(-50%, 16px\)/);
  assert.match(block, /cubic-bezier\(\.2, 1\.4, \.4, 1\)/);
  assert.match(block, /--bottom-nav-total-height/);
  assert.match(block, /safe-area-inset-bottom/);
});

test('reduced motion: no particles, no pop', () => {
  const { fx, likeBtn, bmBtn } = loadFx({ reduced: true });
  fx.animateLike('p1', true);
  fx.animateBookmark('p1', true);
  assert.equal(likeBtn._wrap.children.length, 0);
  assert.equal(bmBtn._wrap.children.length, 0);
  assert.ok(!likeBtn._classes.has('fu-like-pop'));
  assert.match(read('post-card.css'), /prefers-reduced-motion: reduce/);
});

test('comment success is silent everywhere; errors still toast', () => {
  for (const f of ['post-viewer.js', 'video-player.js', 'post-system.js']) {
    assert.doesNotMatch(read(f), /Comment posted|Reply posted/, f);
  }
  assert.match(read('post-viewer.js'), /Failed to post reply/);
  assert.match(read('post-engagement.js'), /notify\(err && err\.message, 'r'\)/);
});

test('old generic Saved toast replaced; Home + default paths use shared fx', () => {
  const index = read('index.html');
  assert.doesNotMatch(index, /showToast\(nb \? 'Saved'/);
  assert.match(index, /fx\?\.animateLike\(postId, willLike\)/);
  assert.match(index, /fx\?\.animateBookmark\(pid, !prevBookmarked\)/);
  assert.match(index, /fx\.bookmarkToast\(nb\)/);
  const eng = read('post-engagement.js');
  assert.match(eng, /animateLike\(postId, optimisticLiked\)/);
  assert.match(eng, /animateBookmark\(postId, optimistic\)/);
  assert.match(eng, /bookmarkToast\(bookmarked\)/);
});

test('version/cache/asset pins bumped together to v2.5.24', () => {
  const sw = read('service-worker.js');
  assert.match(sw, /APP_VERSION = '2\.5\.24'/);
  assert.match(sw, /CACHE_NAME = 'freeupper-pwa-v91-profile-header-birthday-v1'/);
  assert.match(sw, /post-system\.js\?v=engagement-sparkle-v1/);
  assert.match(sw, /post-system\.css\?v=engagement-sparkle-v1/);
  for (const f of ['index.html', 'search.html', 'notification.html', 'profile.html']) {
    assert.match(read(f), /post-system\.js\?v=engagement-sparkle-v1/, f);
    assert.match(read(f), /post-system\.css\?v=engagement-sparkle-v1/, f);
  }
  assert.match(read('settings.html'), /v2\.5\.24/);
});
