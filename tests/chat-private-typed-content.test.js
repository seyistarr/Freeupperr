import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  validatePrivateContent, decodePrivateContentRow,
  assertExactPrivatePayloadKeys, encryptPrivateChatContent
} from '../chat-private-text-client.js';

const ASSET = '11111111-1111-4111-8111-111111111111';
const ASSET2 = '22222222-2222-4222-8222-222222222222';
const REPLY = '33333333-3333-4333-8333-333333333333';
const POLL_ID = '44444444-4444-4444-8444-444444444444';
const KEY = 'A'.repeat(43); // 32-byte key, base64url without padding
const NONCE_PREFIX = 'A'.repeat(11);

function descriptor(overrides = {}) {
  return {
    assetId: ASSET,
    url: 'https://cdn.example.com/private/' + ASSET,
    key: KEY,
    noncePrefix: NONCE_PREFIX,
    chunkSize: 1024 * 1024,
    size: 2048,
    mime: 'image/jpeg',
    name: 'photo.jpg',
    type: 'image',
    ...overrides
  };
}
function thumb(overrides = {}) {
  return {
    assetId: ASSET2,
    url: 'https://cdn.example.com/private/' + ASSET2,
    key: KEY,
    noncePrefix: NONCE_PREFIX,
    chunkSize: 65536,
    size: 512,
    mime: 'image/jpeg',
    ...overrides
  };
}
const mediaContent = (overrides = {}) => ({
  fu: 2, kind: 'media', caption: 'look', replyTo: null,
  items: [descriptor()], ...overrides
});

test.skip('valid fu:2 content of every kind passes validation unchanged', () => {
  const valid = [
    { fu: 2, kind: 'text', caption: 'hello', replyTo: null },
    { fu: 2, kind: 'text', caption: 'secret', replyTo: REPLY, viewOnce: true },
    mediaContent(),
    mediaContent({ viewOnce: true, items: [
      descriptor({ width: 800, height: 600, thumb: thumb() }),
      descriptor({ assetId: ASSET2, type: 'video', mime: 'video/mp4',
        name: 'clip.mp4', duration: 12.5 })
    ] }),
    { fu: 2, kind: 'image', caption: '', replyTo: null, items: [descriptor()] },
    { fu: 2, kind: 'video', caption: '', replyTo: null,
      items: [descriptor({ type: 'video', mime: 'video/mp4', name: 'clip.mp4' })] },
    { fu: 2, kind: 'voice', caption: '', replyTo: null, voiceDuration: 7,
      items: [descriptor({ type: 'audio', mime: 'audio/webm', name: 'voice.webm' })] },
    { fu: 2, kind: 'document', caption: 'report', replyTo: REPLY,
      items: [descriptor({ type: 'document', mime: 'application/pdf', name: 'report.pdf' })] },
    { fu: 2, kind: 'poll', caption: '', replyTo: null,
      poll: { question: 'Lunch?', options: ['Yes', 'No'], expiresAt: null } },
    { fu: 2, kind: 'poll', caption: '', replyTo: null,
      poll: { question: 'When?', options: ['A', 'B', 'C', 'D', 'E', 'F'],
        expiresAt: '2026-12-28T09:00:00.000Z' } },
    { fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
      pollVote: { pollId: POLL_ID, optionIndex: 5 } },
    { fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
      pollVote: { pollId: POLL_ID, optionIndex: null } }
  ];
  for (const content of valid)
    assert.equal(validatePrivateContent(content), content, content.kind);
});

test.skip('exact keys per kind: extras, missing and misplaced fields are rejected', () => {
  const invalid = [
    null, [], 'text',
    { fu: 1, kind: 'text', caption: 'hi', replyTo: null },
    { fu: 2, kind: 'sticker', caption: '', replyTo: null },
    { fu: 2, kind: 'text', caption: 'hi' }, // missing replyTo
    { fu: 2, kind: 'text', replyTo: null }, // missing caption
    { fu: 2, kind: 'text', caption: 'hi', replyTo: null, items: [descriptor()] },
    { fu: 2, kind: 'text', caption: 'hi', replyTo: null, voiceDuration: 3 },
    { fu: 2, kind: 'text', caption: '', replyTo: null }, // empty text
    { fu: 2, kind: 'text', caption: 'x'.repeat(8001), replyTo: null },
    { fu: 2, kind: 'text', caption: 'hi', replyTo: 'not-a-uuid' },
    { fu: 2, kind: 'text', caption: 'hi', replyTo: null, viewOnce: 'yes' },
    mediaContent({ items: [] }),
    mediaContent({ items: Array.from({ length: 21 }, () => descriptor()) }),
    mediaContent({ poll: { question: 'q', options: ['a', 'b'], expiresAt: null } }),
    { fu: 2, kind: 'video', caption: '', replyTo: null,
      items: [descriptor({type:'video',mime:'video/mp4',name:'v.mp4'}), descriptor({ assetId: ASSET2, type:'video', mime:'video/mp4', name:'w.mp4' })] }, // video is single-item
    { fu: 2, kind: 'voice', caption: '', replyTo: null, voiceDuration: -1,
      items: [descriptor({ type: 'audio', mime: 'audio/webm', name: 'v.webm' })] },
    { fu: 2, kind: 'poll', caption: '', replyTo: null, viewOnce: true,
      poll: { question: 'q', options: ['a', 'b'], expiresAt: null } },
    { fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
      pollVote: { pollId: POLL_ID, optionIndex: 1 }, items: [descriptor()] }
  ];
  for (const content of invalid)
    assert.throws(() => validatePrivateContent(content), TypeError,
      JSON.stringify(content)?.slice(0, 80));
  // Caption at the cap is fine.
  validatePrivateContent({ fu: 2, kind: 'text', caption: 'x'.repeat(8000), replyTo: null });
});

