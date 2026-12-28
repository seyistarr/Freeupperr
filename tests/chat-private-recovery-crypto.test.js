import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  generateE2EERecoveryKit, parseE2EERecoveryKit,
  encryptE2EERecoveryBundle, decryptE2EERecoveryBundle,
  encodeE2EERecoveryBundle, decodeE2EERecoveryBundle,
  generateRecoverableIdentityKeyPair, importRecoverableIdentityPrivateKey,
  generateRecoverableConversationKey, importRecoverableConversationKey
} from '../chat-private-recovery-crypto.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const context = {
  accountId: '87e6aa51-85a4-4236-bedb-1bc9c1d35c00',
  backupId: '527b93ca-1cf2-4585-9c00-37c68ac32583',
  keyVersion: 1
};

test.skip('recovery kit contains 256 bits of random secret and parses losslessly', () => {
  const generated = generateE2EERecoveryKit();
  assert.match(generated.kit, /^FUER1-[A-Za-z0-9_-]+$/);
  assert.equal(generated.secret.byteLength, 32);
  assert.deepEqual(parseE2EERecoveryKit(generated.kit), generated.secret);
  assert.throws(() => parseE2EERecoveryKit('not-a-recovery-kit'));
});

test.skip('key bundle is encrypted client-side and round-trips only with correct context and kit', async () => {
  const { kit, secret } = generateE2EERecoveryKit();
  const bundle = encodeE2EERecoveryBundle({
    schema: 1,
    keyMaterial: [{ purpose: 'test-fixture', privateKey: 'synthetic-private-key-material' }]
  });
  const envelope = await encryptE2EERecoveryBundle({ secret, bundle, context });
  assert.equal(envelope.format, 'freeupper-e2ee-backup');
  assert.equal(envelope.accountId, context.accountId);
  assert.equal(JSON.stringify(envelope).includes('synthetic-private-key-material'), false);
  const restored = await decryptE2EERecoveryBundle({
    secret: parseE2EERecoveryKit(kit), envelope, expectedContext: context
  });
  assert.deepEqual(decodeE2EERecoveryBundle(restored), decodeE2EERecoveryBundle(bundle));
});

test.skip('wrong recovery kit, tampering, and account or version substitution fail closed', async () => {
  const { secret } = generateE2EERecoveryKit();
  const wrong = generateE2EERecoveryKit().secret;
  const bundle = encodeE2EERecoveryBundle({ schema: 1, test: 'opaque' });
  const envelope = await encryptE2EERecoveryBundle({ secret, bundle, context });
  await assert.rejects(decryptE2EERecoveryBundle({ secret: wrong, envelope, expectedContext: context }));
  const damaged = { ...envelope, ciphertext: (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1) };
  await assert.rejects(decryptE2EERecoveryBundle({ secret, envelope: damaged, expectedContext: context }));
  await assert.rejects(decryptE2EERecoveryBundle({
    secret, envelope, expectedContext: { ...context, keyVersion: 2 }
  }));
  await assert.rejects(decryptE2EERecoveryBundle({
    secret, envelope, expectedContext: { ...context, accountId: '9341af03-e007-4fc6-9c23-b06073379088' }
  }));
});

test.skip('invalid context and oversized bundles are rejected before encryption', async () => {
  const { secret } = generateE2EERecoveryKit();
  await assert.rejects(encryptE2EERecoveryBundle({
    secret, bundle: new Uint8Array([1]),
    context: { ...context, accountId: 'not-an-account-id' }
  }));
  await assert.rejects(encryptE2EERecoveryBundle({
    secret, bundle: new Uint8Array(4 * 1024 * 1024 + 1), context
  }));
});


test.skip('identity private keys restore as non-extractable keys with scoped usages', async () => {
  for (const purpose of ['device-agreement', 'device-signing']) {
    const generated = await generateRecoverableIdentityKeyPair(purpose);
    assert.equal(generated.privateKey.extractable, false);
    assert.equal(generated.backupRecord.purpose, purpose);
    const restored = await importRecoverableIdentityPrivateKey(generated.backupRecord);
    assert.equal(restored.extractable, false);
    assert.deepEqual(restored.usages, purpose === 'device-agreement' ? ['deriveBits'] : ['sign']);
  }
  await assert.rejects(importRecoverableIdentityPrivateKey({
    type: 'ec-identity-private-jwk', version: 1, purpose: 'unknown',
    algorithm: 'ECDH', namedCurve: 'P-256', privateJwk: {}
  }));
});

test.skip('conversation keys restore as non-extractable AES-256-GCM keys', async () => {
  const generated = await generateRecoverableConversationKey();
  assert.equal(generated.key.extractable, false);
  assert.equal(generated.backupRecord.raw.length > 0, true);
  const restored = await importRecoverableConversationKey(generated.backupRecord);
  assert.equal(restored.extractable, false);
  assert.deepEqual(restored.usages, ['encrypt', 'decrypt']);
  await assert.rejects(importRecoverableConversationKey({
    ...generated.backupRecord, length: 128
  }));
});
