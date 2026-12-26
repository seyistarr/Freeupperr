import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const sql = await readFile(new URL('../supabase/migrations/20261226094500_profile_setup_onboarding.sql', import.meta.url), 'utf8');

test('migration grandfathers existing users and requires setup only for new profiles', () => {
  assert.match(sql, /legacy_exempt/);
  assert.match(sql, /AFTER INSERT ON public\.profiles/);
  assert.match(sql, /setup_required=true/);
  assert.match(sql, /ON CONFLICT \(user_id\) DO NOTHING/);
});

test('private setup is RPC-only and trusted completion is service-role only', () => {
  assert.match(sql, /ALTER TABLE public\.profile_setup ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON public\.profile_setup FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /complete_profile_setup_trusted/);
  assert.match(sql, /register_trusted_session/);
  assert.match(sql, /TO service_role/);
  assert.match(sql, /already_completed_conflict/);
  assert.doesNotMatch(sql, /signup_ip/);
});

test('migration separates detected, home, profile and session locations', () => {
  for (const column of ['detected_country_code','home_country_code','profile_country_code','profile_region','country_code','region','device_label','last_seen_at']) {
    assert.match(sql, new RegExp(column));
  }
  assert.match(sql, /location_changed/);
  assert.match(sql, /REVOKE SELECT \(dob, gender, phone\)/);
});
