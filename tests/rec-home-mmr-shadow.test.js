import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRecHomeMmrShadowHandler, constantTimeEqual }
  from '../supabase/functions/rec-home-mmr-shadow/handler.js';
import { runRecShadowTrigger, runScheduled }
  from '../cloudflare/rec-shadow-trigger.js';

const TRIGGER = 'a'.repeat(64), HMAC = 'b'.repeat(64), PREV = 'c'.repeat(64);
const ANON = 'anon-key', SERVICE = 'service-key';
const b64url = v => Buffer.from(JSON.stringify(v)).toString('base64url');
const anonJwt = `h.${b64url({ role: 'anon', ref: 'jmjtqidirpmnegzvmiaq' })}.s`;
const userJwt = `h.${b64url({ role: 'authenticated', ref: 'jmjtqidirpmnegzvmiaq' })}.s`;

const PROBE_FIELDS = ['status', 'current_key_present',
  'current_key_format_ok', 'previous_key_present',
  'previous_key_format_ok', 'previous_hmac_agreement',
  'trigger_secret_present', 'trigger_secret_distinct',
  'service_role_present', 'rfc4231_ok', 'hmac_agreement',
  'tamper_rejected', 'checked_at'];

function harness(envOverrides = {}, rpcImpl, recordError = null) {
  const env = new Map(Object.entries({
    SUPABASE_URL: 'https://jmjtqidirpmnegzvmiaq.supabase.co',
    SUPABASE_ANON_KEY: ANON, SUPABASE_SERVICE_ROLE_KEY: SERVICE,
    REC_SHADOW_TRIGGER_SECRET: TRIGGER, REC_CURSOR_HMAC_KEY: HMAC,
    ...envOverrides }));
  const calls = [], upserts = [];
  const db = {
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === 'rec_record_shadow_probe_status') {
        const value = Object.fromEntries(PROBE_FIELDS.map(f =>
          [f, args['p_' + f]]));
        upserts.push({ table: 'rec_record_shadow_probe_status',
          row: { key: 'home_mmr_shadow_probe_status', value }, args });
        return { data: null, error: recordError };
      }
      if (rpcImpl) return rpcImpl(name, args);
      if (name === 'rec_hmac_sha256_hex')
        return { data: createHmac('sha256', args.p_key).update(args.p_message).digest('hex'), error: null };
      if (name === 'rec_home_mmr_shadow_sample')
        return { data: { status: 'disabled', ran: 0 }, error: null };
      if (name === 'rec_home_mmr_shadow_prune') return { data: 3, error: null };
      return { data: null, error: { code: '42883' } };
    }
  };
  const handler = createRecHomeMmrShadowHandler({
    createClient: () => db, env: { get: n => env.get(n) },
    now: () => new Date('2026-12-31T00:00:00Z') });
  return { handler, calls, upserts };
}
const req = (action, { token = anonJwt, secret = TRIGGER, method = 'POST' } = {}) =>
  new Request('https://edge.test/rec-home-mmr-shadow', { method, headers: {
    Authorization: 'Bearer ' + token, apikey: token,
    'X-FreeUpper-Action': action, 'X-FreeUpper-Worker-Secret': secret } });

test('constant-time equality', () => {
  assert.equal(constantTimeEqual(TRIGGER, TRIGGER), true);
  assert.equal(constantTimeEqual(TRIGGER, 'a'.repeat(63) + 'b'), false);
  assert.equal(constantTimeEqual(TRIGGER, 'short'), false);
  assert.equal(constantTimeEqual('', ''), true);
});

test('auth: user JWT, wrong secret, malformed secret all forbidden, no RPC', async () => {
  for (const opts of [{ token: userJwt }, { secret: 'd'.repeat(64) },
      { secret: 'nope' }, { token: 'garbage' }]) {
    const { handler, calls } = harness();
    const res = await handler(req('sample', opts));
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  }
});

