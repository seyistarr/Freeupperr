import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const trustMigration = readFileSync('supabase/migrations/20261215150000_e2ee_device_trust.sql','utf8');
const signingMigration = readFileSync('supabase/migrations/20261216170000_e2ee_device_signing_binding.sql','utf8');
const account = '00000000-0000-4000-8000-000000000001';
const account2 = '00000000-0000-4000-8000-000000000002';
const device = n => 'device_identifier_' + String(n).padStart(8,'0');
const fp = n => String(n).repeat(64);
const jwk = n => ({kty:'EC',crv:'P-256',x:String(n).repeat(43),y:String(9-n).repeat(43)});

async function database() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${account}'),('${account2}');
  `);
  await db.exec(trustMigration);
  await db.exec(signingMigration);
  return db;
}

test('both device migrations apply cleanly to a disposable PostgreSQL database', async () => {
  const db = await database();
  try {
    const columns = await db.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='e2ee_devices'
    `);
    const names = new Set(columns.rows.map(row => row.column_name));
    for (const name of ['signing_public_key_jwk','signing_fingerprint','signing_key_version'])
      assert.ok(names.has(name), 'missing ' + name);
    const funcs = await db.query(`
      SELECT proname FROM pg_proc JOIN pg_namespace n ON n.oid=pronamespace
      WHERE n.nspname='public' AND proname IN (
        'e2ee_register_device_bound','e2ee_bind_device_signing_key',
        'e2ee_approve_device_bound','e2ee_revoke_device_bound',
        'e2ee_rotate_device_keys_bound'
      )
    `);
    assert.equal(funcs.rows.length, 5);
  } finally { await db.close(); }
});

test('bound registration is atomic and rejects private or incomplete signing keys', async () => {
  const db = await database();
  try {
    await assert.rejects(db.query(`
      INSERT INTO e2ee_devices(account_id,device_id,public_key_jwk,fingerprint,
        signing_public_key_jwk,signing_fingerprint,signing_key_version,label,status,approved_at)
      VALUES ($1,$2,$3,$4,$5,NULL,1,'device','trusted',now())
    `,[account,device(1),jwk(1),fp(1),jwk(2)]));
    await assert.rejects(db.query(
      'SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),{...jwk(1),d:'private'},fp(1),jwk(2),fp(2),'device']
    ));
    const status = await db.query(
      'SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7) AS status',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'device']
    );
    assert.equal(status.rows[0].status,'trusted');
    const row = await db.query(
      'SELECT signing_fingerprint,signing_key_version FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [account,device(1)]
    );
    assert.equal(row.rows[0].signing_fingerprint,fp(2));
    assert.equal(row.rows[0].signing_key_version,1);
  } finally { await db.close(); }
});

test('legacy binding is one-time and anchored to the existing ECDH fingerprint', async () => {
  const db = await database();
  try {
    await db.query('SELECT e2ee_register_device($1,$2,$3,$4,$5)',
      [account,device(1),jwk(1),fp(1),'legacy']);
    assert.equal((await db.query(
      'SELECT e2ee_bind_device_signing_key($1,$2,$3,$4,$5) AS ok',
      [account,device(1),fp(9),jwk(2),fp(2)]
    )).rows.length,0);
    await assert.rejects(db.query(
      'SELECT e2ee_bind_device_signing_key($1,$2,$3,$4,$5)',
      [account,device(1),fp(9),jwk(2),fp(2)]
    ));
    await db.query(
      'SELECT e2ee_bind_device_signing_key($1,$2,$3,$4,$5)',
      [account,device(1),fp(1),jwk(2),fp(2)]
    );
    await assert.rejects(db.query(
      'SELECT e2ee_bind_device_signing_key($1,$2,$3,$4,$5)',
      [account,device(1),fp(1),jwk(3),fp(3)]
    ));
  } finally { await db.close(); }
});

test('approval requires a bound actor and a target with a signing binding', async () => {
  const db = await database();
  try {
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'trusted']);
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(2),jwk(3),fp(3),jwk(4),fp(4),'pending']);
    await assert.rejects(db.query(
      'SELECT e2ee_approve_device_bound($1,$2,$3,$4)',
      [account,device(1),fp(9),device(2)]
    ));
    const result = await db.query(
      'SELECT e2ee_approve_device_bound($1,$2,$3,$4) AS ok',
      [account,device(1),fp(2),device(2)]
    );
    assert.equal(result.rows[0].ok,true);
    assert.equal((await db.query(
      'SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [account,device(2)]
    )).rows[0].status,'trusted');
  } finally { await db.close(); }
});

test('rotation preserves both old public keys and rejects stale snapshots', async () => {
  const db = await database();
  try {
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'trusted']);
    await assert.rejects(db.query(
      'SELECT e2ee_rotate_device_keys_bound($1,$2,$3,$4,$5,$6,$7,$8)',
      [account,device(1),fp(9),fp(2),jwk(3),fp(3),jwk(4),fp(4)]
    ));
    const result = await db.query(
      'SELECT e2ee_rotate_device_keys_bound($1,$2,$3,$4,$5,$6,$7,$8) AS version',
      [account,device(1),fp(1),fp(2),jwk(3),fp(3),jwk(4),fp(4)]
    );
    assert.equal(result.rows[0].version,2);
    const history = await db.query(
      'SELECT fingerprint,signing_fingerprint,key_version FROM e2ee_device_key_history WHERE account_id=$1 AND device_id=$2',
      [account,device(1)]
    );
    assert.deepEqual(history.rows,[{fingerprint:fp(1),signing_fingerprint:fp(2),key_version:1}]);
    const current = await db.query(
      'SELECT fingerprint,signing_fingerprint,key_version,signing_key_version FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [account,device(1)]
    );
    assert.deepEqual(current.rows[0],{
      fingerprint:fp(3),signing_fingerprint:fp(4),key_version:2,signing_key_version:2
    });
  } finally { await db.close(); }
});

test('revocation requires a bound actor and cannot revoke the final trusted device', async () => {
  const db = await database();
  try {
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(1),jwk(1),fp(1),jwk(2),fp(2),'trusted']);
    await assert.rejects(db.query(
      'SELECT e2ee_revoke_device_bound($1,$2,$3,$4)',
      [account,device(1),fp(9),device(1)]
    ));
    await assert.rejects(db.query(
      'SELECT e2ee_revoke_device_bound($1,$2,$3,$4)',
      [account,device(1),fp(2),device(1)]
    ));
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account,device(2),jwk(3),fp(3),jwk(4),fp(4),'second']);
    await db.query('SELECT e2ee_approve_device_bound($1,$2,$3,$4)',
      [account,device(1),fp(2),device(2)]);
    const result = await db.query(
      'SELECT e2ee_revoke_device_bound($1,$2,$3,$4) AS ok',
      [account,device(1),fp(2),device(2)]
    );
    assert.equal(result.rows[0].ok,true);
    assert.equal((await db.query(
      'SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',
      [account,device(2)]
    )).rows[0].status,'revoked');
  } finally { await db.close(); }
});
