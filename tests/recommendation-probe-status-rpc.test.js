import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migration = await readFile(new URL(
  '../supabase/migrations/20261231162000_recommendation_probe_status_rpc.sql',
  import.meta.url), 'utf8');
const SIGNATURE = `public.rec_record_shadow_probe_status(
  text,boolean,boolean,boolean,boolean,boolean,boolean,boolean,
  boolean,boolean,boolean,boolean,timestamptz)`;
const FIELDS = ['status', 'current_key_present', 'current_key_format_ok',
  'previous_key_present', 'previous_key_format_ok',
  'previous_hmac_agreement', 'trigger_secret_present',
  'trigger_secret_distinct', 'service_role_present', 'rfc4231_ok',
  'hmac_agreement', 'tamper_rejected', 'checked_at'];

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE public.rec_config(key text PRIMARY KEY, value jsonb,
      updated_at timestamptz DEFAULT now());
    ALTER TABLE public.rec_config ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.rec_config FROM PUBLIC, anon, authenticated,
      service_role;
    INSERT INTO public.rec_config VALUES
      ('home_mmr_shadow_enabled','false',now()),
      ('home_mmr_serving_enabled','false',now());
    CREATE FUNCTION public.neighbour_probe() RETURNS text
      LANGUAGE sql AS $$ SELECT 'unchanged' $$;
  `);
  const before = (await db.query(`
    SELECT md5(pg_get_functiondef(oid)) AS hash FROM pg_proc
    WHERE proname='neighbour_probe'`)).rows[0].hash;
  await db.exec(migration);
  await db.exec(migration); // idempotent re-apply
  return { db, before };
}
const call = (db, status = 'pass', overrides = {}) => {
  const v = {
    status, current: true, currentFmt: true, prev: false, prevFmt: true,
    prevAgree: 'NULL', trigger: true, distinct: true, service: true,
    rfc: true, agree: true, tamper: true, checked: 'now()', ...overrides };
  return db.exec(`SELECT public.rec_record_shadow_probe_status(
    '${v.status}',${v.current},${v.currentFmt},${v.prev},${v.prevFmt},
    ${v.prevAgree},${v.trigger},${v.distinct},${v.service},${v.rfc},
    ${v.agree},${v.tamper},${v.checked})`);
};

test('service-role only, security definer, empty search_path', async () => {
  const { db, before } = await setup();
  const rows = (await db.query(`
    SELECT p.prosecdef,
      (SELECT setting FROM unnest(p.proconfig) AS setting
       WHERE setting LIKE 'search_path=%') AS search_path,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
      has_table_privilege('service_role', 'public.rec_config', 'INSERT')
        AS table_insert,
      has_table_privilege('service_role', 'public.rec_config', 'UPDATE')
        AS table_update
    FROM pg_proc p WHERE p.oid='${SIGNATURE}'::regprocedure`)).rows;
  assert.deepEqual(rows, [{ prosecdef: true, search_path: 'search_path=""',
    anon: false, auth: false, svc: true,
    table_insert: false, table_update: false }]);
  const after = (await db.query(`
    SELECT md5(pg_get_functiondef(oid)) AS hash FROM pg_proc
    WHERE proname='neighbour_probe'`)).rows[0].hash;
  assert.equal(after, before);
});

test('writes only fixed whitelisted record, idempotent', async () => {
  const { db } = await setup();
  await db.exec('SET ROLE service_role');
  await call(db);
  await call(db);
  await db.exec('RESET ROLE');
  const rows = (await db.query(
    `SELECT key,value FROM public.rec_config ORDER BY key`)).rows;
  assert.equal(rows.length, 3);
  const probe = rows.find(r => r.key === 'home_mmr_shadow_probe_status');
  assert.deepEqual(Object.keys(probe.value).sort(), [...FIELDS].sort());
  assert.equal(probe.value.status, 'pass');
  assert.equal(probe.value.previous_hmac_agreement, null);
  assert.match(probe.value.checked_at,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(rows.find(r => r.key === 'home_mmr_shadow_enabled').value, false);
  assert.equal(rows.find(r => r.key === 'home_mmr_serving_enabled').value, false);
});

test('genuine fail states record; inconsistent pass rejected', async () => {
  const { db } = await setup();
  await call(db, 'fail', { currentFmt: false, agree: false, tamper: false });
  await call(db, 'fail', { prev: true, prevAgree: 'NULL', agree: false });
  await assert.rejects(call(db, 'pass', { agree: false }),
    /invalid_probe_status/);
  await assert.rejects(call(db, 'pass', { prev: true, prevAgree: 'NULL' }),
    /invalid_probe_status/);
  await assert.rejects(call(db, 'pass', { prevAgree: 'true' }),
    /invalid_probe_status/);
  await assert.rejects(call(db, 'evil'), /invalid_probe_status/);
  await assert.rejects(call(db, 'fail', { checked: "now()-interval '2 days'" }),
    /invalid_probe_status/);
  const rows = (await db.query(`SELECT value FROM public.rec_config
    WHERE key='home_mmr_shadow_probe_status'`)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value.status, 'fail');
});
