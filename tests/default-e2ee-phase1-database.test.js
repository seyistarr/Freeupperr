import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// Default E2EE phase 1 (1:1 text only). Loads the full E2EE migration chain
// with minimal stubs for the pre-existing app schema, seeds a pre-phase-1
// production-like state, then applies the phase-1 migration.
const chain = [
  '20261215150000_e2ee_device_trust.sql',
  '20261216150000_private_text_e2ee_foundation.sql',
  '20261216170000_e2ee_device_signing_binding.sql',
  '20261219110000_private_text_e2ee_rollout_gate.sql',
  '20261219130000_e2ee_recent_auth_session_validation.sql',
  '20261222100000_e2ee_opaque_recovery_backups.sql',
  '20261226070000_e2ee_recovery_authorized_transition.sql',
  '20261226220000_e2ee_whatsapp_style_trust.sql'
].map(name => readFileSync('supabase/migrations/' + name, 'utf8'));
const phase1 = readFileSync('supabase/migrations/20261227090000_default_e2ee_phase1.sql', 'utf8');

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const mid = n => '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
const device = n => 'device_identifier_' + String(n).padStart(8, '0');
const fp = n => String(n).repeat(64);
const jwk = n => ({ kty: 'EC', crv: 'P-256', x: String(n).repeat(43), y: String(9 - n).repeat(43) });
const payload = envelopes => JSON.stringify({
  version: 1, algorithm: 'A256GCM', ciphertext: 'opaque', nonce: 'opaque',
  keyEnvelopes: Array.from({ length: envelopes }, () => ({}))
});

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid,
      created_at timestamptz DEFAULT now(), not_after timestamptz);
    INSERT INTO auth.users VALUES ('${uid(1)}'),('${uid(2)}'),('${uid(3)}'),
      ('${uid(4)}'),('${uid(5)}'),('${uid(6)}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE TABLE public.conversations(
      id uuid PRIMARY KEY, user1_id uuid, user2_id uuid,
      is_group boolean DEFAULT false, is_note boolean DEFAULT false);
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

  // Seed pre-phase-1 state with guards disabled, as production rows created
  // under the old opt-in model would look.
  await db.exec(`
    ALTER TABLE public.conversations DISABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages DISABLE TRIGGER guard_private_e2ee_message;
    INSERT INTO conversations(id,user1_id,user2_id,is_group,is_note,e2ee_enabled) VALUES
      ('${cid(1)}','${uid(1)}','${uid(2)}',false,false,false),
      ('${cid(2)}','${uid(1)}','${uid(3)}',false,false,true),
      ('${cid(3)}','${uid(1)}',NULL,true,false,false),
      ('${cid(4)}','${uid(1)}','${uid(1)}',false,true,false),
      ('${cid(5)}','${uid(1)}','${uid(1)}',false,false,false),
      ('${cid(6)}','${uid(1)}',NULL,false,false,false);
    INSERT INTO private_e2ee_rollout_allowlist(conversation_id) VALUES ('${cid(2)}');
    INSERT INTO conversation_e2ee_consents(conversation_id,user_id) VALUES
      ('${cid(2)}','${uid(1)}'),('${cid(2)}','${uid(3)}');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text) VALUES
      ('${mid(1)}','${cid(1)}','${uid(1)}','text','legacy plaintext'),
      ('${mid(2)}','${cid(3)}','${uid(1)}','text','group plaintext'),
      ('${mid(3)}','${cid(4)}','${uid(1)}','text','note text');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES ('${mid(4)}','${cid(2)}','${uid(1)}','text',NULL,1,'${payload(2)}'::jsonb);
  `);
  const insertDevice = (account, n, status, bound) => db.query(
    `INSERT INTO e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
       signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,
       approved_at,revoked_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'This device',$8,
       CASE WHEN $8='trusted' THEN now() END,
       CASE WHEN $8='revoked' THEN now() END)`,
    [account, device(n), jwk(1), fp(1),
     bound ? jwk(2) : null, bound ? fp(2) : null, bound ? 1 : null, status]);
  await insertDevice(uid(1), 1, 'trusted', true);
  await insertDevice(uid(1), 2, 'pending', true);   // bound pending: promote
  await insertDevice(uid(1), 3, 'pending', false);  // unbound pending: stays
  await insertDevice(uid(2), 4, 'revoked', true);   // revoked-only account
  await db.exec(`
    ALTER TABLE public.conversations ENABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages ENABLE TRIGGER guard_private_e2ee_message;
  `);
  await db.exec(phase1);
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];

