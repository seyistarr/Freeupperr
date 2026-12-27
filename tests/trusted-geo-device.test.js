import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handle, routeAllowed } from '../cloudflare/api/worker.js';
import { parseDevice } from '../supabase/functions/_shared/device.js';

const SECRET = 'test-trusted-secret';
const env = {
  SUPABASE_URL: 'https://jmjtqidirpmnegzvmiaq.supabase.co',
  SUPABASE_ANON_KEY: 'public-anon-test',
  FREEUPPER_TRUSTED_GEO_SECRET: SECRET
};
const jwt = role => 'eyJhbGciOiJIUzI1NiJ9.'
  + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.test';

function req(path, { body, headers = {}, cf } = {}) {
  const request = new Request('https://api.freeupper.com' + path, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {
      Origin: 'https://freeupper.com',
      Authorization: 'Bearer ' + jwt('authenticated'),
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
      'CF-Connecting-IP': '203.0.113.7',
      ...headers
    }
  });
  if (cf) Object.defineProperty(request, 'cf', { value: cf });
  return request;
}
const CF = { country: 'NG', region: 'Lagos', city: 'Lagos' };
const SPOOF = { country_code: 'US', region: 'Texas', city: 'Austin', ip: '198.51.100.9', user_agent: 'spoofed' };

test('gateway injects Cloudflare geo + coarse device (never raw IP/UA) and strips spoofed trusted fields', async () => {
  const response = await handle(req('/functions/v1/manage-sessions', {
    cf: CF,
    headers: { 'x-freeupper-trusted-secret': 'client-guess', apikey: 'caller-key' },
    body: { action: 'register', __trusted: SPOOF, trusted: SPOOF }
  }), env, async (url, init) => {
    assert.equal(url, env.SUPABASE_URL + '/functions/v1/manage-sessions');
    assert.equal(init.headers.get('Authorization'), 'Bearer ' + jwt('authenticated'));
    assert.equal(init.headers.get('apikey'), env.SUPABASE_ANON_KEY);
    assert.equal(init.headers.get('x-freeupper-trusted-secret'), SECRET);
    const sent = JSON.parse(init.body);
    assert.equal(sent.action, 'register');
    assert.equal(sent.trusted, undefined);
    assert.deepEqual(sent.__trusted, {
      country_code: 'NG', region: 'Lagos', city: 'Lagos',
      device_type: 'ios', device_label: 'iPhone',
      os_name: 'iOS', browser_name: 'Safari'
    });
    assert.equal('ip' in sent.__trusted, false);
    assert.equal('user_agent' in sent.__trusted, false);
    assert.doesNotMatch(JSON.stringify(sent), /203\.0\.113\.7|Mozilla/);
    return Response.json({ ok: true, location_changed: false });
  });
  assert.equal(response.status, 200);
});

test('gateway injects trusted context for complete-profile-setup and allowlists the function', async () => {
  assert.equal(routeAllowed('/functions/v1/complete-profile-setup', 'POST'), true);
  assert.equal(routeAllowed('/functions/v1/complete-profile-setup-evil', 'POST'), false);
  const response = await handle(req('/functions/v1/complete-profile-setup', {
    cf: CF,
    body: { gender: 'female', __trusted: SPOOF, country_code: 'US' }
  }), env, async (url, init) => {
    assert.equal(init.headers.get('x-freeupper-trusted-secret'), SECRET);
    const sent = JSON.parse(init.body);
    assert.equal(sent.gender, 'female');
    assert.equal(sent.__trusted.country_code, 'NG');
    assert.equal('ip' in sent.__trusted, false);
    assert.equal('user_agent' in sent.__trusted, false);
    assert.equal(sent.__trusted.device_type, 'ios');
    return Response.json({ ok: true });
  });
  assert.equal(response.status, 200);
});

test('register and setup completion fail closed without the gateway secret', async () => {
  const noSecret = { ...env };
  delete noSecret.FREEUPPER_TRUSTED_GEO_SECRET;
  const never = () => { throw Error('must not fetch'); };
  for (const [path, body] of [
    ['/functions/v1/manage-sessions', { action: 'register' }],
    ['/functions/v1/complete-profile-setup', { gender: 'male' }]
  ]) {
    const response = await handle(req(path, { cf: CF, body }), noSecret, never);
    assert.equal(response.status, 503, path);
  }
});