test.skip('item descriptors are checked field by field', () => {
  const badItems = [
    descriptor({ assetId: 'nope' }),
    descriptor({ url: 'http://cdn.example.com/x' }),
    descriptor({ url: 'https://user:pass@cdn.example.com/x' }),
    descriptor({ url: 'not a url' }),
    descriptor({ key: 'not+base64/url=' }),
    descriptor({ key: 'short' }),
    descriptor({ key: 'A'.repeat(42) + 'B' }), // non-canonical trailing bits
    descriptor({ noncePrefix: 'A'.repeat(10) + 'B' }),
    descriptor({ chunkSize: 1024 }),
    descriptor({ size: 0 }),
    descriptor({ mime: 'audio/webm;codecs=opus' }),
    descriptor({ noncePrefix: 'has spaces!' }),
    descriptor({ chunkSize: 0 }),
    descriptor({ chunkSize: 1.5 }),
    descriptor({ size: -1 }),
    descriptor({ mime: 'jpeg' }),
    descriptor({ name: 'n'.repeat(256) }),
    descriptor({ type: 'sticker' }),
    descriptor({ width: 0 }),
    descriptor({ height: Number.NaN }),
    descriptor({ duration: -2 }),
    descriptor({ extra: true }),
    descriptor({ thumb: thumb({ name: 'thumb.jpg' }) }), // thumb keys are exact too
    descriptor({ thumb: thumb({ url: 'http://cdn.example.com/t' }) }),
    (() => { const item = descriptor(); delete item.key; return item; })()
  ];
  for (const item of badItems)
    assert.throws(() => validatePrivateContent(mediaContent({ items: [item] })),
      TypeError, JSON.stringify(item).slice(0, 80));
});

test.skip('item type must match the content kind', () => {
  assert.throws(() => validatePrivateContent(
    { fu: 2, kind: 'voice', caption: '', replyTo: null, items: [descriptor()] }), TypeError);
  assert.throws(() => validatePrivateContent(
    mediaContent({ items: [descriptor({ type: 'document', mime: 'application/pdf' })] })),
    TypeError);
  assert.throws(() => validatePrivateContent(
    { fu: 2, kind: 'document', caption: '', replyTo: null, items: [descriptor()] }), TypeError);
});

test.skip('poll and poll-vote shapes are capped', () => {
  const poll = overrides => ({ fu: 2, kind: 'poll', caption: '', replyTo: null,
    poll: { question: 'Q?', options: ['a', 'b'], expiresAt: null, ...overrides } });
  validatePrivateContent(poll({ question: 'q'.repeat(300) }));
  validatePrivateContent(poll({ options: ['o'.repeat(60), 'b'] }));
  for (const content of [
    poll({ question: '' }),
    poll({ question: 'q'.repeat(301) }),
    poll({ options: ['only'] }),
    poll({ options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }),
    poll({ options: ['o'.repeat(61), 'b'] }),
    poll({ options: ['a', ''] }),
    poll({ expiresAt: 'tomorrow' }),
    poll({ expiresAt: '2026-12-28' }),
    poll({ extra: 1 })
  ]) assert.throws(() => validatePrivateContent(content), TypeError);

  const vote = pollVote => ({ fu: 2, kind: 'poll_vote', caption: '', replyTo: null, pollVote });
  for (const content of [
    vote({ pollId: 'nope', optionIndex: 0 }),
    vote({ pollId: POLL_ID, optionIndex: 6 }),
    vote({ pollId: POLL_ID, optionIndex: -1 }),
    vote({ pollId: POLL_ID, optionIndex: 1.5 }),
    vote({ pollId: POLL_ID }),
    vote({ pollId: POLL_ID, optionIndex: 0, extra: 1 })
  ]) assert.throws(() => validatePrivateContent(content), TypeError);
});

