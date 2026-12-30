import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Quote navigation is owned by the Post System (v2.5.14): quoted
// posts open in place through FreeUpperPostSystem.open() on the
// originating surface. Home has no quote navigation/history code
// and no /home?post= link exists in the card builder. Behaviour
// (open in place, nested back, retry) is proven in
// post-system-ownership.test.js against the real runtime.
test('quote navigation contract: standalone, no Home dependency', async () => {
  const [index, card, engagement, runtime, viewer] = await Promise.all([
    readFile('index.html', 'utf8'), readFile('post-card.js', 'utf8'),
    readFile('post-engagement.js', 'utf8'), readFile('post-runtime.js', 'utf8'),
    readFile('post-viewer.js', 'utf8'),
  ]);
  assert.doesNotMatch(card, /\/home\?post=/);
  assert.doesNotMatch(index, /quoteNavigation|fuQuoteView|fuQuoteReturn/);
  assert.match(card, /data-fu-quote-id/);
  assert.match(card, /'fu:quote-open'/);
  assert.match(engagement, /async function quoteOpen/);
  assert.match(engagement, /FreeUpperPostSystem\.open\(quotedId/);
  assert.match(engagement, /tap again to retry/);
  assert.match(viewer, /_exploreStack/);
  assert.match(runtime, /invalidate\(postOrId\)/);
});
