import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// Default E2EE phase 2 (group text). Loads the full E2EE migration chain
// plus phase 1 with minimal stubs for the pre-existing app schema, seeds a
// post-phase-1 production-like state (groups still plaintext), then applies
// the phase-2 migration.
const chain = [
  '20261215150000_e2ee_device_trust.sql',
  '20261216150000_private_text_e2ee_foundation.sql',
  '20261216170000_e2ee_device_signing_binding.sql',
  '20261219110000_private_text_e2ee_rollout_gate.sql',
  '20261219130000_e2ee_recent_auth_session_validation.sql',
  '20261222100000_e2ee_opaque_recovery_backups.sql',
  '20261226070000_e2ee_recovery_authorized_transition.sql',
  '20261226220000_e2ee_whatsapp_style_trust.sql',
  '20261227090000_default_e2ee_phase1.sql'
].map(name => readFileSync('supabase/migrations/' + name, 'utf8'));
const phase2 = readFileSync('supabase/migrations/20261227120000_default_e2ee_phase2_groups.sql', 'utf8');

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const mid = n => '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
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
    CREATE TABLE public.conversation_members(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id uuid NOT NULL, user_id uuid NOT NULL,
      role text DEFAULT 'member', joined_at timestamptz DEFAULT now(),
      UNIQUE(conversation_id,user_id));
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

  // Seed post-phase-1 state with guards disabled: 1:1 encrypted, groups and
  // notes still plaintext. Notes are is_group+is_note in production; also
  // cover a bare is_note row.
  await db.exec(`
    ALTER TABLE public.conversations DISABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages DISABLE TRIGGER guard_private_e2ee_message;
    INSERT INTO conversations(id,user1_id,user2_id,is_group,is_note,e2ee_enabled) VALUES
      ('${cid(1)}','${uid(1)}','${uid(2)}',false,false,true),
      ('${cid(3)}','${uid(1)}',NULL,true,false,false),
      ('${cid(4)}','${uid(1)}','${uid(1)}',true,true,false),
      ('${cid(7)}','${uid(2)}',NULL,true,false,false),
      ('${cid(8)}','${uid(1)}','${uid(1)}',false,true,false);
    INSERT INTO conversation_members(conversation_id,user_id,role) VALUES
      ('${cid(3)}','${uid(1)}','admin'),
      ('${cid(3)}','${uid(2)}','member'),
      ('${cid(3)}','${uid(3)}','member'),
      ('${cid(7)}','${uid(2)}','admin');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text) VALUES
      ('${mid(1)}','${cid(1)}','${uid(1)}','text','legacy 1:1 plaintext'),
      ('${mid(2)}','${cid(3)}','${uid(1)}','text','legacy group plaintext'),
      ('${mid(3)}','${cid(4)}','${uid(1)}','text','note text'),
      ('${mid(5)}','${cid(3)}','${uid(2)}','text','second legacy group plaintext');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES ('${mid(4)}','${cid(1)}','${uid(1)}','text',NULL,1,'${payload(2)}'::jsonb);
    ALTER TABLE public.conversations ENABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages ENABLE TRIGGER guard_private_e2ee_message;
  `);
  await db.exec(phase2);
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];

