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
  assert.match(index, /onboarding-setup\.js\?v=profile-setup-v1/);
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
