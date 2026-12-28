import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const migration = readFileSync('supabase/migrations/20261222100000_e2ee_opaque_recovery_backups.sql','utf8');
const account = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const backup = '11111111-1111-4111-8111-111111111111';
const envelope = (accountId=account, backupId=backup, keyVersion=1, ciphertext='opaque-ciphertext') => ({
  format:'freeupper-e2ee-backup', version:1, accountId, backupId, keyVersion,
  kdf:'HKDF-SHA-256', cipher:'AES-256-GCM',
  salt:'A'.repeat(43), nonce:'B'.repeat(16), ciphertext
});
async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${account}'),('${other}');
  `);
  await db.exec(migration);
  return db;
}
async function store(db, accountId, backupId, version, value, bytesOverride) {
  const serialized = JSON.stringify(value);
  return db.query('SELECT public.e2ee_store_recovery_backup($1,$2,$3,$4::jsonb,$5) AS stored',
    [accountId,backupId,version,serialized,bytesOverride ?? Buffer.byteLength(serialized)]);
}

test.skip('opaque recovery migration applies and restricts table/RPC access to service_role', async () => {
  const db=await setup();
  try {
    const columns=await db.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='e2ee_recovery_backups'`);
    assert.deepEqual(new Set(columns.rows.map(x=>x.column_name)),
      new Set(['account_id','backup_id','key_version','envelope','envelope_bytes','created_at','updated_at']));
    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.query('SELECT * FROM public.e2ee_recovery_backups'));
    await assert.rejects(db.query('SELECT public.e2ee_store_recovery_backup($1,$2,1,$3::jsonb,100)',
      [account,backup,JSON.stringify(envelope())]));
    await db.exec('RESET ROLE');
    const grants=await db.query(`SELECT grantee, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema='public' AND table_name='e2ee_recovery_backups'
        AND grantee IN ('PUBLIC','anon','authenticated','service_role')`);
    assert.ok(grants.rows.length > 0);
    assert.ok(grants.rows.every(row=>row.grantee==='service_role'),
      'only service_role may have table privileges');
  } finally { await db.close(); }
});

test.skip('stores opaque account-bound envelopes and permits idempotent exact retry', async () => {
  const db=await setup();
  try {
    const value=envelope();
    assert.equal((await store(db,account,backup,1,value)).rows[0].stored,true);
    assert.equal((await store(db,account,backup,1,value)).rows[0].stored,true);
    const row=(await db.query('SELECT account_id,backup_id,key_version,envelope FROM e2ee_recovery_backups')).rows[0];
    assert.equal(row.account_id,account); assert.equal(row.backup_id,backup);
    assert.deepEqual(row.envelope,value);
    assert.equal(JSON.stringify(row).includes('plaintext message'),false);
  } finally { await db.close(); }
});

test.skip('same-version replacement and version rollback are rejected; higher version is accepted', async () => {
  const db=await setup();
  try {
    await store(db,account,backup,2,envelope(account,backup,2));
    await assert.rejects(store(db,account,backup,2,envelope(account,backup,2,'different-ciphertext')));
    await assert.rejects(store(db,account,backup,1,envelope(account,backup,1)));
    await store(db,account,backup,3,envelope(account,backup,3,'next-generation'));
    const row=(await db.query('SELECT key_version,envelope FROM e2ee_recovery_backups')).rows[0];
    assert.equal(row.key_version,3); assert.equal(row.envelope.ciphertext,'next-generation');
  } finally { await db.close(); }
});

test.skip('rejects malformed envelope, wrong account binding, oversized bytes and cross-account backup access', async () => {
  const db=await setup();
  try {
    await assert.rejects(store(db,account,backup,1,envelope(other,backup,1)));
    await assert.rejects(store(db,account,backup,1,{...envelope(),ciphertext:'bad space'}));
    await assert.rejects(store(db,account,backup,1,envelope(account,backup,1),6_000_001));
    await store(db,account,backup,1,envelope());
    const otherRows=await db.query('SELECT * FROM e2ee_recovery_backups WHERE account_id=$1 AND backup_id=$2',[other,backup]);
    assert.equal(otherRows.rows.length,0);
  } finally { await db.close(); }
});

const trustMigration = readFileSync('supabase/migrations/20261215150000_e2ee_device_trust.sql','utf8');
const signingMigration = readFileSync('supabase/migrations/20261216170000_e2ee_device_signing_binding.sql','utf8');
const transitionMigration = readFileSync('supabase/migrations/20261226070000_e2ee_recovery_authorized_transition.sql','utf8');
const whatsappTrustMigration = readFileSync('supabase/migrations/20261226220000_e2ee_whatsapp_style_trust.sql','utf8');
const jwk = n => ({kty:'EC',crv:'P-256',x:String(n).repeat(43),y:String(9-n).repeat(43)});
const fp = n => String(n).repeat(64);
const device = n => 'device_identifier_' + String(n).padStart(8,'0');

