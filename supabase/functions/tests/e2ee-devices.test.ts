import { createE2EEDevicesHandler } from "../e2ee-devices/handler.js";
import { createDeviceProofOfPossession, fingerprintDevicePublicKey } from "../../../chat-private-media-device-proof.js";
import { generateDeviceSigningKeyPair, createDeviceSigningProof } from "../../../chat-private-device-signing.js";

const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";
const DEVICE_A = "device_identifier_00000001";
const DEVICE_B = "device_identifier_00000002";
const now = () => Math.floor(Date.now() / 1000);
const b64url = (value: string) => btoa(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const tokenSessions = new Map<string, { userId: string; createdAt: number }>();
const token = (authTime = now(), userId = ACCOUNT_A) => {
  const sessionId = crypto.randomUUID();
  tokenSessions.set(sessionId, { userId, createdAt: authTime });
  return "header." + b64url(JSON.stringify({
    sub: userId, session_id: sessionId, auth_time: authTime, nonce: crypto.randomUUID()
  })) + ".signature";
};
const verifiedUser = (id = ACCOUNT_A) => ({ id, is_anonymous: false, email_confirmed_at: new Date().toISOString() });
const assert = (condition: unknown, message = "assertion failed") => { if (!condition) throw new Error(message); };
const equal = (actual: unknown, expected: unknown, message = "values differ") => {
  if (actual !== expected) throw new Error(message + ": expected " + String(expected) + ", got " + String(actual));
};
async function json(response: Response) { return await response.json(); }

function harness(users: Record<string, any>) {
  const state: any = { users, challenges: [], consumed: new Set<string>(), devices: [], conversations: [], rpcCalls: [], sequence: 1, tables: { e2ee_auto_backup_current: [], e2ee_auto_backup_snapshots: [], e2ee_recovery_authorities: [] }, restoreAttempts: 0 };
  const env = new Map([["SUPABASE_URL", "https://unit.test"], ["SUPABASE_ANON_KEY", "anon-key"], ["SUPABASE_SERVICE_ROLE_KEY", "service-key"]]);
  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const neqFilters: Record<string, unknown> = {};
      const ltFilters: Record<string, number> = {};
      const inFilters: Record<string, unknown[]> = {};
      let orderKey: string | null = null, orderAsc = true, limitCount: number | null = null, deleting = false;
      const sourceRows = () => state.tables[table] ??
        (table === "conversations" ? state.conversations :
         table === "e2ee_device_challenges" ? state.challenges : state.devices);
      const matching = () => {
        let rows = sourceRows().filter((item: any) =>
          Object.entries(filters).every(([k,v]) => item[k] === v) &&
          Object.entries(neqFilters).every(([k,v]) => item[k] !== v) &&
          Object.entries(ltFilters).every(([k,v]) => item[k] < v) &&
          Object.entries(inFilters).every(([k,values]) => values.includes(item[k])));
        if (orderKey) rows = [...rows].sort((a: any, b: any) =>
          (a[orderKey!] < b[orderKey!] ? -1 : 1) * (orderAsc ? 1 : -1));
        if (limitCount != null) rows = rows.slice(0, limitCount);
        return rows;
      };
      const query: any = {
        select() { return query; },
        eq(key: string, value: unknown) { filters[key] = value; return query; },
        neq(key: string, value: unknown) { neqFilters[key] = value; return query; },
        lt(key: string, value: number) { ltFilters[key] = value; return query; },
        delete() { deleting = true; return query; },
        in(key: string, values: unknown[]) { inFilters[key] = values; return query; },
        maybeSingle() {
          return Promise.resolve({ data: matching()[0] || null, error: null });
        },
        order(key: string, opts?: any) { orderKey = key; orderAsc = opts?.ascending !== false; return query; },
        limit(count: number) { limitCount = count; return query; },
        then(resolve: any, reject: any) {
          const rows = matching();
          if (deleting && state.tables[table])
            state.tables[table] = state.tables[table].filter((row: any) => !rows.includes(row));
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        }
      };
      return query;
    },
    async rpc(name: string, args: any) {
      state.rpcCalls.push({ name, args });
      if (name === "e2ee_is_recent_auth_session") {
        const session = tokenSessions.get(args.p_session_id);
        const current = now();
        return { data: !!session && session.userId === args.p_user_id &&
          session.createdAt >= current - args.p_max_age_seconds && session.createdAt <= current + 30, error: null };
      }
      if (name === "is_blocked_between") return { data: false, error: null };
      if (name === "e2ee_create_device_signing_challenge") {
        const row = { id: "00000000-0000-4000-8000-" + String(state.sequence++).padStart(12, "0"),
          account_id: args.p_account_id, device_id: args.p_device_id, action: args.p_action,
          target_device_id: args.p_target_device_id, nonce: args.p_nonce,
          server_private_jwk: args.p_server_private_jwk, server_public_jwk: args.p_server_public_jwk,
          candidate_public_jwk: args.p_candidate_public_key_jwk, candidate_fingerprint: args.p_candidate_fingerprint,
          candidate_signing_public_key_jwk: args.p_candidate_signing_public_key_jwk,
          candidate_signing_fingerprint: args.p_candidate_signing_fingerprint,
          signing_public_key_jwk: args.p_candidate_signing_public_key_jwk,
          signing_fingerprint: args.p_candidate_signing_fingerprint,
          expires_at: args.p_expires_at, consumed_at: null };
        state.challenges.push(row);
        return { data: [row], error: null };
      }
      if (name === "e2ee_consume_device_challenges") {
        const rows = args.p_challenge_ids.map((id: string) => state.challenges.find((row: any) =>
          row.id === id && row.account_id === args.p_account_id && !state.consumed.has(id) &&
          new Date(row.expires_at).getTime() > Date.now()));
        if (rows.some((row: any) => !row)) return { data: null, error: new Error("challenge unavailable") };
        // Atomic mock: mark synchronously before yielding to concurrent requests.
        for (const row of rows) state.consumed.add(row.id);
        return { data: rows, error: null };
      }
      if (name === "e2ee_register_device_bound") { state.registered = (state.registered || 0) + 1; return { data: "trusted", error: null }; }
      if (name === "e2ee_approve_device_bound" || name === "e2ee_revoke_device_bound" || name === "e2ee_bind_device_signing_key") {
        state.trustChanges = (state.trustChanges || 0) + 1; return { data: true, error: null };
      }
      if (name === "e2ee_rotate_device_keys_bound") return { data: 2, error: null };
      if (name === "e2ee_store_auto_backup") {
        if (args.p_envelope.snapshotVersion === 99)
          return { data: null, error: new Error("auto_backup_stale: snapshot version is not newer") };
        if (args.p_envelope.snapshotVersion === 98)
          return { data: null, error: new Error("auto_backup_empty: empty snapshot") };
        state.tables.e2ee_auto_backup_snapshots.push({
          account_id: args.p_account_id, backup_id: args.p_backup_id,
          key_version: args.p_key_version,
          snapshot_version: args.p_envelope.snapshotVersion,
          writer_device_id: args.p_envelope.writerDeviceId,
          envelope: args.p_envelope, message_key_count: args.p_message_key_count,
          group_key_count: args.p_group_key_count,
          created_at: new Date().toISOString() });
        if (args.p_flip_pointer) {
          state.tables.e2ee_auto_backup_current = [{
            account_id: args.p_account_id, backup_id: args.p_backup_id,
            key_version: args.p_key_version,
            snapshot_version: args.p_envelope.snapshotVersion,
            writer_device_id: args.p_envelope.writerDeviceId,
            message_key_count: args.p_message_key_count,
            group_key_count: args.p_group_key_count,
            updated_at: new Date().toISOString() }];
        }
        return { data: true, error: null };
      }
      if (name === "e2ee_flip_auto_backup_pointer") return { data: true, error: null };
      if (name === "e2ee_record_recovery_restore_attempt") {
        state.restoreAttempts++;
        return { data: { allowed: state.restoreAttempts <= 10,
          attempts: state.restoreAttempts, retry_after_seconds: 0 }, error: null };
      }
      throw new Error("Unexpected RPC " + name);
    }
  };
  const createClient = (_url: string, key: string) => key === "anon-key"
    ? { auth: { getUser: async (accessToken: string) => state.users[accessToken]
        ? { data: { user: state.users[accessToken] }, error: null }
        : { data: { user: null }, error: new Error("invalid token") } } }
    : db;
  const handler = createE2EEDevicesHandler({ createClient, env: { get: (key: string) => env.get(key) }, logger: { error() {}, warn() {}, info() {}, debug() {} } as unknown as Console });
  const request = (accessToken: string | null, body: unknown, method = "POST") => new Request("https://unit.test/functions/v1/e2ee-devices", {
    method, headers: { ...(accessToken ? { Authorization: "Bearer " + accessToken } : {}), "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {})
  });
  return { state, handler, request };
}

