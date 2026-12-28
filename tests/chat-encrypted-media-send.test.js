import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { encryptPrivateFile } from '../chat-private-file-crypto.js';

const chat = await readFile(new URL('../chat.js', import.meta.url), 'utf8');

test.skip('encrypted upload sends only ciphertext bytes under a generic raw name', async () => {
  const secret = 'PLAINTEXT-MEDIA-MARKER-' + 'x'.repeat(5000);
  const blob = new Blob([secret], { type: 'image/jpeg' });
  const { ciphertext, descriptor } = await encryptPrivateFile(blob, {
    assetId: '11111111-2222-4333-8444-555555555555'
  });
  const uploaded = new Uint8Array(await ciphertext.arrayBuffer());
  assert.equal(ciphertext.type, 'application/octet-stream');
  assert.ok(!new TextDecoder().decode(uploaded).includes('PLAINTEXT-MEDIA-MARKER'));
  assert.ok(descriptor.key && descriptor.url === undefined);
  // The chat funnel wraps ciphertext in a generic .bin File and uses the
  // raw resource type: no original filename, thumbnail or poster upload.
  assert.match(chat, /new File\(\[ciphertext\], assetId \+ '\.bin'/);
  assert.match(chat, /uploadToCloudinary\(generic, 'raw', onProgress, signal\)/);
});

test.skip('every private media sender encrypts before any plaintext upload', () => {
  for (const marker of [
    'uploadEncryptedFile(item.file, item.kind',
    'uploadEncryptedFile(i.file, \'image\')',
    'uploadEncryptedFile(v.file, \'video\')',
    'uploadEncryptedFile(it.file, \'document\')',
    "new File([blob], 'voice.webm'"
  ]) assert.ok(chat.includes(marker), marker);
  // Polls and votes ride inside encrypted content, never poll_data.
  assert.match(chat, /kind: 'poll', caption: ''/);
  assert.match(chat, /kind: 'poll_vote', caption: ''/);
  // Non-text reaching the plaintext funnel for a private chat fails closed.
  assert.match(chat, /privateConversation && type !== 'text'/);
});
