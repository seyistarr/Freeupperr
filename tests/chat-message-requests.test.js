import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const chat = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
const migration = await readFile(new URL('../supabase/migrations/20261213140000_chat_message_requests.sql', import.meta.url), 'utf8');

test('chat request UI uses the authenticated request response RPC', () => {
  assert.match(chat, /sb\\.rpc\\('chat_respond_to_request'/);
  assert.match(chat, /window\\.acceptRequest = convId => respondToChatRequest\\(convId, 'accepted'\\)/);
  assert.match(chat, /window\\.ignoreRequest = convId => respondToChatRequest\\(convId, 'ignored'\\)/);
});

test('incoming requests are shown only after the initiator sends a first message', () => {
  assert.match(chat, /function isIncomingRequest\\(c\\)[\\s\\S]*?c\\.request_status === 'pending'[\\s\\S]*?c\\.initiated_by !== currentUserId[\\s\\S]*?c\\.hasInitiatorMessage/);
  assert.match(chat, /function isUnstartedIncomingRequest\\(c\\)[\\s\\S]*?!c\\.hasInitiatorMessage/);
  assert.match(chat, /!isIgnoredRequest\\(c\\) && !isUnstartedIncomingRequest\\(c\\)/);
});

test('client refuses replies to pending incoming, outgoing pending, and ignored requests', () => {
  assert.match(chat, /targetConversation && \\(isIncomingRequest\\(targetConversation\\) \\|\\| isIgnoredRequest\\(targetConversation\\) \\|\\| isOutgoingPendingRequest\\(targetConversation\\)\\)/);
});

test('direct conversation creation does not trust client-supplied request state', () => {
  assert.match(migration, /BEFORE INSERT ON public\\.conversations[\\s\\S]*?initialize_direct_request/);
  assert.match(migration, /NEW\\.initiated_by := auth\\.uid\\(\\)/);
  assert.match(migration, /NEW\\.request_status := CASE[\\s\\S]*?are_mutual_friends/);
});

test('mutual active follows are required for direct messages to start accepted', () => {
  assert.match(migration, /f\\.status = 'active'/);
  assert.match(migration, /f\\.follower_id = p_user_a AND f\\.following_id = p_user_b/);
  assert.match(migration, /f\\.follower_id = p_user_b AND f\\.following_id = p_user_a/);
});

test('request state is protected from direct client updates', () => {
  assert.match(migration, /protect_request_state/);
  assert.match(migration, /Message request state can only be changed through chat_respond_to_request/);
});

test('only the request recipient can accept or ignore a pending request', () => {
  assert.match(migration, /v_recipient IS DISTINCT FROM auth\\.uid\\(\\)/);
  assert.match(migration, /v_status <> 'pending'/);
  assert.match(migration, /p_action NOT IN \\('accepted', 'ignored'\\)/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\\.chat_respond_to_request\\(uuid, text\\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\\.chat_respond_to_request\\(uuid, text\\) TO authenticated/);
});

test('database rejects replies from a recipient until the request is accepted', () => {
  assert.match(migration, /CREATE POLICY chat_message_request_send_guard[\\s\\S]*?AS RESTRICTIVE[\\s\\S]*?c\\.request_status = 'accepted'[\\s\\S]*?c\\.initiated_by = auth\\.uid\\(\\)/);
});

test('existing conversations are preserved as accepted and groups and notes are excluded', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS request_status text NOT NULL DEFAULT 'accepted'/);
  assert.match(migration, /IF coalesce\\(NEW\\.is_group, false\\) OR coalesce\\(NEW\\.is_note, false\\)/);
});
