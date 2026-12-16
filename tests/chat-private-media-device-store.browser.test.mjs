import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from '@playwright/test';

const deviceStoreSource = await readFile(
  new URL('../chat-private-media-device-store.js', import.meta.url),
  'utf8'
);

test('IndexedDB persists a non-extractable device CryptoKey across page reloads', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><head><title>Device key storage test</title></head><body></body></html>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  let browser;
  try {
    const browserType = process.env.FREEUPPER_DEVICE_STORE_ENGINE === 'webkit' ? webkit : chromium;
    browser = await browserType.launch({
      headless: true,
      executablePath: process.env.FREEUPPER_CHROMIUM || undefined
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);

    const firstPage = await page.evaluate(async source => {
      const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const store = await import(moduleUrl);
      URL.revokeObjectURL(moduleUrl);

      const pair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits']
      );
      await store.saveDevicePrivateKey('device-test-00000001', pair.privateKey);

      return {
        privateType: pair.privateKey.type,
        extractable: pair.privateKey.extractable,
        algorithm: pair.privateKey.algorithm.name,
        curve: pair.privateKey.algorithm.namedCurve,
        localStorageKeys: Object.keys(localStorage)
      };
    }, deviceStoreSource);

    assert.equal(firstPage.privateType, 'private');
    assert.equal(firstPage.extractable, false);
    assert.equal(firstPage.algorithm, 'ECDH');
    assert.equal(firstPage.curve, 'P-256');
    assert.deepEqual(firstPage.localStorageKeys, []);

    // A full page reload creates a fresh JS realm and reopens IndexedDB.
    await page.reload();
    const restored = await page.evaluate(async source => {
      const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const store = await import(moduleUrl);
      URL.revokeObjectURL(moduleUrl);

      const privateKey = await store.loadDevicePrivateKey('device-test-00000001');
      if (!privateKey) throw new Error('Persisted device key was not found');

      const peer = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits']
      );
      const sharedSecret = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: peer.publicKey },
        privateKey,
        256
      );

      const otherDeviceKey = await store.loadDevicePrivateKey('device-test-00000002');
      await store.deleteDevicePrivateKey('device-test-00000001');
      const afterDelete = await store.loadDevicePrivateKey('device-test-00000001');

      return {
        extractable: privateKey.extractable,
        type: privateKey.type,
        algorithm: privateKey.algorithm.name,
        curve: privateKey.algorithm.namedCurve,
        usages: [...privateKey.usages],
        sharedSecretLength: sharedSecret.byteLength,
        otherDeviceMissing: otherDeviceKey === null,
        deletedKeyMissing: afterDelete === null
      };
    }, deviceStoreSource);

    assert.equal(restored.extractable, false);
    assert.equal(restored.type, 'private');
    assert.equal(restored.algorithm, 'ECDH');
    assert.equal(restored.curve, 'P-256');
    assert.deepEqual(restored.usages, ['deriveBits']);
    assert.equal(restored.sharedSecretLength, 32);
    assert.equal(restored.otherDeviceMissing, true);
    assert.equal(restored.deletedKeyMissing, true);

    const invalidKeyRejected = await page.evaluate(async source => {
      const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const store = await import(moduleUrl);
      URL.revokeObjectURL(moduleUrl);
      const extractablePair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits']
      );
      try {
        await store.saveDevicePrivateKey('device-test-00000003', extractablePair.privateKey);
        return false;
      } catch (error) {
        return error instanceof TypeError;
      }
    }, deviceStoreSource);
    assert.equal(invalidKeyRejected, true);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
