# FreeUpper M1 — cursor HMAC secret architecture (plan only)

Status: **documentation only**. No secret is provisioned, no probe is
run, and no code, SQL, schedule, flag, cohort, or serving behaviour
changes with this document. M1a + M1b SQL are installed in production;
`home_mmr_shadow_enabled=false`, `home_mmr_serving_enabled=false`,
`candidate_mmr` is disabled, and the Home cohort remains 10% +
allowlist. Secret provisioning, the HMAC probe, code deployment, and
shadow activation remain separate Mia approvals.

FreeUpper is a global social platform for everyone, everywhere.
Campus is one surface among friends, creators, communities,
Marketplace, and content — never the default user group. This secret
boundary serves the shared recommendation infrastructure behind all
of those surfaces; it does not narrow the audience.

## Recommendation in one paragraph

A **new Supabase Edge Function, `rec-home-mmr-shadow`, is the single
owner of cursor signing and shadow sampling**. It is the only
component that holds `REC_CURSOR_HMAC_KEY` (and, during rotation,
`REC_CURSOR_HMAC_KEY_PREVIOUS`), and it uses the platform-injected
service-role credential in place — that credential is never copied
to Cloudflare. The existing `freeupper-web` Worker is only the
clock: its scheduled handler sends an authenticated trigger to the
Edge Function and holds no HMAC key and no service-role key.
`freeupper-api` is untouched. The browser never calls the sampler
or signer.

```text
Cloudflare freeupper-web (cron, trigger secret only)
        |  POST action=probe|sample, worker-secret header
        v
Supabase Edge rec-home-mmr-shadow
  holds REC_CURSOR_HMAC_KEY[_PREVIOUS] + trigger secret
  uses platform-injected SUPABASE_SERVICE_ROLE_KEY in place
        |  service-role RPC, p_hmac_key parameter
        v
Postgres rec_home_mmr_shadow_sample(p_hmac_key)
  gates: shadow flag -> profile -> allowlist -> sample rate
  aggregate metrics only; viewer from recorded deliveries
```

## Audit evidence (2026-12-31, read-only)

- `freeupper-web` (`wrangler.jsonc`, live bindings/schedules):
  serves freeupper.com/www, already runs a `*/5 * * * *` cron for
  protected maintenance, and holds only `ASSETS`,
  `PRIVACY_CLEANUP_TOKEN`, `SUPABASE_ANON_KEY`, `SUPABASE_URL`
  bindings. Its scheduled path already calls a Supabase Edge
  Function with the anon key plus a server-only worker secret
  (`cloudflare/protected-cleanup.js`); the Edge Function holds the
  service-role credential. That is the proven pattern to reuse.