test.skip('encryptPrivateChatContent validates before touching any session', async () => {
  const identity = { sb: null, userId: ASSET, conversationId: ASSET2, messageId: REPLY };
  await assert.rejects(
    encryptPrivateChatContent({ ...identity, content: { fu: 2, kind: 'media' } }), TypeError);
  await assert.rejects(
    encryptPrivateChatContent({ ...identity, userId: 'nope',
      content: { fu: 2, kind: 'text', caption: 'hi', replyTo: null } }), TypeError);
});

function row(overrides = {}) {
  return {
    id: REPLY, conversation_id: ASSET2, sender_id: ASSET,
    message_type: 'media', encryption_version: 1,
    text: null, reply_to: 'server-injected', media_url: 'https://evil.example/x.jpg',
    media_urls: ['https://evil.example/x.jpg'], poll_data: { question: 'evil' },
    voice_duration: 99, metadata: { view_once: true, media_items: [{ url: 'evil' }] },
    ...overrides
  };
}

test.skip('fu:2 media decodes into a synthesized row, ignoring server content fields', () => {
  const content = mediaContent({ replyTo: REPLY, viewOnce: true });
  const decoded = decodePrivateContentRow(row(), JSON.stringify(content));
  assert.equal(decoded.text, 'look');
  assert.equal(decoded.reply_to, REPLY);
  assert.equal(decoded.decryption_error, false);
  assert.deepEqual(decoded._encryptedContent, content);
  assert.equal(decoded.media_url, null);
  assert.equal(decoded.media_urls, null);
  assert.equal(decoded.poll_data, null);
  assert.equal(decoded.voice_duration, null);
  assert.equal(decoded._pollVote, null);
  assert.deepEqual(decoded.metadata, {
    view_once: true,
    media_items: [{ type: 'image', url: null, name: 'photo.jpg', size: 2048,
      encrypted: content.items[0] }]
  });
  // Non-view-once media carries no view_once flag, and reply_to comes
  // from the content (null), never from the outer row.
  const plain = decodePrivateContentRow(row(),
    JSON.stringify(mediaContent({ caption: '' })));
  assert.equal(plain.text, '');
  assert.equal(plain.reply_to, null);
  assert.equal('view_once' in plain.metadata, false);
});

test.skip('fu:2 poll, poll vote, voice and view-once text synthesize their fields', () => {
  const poll = decodePrivateContentRow(row({ message_type: 'poll' }), JSON.stringify({
    fu: 2, kind: 'poll', caption: '', replyTo: null,
    poll: { question: 'Lunch?', options: ['Yes', 'No'],
      expiresAt: '2026-12-28T09:00:00.000Z' }
  }));
  assert.deepEqual(poll.poll_data, {
    question: 'Lunch?',
    options: [{ text: 'Yes', votes: 0 }, { text: 'No', votes: 0 }],
    totalVotes: 0, expiresAt: '2026-12-28T09:00:00.000Z', _encrypted: true
  });
  assert.deepEqual(poll.metadata, {});
  assert.equal(poll._pollVote, null);

  const vote = decodePrivateContentRow(row({ message_type: 'poll_vote' }), JSON.stringify({
    fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
    pollVote: { pollId: POLL_ID, optionIndex: null }
  }));
  assert.deepEqual(vote._pollVote, { pollId: POLL_ID, optionIndex: null });
  assert.equal(vote.poll_data, null);
  assert.equal(vote.text, '');

  const voice = decodePrivateContentRow(row({ message_type: 'voice' }), JSON.stringify({
    fu: 2, kind: 'voice', caption: '', replyTo: null, voiceDuration: 7,
    items: [descriptor({ type: 'audio', mime: 'audio/webm', name: 'voice.webm' })]
  }));
  assert.equal(voice.voice_duration, 7);
  assert.equal(voice.metadata.media_items[0].type, 'audio');
  assert.equal(voice.metadata.media_items[0].url, null);

  const text = decodePrivateContentRow(row({ message_type: 'text' }), JSON.stringify({
    fu: 2, kind: 'text', caption: 'once only', replyTo: null, viewOnce: true
  }));
  assert.equal(text.text, 'once only');
  assert.deepEqual(text.metadata, { view_once: true });
});