test.skip('kit restore trusts recovered device, replay rejected, superseded backups retired', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      INSERT INTO auth.users VALUES ('${account}'),('${other}');
    `);
    await db.exec(trustMigration);
    await db.exec(signingMigration);
    await db.exec(migration);
    await db.exec(transitionMigration);
    await db.exec(whatsappTrustMigration);

    // Extra envelope fields (e.g. smuggled plaintext) are rejected.
    await assert.rejects(store(db,account,backup,1,{...envelope(),plaintext:'secret'}));

    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'trusted']);
    await store(db,account,backup,1,envelope());
    // A non-trusted actor cannot register a recovery authority.
    await assert.rejects(db.query(
      'SELECT e2ee_register_recovery_authority($1,$2,$3,$4,1,$5,$6)',
      [account,device(9),fp(2),backup,jwk(3),fp(3)]));
    assert.equal((await db.query(
      'SELECT e2ee_register_recovery_authority($1,$2,$3,$4,1,$5,$6) AS ok',
      [account,device(1),fp(2),backup,jwk(3),fp(3)])).rows[0].ok,true);

    const nonce = 'N'.repeat(43);
    const challenge = (await db.query(
      "SELECT * FROM e2ee_create_recovery_challenge($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '1 minute')",
      [account,backup,device(2),jwk(4),fp(4),jwk(5),fp(5),nonce])).rows[0];
    assert.equal(challenge.key_version,1);
    assert.equal((await db.query(
      'SELECT e2ee_finalize_recovery($1,$2,$3,true,$4) AS status',
      [account,challenge.challenge_id,nonce,'Recovered device'])).rows[0].status,'trusted');
    const recovered = (await db.query(
      'SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [account,device(2)])).rows[0];
    assert.equal(recovered.status,'trusted','kit + recent session trusts the recovered device');
    const audit = (await db.query(
      "SELECT event FROM e2ee_device_audit WHERE account_id=$1 AND target_device_id=$2",
      [account,device(2)])).rows;
    assert.deepEqual(audit.map(row=>row.event),['recovery_trusted']);
    // Replay of the consumed challenge is rejected.
    await assert.rejects(db.query(
      'SELECT e2ee_finalize_recovery($1,$2,$3,true,$4)',
      [account,challenge.challenge_id,nonce,'Recovered device']));

    // A new backup generation retires the superseded envelope.
    const backup2 = '22222222-2222-4222-8222-222222222222';
    await store(db,account,backup2,2,envelope(account,backup2,2));
    await db.query('SELECT e2ee_register_recovery_authority($1,$2,$3,$4,2,$5,$6)',
      [account,device(1),fp(2),backup2,jwk(6),fp(6)]);
    const remaining = (await db.query(
      'SELECT backup_id FROM e2ee_recovery_backups WHERE account_id=$1',[account])).rows;
    assert.deepEqual(remaining.map(row=>row.backup_id),[backup2]);

    // Recovery tables/RPCs are service-role only.
    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.query('SELECT * FROM public.e2ee_recovery_authorities'));
    await assert.rejects(db.query('SELECT * FROM public.e2ee_recovery_challenges'));
    await assert.rejects(db.query(
      'SELECT public.e2ee_finalize_recovery($1,$2,$3,true,$4)',
      [account,challenge.challenge_id,nonce,'x']));
    await db.exec('RESET ROLE');
  } finally { await db.close(); }
});

test.skip('trust reset trusts pending target, revokes others, destroys recovery material', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      INSERT INTO auth.users VALUES ('${account}'),('${other}');
    `);
    await db.exec(trustMigration);
    await db.exec(signingMigration);
    await db.exec(migration);
    await db.exec(transitionMigration);
    await db.exec(whatsappTrustMigration);

    // First device trusted, second pending, backup + authority registered.
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'trusted']);
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(2),jwk(4),fp(4),jwk(5),fp(5),'pending']);
    await store(db,account,backup,1,envelope());
    await db.query('SELECT e2ee_register_recovery_authority($1,$2,$3,$4,1,$5,$6)',
      [account,device(1),fp(2),backup,jwk(3),fp(3)]);

    // Reset rejects trusted and unknown devices.
    await assert.rejects(db.query('SELECT e2ee_reset_device_trust($1,$2)',[account,device(1)]));
    await assert.rejects(db.query('SELECT e2ee_reset_device_trust($1,$2)',[account,device(9)]));
    await assert.rejects(db.query('SELECT e2ee_reset_device_trust($1,$2)',[other,device(2)]));

    assert.equal((await db.query('SELECT e2ee_reset_device_trust($1,$2) AS status',
      [account,device(2)])).rows[0].status,'trusted');
    const devices=(await db.query(
      'SELECT device_id,status,approved_at,revoked_at FROM e2ee_devices WHERE account_id=$1 ORDER BY device_id',
      [account])).rows;
    assert.equal(devices[0].status,'revoked'); assert.ok(devices[0].revoked_at);
    assert.equal(devices[1].status,'trusted'); assert.ok(devices[1].approved_at);
    for (const table of ['e2ee_recovery_backups','e2ee_recovery_authorities','e2ee_recovery_challenges']) {
      const rows=(await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`,[account])).rows;
      assert.equal(rows[0].n,0,table+' must be emptied by reset');
    }
    const audit=(await db.query(
      'SELECT target_device_id,event FROM e2ee_device_audit WHERE account_id=$1 ORDER BY id',
      [account])).rows;
    assert.ok(audit.some(row=>row.target_device_id===device(1)&&row.event==='revoked'));
    assert.ok(audit.some(row=>row.target_device_id===device(2)&&row.event==='trust_reset'));

    // Reset RPC is service-role only.
    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.query('SELECT public.e2ee_reset_device_trust($1,$2)',[account,device(2)]));
    await db.exec('RESET ROLE');
  } finally { await db.close(); }
});
