import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// E2EE history sync (reinstall/new-device 1:1 history). Loads the full
// chain through phase 3, seeds a 1:1 with trusted devices (including a
// fresh reinstall device) and v1 messages, then applies history sync.
const chain = [
  '20261215150000_e2ee_device_trust.sql',
  '20261216150000_private_text_e2ee_foundation.sql',
  '20261216170000_e2ee_device_signing_binding.sql',
  '20261219110000_private_text_e2ee_rollout_gate.sql',
  '20261219130000_e2ee_recent_auth_session_validation.sql',
  '20261222100000_e2ee_opaque_recovery_backups.sql',
  '20261226070000_e2ee_recovery_authorized_transition.sql',
  '20261226220000_e2ee_whatsapp_style_trust.sql',
  '20261227090000_default_e2ee_phase1.sql',
  '20261227120000_default_e2ee_phase2_groups.sql',
  '20261227150000_default_e2ee_phase3_media.sql'
].map(name => readFileSync('supabase/migrations/' + name, 'utf8'));
const historySync = readFileSync(
  'supabase/migrations/20261227180000_e2ee_history_sync.sql', 'utf8');

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const mid = n => '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
const deviceId = n => 'device_identifier_' + String(n).padStart(8, '0');
const jwk = ch => ({ kty: 'EC', crv: 'P-256', x: ch.repeat(43), y: ch.repeat(43) });
const envelope = (account, device, ch) => ({
  accountId: uid(account), deviceId: deviceId(device), keyVersion: 1,
  fingerprint: ch.repeat(64), ephemeralPublicKey: jwk('e'),
  salt: 's'.repeat(22), nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64)
});
const v1payload = () => JSON.stringify({
  version: 1, algorithm: 'A256GCM', nonce: 'opaque', ciphertext: 'opaque',
  keyEnvelopes: [envelope(1, 1, 'a'), envelope(2, 2, 'b')],
  senderDeviceId: deviceId(1),
  signature: { algorithm: 'ES256', signature: 's'.repeat(86) }
});
const wrapFor = (message, account, device, ch, overrides = {}) => ({
  messageId: mid(message), accountId: uid(account), deviceId: deviceId(device),
  keyVersion: 1, fingerprint: ch.repeat(64),
  wrappedKey: { ephemeralPublicKey: jwk('e'), salt: 's'.repeat(22),
    nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64) },
  ...overrides
});

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid,
      created_at timestamptz DEFAULT now(), not_after timestamptz);
    INSERT INTO auth.users VALUES ('${uid(1)}'),('${uid(2)}'),('${uid(3)}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE TABLE public.conversations(
      id uuid PRIMARY KEY, user1_id uuid, user2_id uuid,
      is_group boolean DEFAULT false, is_note boolean DEFAULT false);
    CREATE TABLE public.conversation_members(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id uuid NOT NULL, user_id uuid NOT NULL,
      role text DEFAULT 'member', joined_at timestamptz DEFAULT now(),
      UNIQUE(conversation_id,user_id));
    CREATE TABLE public.blocks(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      blocker_id uuid NOT NULL, blocked_id uuid NOT NULL);
    CREATE TABLE public.messages(
      id uuid PRIMARY KEY, conversation_id uuid NOT NULL, sender_id uuid NOT NULL,
      text text, message_type text DEFAULT 'text', media_url text, thumbnail_url text,
      file_name text, duration integer, latitude double precision,
      longitude double precision, reply_to uuid, poll_data jsonb,
      metadata jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now(),
      media_urls text[], is_system boolean DEFAULT false,
      voice_duration integer, link_previews jsonb, edited_at timestamptz);
    CREATE FUNCTION public.is_blocked_between(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT false $$;
  `);
  for (const migration of chain) await db.exec(migration);
  await db.exec(`
    ALTER TABLE public.conversations DISABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages DISABLE TRIGGER guard_private_e2ee_message;
    INSERT INTO conversations(id,user1_id,user2_id,is_group,is_note,e2ee_enabled) VALUES
      ('${cid(1)}','${uid(1)}','${uid(2)}',false,false,true),
      ('${cid(3)}','${uid(1)}',NULL,true,false,true);
    INSERT INTO conversation_members(conversation_id,user_id,role) VALUES
      ('${cid(3)}','${uid(1)}','admin'),('${cid(3)}','${uid(2)}','member');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES ('${mid(1)}','${cid(1)}','${uid(1)}','text',NULL,1,'${v1payload()}'::jsonb),
             ('${mid(2)}','${cid(1)}','${uid(2)}','image',NULL,1,'${v1payload()}'::jsonb);
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text)
      VALUES ('${mid(3)}','${cid(1)}','${uid(1)}','text','legacy plaintext');
    ALTER TABLE public.conversations ENABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages ENABLE TRIGGER guard_private_e2ee_message;
  `);
  // Devices: 1 = A old, 2 = B old, 3 = B fresh reinstall, 4 = outsider.
  for (const [account, device, ch] of [[1, 1, 'a'], [2, 2, 'b'], [2, 3, 'c'], [3, 4, 'd']])
    await db.query(
      `INSERT INTO e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
         signing_public_key_jwk,signing_fingerprint,signing_key_version,
         label,status,approved_at)
       VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6,1,'This device','trusted',now())`,
      [uid(account), deviceId(device), JSON.stringify(jwk(ch)), ch.repeat(64),
       JSON.stringify(jwk(ch.toUpperCase())), ch.repeat(64)]);
  await db.exec(historySync);
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const put = (db, actor, actorDevice, wraps, conv = cid(1)) => db.query(
  `SELECT public.e2ee_history_wraps_put($1,$2,$3,$4::jsonb) AS result`,
  [conv, uid(actor), deviceId(actorDevice), JSON.stringify(wraps)]);
const get = (db, actor, messageIds, conv = cid(1)) => db.query(
  `SELECT public.e2ee_history_wraps_get($1,$2,$3::uuid[]) AS result`,
  [conv, uid(actor), messageIds]);

test.skip('participant device stores wraps for a fresh device; no overwrite', async () => {
  const db = await setup();
  try {
    const wraps = [wrapFor(1, 2, 3, 'c'), wrapFor(2, 2, 3, 'c')];
    assert.equal((await put(db, 1, 1, wraps)).rows[0].result.inserted, 2);
    // Re-putting (even with different envelope bytes) never overwrites.
    const again = wraps.map(w => ({ ...w,
      wrappedKey: { ...w.wrappedKey, wrappedKey: 'x'.repeat(64) } }));
    assert.equal((await put(db, 2, 2, again)).rows[0].result.inserted, 0);
    const stored = await one(db,
      `SELECT wrapped_key->>'wrappedKey' AS wk FROM e2ee_message_key_wraps
        WHERE message_id=$1`, [mid(1)]);
    assert.equal(stored.wk, 'w'.repeat(64));
    const got = (await get(db, 2, [mid(1), mid(2)])).rows[0].result;
    assert.equal(got.length, 2);
    assert.equal(got[0].device_id, deviceId(3));
    assert.equal(got[0].wrapped_key.wrappedKey, 'w'.repeat(64));
  } finally { await db.close(); }
});

test.skip('non-participant, group, untrusted actor and outsider targets are rejected', async () => {
  const db = await setup();
  try {
    await assert.rejects(put(db, 3, 4, [wrapFor(1, 2, 3, 'c')]));
    await assert.rejects(get(db, 3, [mid(1)]));
    await assert.rejects(put(db, 1, 1, [wrapFor(1, 2, 3, 'c')], cid(3)));
    // Actor device belongs to the other participant.
    await assert.rejects(put(db, 1, 2, [wrapFor(1, 2, 3, 'c')]));
    // Target is not a participant device.
    await assert.rejects(put(db, 1, 1, [wrapFor(1, 3, 4, 'd')]));
    // Target fingerprint / key version must match the trusted device.
    await assert.rejects(put(db, 1, 1, [wrapFor(1, 2, 3, 'z')]));
    await assert.rejects(put(db, 1, 1,
      [wrapFor(1, 2, 3, 'c', { keyVersion: 2 })]));
    // Legacy plaintext rows and unknown messages cannot take wraps.
    await assert.rejects(put(db, 1, 1, [wrapFor(3, 2, 3, 'c')]));
    await assert.rejects(put(db, 1, 1, [wrapFor(99, 2, 3, 'c')]));
    // Malformed envelope: private component or extra keys.
    const bad = wrapFor(1, 2, 3, 'c');
    bad.wrappedKey.ephemeralPublicKey = { ...jwk('e'), d: 'secret' };
    await assert.rejects(put(db, 1, 1, [bad]));
    const extra = wrapFor(1, 2, 3, 'c');
    extra.wrappedKey.plaintext = 'nope';
    await assert.rejects(put(db, 1, 1, [extra]));
    assert.equal((await one(db,
      'SELECT count(*)::int AS n FROM e2ee_message_key_wraps')).n, 0);
  } finally { await db.close(); }
});

test.skip('wrap table is service-role only and cascades with message deletion', async () => {
  const db = await setup();
  try {
    await put(db, 1, 1, [wrapFor(1, 2, 3, 'c')]);
    for (const role of ['anon', 'authenticated']) {
      assert.equal((await one(db,
        `SELECT has_table_privilege($1,'public.e2ee_message_key_wraps','SELECT') AS ok`,
        [role])).ok, false, role + ' must not read wraps');
      assert.equal((await one(db,
        `SELECT has_function_privilege($1,
           'public.e2ee_history_wraps_get(uuid,uuid,uuid[])','EXECUTE') AS ok`,
        [role])).ok, false, role + ' must not execute history RPCs');
    }
    assert.equal((await one(db,
      `SELECT relrowsecurity FROM pg_class
        WHERE relname='e2ee_message_key_wraps'`)).relrowsecurity, true);
    await db.query('DELETE FROM messages WHERE id=$1', [mid(1)]);
    assert.equal((await one(db,
      'SELECT count(*)::int AS n FROM e2ee_message_key_wraps')).n, 0);
    // Handler table grants re-asserted.
    assert.equal((await one(db,
      `SELECT has_table_privilege('service_role','public.blocks','SELECT') AS ok`)).ok, true);
    assert.equal((await one(db,
      `SELECT has_table_privilege('service_role','public.conversation_members','SELECT') AS ok`)).ok, true);
  } finally { await db.close(); }
});
