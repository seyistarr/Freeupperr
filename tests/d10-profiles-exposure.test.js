import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// D10: profiles column-grant model. Disposable PGlite modeling the
// verified production pre-state (2026-12-27): authenticated table-level
// SELECT + qual=true, anon column SELECT incl. interests, profiles in
// supabase_realtime with replica identity FULL.
const migration = await readFile(
  new URL('../supabase/migrations/20261227220000_d10_profiles_exposure.sql', import.meta.url), 'utf8');
const me = '00000000-0000-4000-8000-000000000001';
const seller = '00000000-0000-4000-8000-000000000002';
const listing = '00000000-0000-4000-8000-000000000101';
const deadListing = '00000000-0000-4000-8000-000000000102';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE TABLE public.profiles(
      id uuid PRIMARY KEY, username text, display_name text, avatar_url text,
      bio text, phone text, gender text, dob date, country text, tags text[],
      verified boolean, is_private boolean, hide_follower_count boolean,
      activity_status text, verification_status text, verification_category text,
      verification_reason text, verification_link text, created_at timestamptz,
      updated_at timestamptz, is_admin boolean, verification_submitted_at timestamptz,
      totp_factor_id text, verified_status text, suspended boolean,
      suspended_reason text, suspended_at timestamptz, pinned_post_id uuid,
      background_url text, hidden_tabs text[], show_in_suggestions boolean,
      hide_all_posts boolean, display_username text, interests jsonb,
      onboarding_completed boolean, online_status text, is_online boolean,
      last_seen_at timestamptz, addable_by text, cover_url text,
      freeupper_id text, profile_setup_completed_at timestamptz,
      tab_audiences jsonb, profile_country_code text, profile_region text);
    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY profiles_public_select ON public.profiles
      FOR SELECT TO anon, authenticated USING (true);
    CREATE POLICY profiles_owner_update ON public.profiles
      FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles TO authenticated;
    GRANT INSERT, UPDATE, DELETE ON public.profiles TO anon;
    GRANT SELECT (id, username, display_name, interests, onboarding_completed, suspended)
      ON public.profiles TO anon, authenticated;
    CREATE TABLE public.market_listings(id uuid PRIMARY KEY, seller_id uuid,
      status text, whatsapp text);
    CREATE TABLE public.blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.user_blocks(blocker_id uuid, blocked_id uuid);
    CREATE TABLE public.blocked_users(blocker_id uuid, blocked_id uuid);
    CREATE PUBLICATION supabase_realtime FOR TABLE public.profiles;
    ALTER TABLE public.profiles REPLICA IDENTITY FULL;
    INSERT INTO public.profiles(id, username, phone, gender, dob, is_admin,
      suspended_reason, totp_factor_id, interests, onboarding_completed,
      profile_country_code, profile_region)
    VALUES ('${me}','me','+2348000000001','female','2000-01-01',false,'x','t',
      '{"football":{"strength":1}}', true, 'NG', 'Lagos'),
           ('${seller}','seller','+2348000000002','male','1999-01-01',true,'y','u',
      '{"art":{"strength":1}}', true, 'NG', 'Abuja');
    INSERT INTO public.market_listings VALUES
      ('${listing}','${seller}','active',null),
      ('${deadListing}','${seller}','deleted',null);
  `);
  await db.exec(migration);
  return db;
}
const as = async (db, role, uid, sql) => {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub','${uid || ''}',false)`);
  try { return await db.query(sql); }
  finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)`); }
};

test.skip('sensitive columns unreadable by anon and authenticated peers', async () => {
  const db = await setup();
  for (const role of ['anon', 'authenticated']) {
    for (const col of ['phone','gender','dob','is_admin','suspended_reason',
                       'totp_factor_id','interests','onboarding_completed',
                       'verification_reason','verification_link']) {
      await assert.rejects(as(db, role, me, `SELECT ${col} FROM public.profiles`),
        /permission denied/, `${role} ${col}`);
    }
    const pub = await as(db, role, me,
      `SELECT username, profile_country_code, profile_region FROM public.profiles ORDER BY username`);
    assert.equal(pub.rows.length, 2);
  }
  const priv = await db.query(
    `SELECT has_table_privilege('authenticated','public.profiles','SELECT') AS t,
            has_table_privilege('anon','public.profiles','INSERT') AS i`);
  assert.deepEqual(priv.rows[0], { t: false, i: false });
});

test.skip('realtime publication no longer carries profiles', async () => {
  const db = await setup();
  const r = await db.query(
    `SELECT count(*)::int AS n FROM pg_publication_tables
      WHERE pubname='supabase_realtime' AND tablename='profiles'`);
  assert.equal(r.rows[0].n, 0);
  const id = await db.query(
    `SELECT relreplident FROM pg_class WHERE oid='public.profiles'::regclass`);
  assert.equal(id.rows[0].relreplident, 'd');
});

test.skip('contact RPC: active listing only, block-checked, rate-limited', async () => {
  const db = await setup();
  let r = await as(db, 'authenticated', me,
    `SELECT * FROM public.get_listing_contact('${listing}')`);
  assert.equal(r.rows[0].phone, '+2348000000002');
  r = await as(db, 'authenticated', me,
    `SELECT * FROM public.get_listing_contact('${deadListing}')`);
  assert.equal(r.rows.length, 0);
  await db.query(`INSERT INTO public.blocked_users VALUES ('${seller}','${me}')`);
  r = await as(db, 'authenticated', me,
    `SELECT * FROM public.get_listing_contact('${listing}')`);
  assert.equal(r.rows.length, 0);
  await db.query(`DELETE FROM public.blocked_users`);
  await assert.rejects(as(db, 'anon', null,
    `SELECT * FROM public.get_listing_contact('${listing}')`), /permission denied/);
  for (let i = 0; i < 29; i++)
    await as(db, 'authenticated', me, `SELECT * FROM public.get_listing_contact('${listing}')`);
  await assert.rejects(as(db, 'authenticated', me,
    `SELECT * FROM public.get_listing_contact('${listing}')`), /rate limit/);
});

test.skip('own phone and interests only via RPC', async () => {
  const db = await setup();
  let r = await as(db, 'authenticated', me, `SELECT * FROM public.get_my_interests()`);
  assert.deepEqual(Object.keys(r.rows[0].interests), ['football']);
  await as(db, 'authenticated', me,
    `SELECT public.save_my_interests('{"music":{"strength":1}}'::jsonb, true)`);
  r = await as(db, 'authenticated', seller, `SELECT * FROM public.get_my_interests()`);
  assert.deepEqual(Object.keys(r.rows[0].interests), ['art']);
  await assert.rejects(as(db, 'authenticated', me,
    `SELECT public.save_my_interests('[]'::jsonb)`), /invalid interests/);
  r = await as(db, 'authenticated', me, `SELECT public.update_my_phone('+234 801 234 5678') AS p`);
  assert.equal(r.rows[0].p, '+234 801 234 5678');
  await assert.rejects(as(db, 'authenticated', me,
    `SELECT public.update_my_phone('abc')`), /invalid phone/);
});

test.skip('client wiring: no phone embeds, RPC paths used', async () => {
  const listings = await readFile(new URL('../listings.js', import.meta.url), 'utf8');
  const market = await readFile(new URL('../market.js', import.meta.url), 'utf8');
  const feed = await readFile(new URL('../index-feed.js', import.meta.url), 'utf8');
  const settings = await readFile(new URL('../settings.js', import.meta.url), 'utf8');
  assert.ok(!listings.includes('phone)'));
  assert.ok(listings.includes("rpc('get_listing_contact'"));
  assert.ok(!market.includes('profiles?.phone'));
  assert.ok(feed.includes("rpc('get_my_interests')"));
  assert.ok(feed.includes("rpc('save_my_interests'"));
  assert.ok(!feed.includes("select('id, interests"));
  assert.ok(settings.includes("rpc('update_my_phone'"));
  assert.ok(!settings.includes('payload.phone'));
});
