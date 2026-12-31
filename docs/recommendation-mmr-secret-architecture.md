# FreeUpper M1 — cursor HMAC secret architecture + disabled code

Status: **disabled code PR**. The Edge Function and Worker trigger
branches in this PR are inert: no secret is provisioned, no probe is
run, and no SQL, flag, cohort, or serving behaviour changes. Merging
auto-deploys the `freeupper-web` Worker with the new cron branches
disabled (variables absent = no fetch); the Edge Function deploys
separately under its own approval. M1a + M1b SQL are installed in production;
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
component that *uses* `REC_CURSOR_HMAC_KEY` (and, during rotation,
`REC_CURSOR_HMAC_KEY_PREVIOUS`) — with the honest boundary that
Supabase Edge secrets are project-wide, so every Edge Function in
the production project could read them; the trust boundary is the
Supabase project, and deploy access to it is the control. It uses
the platform-injected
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
  gates: shadow flag -> sample rate/dedupe -> profile/allowlist/key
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
  worker secret for its scheduled actions (its auth mechanism is an anon-claims check plus
  a database token RPC, so the proven precedent is the trigger
  header shape and Worker-clock pattern, not the exact comparison
  this plan specifies). Edge Functions are therefore the existing
  trusted boundary where service-role already lives.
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
| `REC_SHADOW_PROBE_ENABLED` | `freeupper-web` plain variable, absent/`false` by default | One-shot probe switch Mia flips; see Probe. |
| `REC_SHADOW_PRUNE_ENABLED` | `freeupper-web` plain variable, absent/`false` by default | Monthly retention-prune switch, independent of the sample switch so rollback can stop sampling while pruning continues until aggregates age out. |

Rules: never in source, SQL tables, browser assets, chat, logs, or
reports; never a plain-text Worker variable (Secret type only);
fail closed when the current HMAC key or trigger secret is missing
or malformed. Key format is pinned: exactly 64 **lowercase** hex
characters, and the HMAC key material is the ASCII bytes of that
string — implementations must never hex-decode it to 32 bytes, or
Edge/SQL agreement breaks (the probe catches this, but the pin
prevents it). A transient previous==current state during rotation
is harmless (verification accepts either) and must not fail closed.

## Trigger and scheduling design (this code PR, disabled)

- Add a second cron trigger `*/30 * * * *` to `freeupper-web`,
  matching the sampler's one-comparison-per-viewer-per-30-minutes
  dedupe, plus a monthly `17 2 1 * *` trigger for the 30-day
  aggregate prune (below). The scheduled handler branches by exact
  `event.cron` match: `*/5` runs protected maintenance unchanged
  (plus the probe check below), `*/30` runs the shadow sample,
  monthly runs prune, and an unknown cron does nothing. That is 3
  of the 5 Free-plan account triggers and roughly 1,440 Edge
  invocations/month at full cadence — no paid upgrade; re-check
  quotas at activation time. Note the deploy reality: merging to
  main auto-deploys `freeupper-web`, so the new triggers go live
  at merge invoking disabled no-op branches; there is no separate
  Worker-deploy gate, and "disabled" rests on the variables below.
- The shadow branch first checks
  `REC_SHADOW_TRIGGER_ENABLED === 'true'` and the presence of the
  trigger secret and anon key; otherwise it returns without any
  network call. Merging/deploying the code therefore changes
  nothing observable while the variable is absent.
- Trigger request: `POST` to the fixed production Edge Function
  URL, `Authorization: Bearer <anon key>` + `apikey` (platform
  `verify_jwt` gate only — the anon key is public and proves
  nothing by itself; the Edge Function additionally pins the
  anon role + project ref claims, following the
  `protected-publishing` precedent), `X-FreeUpper-Action:
  sample|probe|prune`, `X-FreeUpper-Worker-Secret: <trigger
  secret>`, empty body, manual redirects, 30-second timeout. The
  Worker format-checks its trigger secret (`^[a-f0-9]{64}$`)
  before fetching and logs a status line when enabled but
  misconfigured, so failures are never silent. No viewer, post,
  or cursor data ever crosses this call.
