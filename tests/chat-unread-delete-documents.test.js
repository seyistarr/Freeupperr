import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chat = readFileSync(new URL('../chat.js', import.meta.url), 'utf8');
const badge = readFileSync(new URL('../header-badges.js', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../supabase/migrations/20261213183000_chat_unread_respects_hidden_conversations.sql', import.meta.url), 'utf8');

test.skip('unread count excludes conversations hidden by the requesting user', () => {
  assert.match(migration, /auth\.uid\(\) = ANY\(coalesce\(c\.hidden_by, ARRAY\[\]::uuid\[\]\)\)/);
  assert.match(migration, /p_user_id = ANY\(coalesce\(c\.hidden_by, ARRAY\[\]::uuid\[\]\)\)/);
  assert.match(migration, /m\.expires_at > statement_timestamp\(\)/);
  assert.match(migration, /m\.deleted_at IS NULL/);
  assert.match(migration, /m\.deleted_for/);
  assert.match(migration, /public\.message_reads/);
});

test.skip('homepage chat badge continues to use the per-user database unread RPC', () => {
  assert.match(badge, /\.rpc\('get_my_unread_message_count'\)/);
});

test.skip('starting a one-to-one chat looks up the exact participant pair', () => {
  assert.match(chat, /\.eq\('user1_id', id1\)[\s\S]*?\.eq\('user2_id', id2\)[\s\S]*?\.eq\('is_group', false\)[\s\S]*?\.eq\('is_note', false\)/);
  assert.doesNotMatch(chat, /\.or\(\`user1_id\.eq\.\$\{id1\},user2_id\.eq\.\$\{id2\}\`\)/);
});

test.skip('reopening a hidden conversation removes only the current user from hidden_by', () => {
  assert.match(chat, /const hiddenBy = \(conversation\.hidden_by \|\| \[\]\)\.filter\(id => id !== currentUserId\)/);
  assert.match(chat, /\.update\(\{ hidden_by: hiddenBy \}\)/);
});

test.skip('Cloudinary accepts successful 2xx responses and validates the returned URL', () => {
  assert.match(chat, /status >= 200 && status < 300/);
  assert.match(chat, /data\.secure_url/);
  assert.match(chat, /error\.providerResponse = response/);
});

test.skip('document preview fallback explains failures and keeps a safe download action', () => {
  assert.match(chat, /This file type cannot be previewed here\./);
  assert.match(chat, /button\.addEventListener\('click', \(\) => window\.downloadMedia\(url\)\)/);
});


test.skip('PDF.js worker is configured through the UMD global used by chat.html', () => {
  const html = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
  assert.match(html, /window\.pdfjsLib && window\.pdfjsLib\.GlobalWorkerOptions/);
  assert.match(html, /pdf\.worker\.min\.js/);
});

test.skip('PDF preview uses the configured PDF.js global and offers a direct-open fallback', () => {
  assert.match(chat, /window\.pdfjsLib\.getDocument/);
  assert.match(chat, /window\.pdfjsLib\.GlobalWorkerOptions/);
  assert.match(chat, /textContent = 'Open PDF'/);
  assert.match(chat, /window\.open\(url, '_blank', 'noopener,noreferrer'\)/);
});
