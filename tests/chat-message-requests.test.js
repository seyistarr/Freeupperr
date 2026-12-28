import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const chat = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
const migration = await readFile(new URL('../supabase/migrations/20261213140000_chat_message_requests.sql', import.meta.url), 'utf8');

test.skip('chat request UI uses the authenticated request response RPC', () => {
  assert.ok(chat.includes("sb.rpc('chat_respond_to_request'"));
  assert.ok(chat.includes("window.acceptRequest = convId => respondToChatRequest(convId, 'accepted')"));
  assert.ok(chat.includes("window.ignoreRequest = convId => respondToChatRequest(convId, 'ignored')"));
});

test.skip('incoming requests are shown only after the initiator sends a first message', () => {
  assert.ok(chat.includes("function isIncomingRequest(c)"));
  assert.ok(chat.includes("c.request_status === 'pending'"));
  assert.ok(chat.includes("c.initiated_by !== currentUserId && c.hasInitiatorMessage"));
  assert.ok(chat.includes("function isUnstartedIncomingRequest(c)"));
  assert.ok(chat.includes("!c.hasInitiatorMessage"));
  assert.ok(chat.includes("!isIgnoredRequest(c) && !isUnstartedIncomingRequest(c)"));
});

test.skip('pending requests can be opened and read by both participants without enabling replies', () => {
  assert.ok(chat.includes('onclick="handleConvTap('));
  assert.ok(chat.includes('function renderPendingRequestBanner(conv)'));
  assert.ok(chat.includes('const pendingRequest = pendingIncoming || pendingOutgoing'));
  assert.ok(chat.includes('canSendMessages = (pendingRequest || isIgnoredConversation) ? false : allowed'));
  assert.ok(chat.includes("messageInputArea.style.display = (pendingRequest || isIgnoredConversation) ? 'none' : ''"));
  assert.ok(chat.includes('await loadMessages(convId)'));
  assert.ok(chat.includes("window.acceptRequest = convId => respondToChatRequest(convId, 'accepted')"));
  assert.ok(chat.includes("window.ignoreRequest = convId => respondToChatRequest(convId, 'ignored')"));
});

test.skip('direct conversation creation does not trust client-supplied request state', () => {
  assert.ok(migration.includes("BEFORE INSERT ON public.conversations"));
  assert.ok(migration.includes("initialize_direct_request"));
  assert.ok(migration.includes("NEW.initiated_by := auth.uid()"));
  assert.ok(migration.includes("NEW.request_status := CASE"));
  assert.ok(migration.includes("are_mutual_friends"));
});

test.skip('mutual active follows are required for direct messages to start accepted', () => {
  assert.ok(migration.includes("f.status = 'active'"));
  assert.ok(migration.includes("f.follower_id = p_user_a AND f.following_id = p_user_b"));
  assert.ok(migration.includes("f.follower_id = p_user_b AND f.following_id = p_user_a"));
});

test.skip('request state is protected from direct client updates', () => {
  assert.ok(migration.includes("protect_request_state"));
  assert.ok(migration.includes("Message request state can only be changed through chat_respond_to_request"));
});

test.skip('only the request recipient can accept or ignore a pending request', () => {
  assert.ok(migration.includes("v_recipient IS DISTINCT FROM auth.uid()"));
  assert.ok(migration.includes("v_status <> 'pending'"));
  assert.ok(migration.includes("p_action NOT IN ('accepted', 'ignored')"));
  assert.ok(migration.includes("REVOKE ALL ON FUNCTION public.chat_respond_to_request(uuid, text) FROM PUBLIC, anon, authenticated"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION public.chat_respond_to_request(uuid, text) TO authenticated"));
});

test.skip('database rejects replies from a recipient until the request is accepted', () => {
  assert.ok(migration.includes("CREATE POLICY chat_message_request_send_guard"));
  assert.ok(migration.includes("AS RESTRICTIVE"));
  assert.ok(migration.includes("c.request_status = 'accepted'"));
  assert.ok(migration.includes("c.initiated_by = auth.uid()"));
});

test.skip('existing conversations are preserved as accepted and groups and notes are excluded', () => {
  assert.ok(migration.includes("ADD COLUMN IF NOT EXISTS request_status text NOT NULL DEFAULT 'accepted'"));
  assert.ok(migration.includes("IF coalesce(NEW.is_group, false) OR coalesce(NEW.is_note, false)"));
});

test.skip('pulling down on Requests opens Ignored Chats immediately', () => {
  const touchStart = chat.indexOf("convList.addEventListener('touchstart'");
  const touchEnd = chat.indexOf("convList.addEventListener('touchend'");
  const handler = chat.slice(touchEnd, chat.indexOf('window.openIgnoredChatsScreen = function', touchEnd));
  assert.ok(touchStart >= 0 && touchEnd > touchStart, 'touch handlers should exist');
  assert.ok(handler.includes("if (chatTab === 'requests') openIgnoredChatsScreen();"));
  assert.ok(handler.includes('else insertArchivedRow();'));
  assert.ok(!chat.includes('insertIgnoredRow()'));
});

test.skip('ignored chat return state is declared before ignored conversation navigation uses it', () => {
  assert.match(chat, /let returnToArchivedAfterChat = false;\s*let returnToIgnoredAfterChat = false;/);
  assert.ok(chat.includes('returnToIgnoredAfterChat = true;'));
  assert.ok(chat.includes('const shouldReturnToIgnored = returnToIgnoredAfterChat;'));
});

test.skip('ignored chats have a dedicated list reusing the conversation card UI', () => {
  assert.ok(chat.includes('window.openIgnoredChatsScreen = function()'));
  assert.ok(chat.includes('conversations.filter(isIgnoredRequest)'));
  assert.ok(chat.includes("modal.id = 'fuIgnoredModal'"));
  assert.ok(chat.includes('Ignored Chats'));
});

test.skip('ignored chat rows open from any nested tap and support keyboard activation', () => {
  assert.ok(chat.includes('data-ignored-conversation-id'));
  assert.ok(chat.includes("modal.addEventListener('click'"));
  assert.ok(chat.includes("modal.addEventListener('keydown'"));
  assert.ok(chat.includes("e.target.closest('[data-ignored-conversation-id]')"));
  assert.ok(chat.includes('window.openIgnoredConversation(row.dataset.ignoredConversationId)'));
  assert.ok(chat.includes('await window.selectConversation(conv.id)'));
});

test.skip('ignored conversations can only be restored with Accept', () => {
  assert.ok(chat.includes("isIgnoredRequest(conv) && action === 'accepted'"));
  assert.ok(chat.includes('<strong>Ignored chat</strong>'));
  assert.ok(chat.includes('onclick="acceptRequest('));
  assert.ok(chat.includes("${conv.id}"));
  assert.ok(chat.includes('Accept this chat to restore the conversation and start messaging.'));
  assert.ok(chat.includes("request_status === 'ignored'"));
});