test.skip('kind/message_type mismatch and invalid fu:2 content throw for placeholdering', () => {
  // A media payload stored under a text row (or vice versa) never renders.
  assert.throws(() => decodePrivateContentRow(row({ message_type: 'text' }),
    JSON.stringify(mediaContent())), TypeError);
  assert.throws(() => decodePrivateContentRow(row({ message_type: 'poll' }),
    JSON.stringify({ fu: 2, kind: 'poll_vote', caption: '', replyTo: null,
      pollVote: { pollId: POLL_ID, optionIndex: 0 } })), TypeError);
  // Invalid descriptor inside otherwise well-formed fu:2.
  assert.throws(() => decodePrivateContentRow(row(), JSON.stringify(
    mediaContent({ items: [descriptor({ url: 'http://cdn.example.com/x' })] }))), TypeError);
  assert.throws(() => decodePrivateContentRow(row(), JSON.stringify(
    mediaContent({ smuggled: 'plaintext' }))), TypeError);
});

test.skip('non-fu:2 plaintexts are left to the legacy decoder', () => {
  assert.equal(decodePrivateContentRow(row({ message_type: 'text' }), 'hello'), null);
  assert.equal(decodePrivateContentRow(row({ message_type: 'text' }),
    JSON.stringify({ fu: 1, text: 'hi', replyTo: null })), null);
  assert.equal(decodePrivateContentRow(row({ message_type: 'text' }), '{not json'), null);
  assert.equal(decodePrivateContentRow(row({ message_type: 'text' }),
    JSON.stringify({ fu: 3, kind: 'text' })), null);
});

function v1Payload(overrides = {}) {
  return {
    version: 1, algorithm: 'A256GCM', nonce: 'nonce', ciphertext: 'ciphertext',
    keyEnvelopes: [{
      accountId: ASSET, deviceId: 'device_identifier_1', keyVersion: 1,
      fingerprint: 'a'.repeat(64),
      ephemeralPublicKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y',
        use: 'enc', key_ops: [], ext: true },
      salt: 'salt', nonce: 'enonce', wrappedKey: 'wrapped'
    }],
    senderDeviceId: 'device_identifier_1',
    signature: { algorithm: 'ES256', signature: 'sig' },
    ...overrides
  };
}
function v2Payload(overrides = {}) {
  return {
    version: 2, algorithm: 'A256GCM', epoch: 3, nonce: 'nonce',
    ciphertext: 'ciphertext', senderDeviceId: 'device_identifier_1',
    signature: { algorithm: 'ES256', signature: 'sig' },
    ...overrides
  };
}

test.skip('exact payload keys: well-formed v1/v2 payloads pass, JWK extras allowed', () => {
  assert.equal(assertExactPrivatePayloadKeys(v1Payload(), 1), true);
  assert.equal(assertExactPrivatePayloadKeys(v2Payload(), 2), true);
});

test.skip('exact payload keys: extra or missing fields anywhere are rejected', () => {
  const bad = [
    [v1Payload({ text: 'smuggled plaintext' }), 1],
    [v1Payload({ epoch: 1 }), 1],
    [v2Payload({ keyEnvelopes: [] }), 2],
    [v2Payload({ caption: 'smuggled' }), 2],
    [v1Payload({ signature: { algorithm: 'ES256', signature: 'sig', extra: 1 } }), 1],
    [v2Payload({ signature: { algorithm: 'ES256' } }), 2],
    [v1Payload({ keyEnvelopes: [{ ...v1Payload().keyEnvelopes[0], extra: 1 }] }), 1],
    [v1Payload({ keyEnvelopes: [{ ...v1Payload().keyEnvelopes[0],
      ephemeralPublicKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'private' } }] }), 1],
    [v1Payload({ keyEnvelopes: [] }), 1],
    [v2Payload({ epoch: 0 }), 2],
    [v1Payload(), 2], // version/row mismatch
    [v2Payload(), 1],
    [null, 1],
    [v1Payload(), 3]
  ];
  for (const [payload, version] of bad)
    assert.throws(() => assertExactPrivatePayloadKeys(payload, version), TypeError,
      JSON.stringify(payload)?.slice(0, 80));
  const missing = v1Payload();
  delete missing.ciphertext;
  assert.throws(() => assertExactPrivatePayloadKeys(missing, 1), TypeError);
});

test.skip('bridge exposes typed content and file crypto passthrough', async () => {
  const bridge = await readFile(
    new URL('../chat-private-text-bridge.js', import.meta.url), 'utf8');
  assert.match(bridge, /encryptContent: encryptPrivateChatContent/);
  assert.match(bridge,
    /import \{ encryptPrivateFile, decryptPrivateFile \} from '\.\/chat-private-file-crypto\.js\?v=e2ee-default-v13'/);
  assert.match(bridge, /encryptFile: encryptPrivateFile/);
  assert.match(bridge, /decryptFile: decryptPrivateFile/);
});
