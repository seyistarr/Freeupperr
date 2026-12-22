import {
  encryptPrivateChatText, decryptPrivateChatMessages,
  preparePrivateTextDevice, consentPrivateChat,
  createAndStorePrivateTextHistoryBackup,
  restoreStoredPrivateTextHistoryBackup,
  listStoredPrivateTextHistoryBackups
} from './chat-private-text-client.js';

const api = {
  encrypt: encryptPrivateChatText,
  decrypt: decryptPrivateChatMessages,
  async prepare({ sb, userId }) { return preparePrivateTextDevice({ sb, userId }); },
  async consent({ sb, userId, conversationId }) {
    return consentPrivateChat({ sb, userId, conversationId });
  },
  async createRecoveryBackup({ sb, userId, rows }) {
    return createAndStorePrivateTextHistoryBackup({ sb, userId, rows });
  },
  async restoreRecoveryBackup({ sb, userId, backupId, keyVersion, recoveryKit, conversationIds }) {
    return restoreStoredPrivateTextHistoryBackup({
      sb, userId, backupId, keyVersion, recoveryKit, conversationIds
    });
  },
  async listRecoveryBackups({ sb, userId }) {
    return listStoredPrivateTextHistoryBackups({ sb, userId });
  }
};
window.FreeUpperPrivateText = api;
window.dispatchEvent(new Event('freeupper-private-text-ready'));