async function makeDevice() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const privateKey = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const signing = await generateDeviceSigningKeyPair();
  return { privateKey, publicKeyJwk, fingerprint: await fingerprintDevicePublicKey(publicKeyJwk), signing };
}
async function registerChallenge(h: any, accessToken: string, device?: any) {
  device ??= await makeDevice();
  const response = await h.handler(h.request(accessToken, { action: "challenge", operation: "register",
    deviceId: DEVICE_A, publicKeyJwk: device.publicKeyJwk, fingerprint: device.fingerprint,
    signingPublicKeyJwk: device.signing.publicKeyJwk }));
  return { response, body: await json(response), device };
}
async function proofFor(device: any, challenge: any) {
  const proof: any = await createDeviceProofOfPossession({ privateKey: device.privateKey, challenge });
  proof.signingProof = await createDeviceSigningProof({ privateKey: device.signing.privateKey,
    publicKeyJwk: device.signing.publicKeyJwk, challenge });
  return proof;
}

Deno.test("unauthenticated, invalid and anonymous sessions are rejected; reads need only authentication", async () => {
  const valid = token(), invalid = "invalid-token", anonymous = token(), unverified = token();
  const stale = token(now() - 601), future = token(now() + 32);
  const h = harness({ [valid]: verifiedUser(), [anonymous]: { ...verifiedUser(), is_anonymous: true },
    [unverified]: { id: ACCOUNT_A, is_anonymous: false }, [stale]: verifiedUser(), [future]: verifiedUser() });
  equal((await h.handler(h.request(null, { action: "list" }))).status, 401);
  equal((await h.handler(h.request(invalid, { action: "list" }))).status, 401);
  equal((await h.handler(h.request(anonymous, { action: "list" }))).status, 401);
  // Default E2EE: provisioning and reads work mid-session, so unverified and
  // stale sessions can still list devices; no recent-auth RPC is consulted.
  equal((await h.handler(h.request(unverified, { action: "list" }))).status, 200);
  equal((await h.handler(h.request(stale, { action: "list" }))).status, 200);
  equal((await h.handler(h.request(future, { action: "list" }))).status, 200);
  equal(h.state.rpcCalls.filter((call: any) => call.name === "e2ee_is_recent_auth_session").length, 0);
});