test('backfill enables existing groups only; new groups auto-enable; notes never do', async () => {
  const db = await setup();
  try {
    const flags = {};
    for (const row of (await db.query(
      'SELECT id, e2ee_enabled, e2ee_enabled_at FROM conversations ORDER BY id')).rows)
      flags[row.id] = row;
    assert.equal(flags[cid(1)].e2ee_enabled, true, '1:1 stays enabled');
    assert.equal(flags[cid(3)].e2ee_enabled, true, 'existing group backfilled');
    assert.ok(flags[cid(3)].e2ee_enabled_at);
    assert.equal(flags[cid(7)].e2ee_enabled, true, 'second group backfilled');
    assert.equal(flags[cid(4)].e2ee_enabled, false, 'group-shaped note untouched');
    assert.equal(flags[cid(8)].e2ee_enabled, false, 'bare note untouched');

    // New group with the column default (false), and even with an explicit
    // false, auto-enables.
    await db.query('INSERT INTO conversations(id,user1_id,is_group) VALUES ($1,$2,true)',
      [cid(10), uid(4)]);
    await db.query(
      'INSERT INTO conversations(id,user1_id,is_group,e2ee_enabled) VALUES ($1,$2,true,false)',
      [cid(11), uid(4)]);
    for (const id of [cid(10), cid(11)])
      assert.equal((await one(db, 'SELECT e2ee_enabled FROM conversations WHERE id=$1',
        [id])).e2ee_enabled, true);
    // Note creation with the flag set is forced off, not rejected, in both
    // note shapes.
    await db.query(
      'INSERT INTO conversations(id,user1_id,user2_id,is_group,is_note,e2ee_enabled) VALUES ($1,$2,$2,true,true,true)',
      [cid(12), uid(4)]);
    await db.query(
      'INSERT INTO conversations(id,user1_id,user2_id,is_note,e2ee_enabled) VALUES ($1,$2,$2,true,true)',
      [cid(13), uid(4)]);
    for (const id of [cid(12), cid(13)])
      assert.equal((await one(db, 'SELECT e2ee_enabled FROM conversations WHERE id=$1',
        [id])).e2ee_enabled, false);
    // Disabling a group, changing its type/participants, and enabling a
    // note by update are all rejected.
    await assert.rejects(db.query(
      'UPDATE conversations SET e2ee_enabled=false WHERE id=$1', [cid(3)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET is_group=false WHERE id=$1', [cid(3)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET is_note=true WHERE id=$1', [cid(3)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET user1_id=$2 WHERE id=$1', [cid(3), uid(6)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET e2ee_enabled=true WHERE id=$1', [cid(4)]));
    await assert.rejects(db.query(
      'UPDATE conversations SET e2ee_enabled=true WHERE id=$1', [cid(8)]));
  } finally { await db.close(); }
});

test('group membership changes stay allowed in an encrypted group', async () => {
  const db = await setup();
  try {
    await db.query(
      "INSERT INTO conversation_members(conversation_id,user_id,role) VALUES ($1,$2,'member')",
      [cid(3), uid(4)]);
    await db.query(
      "UPDATE conversation_members SET role='admin' WHERE conversation_id=$1 AND user_id=$2",
      [cid(3), uid(4)]);
    await db.query(
      'DELETE FROM conversation_members WHERE conversation_id=$1 AND user_id=$2',
      [cid(3), uid(3)]);
    const members = (await db.query(
      'SELECT user_id, role FROM conversation_members WHERE conversation_id=$1 ORDER BY user_id',
      [cid(3)])).rows;
    assert.deepEqual(members.map(row => [row.user_id, row.role]),
      [[uid(1), 'admin'], [uid(2), 'member'], [uid(4), 'admin']]);
    // The handler reads membership as service_role.
    assert.equal((await one(db,
      "SELECT has_table_privilege('service_role','public.conversation_members','SELECT') AS ok")).ok,
      true);
  } finally { await db.close(); }
});

test('message guard: group text must be encrypted; media/note keep existing paths', async () => {
  const db = await setup();
  try {
    const insert = (n, conv, type, text, extra = '', params = []) => db.query(
      `INSERT INTO messages(id,conversation_id,sender_id,message_type,text ${extra})
       VALUES ($1,$2,$3,$4,$5 ${params.map((_, i) => ',$' + (6 + i)).join('')})`,
      [mid(n), conv, uid(1), type, text, ...params]);
    // Plaintext text in a group is rejected, including spoofed system rows,
    // view-once text, and a NULL message_type.
    await assert.rejects(insert(10, cid(3), 'text', 'group plaintext'));
    await assert.rejects(insert(11, cid(3), 'text', 'system', ',is_system', [true]));
    await assert.rejects(db.query(
      `INSERT INTO messages(id,conversation_id,sender_id,message_type,text,metadata)
       VALUES ($1,$2,$3,'text','secret','{"view_once":true,"view_once_text":true}'::jsonb)`,
      [mid(12), cid(3), uid(1)]));
    await assert.rejects(insert(13, cid(3), null, 'group plaintext'));
    // Encrypted group text is accepted, sender-only and up to the raised
    // 500-envelope cap; 501 envelopes and plaintext alongside ciphertext
    // are rejected.
    await insert(14, cid(3), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(1)]);
    await insert(15, cid(3), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(101)]);
    await insert(16, cid(3), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(500)]);
    await assert.rejects(insert(17, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(501)]));
    await assert.rejects(insert(18, cid(3), 'text', 'leak',
      ',encryption_version,encrypted_payload', [1, payload(2)]));
    // Later-phase types in a group keep their existing path.
    await insert(19, cid(3), 'image', 'caption', ',media_url', ['https://example.test/a.jpg']);
    await insert(20, cid(3), 'voice', null, ',media_url,voice_duration',
      ['https://example.test/a.ogg', 3]);
    await insert(21, cid(3), 'poll', null, ',poll_data', [JSON.stringify({ question: 'Q?' })]);
    await insert(22, cid(3), 'document', 'caption', ',media_url,file_name',
      ['https://example.test/a.pdf', 'a.pdf']);
    // Note plaintext still works; encrypted rows do not belong there.
    await insert(23, cid(4), 'text', 'note hello');
    await assert.rejects(insert(24, cid(4), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(2)]));
    // 1:1 behaviour is unchanged.
    await assert.rejects(insert(25, cid(1), 'text', 'plaintext'));
    await insert(26, cid(1), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(2)]);
  } finally { await db.close(); }
});

