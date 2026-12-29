import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

// Default E2EE phase 2 (group text, group-key epochs). Loads the full
// E2EE migration chain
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
const v2payload = (epoch = 1, overrides = {}) => JSON.stringify({
  version: 2, algorithm: 'A256GCM', epoch, nonce: 'opaque',
  ciphertext: 'opaque', senderDeviceId: 'device_identifier_00000001',
  signature: { algorithm: 'ES256', signature: 's'.repeat(86) },
  ...overrides
});
const jwk = ch => JSON.stringify({ kty: 'EC', crv: 'P-256',
  x: ch.repeat(43), y: ch.repeat(43) });
const deviceId = n => 'device_identifier_' + String(n).padStart(8, '0');
// Trusted bound devices for uid(1)..uid(4), fingerprint char per account.
async function seedDevices(db) {
  for (const [n, ch] of [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']])
    await db.query(
      `INSERT INTO e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
         signing_public_key_jwk,signing_fingerprint,signing_key_version,
         label,status,approved_at)
       VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6,1,'This device','trusted',now())`,
      [uid(n), deviceId(n), jwk(ch), ch.repeat(64),
       jwk(ch.toUpperCase()), ch.repeat(64)]);
}
const wrapFor = (n, ch, overrides = {}) => ({
  accountId: uid(n), deviceId: deviceId(n), keyVersion: 1,
  fingerprint: ch.repeat(64),
  wrappedKey: {
    ephemeralPublicKey: JSON.parse(jwk('e')),
    salt: 's'.repeat(22), nonce: 'n'.repeat(16), wrappedKey: 'w'.repeat(64)
  },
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

test.skip('backfill enables existing groups only; new groups auto-enable; notes never do', async () => {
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

test.skip('group membership changes stay allowed in an encrypted group', async () => {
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

test.skip('message guard: group text must be encrypted; media/note keep existing paths', async () => {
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
    // Encrypted group text is v2 epoch payload only: accepted with the
    // exact key set, rejected as v1 (per-message fan-out is gone), with
    // extra/missing keys, a bad epoch, a bad signature shape, or
    // plaintext alongside ciphertext.
    await insert(14, cid(3), 'text', null, ',encryption_version,encrypted_payload',
      [2, v2payload(1)]);
    await insert(15, cid(3), 'text', null, ',encryption_version,encrypted_payload',
      [2, v2payload(12)]);
    await assert.rejects(insert(16, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(3)]));
    await assert.rejects(insert(17, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [2, v2payload(1, { keyEnvelopes: [] })]));
    const noSignature = JSON.parse(v2payload(1)); delete noSignature.signature;
    await assert.rejects(insert(18, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [2, JSON.stringify(noSignature)]));
    await assert.rejects(insert(19, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [2, v2payload(0)]));
    await assert.rejects(insert(20, cid(3), 'text', null,
      ',encryption_version,encrypted_payload', [2, v2payload('1')]));
    await assert.rejects(insert(21, cid(3), 'text', null,
      ',encryption_version,encrypted_payload',
      [2, v2payload(1, { signature: { algorithm: 'HS256', signature: 's'.repeat(86) } })]));
    await assert.rejects(insert(22, cid(3), 'text', null,
      ',encryption_version,encrypted_payload',
      [2, v2payload(1, { signature: { algorithm: 'ES256',
        signature: 's'.repeat(86), extra: true } })]));
    await assert.rejects(insert(23, cid(3), 'text', null,
      ',encryption_version,encrypted_payload',
      [2, v2payload(1, { senderDeviceId: 'short' })]));
    await assert.rejects(insert(24, cid(3), 'text', 'leak',
      ',encryption_version,encrypted_payload', [2, v2payload(1)]));
    // A v2 payload does not belong in a 1:1, and the v1 envelope cap is
    // back to (still) 100: 100 envelopes accepted, 101 rejected.
    await assert.rejects(insert(25, cid(1), 'text', null,
      ',encryption_version,encrypted_payload', [2, v2payload(1)]));
    await insert(26, cid(1), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(100)]);
    await assert.rejects(insert(27, cid(1), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(101)]));
    // Later-phase types in a group keep their existing path.
    await insert(29, cid(3), 'image', 'caption', ',media_url', ['https://example.test/a.jpg']);
    await insert(30, cid(3), 'voice', null, ',media_url,voice_duration',
      ['https://example.test/a.ogg', 3]);
    await insert(31, cid(3), 'poll', null, ',poll_data', [JSON.stringify({ question: 'Q?' })]);
    await insert(32, cid(3), 'document', 'caption', ',media_url,file_name',
      ['https://example.test/a.pdf', 'a.pdf']);
    // Note plaintext still works; encrypted rows do not belong there.
    await insert(33, cid(4), 'text', 'note hello');
    await assert.rejects(insert(34, cid(4), 'text', null,
      ',encryption_version,encrypted_payload', [1, payload(2)]));
    await assert.rejects(insert(37, cid(4), 'text', null,
      ',encryption_version,encrypted_payload', [2, v2payload(1)]));
    // 1:1 behaviour is unchanged.
    await assert.rejects(insert(35, cid(1), 'text', 'plaintext'));
    await insert(36, cid(1), 'text', null, ',encryption_version,encrypted_payload',
      [1, payload(2)]);
  } finally { await db.close(); }
});

test.skip('message guard updates: legacy group rows readable, downgrade and plaintext edit rejected', async () => {
  const db = await setup();
  try {
    assert.equal((await one(db, 'SELECT text FROM messages WHERE id=$1', [mid(2)])).text,
      'legacy group plaintext');
    // Link-preview-only update to a legacy group row works.
    await db.query('UPDATE messages SET link_previews=$2 WHERE id=$1',
      [mid(2), JSON.stringify([{ url: 'https://example.test' }])]);
    // Editing legacy group plaintext in place is rejected; upgrading it
    // to v2 ciphertext (the client edit path) works.
    await assert.rejects(db.query(
      "UPDATE messages SET text='edited plaintext' WHERE id=$1", [mid(2)]));
    await db.query(
      `UPDATE messages SET text=NULL, link_previews=NULL, encryption_version=2,
         encrypted_payload=$2::jsonb WHERE id=$1`, [mid(2), v2payload(1)]);
    // Downgrading that now-encrypted group row back to plaintext, or
    // sideways to a v1 payload, is rejected.
    await assert.rejects(db.query(
      `UPDATE messages SET text='downgrade', encryption_version=NULL,
         encrypted_payload=NULL WHERE id=$1`, [mid(2)]));
    await assert.rejects(db.query(
      `UPDATE messages SET encryption_version=1, encrypted_payload=$2::jsonb
        WHERE id=$1`, [mid(2), payload(3)]));
    await assert.rejects(db.query(
      "UPDATE messages SET text='leak' WHERE id=$1", [mid(2)]));
    // Editing under a later epoch (same v2 version) works, as does a
    // plain 2->2 sender edit; moving the v2 row into a 1:1 does not.
    await db.query('UPDATE messages SET encrypted_payload=$2::jsonb WHERE id=$1',
      [mid(2), v2payload(2)]);
    await db.query(
      `UPDATE messages SET encryption_version=2, encrypted_payload=$2::jsonb
        WHERE id=$1`, [mid(2), v2payload(2, { ciphertext: 'edited' })]);
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(2), cid(1)]));
    // Moving a legacy plaintext text row into a group is rejected; moving
    // one into a note is not this guard's concern.
    await assert.rejects(db.query(
      'UPDATE messages SET conversation_id=$2 WHERE id=$1', [mid(5), cid(7)]));
    // Note text edits still work.
    await db.query("UPDATE messages SET text='note edited' WHERE id=$1", [mid(3)]);
  } finally { await db.close(); }
});

test.skip('consent RPC stub stays 1:1-only by design', async () => {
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

test.skip('group-key epochs: state, directory pages, first-writer create, history wraps, rotation', async () => {
  const db = await setup();
  try {
    await seedDevices(db);
    const state = async account => (await one(db,
      'SELECT e2ee_group_key_state($1,$2) AS result', [cid(3), account])).result;
    const page = async (offset, limit) => (await one(db,
      'SELECT e2ee_group_directory_page($1,$2,$3) AS result',
      [cid(3), offset, limit])).result;
    const create = async (epoch, actor, actorDevice, wraps) => (await one(db,
      'SELECT e2ee_group_create_epoch($1,$2,$3,$4,$5::jsonb) AS result',
      [cid(3), epoch, actor, actorDevice, JSON.stringify(wraps)])).result;
    const put = async (epoch, actor, actorDevice, wraps) => (await one(db,
      'SELECT e2ee_group_put_wraps($1,$2,$3,$4,$5::jsonb) AS result',
      [cid(3), epoch, actor, actorDevice, JSON.stringify(wraps)])).result;

    // No epoch yet; another member has a device. A solo group has no peer.
    assert.deepEqual(await state(uid(1)), {
      epoch: null, epochs: [], needsRotation: false, memberCount: 3,
      peerHasDevice: true, myWraps: [] });
    const solo = (await one(db,
      'SELECT e2ee_group_key_state($1,$2) AS result', [cid(7), uid(2)])).result;
    assert.equal(solo.peerHasDevice, false);
    assert.equal(solo.memberCount, 1);

    // Directory pages are stable by user_id; limit clamps to 1..500.
    const first = await page(0, 2);
    assert.deepEqual(first.participants.map(row => row.account_id), [uid(1), uid(2)]);
    assert.ok(first.participants.every(row => row.joined_at));
    assert.equal(first.totalMembers, 3);
    assert.equal(first.nextOffset, 2);
    assert.deepEqual(first.devices.map(row => row.account_id), [uid(1), uid(2)]);
    assert.ok(first.devices.every(row =>
      row.status === 'trusted' && row.public_key_jwk && row.fingerprint &&
      row.signing_public_key_jwk && row.signing_fingerprint &&
      row.signing_key_version === 1 && row.key_version === 1 &&
      Array.isArray(row.wrapEpochs) && row.wrapEpochs.length === 0));
    const second = await page(2, 2);
    assert.deepEqual(second.participants.map(row => row.account_id), [uid(3)]);
    assert.equal(second.nextOffset, null);
    assert.equal((await page(0, 10000)).participants.length, 3);
    assert.equal((await page(0, 0)).participants.length, 1);
    assert.deepEqual((await page(99, 2)).participants, []);

    // Epoch must be exactly next; first writer wins, loser gets conflict.
    assert.deepEqual(await create(2, uid(1), deviceId(1), [wrapFor(1, 'a')]),
      { created: false, epoch: null });
    assert.deepEqual(
      await create(1, uid(1), deviceId(1), [wrapFor(1, 'a'), wrapFor(2, 'b')]),
      { created: true, epoch: 1 });
    const epochRow = await one(db,
      `SELECT created_by_account, created_by_device, member_count,
              member_ids::text AS member_ids
         FROM e2ee_group_epochs WHERE conversation_id=$1 AND epoch=1`, [cid(3)]);
    assert.equal(epochRow.created_by_account, uid(1));
    assert.equal(epochRow.created_by_device, deviceId(1));
    assert.equal(epochRow.member_count, 3);
    assert.equal(epochRow.member_ids, `{${uid(1)},${uid(2)},${uid(3)}}`);
    assert.deepEqual(await create(1, uid(2), deviceId(2), [wrapFor(2, 'b')]),
      { created: false, epoch: 1 });
    assert.equal((await one(db,
      'SELECT count(*)::int AS n FROM e2ee_group_key_wraps WHERE conversation_id=$1',
      [cid(3)])).n, 2, 'loser wraps are not stored');

    // Remaining member gets the epoch key by put; puts never overwrite.
    assert.deepEqual((await state(uid(3))).myWraps, []);
    assert.deepEqual(await put(1, uid(1), deviceId(1), [wrapFor(3, 'c')]),
      { inserted: 1 });
    const replacement = wrapFor(3, 'c');
    replacement.wrappedKey = { ...replacement.wrappedKey,
      wrappedKey: 'x'.repeat(64) };
    assert.deepEqual(await put(1, uid(1), deviceId(1), [replacement]),
      { inserted: 0 });
    assert.equal((await one(db,
      `SELECT wrapped_key->>'wrappedKey' AS wrapped FROM e2ee_group_key_wraps
        WHERE conversation_id=$1 AND epoch=1 AND account_id=$2`,
      [cid(3), uid(3)])).wrapped, 'w'.repeat(64));
    const mine = (await state(uid(3))).myWraps;
    assert.equal(mine.length, 1);
    assert.deepEqual(
      [mine[0].epoch, mine[0].account_id, mine[0].device_id,
       mine[0].key_version, mine[0].fingerprint],
      [1, uid(3), deviceId(3), 1, 'c'.repeat(64)]);
    assert.equal(mine[0].wrapped_key.wrappedKey, 'w'.repeat(64));
    assert.deepEqual((await page(2, 1)).devices[0].wrapEpochs, [1]);

    // Invalid targets: non-member, fingerprint mismatch, envelope/row
    // mismatch, spoofed actor device, unknown epoch.
    await assert.rejects(put(1, uid(1), deviceId(1), [wrapFor(4, 'd')]));
    const wrongFp = wrapFor(2, 'b', { fingerprint: 'f'.repeat(64) });
    wrongFp.wrappedKey = { ...wrongFp.wrappedKey, fingerprint: 'f'.repeat(64) };
    await assert.rejects(put(1, uid(1), deviceId(1), [wrongFp]));
    const mismatched = wrapFor(2, 'b');
    mismatched.wrappedKey = { ...mismatched.wrappedKey, accountId: uid(2) };
    await assert.rejects(put(1, uid(1), deviceId(1), [mismatched]),
      'nested envelope must have exactly the four envelope keys');
    const badEnvelopeType = wrapFor(2, 'b');
    badEnvelopeType.wrappedKey = { ...badEnvelopeType.wrappedKey, salt: 42 };
    await assert.rejects(put(1, uid(1), deviceId(1), [badEnvelopeType]));
    await assert.rejects(put(1, uid(1), deviceId(2), [wrapFor(2, 'b')]));
    await assert.rejects(put(9, uid(1), deviceId(1), [wrapFor(2, 'b')]));
    await assert.rejects(put(1, uid(1), deviceId(1), []));
    await assert.rejects(put(1, uid(1), deviceId(1),
      Array.from({ length: 501 }, () => wrapFor(2, 'b'))));

    // New member: no wraps yet (empty wrapEpochs), no rotation needed for
    // an addition, and a history wrap for the old epoch gives full access.
    await db.query(
      "INSERT INTO conversation_members(conversation_id,user_id,role) VALUES ($1,$2,'member')",
      [cid(3), uid(4)]);
    const joined = await page(3, 1);
    assert.deepEqual(joined.participants.map(row => row.account_id), [uid(4)]);
    assert.deepEqual(joined.devices[0].wrapEpochs, []);
    assert.equal((await state(uid(4))).needsRotation, false);
    assert.deepEqual(await put(1, uid(1), deviceId(1), [wrapFor(4, 'd')]),
      { inserted: 1 });
    assert.deepEqual((await state(uid(4))).myWraps.map(row => row.epoch), [1]);

    // Removal forces rotation; the removed member is not a valid wrap
    // target for the new epoch and the failed create is atomic.
    await db.query(
      'DELETE FROM conversation_members WHERE conversation_id=$1 AND user_id=$2',
      [cid(3), uid(3)]);
    assert.equal((await state(uid(1))).needsRotation, true);
    await assert.rejects(create(2, uid(1), deviceId(1),
      [wrapFor(1, 'a'), wrapFor(3, 'c')]));
    assert.equal((await state(uid(1))).epoch, 1);
    await assert.rejects(create(2, uid(3), deviceId(3), [wrapFor(1, 'a')]),
      'removed member cannot create epochs');
    assert.deepEqual(await create(2, uid(1), deviceId(1),
      [wrapFor(1, 'a'), wrapFor(2, 'b'), wrapFor(4, 'd')]),
      { created: true, epoch: 2 });
    const rotated = await state(uid(4));
    assert.equal(rotated.epoch, 2);
    assert.deepEqual(rotated.epochs, [1, 2]);
    assert.equal(rotated.needsRotation, false);
    assert.equal(rotated.memberCount, 3);
    assert.deepEqual(rotated.myWraps.map(row => row.epoch), [1, 2]);
    assert.equal((await one(db,
      `SELECT member_ids::text AS member_ids FROM e2ee_group_epochs
        WHERE conversation_id=$1 AND epoch=2`, [cid(3)])).member_ids,
      `{${uid(1)},${uid(2)},${uid(4)}}`);
    assert.deepEqual((await page(2, 1)).devices[0].wrapEpochs, [1, 2]);

    // Device key rotation: uid(4)'s wraps stop counting (myWraps and
    // wrapEpochs only match the device's current key_version) until the
    // epoch keys are re-wrapped for the new key_version, which replaces
    // the stale rows; a same-key_version put still never overwrites and
    // a stale-key_version put is rejected outright.
    await db.query(
      `UPDATE e2ee_devices SET key_version=2, fingerprint=$2
        WHERE account_id=$1`, [uid(4), 'e'.repeat(64)]);
    assert.deepEqual((await state(uid(4))).myWraps, []);
    assert.deepEqual((await page(2, 1)).devices[0].wrapEpochs, []);
    await assert.rejects(put(1, uid(1), deviceId(1), [wrapFor(4, 'd')]),
      'stale key_version target rejected');
    assert.deepEqual(
      await put(1, uid(1), deviceId(1), [wrapFor(4, 'e', { keyVersion: 2 })]),
      { inserted: 1 }, 'stale wrap replaced for the rotated device');
    assert.deepEqual(
      await put(2, uid(1), deviceId(1), [wrapFor(4, 'e', { keyVersion: 2 })]),
      { inserted: 1 });
    const rewrapped = (await state(uid(4))).myWraps;
    assert.deepEqual(rewrapped.map(row => [row.epoch, row.key_version]),
      [[1, 2], [2, 2]]);
    assert.deepEqual(Object.keys(rewrapped[0].wrapped_key).sort(),
      ['ephemeralPublicKey', 'nonce', 'salt', 'wrappedKey']);
    assert.deepEqual((await page(2, 1)).devices[0].wrapEpochs, [1, 2]);
    const sameVersion = wrapFor(4, 'e', { keyVersion: 2 });
    sameVersion.wrappedKey = { ...sameVersion.wrappedKey,
      wrappedKey: 'x'.repeat(64) };
    assert.deepEqual(await put(1, uid(1), deviceId(1), [sameVersion]),
      { inserted: 0 }, 'same key_version never overwrites');

    // Signer keys: current + historical, historicalSigningKeys format,
    // including removed and revoked senders (no membership filter on
    // target accounts; uid(3) is out of the group and now revoked).
    await db.query(
      `INSERT INTO e2ee_device_key_history(account_id,device_id,key_version,
         public_key_jwk,fingerprint,signing_public_key_jwk,signing_fingerprint,
         signing_key_version)
       VALUES ($1,$2,1,$3::jsonb,$4,$5::jsonb,$6,1)`,
      [uid(2), deviceId(2), jwk('b'), 'b'.repeat(64), jwk('Z'), 'f'.repeat(64)]);
    await db.query(
      `UPDATE e2ee_devices SET status='revoked', revoked_at=now()
        WHERE account_id=$1`, [uid(3)]);
    const signerKeys = (await one(db,
      'SELECT e2ee_group_signer_keys($1,$2::uuid[]) AS result',
      [cid(3), [uid(2), uid(3)]])).result;
    assert.deepEqual(signerKeys.map(row => [row.account_id, row.status]),
      [[uid(2), 'historical'], [uid(2), 'trusted'], [uid(3), 'revoked']]);
    for (const row of signerKeys)
      assert.deepEqual(Object.keys(row).sort(),
        ['account_id', 'device_id', 'fingerprint', 'key_version',
         'public_key_jwk', 'status']);
    assert.equal(signerKeys[0].fingerprint, 'f'.repeat(64));
    assert.deepEqual((await one(db,
      'SELECT e2ee_group_signer_keys($1,$2::uuid[]) AS result',
      [cid(3), []])).result, []);
  } finally { await db.close(); }
});

test.skip('epoch tables and RPCs are service_role only; envelope shape constraint', async () => {
  const db = await setup();
  try {
    for (const table of ['e2ee_group_epochs', 'e2ee_group_key_wraps']) {
      assert.equal((await one(db,
        'SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',
        ['public.' + table])).relrowsecurity, true, table + ' RLS on');
      for (const role of ['anon', 'authenticated'])
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          assert.equal((await one(db,
            'SELECT has_table_privilege($1,$2,$3) AS ok',
            [role, 'public.' + table, privilege])).ok, false,
            `${role} ${privilege} ${table}`);
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        assert.equal((await one(db,
          'SELECT has_table_privilege($1,$2,$3) AS ok',
          ['service_role', 'public.' + table, privilege])).ok, true,
          `service_role ${privilege} ${table}`);
    }
    const functions = [
      'public.e2ee_group_key_state(uuid,uuid)',
      'public.e2ee_group_directory_page(uuid,integer,integer)',
      'public.e2ee_group_create_epoch(uuid,integer,uuid,text,jsonb)',
      'public.e2ee_group_put_wraps(uuid,integer,uuid,text,jsonb)',
      'public.e2ee_group_signer_keys(uuid,uuid[])',
      'public.e2ee_group_require_actor(uuid,uuid,text)',
      'public.e2ee_group_validate_key_wraps(uuid,jsonb)'
    ];
    for (const fn of functions) {
      for (const role of ['public', 'anon', 'authenticated'])
        assert.equal((await one(db,
          'SELECT has_function_privilege($1,$2,$3) AS ok',
          [role, fn, 'EXECUTE'])).ok, false, `${role} execute ${fn}`);
    }
    for (const fn of functions.slice(0, 5))
      assert.equal((await one(db,
        'SELECT has_function_privilege($1,$2,$3) AS ok',
        ['service_role', fn, 'EXECUTE'])).ok, true, `service_role execute ${fn}`);

    // Basic wrapped_key shape + member_count consistency constraints.
    await assert.rejects(db.query(
      `INSERT INTO e2ee_group_epochs(conversation_id,epoch,created_by_account,
         created_by_device,member_ids,member_count)
       VALUES ($1,1,$2,$3,ARRAY[$2]::uuid[],2)`,
      [cid(3), uid(1), deviceId(1)]));
    await db.query(
      `INSERT INTO e2ee_group_epochs(conversation_id,epoch,created_by_account,
         created_by_device,member_ids,member_count)
       VALUES ($1,1,$2,$3,ARRAY[$2]::uuid[],1)`,
      [cid(3), uid(1), deviceId(1)]);
    const insertWrap = wrappedKey => db.query(
      `INSERT INTO e2ee_group_key_wraps(conversation_id,epoch,account_id,
         device_id,key_version,fingerprint,wrapped_key,created_by_account,
         created_by_device)
       VALUES ($1,1,$2,$3,1,$4,$5::jsonb,$2,$3)`,
      [cid(3), uid(1), deviceId(1), 'a'.repeat(64), JSON.stringify(wrappedKey)]);
    const good = wrapFor(1, 'a').wrappedKey;
    await assert.rejects(insertWrap({ ...good, extra: true }));
    const missing = { ...good }; delete missing.salt;
    await assert.rejects(insertWrap(missing));
    await assert.rejects(insertWrap('not-an-object'));
    await insertWrap(good);
  } finally { await db.close(); }
});