Deno.test("registration challenge is scoped to the verified account and validates public-key fingerprint", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  const result = await registerChallenge(h, accessToken);
  equal(result.response.status, 200);
  equal(result.body.challenge.accountId, ACCOUNT_A);
  const challengeCall = h.state.rpcCalls.find((call: any) => call.name === "e2ee_create_device_signing_challenge");
  equal(challengeCall.args.p_account_id, ACCOUNT_A);
  const bad = await h.handler(h.request(accessToken, { action: "challenge", operation: "register",
    deviceId: DEVICE_B, publicKeyJwk: result.device.publicKeyJwk, fingerprint: "0".repeat(64) }));
  equal(bad.status, 400);
  equal(h.state.challenges.length, 1);
});

Deno.test("invalid proof does not consume its challenge; valid proof succeeds once and replay is rejected", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser() });
  const { body, device } = await registerChallenge(h, accessToken);
  const invalid = { challengeId: body.challenge.challengeId, proof: "A".repeat(43), signingProof: { challengeId: body.challenge.challengeId, signingFingerprint: device.signing.fingerprint, signature: "A".repeat(86) } };
  equal((await h.handler(h.request(accessToken, { action: "verify", proofs: [invalid] }))).status, 403);
  equal(h.state.consumed.size, 0);
  const valid = await proofFor(device, body.challenge);
  equal((await h.handler(h.request(accessToken, { action: "verify", proofs: [valid] }))).status, 200);
  equal((await h.handler(h.request(accessToken, { action: "verify", proofs: [valid] }))).status, 400);
  equal(h.state.registered, 1);
  equal(h.state.consumed.size, 1);
});

