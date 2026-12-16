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


test('device identity creation is stable and interrupted registration resumes with the same key', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><body></body></html>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let browser;
  try {
    const browserType = process.env.FREEUPPER_DEVICE_STORE_ENGINE === 'webkit' ? webkit : chromium;
    browser = await browserType.launch({ headless: true, executablePath: process.env.FREEUPPER_CHROMIUM || undefined });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async ({ source }) => {
      function BufferlessEqual(a, b) {
        return a.length === b.length && a.every((value, index) => value === b[index]);
      }
      const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const store = await import(moduleUrl);
      URL.revokeObjectURL(moduleUrl);
      const deviceId = 'device-recovery-test-0001';
      const [first, concurrent] = await Promise.all([
        store.ensureDeviceIdentity(deviceId, { label: 'My iPhone' }),
        store.ensureDeviceIdentity(deviceId, { label: 'Other tab' })
      ]);
      const stable = await store.ensureDeviceIdentity(deviceId);
      const peer = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']
      );
      const firstSecret = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: peer.publicKey }, first.privateKey, 256
      );
      const stableSecret = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: peer.publicKey }, stable.privateKey, 256
      );
      const sameIdentity = first.fingerprint === concurrent.fingerprint &&
        first.fingerprint === stable.fingerprint &&
        first.publicKeyJwk.x === stable.publicKeyJwk.x &&
        BufferlessEqual(new Uint8Array(firstSecret), new Uint8Array(stableSecret));

      const serverPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
      );
      const challenge = {
        challengeId: crypto.randomUUID(),
        accountId: '11111111-1111-4111-8111-111111111111',
        deviceId,
        nonce: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
          .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''),
        expiresAt: Date.now() + 60000,
        serverPublicKeyJwk: await crypto.subtle.exportKey('jwk', serverPair.publicKey)
      };
      let verifyCalls = 0;
      let challengeCalls = 0;
      const fetchImpl = async (_url, options) => {
        const body = JSON.parse(options.body);
        if (body.action === 'challenge') {
          challengeCalls++;
          if (challengeCalls > 1) {
            return new Response(JSON.stringify({ error: 'Device already registered' }), { status: 409 });
          }
          return new Response(JSON.stringify({ challenge }), { status: 200 });
        }
        if (body.action === 'verify') {
          verifyCalls++;
          throw new TypeError('Simulated connection lost after server commit');
        }
        if (body.action === 'list') {
          return new Response(JSON.stringify({ devices: [{
            device_id: deviceId, fingerprint: first.fingerprint, status: 'trusted'
          }] }), { status: 200 });
        }
        throw new Error('Unexpected action');
      };
      let firstAttemptFailed = false;
      try {
        await store.registerDeviceIdentity({
          deviceId, accessToken: 'test-access-token', supabaseUrl: 'https://example.supabase.co',
          fetchImpl
        });
      } catch {
        firstAttemptFailed = true;
      }
      const afterFailure = await store.ensureDeviceIdentity(deviceId);
      const afterFailureSecret = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: peer.publicKey }, afterFailure.privateKey, 256
      );
      const resumed = await store.registerDeviceIdentity({
        deviceId, accessToken: 'test-access-token', supabaseUrl: 'https://example.supabase.co',
        fetchImpl
      });
      return {
        sameIdentity, firstAttemptFailed,
        preservedAfterFailure: afterFailure.fingerprint === first.fingerprint &&
          BufferlessEqual(new Uint8Array(afterFailureSecret), new Uint8Array(firstSecret)),
        resumedStatus: resumed.status,
        verifyCalls, challengeCalls,
        finalFingerprint: resumed.fingerprint,
        originalFingerprint: first.fingerprint
      };
    }, { source: deviceStoreSource });
    assert.equal(result.sameIdentity, true);
    assert.equal(result.firstAttemptFailed, true);
    assert.equal(result.preservedAfterFailure, true);
    assert.equal(result.resumedStatus, 'already_registered');
    assert.equal(result.verifyCalls, 1);
    assert.equal(result.challengeCalls, 2);
    assert.equal(result.finalFingerprint, result.originalFingerprint);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
