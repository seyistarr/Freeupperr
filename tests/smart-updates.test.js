import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const workerSource = await readFile('service-worker.js', 'utf8');
const routeSource = await readFile('js/freeupper-routes.js', 'utf8');
const globalSource = await readFile('global.js', 'utf8');

function loadWorker() {
  const listeners = {};
  const progress = [];
  const puts = [];
  const deleted = [];
  const state = { skipWaiting: 0, claimed: 0, fetchOptions: [] };
  const cache = {
    put: async url => { puts.push(url); },
    match: async () => undefined
  };
  const context = {
    URL, Response, console,
    fetch: async (url, options) => { state.fetchOptions.push(options); return new Response('asset:' + url); },
    caches: {
      open: async () => cache,
      keys: async () => ['freeupper-pwa-v56-e2ee-default-v13', 'freeupper-pwa-v57-smart-updates-v1', 'some-other-app-cache'],
      delete: async key => { deleted.push(key); return true; }
    },
    clients: {
      matchAll: async () => [{ postMessage: message => progress.push(message) }],
      claim: async () => { state.claimed += 1; }
    },
    skipWaiting: async () => { state.skipWaiting += 1; },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    location: new URL('https://freeupper.com/service-worker.js')
  };
  context.self = context;
  context.importScripts = () => runInNewContext(routeSource, context);
  runInNewContext(workerSource, context);
  const dispatch = async (name, event = {}) => {
    const tasks = [];
    listeners[name]({ waitUntil: task => tasks.push(task), ...event });
    await Promise.all(tasks);
  };
  return { listeners, progress, puts, deleted, state, dispatch };
}

test('Smart Updates precaches into a versioned cache with download progress and never self-activates', async () => {
  const worker = loadWorker();
  await worker.dispatch('install');
  assert.equal(worker.state.skipWaiting, 0, 'install must not skipWaiting');
  assert.ok(worker.puts.length > 40, 'app shell precached');
  assert.ok(worker.puts.includes('./global.js?v=smart-updates-v1'));
  assert.ok(worker.state.fetchOptions.every(options => options && options.cache === 'reload'),
    'update precache bypasses stale HTTP cache');
  const last = worker.progress.at(-1);
  assert.equal(last.type, 'FU_UPDATE_PROGRESS');
  assert.equal(last.version, '2.5.14');
  assert.equal(last.completed, last.total);
  assert.equal(last.total, worker.puts.length);
  const completed = worker.progress.map(message => message.completed);
  assert.deepEqual(completed, [...completed].sort((a, b) => a - b), 'progress is monotonic');
});

test('activation happens only on the user-tapped FU_SKIP_WAITING message', async () => {
  const worker = loadWorker();
  await worker.dispatch('message', { data: { type: 'SOMETHING_ELSE' }, ports: [] });
  assert.equal(worker.state.skipWaiting, 0);
  await worker.dispatch('message', { data: { type: 'FU_SKIP_WAITING' }, ports: [] });
  assert.equal(worker.state.skipWaiting, 1);
});

test('worker reports its release version to the update card and Settings', async () => {
  const worker = loadWorker();
  const replies = [];
  await worker.dispatch('message', {
    data: { type: 'FU_GET_VERSION' },
    ports: [{ postMessage: message => replies.push(message) }]
  });
  assert.equal(JSON.stringify(replies), JSON.stringify([{
    type: 'FU_VERSION', version: '2.5.14', cacheName: 'freeupper-pwa-v81-post-independence-complete-v1'
  }]));
});

test('activate removes only obsolete FreeUpper shell caches and claims clients', async () => {
  const worker = loadWorker();
  await worker.dispatch('activate');
  assert.deepEqual(worker.deleted, ['freeupper-pwa-v56-e2ee-default-v13', 'freeupper-pwa-v57-smart-updates-v1']);
  assert.equal(worker.state.claimed, 1);
  // An update must never wipe login/session or encryption storage.
  assert.doesNotMatch(workerSource, /localStorage\.|indexedDB\.deleteDatabase|sessionStorage\./);
});

test('client checks on open, periodically, on return and on reconnect', () => {
  assert.match(globalSource, /CHECK_INTERVAL_MS = 30 \* 60 \* 1000/);
  assert.match(globalSource, /visibilitychange/);
  assert.match(globalSource, /addEventListener\('online'/);
  assert.match(globalSource, /registration\.addEventListener\('updatefound'/);
  assert.match(globalSource, /registration\.waiting/);
  assert.match(globalSource, /window\.FreeUpperSmartUpdates/);
});

test('client reloads only after the user taps Update, and warns about unsaved text', () => {
  assert.match(globalSource, /controllerchange/);
  assert.match(globalSource, /if \(!applyingUpdate \|\| reloadingForUpdate\) return;/);
  assert.match(globalSource, /FU_SKIP_WAITING/);
  assert.match(globalSource, /hasUnsavedText\(\)/);
  assert.match(globalSource, /freeupper_smart_update_dismissed/);
  assert.match(globalSource, /Download and update/);
  assert.match(globalSource, /your account and installed app stay intact/);
});

test('every page loads the Smart Updates client and Settings exposes version + manual check', async () => {
  const pages = (await readdir('.')).filter(name => name.endsWith('.html'));
  for (const page of pages) {
    const html = await readFile(page, 'utf8');
    if (html.includes('global.js')) assert.match(html, /global\.js\?v=smart-updates-v1/, page);
  }
  const settings = await readFile('settings.html', 'utf8');
  assert.match(settings, /id="fuAppVersionRow"/);
  assert.match(settings, /id="fuAppVersionBadge">v2\.5\.14</);
  assert.match(settings, /FreeUpperSmartUpdates/);
  assert.match(workerSource, /'\.\/global\.js\?v=smart-updates-v1'/);
});
