import { encryptPrivateChatText, decryptPrivateChatMessages } from './chat-private-text-client.js';
import { consentPrivateChat } from './chat-private-text-client.js';
import { preparePrivateTextDevice } from './chat-private-text-client.js';

const api = {
  encrypt: encryptPrivateChatText,
  decrypt: decryptPrivateChatMessages,
  async prepare({ sb, userId }) { return preparePrivateTextDevice({ sb, userId }); },
  async consent({ sb, userId, conversationId }) {
    return consentPrivateChat({ sb, userId, conversationId });
  }
};
window.FreeUpperPrivateText = api;
window.dispatchEvent(new Event('freeupper-private-text-ready'));
