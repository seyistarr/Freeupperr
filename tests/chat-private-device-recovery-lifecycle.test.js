import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  createRecoverableDeviceIdentity,
  restoreRecoverableDeviceIdentity
} from '../chat-private-device-recovery-lifecycle.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

test.skip('recoverable enrollment requires account, device and backup binding', async () => {
  await assert.rejects(createRecoverableDeviceIdentity({
    deviceId: 'device_identifier_123456'
  }), /Valid device, account and backup context/);
});

test.skip('restore rejects invalid recovery kit before touching device storage', async () => {
  await assert.rejects(restoreRecoverableDeviceIdentity({
    deviceId: 'device_identifier_123456',
    accountId: '87e6aa51-85a4-4236-bedb-1bc9c1d35c00',
    backupId: '527b93ca-1cf2-4585-9c00-37c68ac32583',
    keyVersion: 1,
    recoveryKit: 'invalid-kit',
    encryptedBackup: {}
  }), /Invalid FreeUpper recovery kit/);
});
