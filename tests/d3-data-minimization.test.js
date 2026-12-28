import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// D3: raw IP + user_agent must not persist anywhere in app data.
// Disposable PGlite modeling verified production pre-state (2026-12-27):
// user_sessions with ip/user_agent populated, profile_setup device label,
// audit_logs + client-supplied log_audit(p_ip, p_user_agent).
const migration = await readFile(
  new URL('../supabase/migrations/20261227230000_d3_data_minimization.sql', import.meta.url), 'utf8');
const me = '00000000-0000-4000-8000-000000000001';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${me}');
    CREATE TABLE public.profile_setup(
      user_id uuid PRIMARY KEY, setup_required boolean, setup_status text,
      detected_country_code text, detected_region text, detected_city text,
      detected_at timestamptz, signup_device_type text, signup_device_label text,
      updated_at timestamptz DEFAULT now());
    INSERT INTO public.profile_setup VALUES
      ('${me}', false, 'completed', 'NG', 'Lagos', 'Lagos', now(), 'android', 'Pixel 8', now());
    CREATE TABLE public.user_sessions(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      session_id text NOT NULL, ip text, user_agent text,
      city text, country text, country_code text, region text,
      device_type text, device_label text, os_name text, browser_name text,
      first_seen_at timestamptz, last_seen_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, session_id));
    ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.user_sessions FROM PUBLIC, anon, authenticated;
    -- Legacy row: raw identifiers + city/country, no derived device fields.
    INSERT INTO public.user_sessions(user_id, session_id, ip, user_agent,
      city, country)
    VALUES ('${me}', 'sess-1', '203.0.113.7',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
      'Lagos', 'Nigeria');
    CREATE TABLE public.audit_logs(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_id uuid, action text, target_type text, target_id uuid,
      ip text, user_agent text, created_at timestamptz DEFAULT now());
    INSERT INTO public.audit_logs(actor_id, action, ip, user_agent)
    VALUES ('${me}', 'test', '203.0.113.7', 'Mozilla/5.0');
    CREATE FUNCTION public.log_audit(p_action text, p_target_type text,
      p_target_id uuid, p_ip text, p_user_agent text)
    RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS
    $$ INSERT INTO public.audit_logs(action, target_type, target_id, ip, user_agent)
       VALUES (p_action, p_target_type, p_target_id, p_ip, p_user_agent) $$;
    GRANT EXECUTE ON FUNCTION public.log_audit(text,text,uuid,text,text) TO authenticated;
  `);
  await db.exec(migration);
  return db;
}
const one = async (db, sql) => (await db.query(sql)).rows[0];

test.skip('aggregates derived before raw IP/user_agent records are removed', async () => {
  const db = await setup();
  const s = await one(db, `SELECT ip, user_agent, device_type, device_label,
                             os_name, browser_name, city, country
                             FROM public.user_sessions WHERE session_id='sess-1'`);
  assert.equal(s.ip, null);
  assert.equal(s.user_agent, null);
  // Derived device intelligence preserved, incl. model.
  assert.equal(s.device_type, 'android');
  assert.equal(s.device_label, 'Pixel 8');
  assert.equal(s.os_name, 'Android');
  assert.equal(s.browser_name, 'Chrome');
  assert.equal(s.city, 'Lagos');
  assert.equal(s.country, 'Nigeria');
  const p = await one(db, `SELECT signup_device_label FROM public.profile_setup`);
  assert.equal(p.signup_device_label, 'Pixel 8');
  const a = await one(db, `SELECT count(*)::int AS n FROM public.audit_logs
                            WHERE ip IS NOT NULL OR user_agent IS NOT NULL`);
  assert.equal(a.n, 0);
});

test.skip('new registration cannot persist IP/user_agent (new + compat RPC)', async () => {
  const db = await setup();
  await db.query(`SELECT public.register_trusted_session(
    $1, 'sess-2', 'Lagos', 'Nigeria', 'NG', 'Lagos',
    'ios', 'iPhone', 'iOS', 'Safari')`, [me]);
  // Old Edge Function signature with identifiers: accepted, ignored.
  await db.query(`SELECT public.register_trusted_session(
    $1, 'sess-3', '198.51.100.9', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)',
    'Abuja', 'Nigeria', 'NG', 'FCT', 'android', 'Pixel 8', 'Android', 'Chrome')`, [me]);
  const rows = (await db.query(
    `SELECT session_id, ip, user_agent, device_type, device_label
       FROM public.user_sessions ORDER BY session_id`)).rows;
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.ip, null, r.session_id);
    assert.equal(r.user_agent, null, r.session_id);
  }
  assert.equal(rows[2].device_label, 'Pixel 8');
  // Direct writes are blocked by CHECK constraints, even privileged.
  await assert.rejects(db.query(
    `UPDATE public.user_sessions SET ip='203.0.113.7' WHERE session_id='sess-2'`));
  await assert.rejects(db.query(
    `UPDATE public.user_sessions SET user_agent='Mozilla' WHERE session_id='sess-2'`));
  await assert.rejects(db.query(
    `INSERT INTO public.audit_logs(action, ip) VALUES ('x', '203.0.113.7')`));
});

test.skip('log_audit no longer accepts or stores identifiers', async () => {
  const db = await setup();
  const fns = (await db.query(
    `SELECT pg_get_function_identity_arguments(oid) AS args
       FROM pg_proc WHERE proname='log_audit'`)).rows;
  assert.equal(fns.length, 1);
  assert.doesNotMatch(fns[0].args, /ip|user_agent/);
  await db.query(`SELECT public.log_audit('login', 'session', NULL)`);
  const a = await one(db, `SELECT count(*)::int AS n FROM public.audit_logs
                            WHERE ip IS NOT NULL OR user_agent IS NOT NULL`);
  assert.equal(a.n, 0);
});

test.skip('gateway/Edge/client wiring never injects or sends raw identifiers', async () => {
  const read = p => readFile(new URL('../' + p, import.meta.url), 'utf8');
  const [gateway, trusted, manage, complete, settings, adapter] = await Promise.all([
    read('cloudflare/api/worker.js'),
    read('supabase/functions/_shared/trusted-device.ts'),
    read('supabase/functions/manage-sessions/index.ts'),
    read('supabase/functions/complete-profile-setup/index.ts'),
    read('settings.html'),
    read('cloudflare/adapter.js'),
  ]);
  assert.doesNotMatch(gateway, /CF-Connecting-IP/);
  assert.doesNotMatch(gateway, /ip:|user_agent:/);
  assert.match(gateway, /parseDevice\(request\.headers\.get\('User-Agent'\)\)/);
  assert.doesNotMatch(trusted, /\bip: string|user_agent: string/);
  for (const src of [manage, complete]) {
    assert.doesNotMatch(src, /p_ip|p_user_agent|trusted\.ip|trusted\.user_agent/);
  }
  assert.doesNotMatch(settings, /s\.user_agent/);
  assert.match(adapter, /delete inbound\['cf-connecting-ip'\]/);
});
