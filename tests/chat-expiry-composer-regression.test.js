import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
const migration = await readFile(new URL('../supabase/migrations/20261212190000_chat_expiry_unread_consistency.sql', import.meta.url), 'utf8');

// Permission checks must inspect SQL statements, not explanatory comments.
const migrationSql = migration
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/--[^\r\n]*/g, '');

test('conversation list selects expiration and deletion metadata', () => {
  assert.match(source, /metadata, expires_at, deleted_at, deleted_for, is_system/);
});

test('expired and deleted messages are excluded from previews and frontend unread totals', () => {
  assert.match(source, /const eligibleMsgs = msgs\\.filter\\(m =>[\\s\\S]*?m\\.deleted_at == null[\\s\\S]*?m\\.expires_at == null[\\s\\S]*?Date\\.parse\\(m\\.expires_at\\) > now/);
  assert.match(source, /const lastMsg = eligibleMsgs\\.length/);
  assert.match(source, /base\\.unreadCount = eligibleMsgs\\.filter/);
  assert.match(source, /!m\\.is_system/);
  assert.match(source, /!\\(m\\.deleted_for \\|\\| \\[\\]\\)\\.includes\\(currentUserId\\)/);
});

test('both database unread-count overloads exclude expired, globally deleted, system and per-user deleted messages', () => {
  assert.match(migration, /FUNCTION public\\.get_unread_message_count\\(\\)/);
  assert.match(migration, /FUNCTION public\\.get_unread_message_count\\(p_user_id uuid\\)/);
  assert.equal((migration.match(/deleted_for, ARRAY\\[\\]::text\\[\\]/g) || []).length, 2);
  assert.equal((migration.match(/m\\.expires_at > statement_timestamp\\(\\)/g) || []).length, 2);
  assert.equal((migration.match(/m\\.deleted_at IS NULL/g) || []).length, 2);
  assert.equal((migration.match(/coalesce\\(m\\.is_system, false\\) = false/g) || []).length, 2);
});

test('UUID overload retains SECURITY DEFINER and locked search_path without changing grants', () => {
  assert.match(migration, /RETURNS bigint\\s+LANGUAGE sql\\s+STABLE\\s+SECURITY DEFINER\\s+SET search_path = ''/);
  assert.doesNotMatch(migrationSql, /(?:^|;)\\s*(?:GRANT|REVOKE)\\b/i);
});

test('conversation switching resets permission and rebinds composer controls', () => {
  assert.match(source, /selectedConversationId = convId;[\\s\\S]*?canSendMessages = false;[\\s\\S]*?refreshComposerElements\\(\\)/);
  assert.match(source, /composer\\.input\\.disabled = false[\\s\\S]*?composer\\.button\\.disabled = false/);
});

test('send resolves live DOM composer and refuses detached or disabled input', () => {
  assert.match(source, /messageInput = input \\|\\| null;[\\s\\S]*?sendBtn = button \\|\\| null/);
  assert.match(source, /const composer = refreshComposerElements\\(\\);[\\s\\S]*?if \\(!input \\|\\| input\\.disabled\\) return/);
});
