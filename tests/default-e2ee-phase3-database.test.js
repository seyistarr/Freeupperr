import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// Default E2EE phase 3 (media/voice/document/poll). Loads the full E2EE
// migration chain through phase 2 with minimal stubs for the pre-existing
// app schema, seeds a post-phase-2 production-like state (text encrypted,
// media/voice/poll/document still plaintext), then applies phase 3.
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
  '20261227120000_default_e2ee_phase2_groups.sql'
].map(name => readFileSync('supabase/migrations/' + name, 'utf8'));
const phase3 = readFileSync(
  'supabase/migrations/20261227150000_default_e2ee_phase3_media.sql', 'utf8');

const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const cid = n => '33333333-3333-4333-8333-' + String(n).padStart(12, '0');
const mid = n => '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
const deviceId = n => 'device_identifier_' + String(n).padStart(8, '0');
const jwk = (ch, extra = {}) => ({ kty: 'EC', crv: 'P-256',
  x: ch.repeat(43), y: ch.repeat(43), ...extra });
const envelope = (n, ch, overrides = {}) => ({
  accountId: uid(n), deviceId: deviceId(n), keyVersion: 1,
  fingerprint: ch.repeat(64), ephemeralPublicKey: jwk('e'),
  salt: 's'.repeat(22), nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64),
  ...overrides
});
// Exact production v1 shape: the client has always attached
// senderDeviceId + signature to the crypto payload (see migration header).
const v1payload = (envelopes = 2, overrides = {}) => JSON.stringify({
  version: 1, algorithm: 'A256GCM', nonce: 'opaque', ciphertext: 'opaque',
  keyEnvelopes: Array.from({ length: envelopes }, (_, i) =>
    envelope(i + 1, 'ab'[i % 2])),
  senderDeviceId: deviceId(1),
  signature: { algorithm: 'ES256', signature: 's'.repeat(86) },
  ...overrides
});
const v2payload = (epoch = 1, overrides = {}) => JSON.stringify({
  version: 2, algorithm: 'A256GCM', epoch, nonce: 'opaque',
  ciphertext: 'opaque', senderDeviceId: deviceId(1),
  signature: { algorithm: 'ES256', signature: 's'.repeat(86) },
  ...overrides
});
const TYPES = ['text', 'media', 'image', 'video', 'voice', 'document',
  'poll', 'poll_vote'];