test('missing/malformed HMAC fails closed for sample with zero RPC', async () => {
  for (const key of ['', 'short', 'B'.repeat(64), 'g'.repeat(64)]) {
    const { handler, calls } = harness({ REC_CURSOR_HMAC_KEY: key });
    const res = await handler(req('sample'));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: 'secret_unconfigured' });
    assert.equal(calls.length, 0);
  }
});

test('missing trigger secret fails closed; prune needs no HMAC', async () => {
  const a = harness({ REC_SHADOW_TRIGGER_SECRET: '' });
  assert.equal((await a.handler(req('sample'))).status, 503);
  const b = harness({ REC_CURSOR_HMAC_KEY: '' });
  const res = await b.handler(req('prune'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', deleted: 3 });
});

test('sample whitelist tolerates extras, drops ids, rejects malformed counts', async () => {
  const ok = harness({}, () => ({ data: { status: 'ok', ran: 2, sampled_out: 1,
    sample_rate: 0.5, statuses: { ok: 2 }, viewer_id: 'leak', extra: 1 }, error: null }));
  const body = await (await ok.handler(req('sample'))).json();
  assert.deepEqual(body, { status: 'ok', ran: 2, sampled_out: 1,
    sample_rate: 0.5, statuses: { ok: 2 } });
  const bad = harness({}, () => ({ data: { status: 'ok', ran: -1 }, error: null }));
  assert.equal((await bad.handler(req('sample'))).status, 502);
  const badStatus = harness({}, () => ({ data: { status: 'ok', statuses: { evil: 1 } }, error: null }));
  assert.equal((await badStatus.handler(req('sample'))).status, 502);
});

test('probe passes, writes only whitelisted status, never calls sampler', async () => {
  const { handler, calls, upserts } = harness({ REC_CURSOR_HMAC_KEY_PREVIOUS: PREV });
  const res = await handler(req('probe'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'pass');
  assert.equal(body.rfc4231_ok, true);
  assert.equal(body.hmac_agreement, true);
  assert.equal(body.previous_hmac_agreement, true);
  assert.equal(body.tamper_rejected, true);
  assert.ok(!JSON.stringify(body).includes(HMAC));
  assert.ok(!calls.some(c => c.name.includes('sample')));
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].row.key, 'home_mmr_shadow_probe_status');
  assert.equal(upserts[0].row.value.checked_at, '2026-12-31T00:00:00.000Z');
  assert.ok(!JSON.stringify(upserts[0].row).includes(HMAC));
  assert.deepEqual(Object.keys(body), PROBE_FIELDS);
  assert.deepEqual(Object.keys(upserts[0].row.value), PROBE_FIELDS);
  assert.ok(!('error_sqlstate' in body));
  assert.ok(!('error_sqlstate' in upserts[0].row.value));
});

test('probe RPC failure: fail status, whitelist only, no SQLSTATE anywhere', async () => {
  const { handler, upserts } = harness({}, name =>
    name === 'rec_record_shadow_probe_status'
      ? { data: null, error: null }
      : ({ data: null, error: { code: '42501', message: 'raw detail' } }));
  const res = await handler(req('probe'));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'fail');
  assert.deepEqual(Object.keys(body), PROBE_FIELDS);
  assert.deepEqual(Object.keys(upserts[0].row.value), PROBE_FIELDS);
  assert.ok(!JSON.stringify(body).includes('42501'));
  assert.ok(!JSON.stringify(upserts[0].row).includes('42501'));
  assert.ok(!JSON.stringify(body).includes('error_sqlstate'));
});

test('probe record failure: status-only response, no SQLSTATE', async () => {
  const { handler, upserts } = harness({}, null,
    { code: '42501', message: 'raw detail' });
  const res = await handler(req('probe'));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { status: 'probe_record_failed' });
  assert.deepEqual(Object.keys(upserts[0].row.value), PROBE_FIELDS);
});

