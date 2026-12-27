/*
 * FreeUpper private text sender-authentication primitives.
 *
 * This is a cryptographic primitive only. A signature is meaningful only when
 * signingPublicKeyJwk has been authenticated by the trusted-device registry.
 * The current E2EE device registry publishes ECDH keys only, so these helpers
 * MUST NOT be treated as production sender authentication until a separately
 * authenticated ECDSA key is registered, approved, rotated and revoked.
 */
const VERSION = 1;
const encoder = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function subtleApi() {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is required');
  return globalThis.crypto.subtle;
}
function assertContext(context) {
  if (!context || !UUID.test(context.conversationId || '') ||
      !UUID.test(context.messageId || '') || !UUID.test(context.senderId || '')) {
    throw new TypeError('A valid conversation, message and sender identity are required');
  }
}
function assertSigningPrivateKey(key) {
  if (!key || key.type !== 'private' || key.extractable !== false ||
      key.algorithm?.name !== 'ECDSA' || key.algorithm?.namedCurve !== 'P-256' ||
      !key.usages?.includes('sign')) {
    throw new TypeError('A non-extractable P-256 ECDSA signing key is required');
  }
}
function assertSigningPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || 'd' in jwk) {
    throw new TypeError('A public P-256 ECDSA JWK is required');
  }
}
// The ephemeral public JWK must be serialized in one fixed shape. Signing the
// raw exportKey('jwk') object is not stable: browsers order its members
// differently, and Postgres jsonb reorders object keys again on storage, so a
// signature made before insert never verified against the row read back.
function canonicalEphemeralPublicKey(jwk) {
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || 'd' in jwk) {
    throw new TypeError('Invalid encrypted message key envelope');
  }
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}
// Payloads signed before canonicalization embedded the raw exported JWK in
// whatever member order the sender's browser produced. Verification retries
// those orderings (same key material, so the signature still binds the exact
// ephemeral key) so already-stored messages remain readable.
const LEGACY_EPHEMERAL_ORDERS = [
  ['kty', 'use', 'key_ops', 'alg', 'ext', 'crv', 'x', 'y'],
  ['key_ops', 'ext', 'kty', 'x', 'y', 'crv'],
  ['kty', 'crv', 'x', 'y'],
  ['crv', 'ext', 'key_ops', 'kty', 'x', 'y']
];
function legacyEphemeralPublicKey(jwk, order) {
  canonicalEphemeralPublicKey(jwk);
  const out = {};
  for (const key of order) if (key in jwk) out[key] = jwk[key];
  for (const key of Object.keys(jwk)) if (!(key in out)) out[key] = jwk[key];
  return out;
}
function canonicalPayload(payload, context, ephemeralForm = canonicalEphemeralPublicKey) {
  assertContext(context);
  if (!payload || payload.version !== VERSION || payload.algorithm !== 'A256GCM' ||
      typeof payload.nonce !== 'string' || typeof payload.ciphertext !== 'string' ||
      !Array.isArray(payload.keyEnvelopes) || payload.keyEnvelopes.length < 1 ||
      payload.keyEnvelopes.length > 100) {
    throw new TypeError('Invalid encrypted private-message payload');
  }
  const envelopes = payload.keyEnvelopes.map(item => {
    if (!item || typeof item.accountId !== 'string' || typeof item.deviceId !== 'string' ||
        !Number.isSafeInteger(item.keyVersion) || typeof item.fingerprint !== 'string' ||
        typeof item.ephemeralPublicKey !== 'object' || typeof item.salt !== 'string' ||
        typeof item.nonce !== 'string' || typeof item.wrappedKey !== 'string') {
      throw new TypeError('Invalid encrypted message key envelope');
    }
    return {
      accountId: item.accountId, deviceId: item.deviceId, keyVersion: item.keyVersion,
      fingerprint: item.fingerprint, ephemeralPublicKey: ephemeralForm(item.ephemeralPublicKey),
      salt: item.salt, nonce: item.nonce, wrappedKey: item.wrappedKey
    };
  }).sort((a, b) => (a.accountId + ':' + a.deviceId).localeCompare(b.accountId + ':' + b.deviceId));
  return encoder.encode(JSON.stringify({
    domain: 'freeupper-private-text-signature-v1',
    conversationId: context.conversationId, messageId: context.messageId,
    senderId: context.senderId, version: payload.version, algorithm: payload.algorithm,
    nonce: payload.nonce, ciphertext: payload.ciphertext, keyEnvelopes: envelopes
  }));
}

