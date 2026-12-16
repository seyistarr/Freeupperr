# E2EE device trust directory — implementation review

Status: feature-branch implementation, not deployed. Image/video view-once remains disabled. Existing text view-once behavior is untouched.

## Components
- `chat-private-media-device-client.js`: browser orchestration for registration, listing, approval, revocation, key rotation, audit reads and interrupted-rotation recovery.
- `chat-private-media-device-store.js`: IndexedDB persistence of non-extractable P-256 ECDH private CryptoKeys.
- `chat-private-media-device-proof.js`: client challenge proof and public-key fingerprint helpers.
- `supabase/functions/e2ee-devices/index.ts`: authenticated Edge Function. Uses the verified Supabase user identity, verified-account requirement, recent `auth_time`, per-account challenge limits, one-use challenge consumption and service-role-only database operations.
- `supabase/migrations/20261215150000_e2ee_device_trust.sql`: device directory, pending/trusted/revoked states, key history, short-lived challenges, audit log, serialized per-account trust transitions and service-role-only RPCs.
- Cloudflare API gateway allowlist and gateway regression test.

## Trust lifecycle
1. Browser generates a P-256 ECDH keypair; the private CryptoKey is non-extractable and stored in IndexedDB. The private JWK is never exported.
2. First registered device is trusted as the initial account trust anchor. Subsequent devices remain pending.
3. The server creates a random one-use challenge with an ephemeral ECDH keypair. The browser proves possession with ECDH + HKDF-SHA-256 + HMAC-SHA-256. The server independently derives and compares the proof.
4. An existing trusted device must prove possession to approve or revoke a device.
5. Key rotation requires proof from both the existing and replacement key. Previous public keys are retained in a key-history table so old envelopes remain addressable. Client rotation preserves a temporary replacement key on ambiguous network failure and exposes a recovery operation.
6. The directory returns public keys and key versions only. Private keys are never stored in Postgres.

## Important limitations / review gates
- The initial device is a trust anchor. The endpoint requires a verified account and recent authentication, but product security review should confirm that account recovery, MFA/reauthentication policy and lost-device recovery meet FreeUpper's threat model before release.
- Device approval currently authorizes directory trust only. It does not yet distribute group/media content keys or rewrap historical envelopes.
- Revocation blocks future directory authorization. It cannot make a previously copied private key or plaintext disappear from a device.
- Key rotation preserves old public-key metadata but does not itself re-encrypt old media envelopes.
- Browser IndexedDB can be cleared by the user/browser. The client exposes recovery for interrupted rotation but no server-side private-key recovery.
- The current PR #60 media primitive buffers the complete asset; bounded-memory streaming remains a separate prerequisite before large video enablement.
- The endpoint requires `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` in the Edge Function environment. No secrets were added or changed here.
- The migration is not applied to production. The function is not deployed. No production secrets, database, Cloudflare worker, or feature flags were modified.
- Do not enable image/video view-once until isolated migration tests, Edge integration tests, browser/IndexedDB tests, cross-device approval tests, rotation/revocation tests, concurrency/replay tests and independent security review all pass.

## Required follow-up
- Add full Deno Edge Function tests with mocked Auth and database adapters, including challenge replay, expiry, wrong account/device, bad proof, challenge flooding and concurrent approval/revocation.
- Add browser IndexedDB tests on iOS Safari/WebKit and Chromium, including storage loss and interrupted rotation recovery.
- Add a real isolated Supabase/Postgres integration run for the migration and RPC permissions.
- Add MFA/step-up authentication policy for first-device bootstrap and high-risk trust changes if required by account security policy.
- Integrate trusted-device directory lookups into the E2EE media sender and recipient envelope resolver only after those tests pass.