test.skip('registration auto-trusts bound and legacy devices, even with existing or revoked rows', async () => {
  const db = await setup();
  try {
    // Account 1 already has trusted+pending devices; new bound device trusts.
    assert.equal((await one(db,
      'SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7) AS status',
      [uid(1), device(10), jwk(3), fp(3), jwk(4), fp(4), 'New phone'])).status, 'trusted');
    const bound = await one(db,
      'SELECT status, approved_at FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [uid(1), device(10)]);
    assert.equal(bound.status, 'trusted');
    assert.ok(bound.approved_at);
    // Account 2 has only a revoked row; legacy registration still trusts.
    assert.equal((await one(db,
      'SELECT e2ee_register_device($1,$2,$3,$4,$5) AS status',
      [uid(2), device(11), jwk(5), fp(5), 'This device'])).status, 'trusted');
    // Duplicate device IDs are still rejected.
    await assert.rejects(db.query(
      'SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [uid(1), device(10), jwk(3), fp(3), jwk(4), fp(4), 'Again']));
    // Register RPCs are service-role only.
    for (const fn of [
      'public.e2ee_register_device(uuid,text,jsonb,text,text)',
      'public.e2ee_register_device_bound(uuid,text,jsonb,text,jsonb,text,text)'
    ]) {
      assert.equal((await one(db,
        "SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS ok", [fn])).ok, false, fn);
      assert.equal((await one(db,
        "SELECT has_function_privilege('service_role',$1,'EXECUTE') AS ok", [fn])).ok, true, fn);
    }
  } finally { await db.close(); }
});

test.skip('pending bound devices are promoted with audit; unbound pending stays pending', async () => {
  const db = await setup();
  try {
    const promoted = await one(db,
      'SELECT status, approved_at FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [uid(1), device(2)]);
    assert.equal(promoted.status, 'trusted');
    assert.ok(promoted.approved_at);
    const audit = await db.query(
      "SELECT event FROM e2ee_device_audit WHERE account_id=$1 AND target_device_id=$2",
      [uid(1), device(2)]);
    assert.deepEqual(audit.rows.map(row => row.event), ['approved']);
    const unbound = await one(db,
      'SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [uid(1), device(3)]);
    assert.equal(unbound.status, 'pending');
    const unboundAudit = await db.query(
      'SELECT event FROM e2ee_device_audit WHERE account_id=$1 AND target_device_id=$2',
      [uid(1), device(3)]);
    assert.equal(unboundAudit.rows.length, 0);
  } finally { await db.close(); }
});

test.skip('backfill enables existing 1:1 only; new 1:1 auto-enables; group/note creation never breaks', async () => {
  const db = await setup();
  try {
    const flags = {};
    for (const row of (await db.query(
      'SELECT id, e2ee_enabled, e2ee_enabled_at FROM conversations ORDER BY id')).rows)
      flags[row.id] = row;
    assert.equal(flags[cid(1)].e2ee_enabled, true, 'existing 1:1 backfilled');
    assert.ok(flags[cid(1)].e2ee_enabled_at);
    assert.equal(flags[cid(2)].e2ee_enabled, true, 'already enabled stays');
    assert.equal(flags[cid(3)].e2ee_enabled, false, 'group untouched');
    assert.equal(flags[cid(4)].e2ee_enabled, false, 'note untouched');
    assert.equal(flags[cid(5)].e2ee_enabled, false, 'self conversation untouched');
    assert.equal(flags[cid(6)].e2ee_enabled, false, 'missing participant untouched');

    // New 1:1 with the column default (false) auto-enables.
    await db.query('INSERT INTO conversations(id,user1_id,user2_id) VALUES ($1,$2,$3)',
      [cid(10), uid(4), uid(5)]);
    assert.equal((await one(db, 'SELECT e2ee_enabled FROM conversations WHERE id=$1',
      [cid(10)])).e2ee_enabled, true);
    // Group/note creation with the flag set is forced off, not rejected.
    await db.query(
      'INSERT INTO conversations(id,user1_id,is_group,e2ee_enabled) VALUES ($1,$2,true,true)',
      [cid(11), uid(4)]);
    await db.query(
      'INSERT INTO conversations(id,user1_id,user2_id,is_note,e2ee_enabled) VALUES ($1,$2,$2,true,true)',
      [cid(12), uid(4)]);
    assert.equal((await one(db, 'SELECT e2ee_enabled FROM conversations WHERE id=$1',
      [cid(11)])).e2ee_enabled, false);
    assert.equal((await one(db, 'SELECT e2ee_enabled FROM conversations WHERE id=$1',
      [cid(12)])).e2ee_enabled, false);
    // Enabling a group by update, disabling a 1:1, and changing participants
    // of an encrypted conversation are all rejected.
    await assert.rejects(db.query(
      'UPDATE conversations SET e2ee_enabled=true WHERE id=$1', [cid(3)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET e2ee_enabled=false WHERE id=$1', [cid(1)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET user2_id=$2 WHERE id=$1', [cid(1), uid(6)]));
  } finally { await db.close(); }
});

test.skip('message guard: 1:1 text must be encrypted; media/group/note keep existing paths', async () => {
  const db = await setup();
  try {
    const insert = (n, conv, type, text, extra = '', params = []) => db.query(
      `INSERT INTO messages(id,conversation_id,sender_id,message_type,text ${extra})
       VALUES ($1,$2,$3,$4,$5 ${params.map((_, i) => ',$' + (6 + i)).join('')})`,
      [mid(n), conv, uid(1), type, text, ...params]);
    // Plaintext text in a 1:1 is rejected, including spoofed system rows and
    // view-once text (message_type text + metadata).
    await assert.rejects(insert(10, cid(1), 'text', 'plaintext'));
    await assert.rejects(insert(11, cid(1), 'text', 'system', ',is_system', [true]));
    await assert.rejects(db.query(
      `INSERT INTO messages(id,conversation_id,sender_id,message_type,text,metadata)
       VALUES ($1,$2,$3,'text','secret','{"view_once":true,"view_once_text":true}'::jsonb)`,
      [mid(12), cid(1), uid(1)]));
    // Encrypted text with a single sender-only envelope is accepted.
    await insert(13, cid(1), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(1)]);
    // Zero envelopes and plaintext alongside ciphertext are rejected.
    await assert.rejects(insert(14, cid(1), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(0)]));
    await assert.rejects(insert(15, cid(1), 'text', 'leak',
      ',encryption_version,encrypted_payload', [1, payload(1)]));
    // Later-phase types in a 1:1 keep their existing path.
    await insert(16, cid(1), 'image', 'caption', ',media_url', ['https://example.test/a.jpg']);
    await insert(17, cid(1), 'voice', null, ',media_url,voice_duration',
      ['https://example.test/a.ogg', 3]);
    await insert(18, cid(1), 'poll', null, ',poll_data', [JSON.stringify({ question: 'Q?' })]);
    await insert(19, cid(1), 'document', 'caption', ',media_url,file_name',
      ['https://example.test/a.pdf', 'a.pdf']);
    // Group and note plaintext text still work; encrypted rows do not belong there.
    await insert(20, cid(3), 'text', 'group hello');
    await insert(21, cid(4), 'text', 'note hello');
    await assert.rejects(insert(22, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(2)]));
  } finally { await db.close(); }
});

test.skip('message guard updates: legacy rows readable, downgrade and plaintext edit rejected', async () => {
  const db = await setup();
  try {
    // Legacy plaintext history is still there and readable.
    assert.equal((await one(db, 'SELECT text FROM messages WHERE id=$1', [mid(1)])).text,
      'legacy plaintext');
    // Link-preview-only update to a legacy row works.
    await db.query('UPDATE messages SET link_previews=$2 WHERE id=$1',
      [mid(1), JSON.stringify([{ url: 'https://example.test' }])]);
    // Editing legacy plaintext in place is rejected; upgrading it to
    // ciphertext (the client edit path) works.
    await assert.rejects(db.query(
      "UPDATE messages SET text='edited plaintext' WHERE id=$1", [mid(1)]));
    await db.query(
      `UPDATE messages SET text=NULL, link_previews=NULL, encryption_version=1,
         encrypted_payload=$2::jsonb WHERE id=$1`, [mid(1), payload(2)]);
    // Downgrading an encrypted row back to plaintext is rejected.
    await assert.rejects(db.query(
      `UPDATE messages SET text='downgrade', encryption_version=NULL,
         encrypted_payload=NULL WHERE id=$1`, [mid(4)]));
    await assert.rejects(db.query(
      "UPDATE messages SET text='leak' WHERE id=$1", [mid(4)]));
    // Envelope re-wrap update (sender-only -> peer added) works.
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(4), payload(3)]);
    // Moving a legacy plaintext text row into a 1:1 is rejected.
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(2), cid(1)]));
    // Group text edits still work.
    await db.query("UPDATE messages SET text='group edited' WHERE id=$1", [mid(2)]);
  } finally { await db.close(); }
});

test.skip('consent RPC is a stub and rollout/consent tables are dropped', async () => {
  const db = await setup();
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [uid(1)]);
    assert.equal((await one(db,
      'SELECT consent_to_private_conversation_e2ee($1) AS enabled', [cid(1)])).enabled, true);
    await assert.rejects(db.query(
      'SELECT consent_to_private_conversation_e2ee($1)', [cid(3)]));
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [uid(6)]);
    await assert.rejects(db.query(
      'SELECT consent_to_private_conversation_e2ee($1)', [cid(1)]));
    assert.equal((await one(db,
      "SELECT to_regclass('public.private_e2ee_rollout_allowlist') AS t")).t, null);
    assert.equal((await one(db,
      "SELECT to_regclass('public.conversation_e2ee_consents') AS t")).t, null);
  } finally { await db.close(); }
});
