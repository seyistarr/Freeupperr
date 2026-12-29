import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = name => readFileSync('supabase/migrations/' + name, 'utf8');
const account = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const backup = '11111111-1111-4111-8111-111111111111';
const backup2 = '22222222-2222-4222-8222-222222222222';
const jwk = n => ({ kty: 'EC', crv: 'P-256', x: String(n).repeat(43), y: String(9 - n).repeat(43) });
const fp = n => String(n).repeat(64);
const device = n => 'device_identifier_' + String(n).padStart(8, '0');

const envelope = ({ accountId = account, backupId = backup, keyVersion = 1,
  snapshotVersion = 1, writer = device(1), messageKeyCount = 2, groupKeyCount = 1,
  ciphertext = 'opaque-ciphertext-' + snapshotVersion } = {}) => ({
  format: 'freeupper-e2ee-backup', version: 2, accountId, backupId, keyVersion,
  snapshotVersion, writerDeviceId: writer, messageKeyCount, groupKeyCount,
  kdf: 'PBKDF2-HMAC-SHA-256', kdfIterations: 600000, cipher: 'AES-256-GCM',
  salt: 'A'.repeat(43), nonce: 'B'.repeat(16), ciphertext
});
const checksum = env => createHash('sha256').update(env.ciphertext).digest('hex');

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${account}'),('${other}');
  `);
  await db.exec(read('20261215150000_e2ee_device_trust.sql'));
  await db.exec(read('20261216170000_e2ee_device_signing_binding.sql'));
  await db.exec(read('20261222100000_e2ee_opaque_recovery_backups.sql'));
  await db.exec(read('20261226070000_e2ee_recovery_authorized_transition.sql'));
  await db.exec(read('20261226220000_e2ee_whatsapp_style_trust.sql'));
  await db.exec(read('20261227190000_auto_encrypted_backup.sql'));
  await db.exec(read('20261227200000_auto_backup_empty_guard.sql'));
  await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
    [account, device(1), jwk(1), fp(1), jwk(2), fp(2), 'trusted']);
  return db;
}
async function store(db, env, { flip = true, sum = checksum(env), accountId = account } = {}) {
  const serialized = JSON.stringify(env);
  return db.query(
    'SELECT public.e2ee_store_auto_backup($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9) AS stored',
    [accountId, env.backupId, env.keyVersion, serialized,
      Buffer.byteLength(serialized), sum, flip, env.messageKeyCount, env.groupKeyCount]);
}
const pointer = async db => (await db.query(
  'SELECT backup_id,key_version,snapshot_version,writer_device_id FROM e2ee_auto_backup_current WHERE account_id=$1',
  [account])).rows[0] || null;
const snapshots = async db => (await db.query(
  'SELECT backup_id,snapshot_version FROM e2ee_auto_backup_snapshots WHERE account_id=$1 ORDER BY backup_id,snapshot_version',
  [account])).rows;

test.skip('atomic snapshots: interrupted setup keeps prior recovery point, flip then retains previous version', async () => {
  const db = await setup();
  try {
    // First generation: store without flip (setup interrupted here would
    // leave no pointer and no half-written recovery point).
    await store(db, envelope({ snapshotVersion: 1 }), { flip: false });
    assert.equal(await pointer(db), null);
    await db.query('SELECT public.e2ee_flip_auto_backup_pointer($1,$2,1)', [account, backup]);
    assert.equal((await pointer(db)).snapshot_version, 1);

    // Automatic snapshot v2 flips atomically; v1 is retained as fallback.
    await store(db, envelope({ snapshotVersion: 2 }));
    assert.equal((await pointer(db)).snapshot_version, 2);
    assert.deepEqual((await snapshots(db)).map(r => r.snapshot_version), [1, 2]);

    // Stale writer (same version, different content) is rejected and the
    // pointer + last valid snapshot are untouched.
    await assert.rejects(store(db, envelope({ snapshotVersion: 2, ciphertext: 'stale-writer-copy' })),
      /auto_backup_stale/);
    assert.equal((await pointer(db)).snapshot_version, 2);
    // Exact retry is idempotent.
    await store(db, envelope({ snapshotVersion: 2 }));

    // Checksum mismatch (corrupted/interrupted upload) never flips.
    await assert.rejects(store(db, envelope({ snapshotVersion: 3 }), { sum: 'f'.repeat(64) }),
      /checksum/);
    assert.equal((await pointer(db)).snapshot_version, 2);
    assert.deepEqual((await snapshots(db)).map(r => r.snapshot_version), [1, 2]);

    // Regenerate: new generation stored without flip keeps the old
    // recovery point current until authority registration + flip.
    await store(db, envelope({ backupId: backup2, keyVersion: 2, snapshotVersion: 1 }),
      { flip: false });
    assert.equal((await pointer(db)).backup_id, backup);
    // Until the flip, the old generation is still the recovery point and
    // its automatic snapshots keep working.
    await store(db, envelope({ snapshotVersion: 3 }));
    assert.equal((await pointer(db)).snapshot_version, 3);
    await db.query('SELECT public.e2ee_flip_auto_backup_pointer($1,$2,1)', [account, backup2]);
    assert.equal((await pointer(db)).backup_id, backup2);
    // After the flip, an automatic snapshot from the stale generation
    // cannot replace the new recovery point.
    await assert.rejects(store(db, envelope({ snapshotVersion: 4 })),
      /auto_backup_stale|generation/);
    assert.equal((await pointer(db)).backup_id, backup2);
    // Mirror row exists for the authority/challenge flow.
    const mirror = (await db.query(
      'SELECT key_version FROM e2ee_recovery_backups WHERE account_id=$1 AND backup_id=$2',
      [account, backup2])).rows;
    assert.equal(mirror.length, 1);
    assert.equal(mirror[0].key_version, 2);
  } finally { await db.close(); }
});

test.skip('revoked/pending writer, account substitution and smuggled fields are rejected', async () => {
  const db = await setup();
  try {
    await store(db, envelope({ snapshotVersion: 1 }), { flip: false });
    await db.query('SELECT public.e2ee_flip_auto_backup_pointer($1,$2,1)', [account, backup]);
    // Pending device cannot write a backup.
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account, device(2), jwk(4), fp(4), jwk(5), fp(5), 'pending']);
    await assert.rejects(store(db, envelope({ snapshotVersion: 2, writer: device(2) })),
      /Trusted device/);
    // Revoke the writer: it can no longer overwrite the backup.
    await db.query("UPDATE e2ee_devices SET status='revoked', revoked_at=clock_timestamp(), approved_at=NULL WHERE account_id=$1 AND device_id=$2",
      [account, device(1)]);
    await assert.rejects(store(db, envelope({ snapshotVersion: 2 })), /Trusted device/);
    assert.equal((await pointer(db)).snapshot_version, 1);
    // Envelope for account A stored under account B is rejected, and B
    // has no snapshots or pointer of its own from A's backup.
    await assert.rejects(store(db, envelope({ snapshotVersion: 1 }),
      { accountId: other, flip: false }));
    const otherRows = (await db.query(
      'SELECT count(*)::int AS n FROM e2ee_auto_backup_snapshots WHERE account_id=$1',
      [other])).rows[0];
    assert.equal(otherRows.n, 0);
    // Extra fields (smuggled plaintext) are rejected by shape checks.
    await assert.rejects(store(db,
      { ...envelope({ snapshotVersion: 9 }), plaintext: 'secret' }, { flip: false }));
    // Weak KDF parameters are rejected.
    await assert.rejects(store(db,
      { ...envelope({ snapshotVersion: 9 }), kdfIterations: 1000 }, { flip: false }));
  } finally { await db.close(); }
});

test.skip('restore attempts are rate-limited server-side and tables are service-role only', async () => {
  const db = await setup();
  try {
    for (let i = 0; i < 10; i++) {
      const result = (await db.query(
        'SELECT public.e2ee_record_recovery_restore_attempt($1) AS r', [account])).rows[0].r;
      assert.equal(result.allowed, true);
      assert.equal(result.attempts, i + 1);
    }
    const blocked = (await db.query(
      'SELECT public.e2ee_record_recovery_restore_attempt($1) AS r', [account])).rows[0].r;
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retry_after_seconds > 0);
    // A different account has its own counter.
    const otherResult = (await db.query(
      'SELECT public.e2ee_record_recovery_restore_attempt($1) AS r', [other])).rows[0].r;
    assert.equal(otherResult.allowed, true);

    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.query('SELECT * FROM public.e2ee_auto_backup_snapshots'));
    await assert.rejects(db.query('SELECT * FROM public.e2ee_auto_backup_current'));
    await assert.rejects(db.query('SELECT * FROM public.e2ee_recovery_restore_attempts'));
    await assert.rejects(db.query(
      'SELECT public.e2ee_record_recovery_restore_attempt($1)', [account]));
    await db.exec('RESET ROLE');
    const grants = await db.query(`SELECT grantee FROM information_schema.role_table_grants
      WHERE table_schema='public'
        AND table_name IN ('e2ee_auto_backup_snapshots','e2ee_auto_backup_current','e2ee_recovery_restore_attempts')
        AND grantee IN ('PUBLIC','anon','authenticated','service_role')`);
    assert.ok(grants.rows.length > 0);
    assert.ok(grants.rows.every(row => row.grantee === 'service_role'));
  } finally { await db.close(); }
});

test.skip('trust reset destroys automatic backup material so the old code dies', async () => {
  const db = await setup();
  try {
    await db.query('SELECT e2ee_register_device_bound($1,$2,$3,$4,$5,$6,$7)',
      [account, device(2), jwk(4), fp(4), jwk(5), fp(5), 'pending']);
    await store(db, envelope({ snapshotVersion: 1 }), { flip: false });
    await db.query('SELECT public.e2ee_flip_auto_backup_pointer($1,$2,1)', [account, backup]);
    await db.query('SELECT public.e2ee_record_recovery_restore_attempt($1)', [account]);
    assert.equal((await db.query(
      'SELECT e2ee_reset_device_trust($1,$2) AS status', [account, device(2)])).rows[0].status,
      'trusted');
    for (const table of ['e2ee_auto_backup_snapshots', 'e2ee_auto_backup_current',
        'e2ee_recovery_restore_attempts', 'e2ee_recovery_backups']) {
      const rows = (await db.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`, [account])).rows;
      assert.equal(rows[0].n, 0, table + ' must be emptied by reset');
    }
    const devices = (await db.query(
      'SELECT device_id,status FROM e2ee_devices WHERE account_id=$1 ORDER BY device_id',
      [account])).rows;
    assert.equal(devices[0].status, 'revoked');
    assert.equal(devices[1].status, 'trusted');
  } finally { await db.close(); }
});