- Failure isolation: a shadow trigger failure must never fail or
  delay protected maintenance or any user request. The two cron
  branches are independent; shadow errors are recorded as status
  only (below).

## Edge Function contract (this code PR, disabled by gates)

`rec-home-mmr-shadow`, `verify_jwt=true`, POST only, no CORS
(browser calls are not a supported path):

1. Authenticate the trigger: constant-time comparison of
   `X-FreeUpper-Worker-Secret` against `REC_SHADOW_TRIGGER_SECRET`
   (both must be 64 hex). Anything else: generic `403`, no detail.
2. Validate configuration: production project URL pinned,
   service-role present, `REC_CURSOR_HMAC_KEY` exactly 64
   lowercase hex. Otherwise generic
   `503 {status: "secret_unconfigured"}` and no RPC call — fail
   closed before touching the database. The previous key is
   validated only by `probe` (and, later, serving): a stale or
   malformed previous key must not block shadow sampling, which
   never uses it.
3. `action=probe`: status-only verification (next section). It never
   calls the sampler and never writes sampling or aggregate data.
   Its only permitted write is the strictly whitelisted
   boolean/status fields plus `checked_at`, through the narrow
   service-role-only `rec_record_shadow_probe_status` RPC, to the
   designated probe-status record (`rec_config` key
   `home_mmr_shadow_probe_status`). `service_role` has no general
   `rec_config` write grant and must not be given one for this.
   No secret, digest, key
   material, or raw error is persisted.
4. `action=sample`: call `rec_home_mmr_shadow_sample` via the
   service-role client with `p_hmac_key` = current key, and return
   a whitelisted aggregate status matching the sampler's real
   return shape (`status`, `ran`, `sampled_out`, `sample_rate`,
   and the aggregate `statuses` map — required, because top-level
   `status` is `ok` even when every run was `profile_disabled` or
   `error`, and `ran` counts attempts). SQL gates decide
   everything else; with the shadow flag off this returns
   `disabled` and writes nothing. `action=prune` calls
   `rec_home_mmr_shadow_prune` and returns its deleted count;
   this assigns the 30-day retention an owner instead of assuming
   it runs itself.
5. Responses are `private, no-store`, contain no ids, and never
   echo headers, keys, or raw error objects. Sample/prune errors
   may surface a generic status plus SQLSTATE. Probe is stricter:
   no `error_sqlstate` (or any other extra field) in either the
   probe-status record or the probe response, including when the
   record write itself fails (`{status: "probe_record_failed"}`
   only).

## Probe (separate approval, before activation)

The probe proves the boundary without enabling shadow and without
revealing any value. Its record and response contain exactly these
fields and no others: `status`, `current_key_present`,
`current_key_format_ok`, `previous_key_present`,
`previous_key_format_ok`, `previous_hmac_agreement`,
`trigger_secret_present`, `trigger_secret_distinct`,
`service_role_present`, `rfc4231_ok`, `hmac_agreement`,
`tamper_rejected`, `checked_at`. In particular there is no
`error_sqlstate`: an RPC failure is represented only by
`status: "fail"` and the relevant booleans. It reports:

- `current_key_present`, `current_key_format_ok`,
  `previous_key_present`, `previous_key_format_ok`,
  `previous_hmac_agreement` (when present),
  `trigger_secret_present`, `service_role_present`;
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

Invocation path (nobody shares the trigger secret): Mia sets the
plain Worker variable `REC_SHADOW_PROBE_ENABLED=true`; the next
`*/5` tick sends `action=probe` independently of maintenance, and
the Edge Function records only the strictly whitelisted
boolean/status fields plus `checked_at`, via the typed
service-role-only `rec_record_shadow_probe_status` RPC, into
`rec_config` key
`home_mmr_shadow_probe_status`. That designated probe-status record
is the probe's only permitted write: it never calls the sampler,
never writes sampling or aggregate data, and persists no secret,
digest, key material, or raw error (status only, not evidence).
Glint reads that row read-only and reports it; Mia then sets the
variable back to `false`.
Post-rotation probes use the same path.

## Mia's provisioning steps (when separately approved)