- `freeupper-api` (`cloudflare/api/wrangler.jsonc`, live bindings):
  no cron; holds `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
  `FREEUPPER_TRUSTED_GEO_SECRET`. `docs/cloudflare/api-gateway.md`
  states: never configure `SUPABASE_SERVICE_ROLE_KEY` on this
  gateway. It is a public compatibility proxy and must not gain
  signing or sampling duties.
- Supabase production (`FreeUpper`) has 11 active Edge Functions.
  The relevant precedent, `protected-publishing`, runs with
  `verify_jwt=true`, reads `SUPABASE_SERVICE_ROLE_KEY` from the
  platform environment, and additionally requires a server-only
  worker secret for its scheduled actions. Edge Functions are
  therefore the existing trusted boundary where service-role
  already lives.
- M1b SQL: `rec_home_mmr_shadow_sample(p_hmac_key)` and
  `rec_home_mmr_shadow_run(p_viewer, p_hmac_key)` are executable by
  `service_role` only (verified live: ACL is postgres +
  service_role, SECURITY DEFINER, `search_path=''`); the key
  arrives as a parameter and is never stored. A missing/short key
  (< 32 chars) fails closed as `secret_unconfigured` after the
  flag/profile/allowlist gates. `rec_snapshot_page` already accepts
  `p_previous_signing_key` for rotation overlap; the shadow runner
  deliberately uses the current key only, because its snapshot
  cursor is created and verified inside one run and never reaches
  a client.
- Scheduling primitives in production: `pg_net` and
  `supabase_vault` extensions exist; `pg_cron` is **not** installed
  (its installation was deferred at G0). The Cloudflare account
  currently uses 1 cron trigger in total (the `*/5` above), so a
  second trigger fits the Workers Free account allowance of 5.
- Live config verified read-only: shadow/serving `false`,
  allowlist-only `true`, sample rate `1.0`, bounds 250 ms / 0.05,
  `candidate_mmr` disabled.

## Why not the alternatives

| Option | Verdict |
|---|---|
| HMAC + service-role in `freeupper-web`, call RPC directly | Rejected. Puts the RLS-bypassing service-role key on the public-traffic Worker and its preview builds; contradicts the documented "no service-role needed" boundary. |
| HMAC in `freeupper-api` | Rejected. Public proxy, explicitly no privileged credentials, no cron. |
| HMAC in Cloudflare, sampler in Edge | Rejected. Splits the signing key from the only caller that needs it; the key would have to transit to Supabase on every run from a second system of record. |
| `pg_cron` + Vault-stored key | Rejected for M1. `pg_cron` is not installed (separate approval), and the key would live in the database, which the G0/M1 design forbids ("never stored in the database"). |
| GitHub Actions schedule | Rejected. A third secret store holding both HMAC and service-role, with weaker timing guarantees. |
| **Edge Function owner + Worker clock** | **Chosen.** HMAC has one system of record (Supabase Edge secrets); service-role never leaves Supabase; the Worker reuses its proven trigger pattern; no new paid service. |

One unavoidable shared value remains: the **trigger secret** must
exist on both sides of the Worker → Edge call so the Edge Function
can distinguish the scheduled Worker from anyone who knows the
public anon key. That is an invocation credential, not the signing
key; it grants only "run the probe/sample action", and the SQL
gates (flag, profile, allowlist, sample rate) still decide whether
any comparison happens.

## Secret inventory (names only; nothing provisioned yet)

| Name | Where | Purpose |
|---|---|---|
| `REC_CURSOR_HMAC_KEY` | Supabase Edge Function secrets (production `FreeUpper`) only | Current cursor signing key. Exactly 64 hex chars (32 random bytes). |
| `REC_CURSOR_HMAC_KEY_PREVIOUS` | Supabase Edge Function secrets only, **rotation only** | Previous signing key, accepted for verification during the 15-minute cursor TTL overlap. Absent in steady state. |
| `REC_SHADOW_TRIGGER_SECRET` | Supabase Edge Function secrets **and** `freeupper-web` Worker secret (same value) | Authenticates the scheduled trigger. Exactly 64 hex chars, different from the HMAC key. |
| `SUPABASE_SERVICE_ROLE_KEY` | Platform-injected into Edge Functions | Already exists; never copied, never set by hand for this feature. |
| `REC_SHADOW_TRIGGER_ENABLED` | `freeupper-web` plain variable, absent/`false` by default | Non-secret kill switch for the clock. The scheduled handler does not fetch the Edge Function unless this is exactly `true`. |

Rules: never in source, SQL tables, browser assets, chat, logs, or
reports; never a plain-text Worker variable (Secret type only);
fail closed when the current HMAC key or trigger secret is missing
or malformed; the previous key, when present, must differ from the
current key.

## Trigger and scheduling design (future code PR, disabled)

- Add a second cron trigger `*/30 * * * *` to `freeupper-web`,
  matching the sampler's one-comparison-per-viewer-per-30-minutes
  dedupe. The existing `*/5` protected-maintenance trigger and
  handler branch stay byte-identical; the scheduled handler
  branches on `event.cron`. That is 2 of the 5 Free-plan account
  triggers and roughly 1,440 Edge invocations/month at full
  cadence — no paid upgrade; re-check quotas at activation time.
- The shadow branch first checks
  `REC_SHADOW_TRIGGER_ENABLED === 'true'` and the presence of the
  trigger secret and anon key; otherwise it returns without any
  network call. Merging/deploying the code therefore changes
  nothing observable while the variable is absent.
- Trigger request: `POST` to the fixed production Edge Function
  URL, `Authorization: Bearer <anon key>` + `apikey` (platform
  `verify_jwt` gate only — the anon key is public and proves
  nothing by itself), `X-FreeUpper-Action: sample`,
  `X-FreeUpper-Worker-Secret: <trigger secret>`, empty body,
  manual redirects, bounded timeout. No viewer, post, or cursor
  data ever crosses this call.
- Failure isolation: a shadow trigger failure must never fail or
  delay protected maintenance or any user request. The two cron
  branches are independent; shadow errors are recorded as status
  only (below).

## Edge Function contract (future code PR, disabled by gates)

`rec-home-mmr-shadow`, `verify_jwt=true`, POST only, no CORS
(browser calls are not a supported path):

1. Authenticate the trigger: constant-time comparison of
   `X-FreeUpper-Worker-Secret` against `REC_SHADOW_TRIGGER_SECRET`
   (both must be 64 hex). Anything else: generic `403`, no detail.
2. Validate configuration: production project URL pinned,
   service-role present, `REC_CURSOR_HMAC_KEY` exactly 64 hex,
   previous key absent or 64 hex and different. Otherwise generic
   `503 {status: "secret_unconfigured"}` and no RPC call — fail
   closed before touching the database.
3. `action=probe`: status-only verification (next section). Never
   calls the sampler, never writes.
4. `action=sample`: call `rec_home_mmr_shadow_sample` via the
   service-role client with `p_hmac_key` = current key, and return
   a whitelisted aggregate status (`status`, `ran`,
   `sampled_out`, `skipped_recent` counts). SQL gates decide
   everything else; with the shadow flag off this returns
   `disabled` and writes nothing.
5. Responses are `private, no-store`, contain no ids, and never
   echo headers, keys, or raw error objects. Errors surface as a
   generic status plus SQLSTATE where the SQL layer provides one.

## Probe (separate approval, before activation)

The probe proves the boundary without enabling shadow and without
revealing any value. It returns booleans/status only:

- `current_key_present`, `current_key_format_ok`,
  `previous_key_present`, `trigger_secret_present`,
  `service_role_present`;
- RFC 4231 HMAC-SHA-256 known-answer test through the SQL
  `rec_hmac_sha256_hex` using the published test key (not the
  production key);
- sign/verify agreement: HMAC a fixed probe payload with the
  current key in the Edge Function and in SQL; report
  `hmac_agreement: true/false` (the digest itself is not returned);
- tamper rejection: a mutated payload/signature pair verifies as
  invalid;
- missing-key behaviour is proven in tests, not by deleting the
  production secret: unit tests cover absent/short/malformed keys
  returning `secret_unconfigured` with zero RPC calls.

Probe pass is required before shadow activation and after every
rotation. A probe run is not shadow evidence and does not start
the evidence window.

## Mia's provisioning steps (when separately approved)

Generate each value with a password manager's generator (64 hex
characters / 32 bytes), store it in the password manager, and
never paste it into chat. One screen at a time:

1. Supabase dashboard → production project **FreeUpper** → Edge
   Functions → Secrets → add `REC_CURSOR_HMAC_KEY`, then
   `REC_SHADOW_TRIGGER_SECRET`. (Do not add the previous key.)
2. Cloudflare dashboard → Workers & Pages → **freeupper-web** →
   Settings → Variables and secrets → add **Secret**
   `REC_SHADOW_TRIGGER_SECRET` with the same value, then deploy
   the resulting Worker version if the dashboard asks. Do not add
   anything to `freeupper-api`.
3. Reply "secrets set" with a screenshot of the **names only** if
   needed. Glint then runs the approved probe and reports status
   booleans; values are never read back.

## Rotation

Shadow phase: the cursor never leaves the run, so rotation is
simply replacing `REC_CURSOR_HMAC_KEY` and re-running the probe;
no previous key is needed and no client is affected.

Serving phase (future, when cursors reach clients): set
`REC_CURSOR_HMAC_KEY_PREVIOUS` to the old current value, set
`REC_CURSOR_HMAC_KEY` to the new value, probe both, wait at least
the 15-minute cursor TTL plus propagation, then delete the
previous key and probe again. Cursors signed with the retired key
reset to page one (replace, never append) — the G1-proven
behaviour. The serving RPC must pass both keys to
`rec_snapshot_page`; that wiring is part of the serving slice, not
M1. Rotate the trigger secret the same way on both stores in one
sitting, accepting that triggers fail closed (403) between the two
updates — shadow evidence pauses, serving is unaffected.

Emergency (suspected compromise): shadow flag off first, then
`REC_SHADOW_TRIGGER_ENABLED=false`, delete the previous key,
replace current HMAC + trigger secret, probe, and only then
consider re-enabling. Any evidence window overlapping a confirmed
compromise is discarded and restarted under Mia's decision.

## Logging and monitoring

Log only: action, status, duration, aggregate counts, SQLSTATE.
Never log keys, trigger headers, request bodies, viewer ids, or
cursor payloads. Cloudflare Workers Logs and Supabase log
retention stay as they are on the Free plans (no paid logging);
the durable record is the aggregate `rec_shadow_runs` health
function, checked on demand during the evidence window.
`secret_unconfigured` runs, trigger 403s, or a silent sampler
(no runs while enabled) are fail-visible conditions to report,
not to retry blindly.

## Rollback

In order, each step independently sufficient to stop shadow work:
shadow flag off (SQL kill switch) → `REC_SHADOW_TRIGGER_ENABLED`
absent/`false` → delete trigger secret on either store → remove
the `*/30` cron in a code PR → delete HMAC secrets → undeploy the
Edge Function. Serving, cohort, and the installed SQL are
untouched by every step; aggregates expire via the existing
30-day prune.

## Next code PR scope (separate approval; not this PR)

- `supabase/functions/rec-home-mmr-shadow/index.ts` + tests:
  trigger auth (constant-time), config validation, probe, sample
  whitelist response, fail-closed unit tests with synthetic keys.
- `cloudflare/` scheduled branch + `*/30` cron in
  `wrangler.jsonc` + tests: disabled-by-default (no fetch),
  header shape, failure isolation from protected maintenance.
- No SQL migration, no secret values, no flag/cohort/serving
  change, no version/cache bump (no client asset changes).
- Exact-head CI + independent review before merge; Edge deploy,
  Worker deploy, secret provisioning, probe, trigger enable,
  profile enable, and shadow flag each remain separate approvals,
  in that dependency order.