export async function generatePrivateTextSigningKeyPair() {
  const pair = await subtleApi().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  if (pair.privateKey.extractable !== false) throw new Error('Signing private key must be non-extractable');
  const publicKeyJwk = await subtleApi().exportKey('jwk', pair.publicKey);
  assertSigningPublicJwk(publicKeyJwk);
  return { privateKey: pair.privateKey, publicKeyJwk };
}

export async function signPrivateTextPayload(payload, context, privateKey) {
  assertSigningPrivateKey(privateKey);
  const bytes = canonicalPayload(payload, context);
  const signature = await subtleApi().sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes);
  return { algorithm: 'ES256', signature: toBase64Url(new Uint8Array(signature)) };
}

export async function verifyPrivateTextPayload(payload, context, signature, signingPublicKeyJwk) {
  if (!signature || signature.algorithm !== 'ES256' ||
      typeof signature.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{80,100}$/.test(signature.signature)) return false;
  assertSigningPublicJwk(signingPublicKeyJwk);
  const padded = signature.signature.replaceAll('-', '+').replaceAll('_', '/') +
    '='.repeat((4 - signature.signature.length % 4) % 4);
  const raw = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  const publicKey = await subtleApi().importKey('jwk', signingPublicKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const forms = [canonicalEphemeralPublicKey,
    ...LEGACY_EPHEMERAL_ORDERS.map(order => jwk => legacyEphemeralPublicKey(jwk, order)),
    jwk => { canonicalEphemeralPublicKey(jwk); return jwk; }];
  const seen = new Set();
  const tryForm = async form => {
    const bytes = canonicalPayload(payload, context, form);
    const key = new TextDecoder().decode(bytes);
    if (seen.has(key)) return false;
    seen.add(key);
    return subtleApi().verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, raw, bytes);
  };
  for (const form of forms) if (await tryForm(form)) return true;
  // Safari's exportKey('jwk') member order is none of the known orderings
  // above, so pre-canonicalization messages from Safari still failed. As a
  // last resort try every permutation of the members present (at most 6
  // members, 720 orders, early exit). Every form carries identical key
  // material, so the signature still binds the exact ephemeral key; only
  // the serialization order varies. The same order applies to every
  // envelope, matching how one browser exported them all.
  const members = [...new Set((payload.keyEnvelopes || [])
    .flatMap(item => Object.keys(item?.ephemeralPublicKey || {})))];
  if (members.length > 1 && members.length <= 6) {
    for (const order of permutations(members)) {
      if (await tryForm(jwk => legacyEphemeralPublicKey(jwk, order))) return true;
    }
  }
  return false;
}

// Group payloads (version 2) carry no per-device envelopes, so the signed
// form is a fixed canonical JSON object binding the ciphertext to its
// conversation, message, sender and key epoch.
function canonicalGroupPayload(payload, context) {
  assertContext(context);
  if (!payload || payload.version !== 2 || payload.algorithm !== 'A256GCM' ||
      !Number.isSafeInteger(payload.epoch) || payload.epoch < 1 ||
      typeof payload.nonce !== 'string' || typeof payload.ciphertext !== 'string') {
    throw new TypeError('Invalid encrypted group-message payload');
  }
  return encoder.encode(JSON.stringify({
    domain: 'freeupper-group-text-signature-v2',
    conversationId: context.conversationId, messageId: context.messageId,
    senderId: context.senderId, version: payload.version, algorithm: payload.algorithm,
    epoch: payload.epoch, nonce: payload.nonce, ciphertext: payload.ciphertext
  }));
}

export async function signGroupTextPayload(payload, context, privateKey) {
  assertSigningPrivateKey(privateKey);
  const bytes = canonicalGroupPayload(payload, context);
  const signature = await subtleApi().sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes);
  return { algorithm: 'ES256', signature: toBase64Url(new Uint8Array(signature)) };
}

export async function verifyGroupTextPayload(payload, context, signature, signingPublicKeyJwk) {
  if (!signature || signature.algorithm !== 'ES256' ||
      typeof signature.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{80,100}$/.test(signature.signature)) return false;
  assertSigningPublicJwk(signingPublicKeyJwk);
  const bytes = canonicalGroupPayload(payload, context);
  const padded = signature.signature.replaceAll('-', '+').replaceAll('_', '/') +
    '='.repeat((4 - signature.signature.length % 4) % 4);
  const raw = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  const publicKey = await subtleApi().importKey('jwk', signingPublicKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return subtleApi().verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, raw, bytes);
}

function* permutations(items) {
  if (items.length <= 1) { yield items; return; }
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) yield [items[i], ...tail];
  }
}
function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