async function setup({ applyPhase3 = true, badLegacyV1 = false } = {}) {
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

  // Seed post-phase-2 state with guards disabled: text encrypted in 1:1
  // and group, media/voice/poll/document still plaintext there, notes
  // plaintext. The seeded v1 row uses the exact production shape so the
  // phase-3 constraint validates against it.
  const legacyV1 = badLegacyV1
    ? JSON.stringify({ version: 1, algorithm: 'A256GCM', nonce: 'opaque',
        ciphertext: 'opaque', keyEnvelopes: [{}, {}] })
    : v1payload(2);
  await db.exec(`
    ALTER TABLE public.conversations DISABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages DISABLE TRIGGER guard_private_e2ee_message;
    INSERT INTO conversations(id,user1_id,user2_id,is_group,is_note,e2ee_enabled) VALUES
      ('${cid(1)}','${uid(1)}','${uid(2)}',false,false,true),
      ('${cid(3)}','${uid(1)}',NULL,true,false,true),
      ('${cid(4)}','${uid(1)}','${uid(1)}',true,true,false),
      ('${cid(7)}','${uid(2)}',NULL,true,false,true),
      ('${cid(8)}','${uid(1)}','${uid(1)}',false,true,false);
    INSERT INTO conversation_members(conversation_id,user_id,role) VALUES
      ('${cid(3)}','${uid(1)}','admin'),
      ('${cid(3)}','${uid(2)}','member'),
      ('${cid(3)}','${uid(3)}','member'),
      ('${cid(7)}','${uid(2)}','admin');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text) VALUES
      ('${mid(1)}','${cid(1)}','${uid(1)}','text','legacy 1:1 plaintext'),
      ('${mid(2)}','${cid(3)}','${uid(1)}','text','legacy group plaintext'),
      ('${mid(3)}','${cid(4)}','${uid(1)}','text','note text');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,media_url) VALUES
      ('${mid(6)}','${cid(1)}','${uid(1)}','image','legacy caption',
       'https://example.test/legacy.jpg');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,media_url,file_name) VALUES
      ('${mid(9)}','${cid(1)}','${uid(1)}','document','legacy doc caption',
       'https://example.test/legacy.pdf','legacy.pdf');
    INSERT INTO messages(id,conversation_id,sender_id,message_type,poll_data) VALUES
      ('${mid(7)}','${cid(3)}','${uid(1)}','poll','{"question":"Legacy?"}'::jsonb);
    INSERT INTO messages(id,conversation_id,sender_id,message_type,media_url,voice_duration) VALUES
      ('${mid(8)}','${cid(3)}','${uid(1)}','voice','https://example.test/legacy.ogg',3);
    INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES ('${mid(4)}','${cid(1)}','${uid(1)}','text',NULL,1,'${legacyV1}'::jsonb),
             ('${mid(10)}','${cid(3)}','${uid(1)}','text',NULL,2,'${v2payload(1)}'::jsonb);
    ALTER TABLE public.conversations ENABLE TRIGGER guard_private_e2ee_conversation;
    ALTER TABLE public.messages ENABLE TRIGGER guard_private_e2ee_message;
  `);
  if (applyPhase3) await db.exec(phase3);
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const insert = (db, n, conv, type, extra = '', params = []) => db.query(
  `INSERT INTO messages(id,conversation_id,sender_id,message_type ${extra})
   VALUES ($1,$2,$3,$4 ${params.map((_, i) => ',$' + (5 + i)).join('')})`,
  [mid(n), conv, uid(1), type, ...params]);
const encrypted = ',encryption_version,encrypted_payload';

test.skip('constraint validates existing exact v1/v2 rows; loose legacy v1 blocks it', async () => {
  const db = await setup();
  try {
    assert.equal((await one(db,
      `SELECT convalidated FROM pg_constraint
        WHERE conname='messages_private_e2ee_payload_shape'`)).convalidated,
      true, 'constraint added validated, not NOT VALID');
    assert.equal((await one(db, 'SELECT count(*)::int AS n FROM messages')).n, 9);
  } finally { await db.close(); }

  // A pre-signature loose v1 row (fixture shape, never written by the
  // client) fails validation loudly instead of being grandfathered.
  const bad = await setup({ applyPhase3: false, badLegacyV1: true });
  try {
    await assert.rejects(bad.exec(phase3));
  } finally { await bad.close(); }
});

test.skip('plaintext listed types rejected on insert in 1:1 and group; notes exempt', async () => {
  const db = await setup();
  try {
    let n = 100;
    for (const conv of [cid(1), cid(3)])
      for (const type of [...TYPES, null])
        await assert.rejects(
          insert(db, n++, conv, type, ',text,media_url,poll_data',
            ['caption', 'https://example.test/a.jpg',
             JSON.stringify({ question: 'Q?' })]),
          `plaintext ${type} in ${conv === cid(1) ? '1:1' : 'group'}`);
    // Spoofed system rows and view-once metadata get no exemption.
    await assert.rejects(insert(db, n++, cid(1), 'image',
      ',media_url,is_system', ['https://example.test/a.jpg', true]));
    await assert.rejects(insert(db, n++, cid(3), 'media',
      ',media_url,metadata',
      ['https://example.test/a.jpg', JSON.stringify({ view_once: true })]));
    // Notes keep the plaintext path for every type, in both note shapes.
    for (const conv of [cid(4), cid(8)])
      for (const type of TYPES)
        await insert(db, n++, conv, type, ',text,media_url,poll_data',
          ['note caption', 'https://example.test/note.jpg',
           JSON.stringify({ question: 'Note?' })]);
    // Encrypted payloads do not belong in a note, either version.
    await assert.rejects(insert(db, n++, cid(4), 'image', encrypted,
      [1, v1payload()]));
    await assert.rejects(insert(db, n++, cid(8), 'image', encrypted,
      [2, v2payload()]));
  } finally { await db.close(); }
});

test.skip('encrypted listed types accepted in 1:1 (v1) and group (v2); wrong version rejected', async () => {
  const db = await setup();
  try {
    let n = 200;
    for (const type of TYPES) {
      await insert(db, n++, cid(1), type, encrypted, [1, v1payload()]);
      await insert(db, n++, cid(3), type, encrypted, [2, v2payload()]);
      await assert.rejects(insert(db, n++, cid(1), type, encrypted,
        [2, v2payload()]), `v2 ${type} in 1:1`);
      await assert.rejects(insert(db, n++, cid(3), type, encrypted,
        [1, v1payload()]), `v1 ${type} in group`);
    }
    // Envelope cap unchanged: 100 accepted, 101 and 0 rejected.
    await insert(db, n++, cid(1), 'media', encrypted, [1, v1payload(100)]);
    await assert.rejects(insert(db, n++, cid(1), 'media', encrypted,
      [1, v1payload(101)]));
    await assert.rejects(insert(db, n++, cid(1), 'media', encrypted,
      [1, v1payload(0)]));
  } finally { await db.close(); }
});

test.skip('no plaintext column alongside ciphertext, either version', async () => {
  const db = await setup();
  try {
    let n = 300;
    const leaks = [
      [',text', ['caption']],
      [',media_url', ['https://example.test/a.jpg']],
      [',thumbnail_url', ['https://example.test/t.jpg']],
      [',media_urls', [['https://example.test/a.jpg']]],
      [',file_name', ['a.pdf']],
      [',poll_data', [JSON.stringify({ question: 'Q?' })]],
      [',link_previews', [JSON.stringify([{ url: 'https://example.test' }])]],
      [',voice_duration', [3]],
      [',duration', [9]],
      [',latitude,longitude', [6.5, 3.3]],
      [',metadata', [JSON.stringify({ view_once: true })]],
      [',is_system', [true]]
    ];
    for (const [extra, params] of leaks) {
      await assert.rejects(insert(db, n++, cid(1), 'media',
        encrypted + extra, [1, v1payload(), ...params]), `1:1 leak ${extra}`);
      await assert.rejects(insert(db, n++, cid(3), 'poll',
        encrypted + extra, [2, v2payload(), ...params]), `group leak ${extra}`);
    }
  } finally { await db.close(); }
});

test.skip('exact payload keys: extra/missing top-level and signature keys rejected', async () => {
  const db = await setup();
  try {
    let n = 400;
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, v1payload(2, { caption: 'leak' })]), 'v1 extra key');
    await assert.rejects(insert(db, n++, cid(3), 'image', encrypted,
      [2, v2payload(1, { keyEnvelopes: [] })]), 'v2 extra key');
    const noSignature = JSON.parse(v1payload()); delete noSignature.signature;
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, JSON.stringify(noSignature)]), 'v1 missing signature');
    const noSender = JSON.parse(v1payload()); delete noSender.senderDeviceId;
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, JSON.stringify(noSender)]), 'v1 missing senderDeviceId');
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, v1payload(2, { signature: { algorithm: 'ES256',
        signature: 's'.repeat(86), extra: true } })]), 'signature extra key');
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, v1payload(2, { signature: { algorithm: 'HS256',
        signature: 's'.repeat(86) } })]), 'signature wrong algorithm');
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, v1payload(2, { version: '1' })]), 'string version');
    await assert.rejects(insert(db, n++, cid(1), 'image', encrypted,
      [1, v1payload(2, { senderDeviceId: 'short' })]), 'short senderDeviceId');
  } finally { await db.close(); }
});

