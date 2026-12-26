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

test('opaque recovery migration applies and restricts table/RPC access to service_role', async () => {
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

test('stores opaque account-bound envelopes and permits idempotent exact retry', async () => {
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

test('same-version replacement and version rollback are rejected; higher version is accepted', async () => {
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

test('rejects malformed envelope, wrong account binding, oversized bytes and cross-account backup access', async () => {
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
