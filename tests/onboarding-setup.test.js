import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('three-step setup resumes from server state and gates interests', async () => {
  const setup = await read('onboarding-setup.js');
  const onboarding = await read('onboarding.js');
  const index = await read('index.html');
  assert.match(setup, /get_onboarding_state/);
  assert.match(setup, /save_onboarding_identity/);
  assert.match(setup, /save_onboarding_dob/);
  assert.match(setup, /complete-profile-setup/);
  assert.match(setup, /readyForInterests/);
  assert.match(setup, /showOnboarding\(\{ force: true \}\)/);
  assert.match(onboarding, /readyForInterests\(\)/);
  assert.match(onboarding, /ensureSetup\(\)/);
  assert.match(index, /onboarding-setup\.js\?v=profile-setup-v2/);
  assert.doesNotMatch(setup, /setup-calendar|setup-gender/);
});

test('Google prefill treats generated identity as unchosen', async () => {
  const setup = await read('onboarding-setup.js');
  assert.match(setup, /FreeUpper User/);
  assert.match(setup, /\^fu\[0-9a-f\]\{12\}\$/);
  assert.match(setup, /meta\.full_name \|\| meta\.name/);
  assert.match(setup, /fu-legal-update-overlay/);
});

test('session location change dispatches feed refresh event', async () => {
  const auth = await read('auth.js');
  assert.match(auth, /freeupper:session-location/);
  assert.match(auth, /freeupper:feed-location-changed/);
  assert.match(auth, /location_changed/);
  assert.match(auth, /registerSessionLocation,/);
});

test('profile and settings do not write private DOB or gender directly', async () => {
  const profile = await read('profile.html');
  const settings = await read('settings.html');
  const settingsJs = await read('settings.js');
  for (const source of [profile, settings, settingsJs]) {
    assert.doesNotMatch(source, /payload\.dob|payload\.gender|updates\.dob\s*=/);
    assert.match(source, /update_my_gender/);
  }
  assert.match(profile, /profile_country_code: selCountry/);
  assert.match(profile, /does not change your home recommendations/);
  assert.match(profile, /Date of birth is locked after signup/);
  assert.match(settings, /device_label/);
  assert.match(settings, /s\.region/);
  assert.match(settings, /last_seen_at/);
});

test('mock-up screens hide detected location and IP from users', async () => {
  const setup = await read('onboarding-setup.js');
  // Mia's mock-up design tokens/markup.
  assert.match(setup, /--s-bg:#fbf9ff/);
  assert.match(setup, /class="wave"/);
  assert.match(setup, /class="wheel"/);
  assert.match(setup, /Let’s get to know you/);
  assert.match(setup, /Your information is safe with FreeUpper/);
  // No location exposure or client-supplied home location.
  assert.doesNotMatch(setup, /api\/geo|detected_|home_country|homeCountry|You're in|You’re in|setup-calendar|setup-gender/);
  assert.match(setup, /save_onboarding_dob', \{ p_dob: birthDate \}/);
});

test('hidden-location migration locks first signup location server-side', async () => {
  const sql = await read('supabase/migrations/20261226193000_hidden_location_onboarding.sql');
  assert.match(sql, /save_onboarding_dob\(p_dob date\)/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.save_onboarding_dob\(date,text,text\) FROM authenticated/);
  assert.match(sql, /detected_country_code, NULLIF\(v_country,''\), v_setup\.home_country_code/);
  assert.doesNotMatch(sql, /'detected_country_code', v_setup/);
});

test('active sessions fall back to first signup location, raw IP never returned', async () => {
  const fn = await read('supabase/functions/manage-sessions/index.ts');
  assert.match(fn, /detected_country_code, detected_region, detected_city, home_country_code, home_region/);
  assert.match(fn, /location_source/);
  assert.doesNotMatch(fn, /ip: row\.|ip_address/);
});