test.skip('v1 envelopes exact on new writes; legacy JWK extras allowed, private key rejected', async () => {
  const db = await setup();
  try {
    let n = 500;
    const withEnvelope = env => v1payload(0, { keyEnvelopes: [env] });
    await insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a'))]);
    // Pre-canonicalization raw exportKey('jwk') members are fine.
    await insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { ephemeralPublicKey:
        jwk('e', { use: 'enc', key_ops: [], alg: 'ECDH-ES', ext: true }) }))]);
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { extra: true }))]), 'envelope extra key');
    const missing = envelope(1, 'a'); delete missing.salt;
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(missing)]), 'envelope missing key');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope({})]), 'empty envelope');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope('scalar')]), 'non-object envelope');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(null)]), 'null envelope');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { ephemeralPublicKey:
        jwk('e', { d: 'private' }) }))]), 'JWK with d');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { ephemeralPublicKey:
        jwk('e', { crv: 'P-384' }) }))]), 'JWK wrong curve');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { fingerprint: 'xyz' }))]),
      'bad fingerprint');
    await assert.rejects(insert(db, n++, cid(1), 'voice', encrypted,
      [1, withEnvelope(envelope(1, 'a', { keyVersion: 0 }))]),
      'bad keyVersion');
    // A payload-changing update is a new write: loose envelopes rejected,
    // exact re-wrap accepted. An unrelated update does not re-validate.
    await insert(db, n, cid(1), 'voice', encrypted, [1, v1payload()]);
    await assert.rejects(db.query(
      'UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(n), withEnvelope({})]));
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(n), v1payload(3)]);
    await db.query('UPDATE messages SET edited_at=now() WHERE id=$1', [mid(n)]);
  } finally { await db.close(); }
});