test('probe failure refreshes checked_at instead of leaving stale pass', async () => {
  const { handler, upserts } = harness({ REC_CURSOR_HMAC_KEY: 'malformed' });
  const res = await handler(req('probe'));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'fail');
  assert.equal(body.current_key_present, true);
  assert.equal(body.current_key_format_ok, false);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].row.value.status, 'fail');
  assert.equal(upserts[0].row.value.checked_at, '2026-12-31T00:00:00.000Z');
});

test('worker trigger disabled by default: no fetch for any action', async () => {
  let fetches = 0;
  for (const action of ['probe', 'sample', 'prune']) {
    const out = await runRecShadowTrigger(
      { REC_SHADOW_TRIGGER_SECRET: TRIGGER, SUPABASE_ANON_KEY: ANON },
      action, async () => { fetches++; });
    assert.equal(out.status, 'disabled');
  }
  assert.equal(fetches, 0);
});

test('worker trigger enabled: fixed URL, headers, misconfig no-fetch', async () => {
  const calls = [];
  const env = { REC_SHADOW_TRIGGER_ENABLED: 'true',
    REC_SHADOW_TRIGGER_SECRET: TRIGGER, SUPABASE_ANON_KEY: ANON };
  await runRecShadowTrigger(env, 'sample', async (url, init) => {
    calls.push({ url, init }); return new Response('{}', { status: 200 }); });
  assert.equal(calls[0].url,
    'https://jmjtqidirpmnegzvmiaq.supabase.co/functions/v1/rec-home-mmr-shadow');
  assert.equal(calls[0].init.headers['X-FreeUpper-Action'], 'sample');
  assert.equal(calls[0].init.redirect, 'manual');
  let fetches = 0;
  const out = await runRecShadowTrigger(
    { ...env, REC_SHADOW_TRIGGER_SECRET: 'bad' }, 'sample',
    async () => { fetches++; });
  assert.equal(out.status, 'secret_unconfigured');
  assert.equal(fetches, 0);
});

test('scheduled exact-cron branching and failure isolation', async () => {
  const seen = [];
  const deps = {
    maintenance: async () => { seen.push('maintenance'); throw new Error('down'); },
    trigger: async (env, action) => { seen.push(action); return { status: 'ok' }; }
  };
  assert.deepEqual(await runScheduled({ cron: '*/5 * * * *' }, {}, deps),
    [{ name: 'maintenance', status: 'error' }, { name: 'probe', status: 'ok' }]);
  seen.length = 0;
  await runScheduled({ cron: '*/30 * * * *' }, {}, deps);
  assert.deepEqual(seen, ['sample']);
  seen.length = 0;
  await runScheduled({ cron: '17 2 1 * *' }, {}, deps);
  assert.deepEqual(seen, ['prune']);
  seen.length = 0;
  assert.deepEqual(await runScheduled({ cron: '0 0 * * *' }, {}, deps), []);
  assert.deepEqual(seen, []);
});

test('trigger secret equal to HMAC key fails closed everywhere', async () => {
  const sample = harness({ REC_CURSOR_HMAC_KEY: TRIGGER });
  const res = await sample.handler(req('sample'));
  assert.equal(res.status, 503);
  assert.equal(sample.calls.length, 0);
  const probe = harness({ REC_CURSOR_HMAC_KEY_PREVIOUS: TRIGGER });
  const pres = await probe.handler(req('probe'));
  assert.equal(pres.status, 503);
  const body = await pres.json();
  assert.equal(body.status, 'fail');
  assert.equal(body.trigger_secret_distinct, false);
  assert.equal(probe.upserts[0].row.value.trigger_secret_distinct, false);
});

test('sampler whitelist accepts real SQL status set', async () => {
  const { handler } = harness({}, () => ({ data: { status: 'ok', ran: 1,
    sampled_out: 0, sample_rate: 1,
    statuses: { skipped_not_allowlist: 1 } }, error: null }));
  const res = await handler(req('sample'));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).statuses, { skipped_not_allowlist: 1 });
});
