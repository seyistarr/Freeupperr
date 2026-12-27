import {
  encryptPrivateChatText, decryptPrivateChatMessages,
  preparePrivateTextDevice, consentPrivateChat,
  createAndStorePrivateTextHistoryBackup, fetchCompleteEncryptedPrivateTextHistory,
  restoreStoredPrivateTextHistoryBackup,
  listStoredPrivateTextHistoryBackups, listPrivateTextDevices, approvePrivateTextDevice,
  resetPrivateTextDeviceTrust, rewrapMissingPeerEnvelopes, distributeGroupKeys,
  invalidatePrivateTextDirectory
} from './chat-private-text-client.js';

const api = {
  encrypt: encryptPrivateChatText,
  decrypt: decryptPrivateChatMessages,
  async prepare({ sb, userId }) { return preparePrivateTextDevice({ sb, userId }); },
  async consent({ sb, userId, conversationId }) {
    return consentPrivateChat({ sb, userId, conversationId });
  },
  async fetchCompleteEncryptedHistory({ sb, userId, conversationIds }) {
    return fetchCompleteEncryptedPrivateTextHistory({ sb, userId, conversationIds });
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
  },
  async listDevices({ sb, userId }) {
    return listPrivateTextDevices({ sb, userId });
  },
  async approveDevice({ sb, userId, targetDeviceId }) {
    return approvePrivateTextDevice({ sb, userId, targetDeviceId });
  },
  async resetDeviceTrust({ sb, userId }) {
    return resetPrivateTextDeviceTrust({ sb, userId });
  },
  async rewrapPeerEnvelopes({ sb, userId, conversationId, peerId }) {
    return rewrapMissingPeerEnvelopes({ sb, userId, conversationId, peerId });
  },
  async distributeGroupKeys({ sb, userId, conversationId }) {
    return distributeGroupKeys({ sb, userId, conversationId });
  },
  // Compatibility name: group epoch-key distribution replaced the old
  // per-message envelope rewrap.
  async rewrapGroupEnvelopes({ sb, userId, conversationId }) {
    return distributeGroupKeys({ sb, userId, conversationId });
  },
  invalidateDirectory(conversationId) {
    return invalidatePrivateTextDirectory(conversationId);
  }
};
window.FreeUpperPrivateText = api;
window.dispatchEvent(new Event('freeupper-private-text-ready'));