test('session list/revoke pass without the secret and never receive trusted injection', async () => {
  const noSecret = { ...env };
  delete noSecret.FREEUPPER_TRUSTED_GEO_SECRET;
  for (const body of [
    { action: 'list', __trusted: SPOOF },
    { action: 'revoke', session_id: '11111111-1111-4111-8111-111111111111', __trusted: SPOOF },
    { action: 'revoke_others', current_session_id: '11111111-1111-4111-8111-111111111111' }
  ]) {
    // Even with the secret configured, non-register actions get no injection;
    // and without it they still work.
    for (const gatewayEnv of [env, noSecret]) {
      const response = await handle(req('/functions/v1/manage-sessions', {
        cf: CF, body, headers: { 'x-freeupper-trusted-secret': 'client-guess' }
      }), gatewayEnv, async (url, init) => {
        assert.equal(init.headers.get('x-freeupper-trusted-secret'), null);
        const sent = JSON.parse(init.body);
        assert.equal(sent.__trusted, undefined);
        assert.equal(sent.action, body.action);
        return Response.json({ ok: true, sessions: [] });
      });
      assert.equal(response.status, 200, body.action);
    }
  }
});

test('invalid JSON to trusted functions is rejected before reaching Supabase', async () => {
  const never = () => { throw Error('must not fetch'); };
  for (const path of ['/functions/v1/manage-sessions', '/functions/v1/complete-profile-setup']) {
    assert.equal((await handle(req(path, { body: '{not json' }), env, never)).status, 400, path);
    assert.equal((await handle(req(path, { body: '["array"]' }), env, never)).status, 400, path);
  }
});

test('client trusted-secret header is stripped on ordinary gateway routes too', async () => {
  const response = await handle(new Request('https://api.freeupper.com/rest/v1/posts', {
    headers: { 'x-freeupper-trusted-secret': 'client-guess' }
  }), env, async (url, init) => {
    assert.equal(init.headers.get('x-freeupper-trusted-secret'), null);
    return Response.json([]);
  });
  assert.equal(response.status, 200);
});

test('web worker serves display-only /api/geo from request.cf with private no-store', async () => {
  const source = await readFile('cloudflare/worker.js', 'utf8');
  const geo = source.indexOf("path === '/api/geo'");
  assert.ok(geo > -1, 'geo route exists');
  assert.ok(geo < source.indexOf("path === '/api/post-media'"), 'geo handled before generic api routing');
  const block = source.slice(geo, source.indexOf("path === '/api/post-media'"));
  assert.match(block, /request\.method !== 'GET'.*405/s);
  assert.match(block, /country_code: cf\.country/);
  assert.match(block, /region: cf\.region/);
  assert.match(block, /city: cf\.city/);
  assert.match(block, /private, no-store/);
});

test('trusted Edge Functions verify the gateway secret and never use ip-api', async () => {
  const manage = await readFile('supabase/functions/manage-sessions/index.ts', 'utf8');
  const complete = await readFile('supabase/functions/complete-profile-setup/index.ts', 'utf8');
  for (const source of [manage, complete]) {
    assert.match(source, /verifyTrusted\(req\)/);
    assert.doesNotMatch(source, /ip-api/);
  }
  assert.match(manage, /register_trusted_session/);
  for (const source of [manage, complete]) {
    assert.doesNotMatch(source, /p_ip|p_user_agent|trusted\.ip|trusted\.user_agent/);
  }
  // The list projection must not expose raw IP or user-agent.
  const columns = manage.match(/SESSION_COLUMNS =\s*"([^"]+)"\s*\+\s*"([^"]+)"/);
  assert.ok(columns, 'session columns declared');
  assert.doesNotMatch(columns[1] + columns[2], /\bip\b|user_agent/);
  assert.match(complete, /complete_profile_setup_trusted/);
  assert.match(complete, /409/);
});

test('parseDevice identifies phones, tablets, desktops and browsers', () => {
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'),
    { device_type: 'ios', device_label: 'iPhone', os_name: 'iOS', browser_name: 'Safari' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'),
    { device_type: 'ios', device_label: 'iPad', os_name: 'iPadOS', browser_name: 'Safari' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240105.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'),
    { device_type: 'android', device_label: 'Android phone', os_name: 'Android', browser_name: 'Chrome' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Safari/537.36'),
    { device_type: 'android', device_label: 'Android tablet', os_name: 'Android', browser_name: 'Samsung Internet' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0'),
    { device_type: 'desktop', device_label: 'Windows PC', os_name: 'Windows', browser_name: 'Edge' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'),
    { device_type: 'desktop', device_label: 'Mac', os_name: 'macOS', browser_name: 'Safari' });
  assert.deepEqual(
    parseDevice('Mozilla/5.0 (X11; Linux x86_64; rv:124.0) Gecko/20100101 Firefox/124.0'),
    { device_type: 'desktop', device_label: 'Linux PC', os_name: 'Linux', browser_name: 'Firefox' });
  assert.deepEqual(parseDevice(''),
    { device_type: 'other', device_label: 'Unknown device', os_name: 'Unknown', browser_name: 'Unknown browser' });
  assert.deepEqual(parseDevice(null),
    { device_type: 'other', device_label: 'Unknown device', os_name: 'Unknown', browser_name: 'Unknown browser' });
});