Generate each value as 64 lowercase hex characters (32 random
bytes) with a password manager generator set to a custom character
set `0123456789abcdef`, length 64; store it in the password
manager and never paste it into chat. If the generator cannot do
hex, stop and ask — do not substitute a weaker format. One screen
at a time:

1. Supabase dashboard → production project **FreeUpper** → Edge
   Functions → Secrets → add `REC_CURSOR_HMAC_KEY`, then
   `REC_SHADOW_TRIGGER_SECRET`. (Do not add the previous key.)
2. Cloudflare dashboard → Workers & Pages → **freeupper-web** →
   Settings → Variables and secrets → add **Secret**
   `REC_SHADOW_TRIGGER_SECRET` with the same value, then deploy
   the resulting Worker version if the dashboard asks. Do not add
   anything to `freeupper-api`.
3. Reply "secrets set" with a screenshot of the **names only** if
   needed. The approved probe then runs via the
   `REC_SHADOW_PROBE_ENABLED` path above; values are never read
   back.

## Rotation

Shadow phase: the cursor never leaves the run, so rotation is
simply replacing `REC_CURSOR_HMAC_KEY` and re-running the probe;
no previous key is needed and no client is affected.

Serving phase (future, when cursors reach clients): set
`REC_CURSOR_HMAC_KEY_PREVIOUS` to the old current value, set
`REC_CURSOR_HMAC_KEY` to the new value (the transient
previous==current moment between the two saves is safe and does
not fail closed), probe both keys via the probe path, wait at
least the 15-minute cursor TTL plus propagation, then delete the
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
cursor payloads. Because `p_hmac_key` transits PostgREST as an
RPC parameter, activation must first verify that platform and
statement logs do not capture RPC request bodies for this
function; if they do, stop and redesign before provisioning.
Cloudflare Workers Logs and Supabase log
retention stay as they are on the Free plans (no paid logging);
the durable record is the aggregate `rec_shadow_runs` health
function, checked on demand during the evidence window.
`secret_unconfigured` runs, trigger 403s, or a silent sampler
(no runs while enabled) are fail-visible conditions to report,
not to retry blindly.

## Rollback

In order, each step independently sufficient to stop shadow work:
shadow flag off (SQL kill switch) → `REC_SHADOW_TRIGGER_ENABLED`
absent/`false` → delete HMAC secrets → remove the sample/probe
crons in a code PR → undeploy the Edge Function. Serving, cohort,
and the installed SQL are untouched by every step. Retention tail:
keep `REC_SHADOW_PRUNE_ENABLED=true` and the trigger secret on both
stores until the last aggregate ages out (30 days), because prune
needs neither the HMAC key nor the sample switch; only then set the
prune switch `false`, delete the trigger secret, remove the
monthly cron, and only then undeploy the Edge Function (prune
calls it, so it must stay deployed through the retention tail).

## Edge deployment runbook (separate Mia approval; not yet run)

There is no `supabase/config.toml` in this repo, and adding one is
not part of this slice. A source comment therefore enforces
nothing: JWT verification is a property of the deploy operation
and of the deployed function, and both must be evidenced.

1. **Preflight (read-only).** Confirm exact merged main head;
   `list_edge_functions` on production **FreeUpper** shows no
   `rec-home-mmr-shadow` slug yet (or, on redeploy, record its
   current version and `verify_jwt`); Worker switches
   `REC_SHADOW_PROBE_ENABLED` / `REC_SHADOW_TRIGGER_ENABLED` /
   `REC_SHADOW_PRUNE_ENABLED` absent or `false`; SQL
   `home_mmr_shadow_enabled=false`,
   `home_mmr_serving_enabled=false`, `candidate_mmr` disabled;
   cohort unchanged. Any surprise stops the deploy.
2. **Deploy operation.** Call `deploy_edge_function` with exactly:
   `project_id` = production FreeUpper ref, `name` =
   `rec-home-mmr-shadow`, `entrypoint_path` = `index.ts`,
   **`verify_jwt: true` passed explicitly** (the schema default
   must never be relied on), and `files` = `index.ts` +
   `handler.js` byte-identical to the approved merged head. No
   import map, no secrets in the payload, no other function
   touched. If the tool schema no longer accepts an explicit
   `verify_jwt`, stop — do not deploy on an assumed default.