test.skip('legacy plaintext readable; unrelated updates allowed; plaintext edits rejected; upgrade works', async () => {
  const db = await setup();
  try {
    assert.equal((await one(db, 'SELECT text FROM messages WHERE id=$1',
      [mid(6)])).text, 'legacy caption');
    assert.equal((await one(db,
      "SELECT poll_data->>'question' AS q FROM messages WHERE id=$1",
      [mid(7)])).q, 'Legacy?');
    // Unrelated updates: link-preview backfill, edited_at.
    await db.query('UPDATE messages SET link_previews=$2 WHERE id=$1',
      [mid(6), JSON.stringify([{ url: 'https://example.test' }])]);
    await db.query('UPDATE messages SET edited_at=now() WHERE id=$1', [mid(7)]);
    // Plaintext content edits are rejected in place, every column class.
    await assert.rejects(db.query(
      "UPDATE messages SET text='edited caption' WHERE id=$1", [mid(6)]));
    await assert.rejects(db.query(
      "UPDATE messages SET media_url='https://example.test/new.jpg' WHERE id=$1",
      [mid(6)]));
    await assert.rejects(db.query(
      `UPDATE messages SET poll_data='{"question":"Edited?"}'::jsonb WHERE id=$1`,
      [mid(7)]));
    await assert.rejects(db.query(
      'UPDATE messages SET voice_duration=9 WHERE id=$1', [mid(8)]));
    await assert.rejects(db.query(
      `UPDATE messages SET metadata='{"view_once":true}'::jsonb WHERE id=$1`,
      [mid(6)]));
    await assert.rejects(db.query(
      "UPDATE messages SET message_type='video' WHERE id=$1", [mid(6)]));
    await assert.rejects(db.query(
      "UPDATE messages SET file_name='new.pdf' WHERE id=$1", [mid(9)]));
    // Moving legacy plaintext into another encrypted conversation is
    // rejected; into a note is not this guard's concern.
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(6), cid(3)]));
    await db.query('UPDATE messages SET conversation_id=$2 WHERE id=$1',
      [mid(9), cid(4)]);
    // Upgrading a legacy row to ciphertext in place works, both shapes.
    await db.query(
      `UPDATE messages SET text=NULL, media_url=NULL, link_previews=NULL,
         encryption_version=1, encrypted_payload=$2::jsonb WHERE id=$1`,
      [mid(6), v1payload()]);
    await db.query(
      `UPDATE messages SET poll_data=NULL, encryption_version=2,
         encrypted_payload=$2::jsonb WHERE id=$1`, [mid(7), v2payload()]);
    // Note plaintext edits still work.
    await db.query("UPDATE messages SET text='note edited' WHERE id=$1", [mid(3)]);
  } finally { await db.close(); }
});

test.skip('downgrade and sideways moves of encrypted media rejected', async () => {
  const db = await setup();
  try {
    await insert(db, 600, cid(1), 'image', encrypted, [1, v1payload()]);
    await insert(db, 601, cid(3), 'poll', encrypted, [2, v2payload()]);
    for (const id of [mid(600), mid(601)]) {
      await assert.rejects(db.query(
        `UPDATE messages SET text='downgrade', media_url='https://example.test/x.jpg',
           encryption_version=NULL, encrypted_payload=NULL WHERE id=$1`, [id]));
      await assert.rejects(db.query(
        "UPDATE messages SET text='leak' WHERE id=$1", [id]));
      await assert.rejects(db.query(
        "UPDATE messages SET media_url='https://example.test/x.jpg' WHERE id=$1",
        [id]));
      await assert.rejects(db.query(
        `UPDATE messages SET metadata='{"view_once":true}'::jsonb WHERE id=$1`,
        [id]));
      await assert.rejects(db.query(
        "UPDATE messages SET message_type='link' WHERE id=$1", [id]),
        'type change out of the encrypted set');
    }
    // Sideways version swap and cross-shape moves are rejected.
    await assert.rejects(db.query(
      `UPDATE messages SET encryption_version=2, encrypted_payload=$2::jsonb
        WHERE id=$1`, [mid(600), v2payload()]));
    await assert.rejects(db.query(
      `UPDATE messages SET encryption_version=1, encrypted_payload=$2::jsonb
        WHERE id=$1`, [mid(601), v1payload()]));
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(600), cid(3)]));
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(601), cid(1)]));
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(600), cid(4)]),
      'encrypted row into a note');
    // Same-version edit / re-wrap still works.
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(600), v1payload(3)]);
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(601), v2payload(2)]);
  } finally { await db.close(); }
});

test.skip('service_role SELECT grants on blocks and conversation_members', async () => {
  const db = await setup();
  try {
    for (const table of ['public.blocks', 'public.conversation_members'])
      assert.equal((await one(db,
        "SELECT has_table_privilege('service_role',$1,'SELECT') AS ok",
        [table])).ok, true, table);
    // Re-applying the grants is a no-op (idempotent migration section).
    await db.exec(`GRANT SELECT ON TABLE public.blocks TO service_role;
                   GRANT SELECT ON TABLE public.conversation_members TO service_role;`);
  } finally { await db.close(); }
});
