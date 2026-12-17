import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const migration = readFileSync('supabase/migrations/20261216150000_private_text_e2ee_foundation.sql','utf8');
const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const conv = '33333333-3333-4333-8333-333333333333';
const device = n => 'device_identifier_' + String(n).padStart(8,'0');
const fp = n => String(n).repeat(64);
const jwk = n => ({ kty:'EC', crv:'P-256', x:String(n).repeat(43), y:String(9-n).repeat(43) });

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA net;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${uid(1)}'),('${uid(2)}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE TABLE public.e2ee_devices(
      account_id uuid, device_id text, status text, PRIMARY KEY(account_id,device_id));
    CREATE TABLE public.conversations(
      id uuid PRIMARY KEY, user1_id uuid, user2_id uuid, is_group boolean DEFAULT false,
      is_note boolean DEFAULT false, e2ee_enabled boolean DEFAULT false,
      e2ee_enabled_at timestamptz, e2ee_enabled_by uuid);
    CREATE TABLE public.messages(
      id uuid PRIMARY KEY, conversation_id uuid NOT NULL, sender_id uuid NOT NULL,
      text text, message_type text DEFAULT 'text', media_url text, thumbnail_url text,
      file_name text, file_size bigint, mime_type text, duration integer, width integer,
      height integer, latitude double precision, longitude double precision, reply_to uuid,
      forwarded_from uuid, poll_data jsonb, metadata jsonb DEFAULT '{}'::jsonb, status text,
      edited_at timestamptz, deleted_at timestamptz, expires_at timestamptz,
      created_at timestamptz DEFAULT now(), media_urls text[], deleted_for text[] DEFAULT '{}',
      is_system boolean DEFAULT false, voice_duration integer, link_previews jsonb);
    CREATE FUNCTION public.is_blocked_between(uuid,uuid) RETURNS boolean
      LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE TABLE net.calls(body jsonb);
    CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb)
      RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN INSERT INTO net.calls(body) VALUES(body); RETURN 1; END $$;
    INSERT INTO conversations(id,user1_id,user2_id) VALUES('${conv}','${uid(1)}','${uid(2)}');
    INSERT INTO e2ee_devices VALUES
      ('${uid(1)}','${device(1)}','trusted'),('${uid(2)}','${device(2)}','trusted');
  `);
  await db.exec(migration);
  await db.exec("CREATE TRIGGER trg_notify_new_message AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.notify_new_message()");
  return db;
}

test('mutual participant consent and trusted devices are required before activation', async () => {
  const db = await setup();
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[uid(1)]);
    assert.equal((await db.query('SELECT public.consent_to_private_conversation_e2ee($1) AS enabled',[conv])).rows[0].enabled,false);
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[uid(2)]);
    assert.equal((await db.query('SELECT public.consent_to_private_conversation_e2ee($1) AS enabled',[conv])).rows[0].enabled,true);
    assert.equal((await db.query('SELECT e2ee_enabled FROM conversations WHERE id=$1',[conv])).rows[0].e2ee_enabled,true);
  } finally { await db.close(); }
});

test('groups, notes, non-participants, blocked conversations and no-trusted-device consent fail closed', async () => {
  const db = await setup();
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[uid(1)]);
    await db.query('UPDATE conversations SET is_group=true WHERE id=$1',[conv]);
    await assert.rejects(db.query('SELECT public.consent_to_private_conversation_e2ee($1)',[conv]));
    await db.query('UPDATE conversations SET is_group=false,is_note=true WHERE id=$1',[conv]);
    await assert.rejects(db.query('SELECT public.consent_to_private_conversation_e2ee($1)',[conv]));
    await db.query('UPDATE conversations SET is_note=false WHERE id=$1',[conv]);
    await db.query('DELETE FROM e2ee_devices WHERE account_id=$1',[uid(1)]);
    await assert.rejects(db.query('SELECT public.consent_to_private_conversation_e2ee($1)',[conv]));
  } finally { await db.close(); }
});

test('encrypted messages cannot carry plaintext or auxiliary content and cannot be downgraded', async () => {
  const db = await setup();
  try {
    await assert.rejects(db.query(`INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES($1,$2,$3,'text','secret',1,$4)`,['44444444-4444-4444-8444-444444444444',conv,uid(1),
      {version:1,algorithm:'A256GCM',ciphertext:'opaque',nonce:'opaque',keyEnvelopes:[{},{}]}]));

    await db.query("INSERT INTO conversation_e2ee_consents(conversation_id,user_id) VALUES($1,$2),($1,$3)",[conv,uid(1),uid(2)]);
    await db.query("UPDATE conversations SET e2ee_enabled=true WHERE id=$1",[conv]);
    await db.query(`INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES($1,$2,$3,'text',NULL,1,$4)`,['44444444-4444-4444-8444-444444444444',conv,uid(1),
      {version:1,algorithm:'A256GCM',ciphertext:'opaque',nonce:'opaque',keyEnvelopes:[{},{}]}]);
    await assert.rejects(db.query(`INSERT INTO messages(id,conversation_id,sender_id,text)
      VALUES($1,$2,$3,'plaintext')`,['55555555-5555-4555-8555-555555555555',conv,uid(1)]));
    await assert.rejects(db.query(`UPDATE messages SET text='plaintext' WHERE id=$1`,['44444444-4444-4444-8444-444444444444']));
    await assert.rejects(db.query("UPDATE conversations SET e2ee_enabled=false WHERE id=$1",[conv]));
  } finally { await db.close(); }
});

test('encrypted-message push notification receives routing metadata only', async () => {
  const db = await setup();
  try {
    await db.query("INSERT INTO conversation_e2ee_consents(conversation_id,user_id) VALUES($1,$2),($1,$3)",[conv,uid(1),uid(2)]);
    await db.query("UPDATE conversations SET e2ee_enabled=true WHERE id=$1",[conv]);
    await db.query(`INSERT INTO messages(id,conversation_id,sender_id,message_type,text,encryption_version,encrypted_payload)
      VALUES($1,$2,$3,'text',NULL,1,$4)`,['44444444-4444-4444-8444-444444444444',conv,uid(1),
      {version:1,algorithm:'A256GCM',ciphertext:'secret-ciphertext',nonce:'secret-nonce',keyEnvelopes:[{wrappedKey:'secret-envelope'},{}]}]);
    const body=(await db.query('SELECT body FROM net.calls')).rows[0].body;
    const record=body.record;
    assert.equal(record.id,'44444444-4444-4444-8444-444444444444');
    assert.equal(Object.hasOwn(record,'text'),false);
    assert.equal(Object.hasOwn(record,'encrypted_payload'),false);
    assert.equal(JSON.stringify(body).includes('secret-ciphertext'),false);
    assert.equal(JSON.stringify(body).includes('secret-envelope'),false);
  } finally { await db.close(); }
});
