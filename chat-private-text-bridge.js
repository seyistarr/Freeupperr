import { encryptPrivateChatText, decryptPrivateChatMessages } from './chat-private-text-client.js';
import { consentToPrivateConversationE2EE } from './chat-private-media-device-client.js';

const api = {
  encrypt: encryptPrivateChatText,
  decrypt: decryptPrivateChatMessages,
  async consent({ sb, userId, conversationId }) {
    const { data, error } = await sb.auth.getSession();
    if (error || !data?.session?.access_token || data.session.user?.id !== userId)
      throw new Error('Sign in again before enabling private encryption');
    return consentToPrivateConversationE2EE({
      accessToken: data.session.access_token, conversationId
    });
  }
};
window.FreeUpperPrivateText = api;
window.dispatchEvent(new Event('freeupper-private-text-ready'));
