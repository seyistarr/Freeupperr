import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../chat.js', import.meta.url), 'utf8');
test('conversation list selects expiration and deletion metadata', () => {
 assert.match(source,/metadata, expires_at, deleted_at, deleted_for, is_system/);
});
test('expired and deleted messages are excluded from previews and unread totals', () => {
 assert.match(source,/const eligibleMsgs = msgs\.filter\(m =>[\s\S]*?m\.deleted_at == null[\s\S]*?m\.expires_at == null[\s\S]*?Date\.parse\(m\.expires_at\) > now/);
 assert.match(source,/const lastMsg = eligibleMsgs\.length/);
 assert.match(source,/base\.unreadCount = eligibleMsgs\.filter/);
 assert.match(source,/!m\.is_system/);
});
test('conversation switching resets permission and rebinds composer controls', () => {
 assert.match(source,/selectedConversationId = convId;[\s\S]*?canSendMessages = false;[\s\S]*?refreshComposerElements\(\)/);
 assert.match(source,/composer\.input\.disabled = false[\s\S]*?composer\.button\.disabled = false/);
});
test('send resolves live DOM composer and refuses disabled input', () => {
 assert.match(source,/messageInput = input \|\| null;[\s\S]*?sendBtn = button \|\| null/);
 assert.match(source,/const composer = refreshComposerElements\(\);[\s\S]*?if \(!input \|\| input\.disabled\) return/);
});