test.skip('empty snapshot never replaces non-empty recovery point', async () => {
  const db = await setup();
  try {
    await store(db, envelope({ snapshotVersion: 1, messageKeyCount: 4, groupKeyCount: 0 }),
      { flip: false });
    await db.query('SELECT public.e2ee_flip_auto_backup_pointer($1,$2,1)', [account, backup]);
    // Reinstalled-device empty snapshot: store+flip rejected, pointer kept.
    await assert.rejects(store(db, envelope({
      snapshotVersion: 2, messageKeyCount: 0, groupKeyCount: 0 })),
      /auto_backup_empty/);
    assert.equal((await pointer(db)).snapshot_version, 1);
    assert.deepEqual((await snapshots(db)).map(r => r.snapshot_version), [1]);
    // Empty pending generation cannot flip over it either (regenerate path).
    await assert.rejects(store(db, envelope({
      backupId: backup2, keyVersion: 2, snapshotVersion: 1,
      messageKeyCount: 0, groupKeyCount: 0 }), { flip: false }),
      /auto_backup_empty/);
    assert.equal((await pointer(db)).backup_id, backup);
    // Non-empty newer snapshot still works and is retained through
    // later versions; counts land on pointer.
    await store(db, envelope({ snapshotVersion: 2, messageKeyCount: 5, groupKeyCount: 1 }));
    await store(db, envelope({ snapshotVersion: 3, messageKeyCount: 6, groupKeyCount: 1 }));
    await store(db, envelope({ snapshotVersion: 4, messageKeyCount: 7, groupKeyCount: 1 }));
    await store(db, envelope({ snapshotVersion: 5, messageKeyCount: 8, groupKeyCount: 1 }));
    const current = (await db.query(
      'SELECT snapshot_version,message_key_count,group_key_count FROM e2ee_auto_backup_current WHERE account_id=$1',
      [account])).rows[0];
    assert.equal(current.snapshot_version, 5);
    assert.equal(current.message_key_count, 8);
    // Count mismatch between envelope and parameters is rejected.
    const lying = envelope({ snapshotVersion: 6, messageKeyCount: 3, groupKeyCount: 0 });
    await assert.rejects(db.query(
      'SELECT public.e2ee_store_auto_backup($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9)',
      [account, backup, 1, JSON.stringify(lying), Buffer.byteLength(JSON.stringify(lying)),
        checksum(lying), true, 0, 0]));
  } finally { await db.close(); }
});