3. **Post-deploy verification (immediate, read-only).**
   `list_edge_functions` must show slug `rec-home-mmr-shadow`,
   status `ACTIVE`, and **`verify_jwt === true`**; record version
   and timestamps. `get_edge_function` source must match the
   approved head (pinned supabase-js import, handler unchanged).
   If `verify_jwt` is false or absent, stop: provision nothing,
   enable no trigger, and either redeploy with the explicit
   setting under a fresh approval or undeploy. A deployed
   function with no secrets and all Worker switches off is inert:
   it cannot be triggered successfully and sampling stays off.
4. **RPC-log exposure check (before any secret exists).** Because
   `p_hmac_key` will transit PostgREST as an RPC parameter,
   verify from platform/log configuration and a harmless
   non-secret RPC that request bodies / RPC parameters are not
   captured in Supabase API, Postgres, or Edge logs available on
   the Free plan. Do not use a real or synthetic HMAC key as the
   test payload. If bodies are captured, or the check cannot be
   evidenced, stop and redesign before provisioning.
5. **Only then**, each under its own approval: secret
   provisioning → probe (`REC_SHADOW_PROBE_ENABLED` one-shot,
   fresh `checked_at`, exact whitelist fields) → prune switch →
   sample trigger switch (returns `disabled`) → profile enable →
   shadow flag. Deployment alone authorizes none of these.

## This code PR scope (merge is a separate approval)

- `supabase/functions/rec-home-mmr-shadow/index.ts` + tests:
  trigger auth (constant-time), config validation, probe, sample
  whitelist response, fail-closed unit tests with synthetic keys.
- `cloudflare/` scheduled branches + `*/30` and monthly crons in
  `wrangler.jsonc` + tests: disabled-by-default (no fetch),
  exact-cron branching, header shape, probe switch, failure
  isolation from protected maintenance. There is no
  `supabase/config.toml` in the repo, so the deploy operation must
  explicitly pass `verify_jwt: true` and the deployed function
  must then be verified `verify_jwt === true` (runbook above),
  never assumed from code or a schema default.
- No SQL migration, no secret values, no flag/cohort/serving
  change, no version/cache bump (no client asset changes).
- Exact-head CI + independent security review before merge (merge
  auto-deploys the Worker with disabled branches; the Edge
  Function deploys separately). Activation order, each step
  separately approved, with expected status: Edge deploy (verify
  `verify_jwt=true` on the deployed function) → RPC-log exposure
  check (no request-body capture for `p_hmac_key`) → secret
  provisioning → probe pass (fresh `checked_at`) → Mia sets
  `REC_SHADOW_PRUNE_ENABLED=true` (retention owner live) →
  `REC_SHADOW_TRIGGER_ENABLED=true` (sample returns `disabled`) →
  `candidate_mmr` profile enable (still `disabled`, flag off) →
  shadow flag on (runs begin; health shows ok sessions).


## Probe-record RPC correction (2026-12-31)

The first probe attempt reached the Edge Function on every `*/5`
tick but returned `probe_record_failed`: `service_role` has no
SELECT/INSERT/UPDATE grant on `rec_config`. The probe switch was
turned back to `false` before any fix. Migration
`20261231162000_recommendation_probe_status_rpc.sql` adds only
`rec_record_shadow_probe_status(...)`: SECURITY DEFINER,
`search_path=''`, EXECUTE for `service_role` only, typed
status/boolean/`checked_at` arguments, validation including
pass-state consistency, and an idempotent upsert of the one fixed
`home_mmr_shadow_probe_status` key. It accepts no key name,
arbitrary JSON, secret, digest, or raw error, and grants no table
access. Deployment order after merge, each separately approved:
apply this SQL first, redeploy the Edge handler that calls the RPC
with explicit `verify_jwt: true`, verify both, then Mia flips the
probe switch for one fresh probe and back to `false`. Shadow and
serving remain OFF throughout.
