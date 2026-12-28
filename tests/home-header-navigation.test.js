import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The homepage header must stand alone: chat/notification navigation works
// immediately, before posts/feed data load. It used to be dead until the
// async init() finished `await reloadData()` and only then attached click
// handlers to the header buttons.
const index = await readFile('index.html', 'utf8');

function headerNavScript() {
  const match = index.match(/<script data-fu-header-nav>([\s\S]*?)<\/script>/);
  assert.ok(match, 'early header navigation script exists');
  return match[1];
}

test.skip('header chat and notification controls are anchors with real hrefs', () => {
  assert.match(
    index,
    /<a class="notif-btn" id="topNotifBtn" href="\/notifications" aria-label="Notifications"/,
  );
  assert.match(
    index,
    /<a class="msg-btn" id="topMsgBtn" href="\/messages" aria-label="Messages"/,
  );
  assert.doesNotMatch(index, /<button[^>]*id="top(?:Msg|Notif)Btn"/);
});

test.skip('unread badge spans stay inside the header links for header-badges.js', async () => {
  for (const [linkId, badgeId] of [
    ['topNotifBtn', 'notificationUnreadBadge'],
    ['topMsgBtn', 'chatUnreadBadge'],
  ]) {
    const start = index.indexOf(`id="${linkId}"`);
    const badge = index.indexOf(`id="${badgeId}"`);
    const end = index.indexOf('</a>', start);
    assert.ok(start !== -1 && badge > start && badge < end, `${badgeId} inside #${linkId}`);
  }
  const badges = await readFile('header-badges.js', 'utf8');
  assert.ok(badges.includes("getElementById('notificationUnreadBadge')"));
  assert.ok(badges.includes("getElementById('chatUnreadBadge')"));
});

test.skip('header navigation does not depend on feed data loading', () => {
  const headerAt = index.indexOf('<header class="top-header">');
  const scriptAt = index.indexOf('<script data-fu-header-nav>');
  const contentAt = index.indexOf('id="user-content"');
  const reloadAt = index.indexOf('await reloadData()');
  assert.ok(headerAt !== -1 && headerAt < contentAt, 'header renders before feed content');
  assert.ok(scriptAt > headerAt && scriptAt < contentAt, 'header script runs right after the header');
  assert.ok(scriptAt < reloadAt, 'header script runs before reloadData() is awaited');
  // init() must not re-bind the links after posts load (double navigation).
  assert.doesNotMatch(index, /getElementById\('topMsgBtn'\)\.addEventListener/);
  assert.doesNotMatch(index, /topNotifBtn\.addEventListener/);
  assert.doesNotMatch(index, /Router\.openChat\(\)/);
});

function runHeaderNav(navigationWindow) {
  const links = {};
  for (const [id, href] of [['topNotifBtn', '/notifications'], ['topMsgBtn', '/messages']]) {
    links[id] = {
      href,
      listeners: [],
      getAttribute(name) { return name === 'href' ? this.href : null; },
      addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    };
  }
  const window = { FreeUpperScreen: { navigationWindow } };
  if (navigationWindow === 'self') window.FreeUpperScreen.navigationWindow = window;
  vm.runInNewContext(headerNavScript(), {
    window,
    document: { getElementById: (id) => links[id] || null },
  });
  return links;
}

test.skip('standalone homepage leaves plain href navigation untouched', () => {
  const links = runHeaderNav('self');
  assert.equal(links.topNotifBtn.listeners.length, 0);
  assert.equal(links.topMsgBtn.listeners.length, 0);
});

test.skip('mounted homepage routes header links through the shell window', () => {
  const shell = { location: { href: '' } };
  const links = runHeaderNav(shell);
  for (const [id, href] of [['topNotifBtn', '/notifications'], ['topMsgBtn', '/messages']]) {
    assert.equal(links[id].listeners.length, 1, `${id} bound immediately`);
    let prevented = false;
    links[id].listeners[0].fn({
      button: 0,
      defaultPrevented: false,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(shell.location.href, href);
  }
  // Modified clicks keep native behavior (e.g. open in new tab).
  shell.location.href = '';
  let prevented = false;
  links.topMsgBtn.listeners[0].fn({
    button: 0,
    ctrlKey: true,
    defaultPrevented: false,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(shell.location.href, '');
});