test('message guard updates: legacy group rows readable, downgrade and plaintext edit rejected', async () => {
  const db = await setup();
  try {
    assert.equal((await one(db, 'SELECT text FROM messages WHERE id=$1', [mid(2)])).text,
      'legacy group plaintext');
    // Link-preview-only update to a legacy group row works.
    await db.query('UPDATE messages SET link_previews=$2 WHERE id=$1',
      [mid(2), JSON.stringify([{ url: 'https://example.test' }])]);
    // Editing legacy group plaintext in place is rejected; upgrading it to
    // ciphertext (the client edit path) works.
    await assert.rejects(db.query(
      "UPDATE messages SET text='edited plaintext' WHERE id=$1", [mid(2)]));
    await db.query(
      `UPDATE messages SET text=NULL, link_previews=NULL, encryption_version=1,
         encrypted_payload=$2::jsonb WHERE id=$1`, [mid(2), payload(3)]);
    // Downgrading that now-encrypted group row back to plaintext is rejected.
    await assert.rejects(db.query(
      `UPDATE messages SET text='downgrade', encryption_version=NULL,
         encrypted_payload=NULL WHERE id=$1`, [mid(2)]));
    await assert.rejects(db.query(
      "UPDATE messages SET text='leak' WHERE id=$1", [mid(2)]));
    // Envelope re-wrap update (more members added) works.
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(2), payload(9)]);
    // Moving a legacy plaintext text row into a group is rejected; moving
    // one into a note is not this guard's concern.
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(5), cid(7)]));
    // Note text edits still work.
    await db.query("UPDATE messages SET text='note edited' WHERE id=$1", [mid(3)]);
  } finally { await db.close(); }
});

test('consent RPC stub stays 1:1-only by design', async () => {
  const db = await setup();
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [uid(1)]);
    assert.equal((await one(db,
      'SELECT consent_to_private_conversation_e2ee($1) AS enabled', [cid(1)])).enabled, true);
    // Group members do not use this RPC; the handler action answers them.
    await assert.rejects(db.query(
      'SELECT consent_to_private_conversation_e2ee($1)', [cid(3)]));
  } finally { await db.close(); }
});