Deno.test("two simultaneous requests cannot register the same device from one challenge", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser() });
  const { body, device } = await registerChallenge(h, accessToken);
  const proof = await proofFor(device, body.challenge);
  const payload = { action: "verify", proofs: [proof] };
  const responses = await Promise.all([h.handler(h.request(accessToken, payload)), h.handler(h.request(accessToken, payload))]);
  const statuses = responses.map((response: Response) => response.status).sort();
  equal(statuses[0], 200);
  equal(statuses[1], 400);
  equal(h.state.registered, 1);
});

Deno.test("a challenge created for one account cannot be verified by another account", async () => {
  const tokenA = token(now(), ACCOUNT_A), tokenB = token(now(), ACCOUNT_B);
  const h = harness({ [tokenA]: verifiedUser(ACCOUNT_A), [tokenB]: verifiedUser(ACCOUNT_B) });
  const { body } = await registerChallenge(h, tokenA);
  const response = await h.handler(h.request(tokenB, { action: "verify",
    proofs: [{ challengeId: body.challenge.challengeId, proof: "A".repeat(43), signingProof: { challengeId: body.challenge.challengeId, signingFingerprint: "0".repeat(64), signature: "A".repeat(86) } }] }));
  equal(response.status, 409);
  equal(h.state.registered || 0, 0);
  equal(h.state.rpcCalls.some((call: any) => call.name === "e2ee_consume_device_challenges"), false);
  equal(h.state.consumed.size, 0);
});

Deno.test("trusted-device approval requires a trusted actor and is account-scoped", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  const actor = await makeDevice();
  h.state.devices.push({ account_id: ACCOUNT_A, device_id: DEVICE_A, status: "trusted",
    public_key_jwk: actor.publicKeyJwk, fingerprint: actor.fingerprint,
    signing_public_key_jwk: actor.signing.publicKeyJwk, signing_fingerprint: actor.signing.fingerprint });
  h.state.devices.push({ account_id: ACCOUNT_A, device_id: DEVICE_B, status: "pending" });
  const challengeResponse = await h.handler(h.request(accessToken, { action: "challenge", operation: "approve",
    deviceId: DEVICE_A, targetDeviceId: DEVICE_B }));
  equal(challengeResponse.status, 200);
  const challengeBody = await json(challengeResponse);
  const proof = await proofFor(actor, challengeBody.challenge);
  equal((await h.handler(h.request(accessToken, { action: "verify", proofs: [proof] }))).status, 200);
  equal(h.state.trustChanges, 1);
  equal(h.state.rpcCalls.find((call: any) => call.name === "e2ee_approve_device_bound").args.p_account_id, ACCOUNT_A);
});

Deno.test("untrusted device cannot mint approval challenges", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser() });
  const response = await h.handler(h.request(accessToken, { action: "challenge", operation: "approve",
    deviceId: DEVICE_A, targetDeviceId: DEVICE_B }));
  equal(response.status, 403);
  equal(h.state.challenges.length, 0);
});

Deno.test("conversation device lookup returns only both participants' trusted devices", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  h.state.conversations.push({ id: "33333333-3333-4333-8333-333333333333",
    user1_id: ACCOUNT_A, user2_id: ACCOUNT_B, is_group: false, is_note: false });
  const a = await makeDevice(), b = await makeDevice();
  h.state.devices.push(
    { account_id: ACCOUNT_A, device_id: DEVICE_A, public_key_jwk: a.publicKeyJwk,
      fingerprint: a.fingerprint, signing_public_key_jwk: a.signing.publicKeyJwk,
      signing_fingerprint: a.signing.fingerprint, key_version: 1, status: "trusted" },
    { account_id: ACCOUNT_A, device_id: "device_identifier_00000003",
      public_key_jwk: a.publicKeyJwk, fingerprint: a.fingerprint, key_version: 1, status: "pending" },
    { account_id: ACCOUNT_B, device_id: DEVICE_B, public_key_jwk: b.publicKeyJwk,
      fingerprint: b.fingerprint, signing_public_key_jwk: b.signing.publicKeyJwk,
      signing_fingerprint: b.signing.fingerprint, key_version: 2, status: "trusted" }
  );
  const response = await h.handler(h.request(accessToken, { action: "conversation-devices",
    conversationId: "33333333-3333-4333-8333-333333333333" }));
  equal(response.status, 200);
  const body = await json(response);
  equal(body.devices.length, 2);
  assert(body.devices.some((item: any) => item.account_id === ACCOUNT_A && item.device_id === DEVICE_A));
  assert(body.devices.some((item: any) => item.account_id === ACCOUNT_B && item.device_id === DEVICE_B));
  assert(body.devices.every((item: any) => item.status === "trusted"));
});

