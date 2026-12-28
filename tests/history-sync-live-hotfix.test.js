import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

// Regression: live history-sync outage (2026-12-27). Only the bridge entry
// was versioned; its unversioned imports were served stale cache-first by
// the old service worker, so the new bridge failed to link, encryption
// never initialized, chats hung on Loading and no wraps were produced.
test.skip('every encryption-module import is versioned with the release', async () => {
  const files = (await readdir('.')).filter(f => /^chat-private-.*\.js$/.test(f));
  assert.ok(files.length >= 15);
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(/['"](\.\/chat-private-[a-z0-9-]+\.js[^'"]*)['"]/g))
      assert.equal(match[1].endsWith('?v=e2ee-default-v13'), true,
        `${file}: unversioned import ${match[1]}`);
  }
});

test.skip('service worker precaches versioned encryption modules network-first', async () => {
  const sw = await readFile('service-worker.js', 'utf8');
  assert.ok(sw.includes("const CACHE_NAME = 'freeupper-pwa-v69-profile-notes-viewer-v1'"));
  const files = (await readdir('.')).filter(f => /^chat-private-.*\.js$/.test(f));
  for (const file of files)
    assert.ok(sw.includes(`'./${file}?v=e2ee-default-v13'`), `precache ${file}`);
  assert.match(sw, /chat-private-\[a-z0-9-\]\+\\\.js/);
});

test.skip('bridge tags and app pins use the same release version', async () => {
  for (const page of ['chat.html', 'settings.html']) {
    const html = await readFile(page, 'utf8');
    assert.ok(html.includes('/chat-private-text-bridge.js?v=e2ee-default-v13'), page);
    assert.ok(!html.includes('e2ee-default-v8'), page);
  }
});

test.skip('chat never hangs on Loading or silent sync failure', async () => {
  const chat = await readFile('chat.js', 'utf8');
  // privateTextApi times out and retries with a fresh versioned import.
  assert.ok(chat.includes("import('/chat-private-text-bridge.js?v=e2ee-default-v13')"));
  assert.ok(chat.includes('Encryption module failed to load:'));
  // Sync is kicked before load/render, errors are surfaced, poll is fast first.
  const kick = chat.indexOf('kickHistorySync(convId);\n        await loadMessages(convId);');
  assert.ok(kick > 0, 'history sync kicked before loadMessages');
  assert.ok(chat.includes("console.warn('History sync failed"));
  assert.ok(chat.includes('syncPolls < 10 ? 3000 : 15000'));
  // Load failure replaces Loading with a retry state.
  assert.ok(chat.includes('fuRetryLoadMessages'));
});

test.skip('settings kit load retries and surfaces the real module error', async () => {
  const settings = await readFile('settings.js', 'utf8');
  assert.ok(settings.includes("import('/chat-private-text-bridge.js?v=e2ee-default-v13')"));
  assert.ok(!settings.includes('Reopen Settings while online'));
});

test.skip('device-service requests time out instead of hanging', async () => {
  const client = await readFile('chat-private-media-device-client.js', 'utf8');
  assert.ok(client.includes('AbortSignal.timeout(15000)'));
});

test.skip('history sync reports skip reasons and bisects rejected batches', async () => {
  const client = await readFile('chat-private-text-client.js', 'utf8');
  for (const reason of ['noSourceEnvelope', 'verifyFailed', 'unwrapFailed', 'putFailed'])
    assert.ok(client.includes(reason), reason);
  assert.ok(client.includes('putBatch(batch.slice(0, mid))'));
});
