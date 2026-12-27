import {
  encryptPrivateChatText, encryptPrivateChatContent, validatePrivateContent,
  decryptPrivateChatMessages,
  preparePrivateTextDevice, consentPrivateChat,
  createAndStorePrivateTextHistoryBackup, fetchCompleteEncryptedPrivateTextHistory,
  restoreStoredPrivateTextHistoryBackup,
  listStoredPrivateTextHistoryBackups, listPrivateTextDevices, approvePrivateTextDevice,
  resetPrivateTextDeviceTrust, rewrapMissingPeerEnvelopes, syncPrivateTextHistory,
  distributeGroupKeys,
  setupAutoEncryptedBackup, enableAutoEncryptedBackupOnDevice,
  restoreAutoEncryptedBackupWithCode, getAutoEncryptedBackupStatus,
  runAutoEncryptedBackup, scheduleAutoEncryptedBackup,
  invalidatePrivateTextDirectory
} from './chat-private-text-client.js?v=e2ee-default-v13';
import { encryptPrivateFile, decryptPrivateFile } from './chat-private-file-crypto.js?v=e2ee-default-v13';

const api = {
  encrypt: encryptPrivateChatText,
  // fu:2 typed content (media/voice/document/poll/poll_vote/view-once
  // text): validated strictly, then encrypted as the inner plaintext.
  encryptContent: encryptPrivateChatContent,
  validateContent: validatePrivateContent,
  // Per-file chunk encryption for the descriptors carried inside fu:2
  // content; passthrough so the file-crypto signature stays authoritative.
  encryptFile: encryptPrivateFile,
  decryptFile: decryptPrivateFile,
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
  async setupAutoBackup({ sb, userId, regenerate }) {
    return setupAutoEncryptedBackup({ sb, userId, regenerate });
  },
  async enableAutoBackup({ sb, userId, recoveryCode }) {
    return enableAutoEncryptedBackupOnDevice({ sb, userId, recoveryCode });
  },
  async restoreAutoBackup({ sb, userId, recoveryCode }) {
    return restoreAutoEncryptedBackupWithCode({ sb, userId, recoveryCode });
  },
  async autoBackupStatus({ sb, userId }) {
    return getAutoEncryptedBackupStatus({ sb, userId });
  },
  async runAutoBackup({ sb, userId, reason }) {
    return runAutoEncryptedBackup({ sb, userId, reason });
  },
  scheduleAutoBackup({ sb, userId, reason }) {
    return scheduleAutoEncryptedBackup({ sb, userId, reason });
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
  // History sync: wrap old 1:1 content keys for current trusted devices
  // missing them (reinstall/new device), both directions.
  async syncHistory({ sb, userId, conversationId, peerId }) {
    return syncPrivateTextHistory({ sb, userId, conversationId, peerId });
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