Deno.test("conversation device lookup rejects groups, non-members and blocked conversations", async () => {
  const accessToken = token(), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  const conversationId = "33333333-3333-4333-8333-333333333333";
  h.state.conversations.push({ id: conversationId, user1_id: ACCOUNT_B, user2_id: "55555555-5555-4555-8555-555555555555",
    is_group: false, is_note: false });
  equal((await h.handler(h.request(accessToken, { action: "conversation-devices", conversationId }))).status, 404);
  h.state.conversations[0].user1_id = ACCOUNT_A;
  h.state.conversations[0].is_group = true;
  equal((await h.handler(h.request(accessToken, { action: "conversation-devices", conversationId }))).status, 404);
  h.state.conversations[0].is_group = false;
  h.state.conversations[0].user2_id = ACCOUNT_B;
  // The caller has no valid device of their own yet: fail closed.
  equal((await h.handler(h.request(accessToken, { action: "conversation-devices", conversationId }))).status, 409);
});

Deno.test("trust mutations require verified recent auth; registration does not", async () => {
  const stale = token(now() - 601), unverified = token();
  const h = harness({ [stale]: verifiedUser(), [unverified]: { id: ACCOUNT_A, is_anonymous: false } });
  equal((await h.handler(h.request(stale, { action: "challenge", operation: "approve",
    deviceId: DEVICE_A, targetDeviceId: DEVICE_B }))).status, 401);
  equal((await h.handler(h.request(unverified, { action: "challenge", operation: "approve",
    deviceId: DEVICE_A, targetDeviceId: DEVICE_B }))).status, 403);
  equal((await h.handler(h.request(stale, { action: "device-trust-reset", deviceId: DEVICE_A }))).status, 401);
  equal((await h.handler(h.request(stale, { action: "recovery-backup-delete",
    backupId: "33333333-3333-4333-8333-333333333333" }))).status, 401);
  // Invisible provisioning mid-session: stale session may still register.
  const registered = await registerChallenge(h, stale);
  equal(registered.response.status, 200);
});

Deno.test("consent-conversation is a stub returning enabled for a 1:1 participant", async () => {
  const accessToken = token(now() - 601), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  const conversationId = "33333333-3333-4333-8333-333333333333";
  h.state.conversations.push({ id: conversationId, user1_id: ACCOUNT_A, user2_id: ACCOUNT_B,
    is_group: false, is_note: false });
  const response = await h.handler(h.request(accessToken, { action: "consent-conversation", conversationId }));
  equal(response.status, 200);
  equal((await json(response)).enabled, true);
  h.state.conversations[0].user1_id = ACCOUNT_B;
  h.state.conversations[0].user2_id = "55555555-5555-4555-8555-555555555555";
  equal((await h.handler(h.request(accessToken, { action: "consent-conversation", conversationId }))).status, 404);
});

Deno.test("conversation-devices succeeds when the peer has no device yet", async () => {
  const accessToken = token(now() - 601), h = harness({ [accessToken]: verifiedUser(ACCOUNT_A) });
  const conversationId = "33333333-3333-4333-8333-333333333333";
  h.state.conversations.push({ id: conversationId, user1_id: ACCOUNT_A, user2_id: ACCOUNT_B,
    is_group: false, is_note: false });
  const a = await makeDevice();
  h.state.devices.push(
    { account_id: ACCOUNT_A, device_id: DEVICE_A, public_key_jwk: a.publicKeyJwk,
      fingerprint: a.fingerprint, signing_public_key_jwk: a.signing.publicKeyJwk,
      signing_fingerprint: a.signing.fingerprint, key_version: 1, status: "trusted" },
    // Legacy trusted row without a signing binding is filtered, not fatal.
    { account_id: ACCOUNT_B, device_id: DEVICE_B, public_key_jwk: a.publicKeyJwk,
      fingerprint: a.fingerprint, key_version: 1, status: "trusted" }
  );
  const response = await h.handler(h.request(accessToken, { action: "conversation-devices", conversationId }));
  equal(response.status, 200);
  const body = await json(response);
  equal(body.devices.length, 1);
  equal(body.peerHasDevice, false);
});

Deno.test("auto-backup actions accept only opaque envelopes and gate trust writes", async () => {
  const accessToken = token(), stale = token(now() - 601);
  const h = harness({ [accessToken]: verifiedUser(ACCOUNT_A), [stale]: verifiedUser(ACCOUNT_A) });
  const backupId = "44444444-4444-4444-8444-444444444444";
  const envelope = (overrides: any = {}) => ({
    format: "freeupper-e2ee-backup", version: 2, accountId: ACCOUNT_A, backupId,
    keyVersion: 1, snapshotVersion: 1, writerDeviceId: DEVICE_A,
    messageKeyCount: 2, groupKeyCount: 1,
    kdf: "PBKDF2-HMAC-SHA-256", kdfIterations: 600000, cipher: "AES-256-GCM",
    salt: "A".repeat(43), nonce: "B".repeat(16), ciphertext: "opaque-ciphertext",
    ...overrides
  });
  const put = (tok: string, env: any) => h.handler(h.request(tok, {
    action: "auto-backup-put", backupId, keyVersion: 1, envelope: env,
    checksum: "a".repeat(64), flipPointer: true,
    messageKeyCount: env.messageKeyCount, groupKeyCount: env.groupKeyCount
  }));
  // Recent-auth gate: a stale session cannot write a backup.
  equal((await put(stale, envelope())).status, 401);
  // Account substitution and smuggled plaintext fields are rejected.
  equal((await put(accessToken, envelope({ accountId: ACCOUNT_B }))).status, 400);
  equal((await put(accessToken, envelope({ plaintext: "secret" }))).status, 400);
  equal((await put(accessToken, envelope({ kdfIterations: 1000 }))).status, 400);
  const stored = await put(accessToken, envelope());
  equal(stored.status, 200);
  const rpcArgs = JSON.stringify(h.state.rpcCalls.filter(
    (call: any) => call.name === "e2ee_store_auto_backup"));
  assert(!rpcArgs.includes("recoveryCode") && !rpcArgs.includes("plaintext"),
    "handler must never forward a code or plaintext");
  // Stale snapshot version maps to a typed 409.
  const stalePut = await put(accessToken, envelope({ snapshotVersion: 99 }));
  equal(stalePut.status, 409);
  equal((await json(stalePut)).code, "auto_backup_stale");
  const emptyPut = await put(accessToken, envelope({
    snapshotVersion: 98, messageKeyCount: 0, groupKeyCount: 0 }));
  equal(emptyPut.status, 409);
  equal((await json(emptyPut)).code, "auto_backup_empty");
  // Status + get expose only envelope metadata/ciphertext for the owner.
  const status = await json(await h.handler(h.request(accessToken, { action: "auto-backup-status" })));
  equal(status.hasBackup, true);
  equal(status.snapshotVersion, 1);
  const got = await json(await h.handler(h.request(accessToken, { action: "auto-backup-get" })));
  equal(got.current.envelope.ciphertext, "opaque-ciphertext");
  equal(got.previous, null);
  equal(got.versions.length, 1);
  equal(status.messageKeyCount, 2);
  // Restore attempts are counted server-side; the code is never sent.
  const attempt = await json(await h.handler(h.request(accessToken, { action: "recovery-restore-attempt" })));
  equal(attempt.allowed, true);
  equal((await h.handler(h.request(stale, { action: "recovery-restore-attempt" }))).status, 401);
});
