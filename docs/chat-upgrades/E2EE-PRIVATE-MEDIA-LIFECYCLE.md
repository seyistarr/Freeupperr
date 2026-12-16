# E2EE private-media lifecycle: implementation contract

## Status
Planning/contract only. This document does not enable media sending, alter chat UI, change production services, or modify the text view-once path. The cryptographic primitive from PR #60 remains the only implemented code in this workstream.

## Required trust model
- The client generates device keys. The server must never generate, receive, or store device private keys or media content keys.
- A device public key is usable only after an authenticated account session registers it and the account verifies the device. Directory changes must be auditable and surfaced to existing devices; silently replacing a recipient key is forbidden.
- Revocation is checked both when a sender resolves recipient devices and when a recipient claims/streams an asset. A revoked device cannot receive new envelopes or claim existing media.
- Key recovery must not silently downgrade to server-held plaintext or server-held private keys. Lost-device recovery is an explicit product/security flow.

## Delivery phases (separate reviewable PRs)

### Phase A — device identity and directory
1. Inspect the existing auth/session, account identity, device/session identifiers, RLS conventions, and migration naming before designing schema.
2. Add a per-account device registry with immutable device ID, public-key algorithm/version, public JWK, key fingerprint, created/last-seen timestamps, verification/revocation state, and audit events. Do not store private JWK material.
3. Require authenticated registration, ownership checks, duplicate-ID protection, key rotation/revocation audit, and RLS preventing users from mutating another account's devices.
4. Add client-side IndexedDB persistence for the non-extractable private CryptoKey, with explicit handling for unsupported browsers, storage loss, logout, and device replacement. Never serialize/export private key material.
5. Add tests for cross-account registration, key substitution, duplicate IDs, rotation, revoked devices, stale directory responses, and key-storage failure.

### Phase B — private ciphertext staging
1. Inspect current Cloudinary upload flows and existing server-side authorization patterns. Do not reuse public Cloudinary delivery URLs for private view-once assets.
2. Implement an authenticated, short-lived upload authorization for ciphertext only. Validate size, media type, conversation membership, sender identity, asset ID, and recipient envelope set on the server.
3. Upload to a private object store/bucket with no public read path. Persist an immutable asset record bound to message, conversation, sender, asset ID, ciphertext digest/length, MIME metadata, and recipient device-envelope metadata.
4. Stage first; publish message + asset metadata atomically only after upload completion and validation. Clean up abandoned staged objects.
5. Test unauthenticated upload, wrong conversation, membership changes, object enumeration, public URL denial, content-type spoofing, oversized payloads, digest mismatch, and orphan cleanup.

### Phase C — single-use open and expiry
1. Implement a database-atomic claim that changes an eligible asset from unopened to claimed exactly once. Concurrent claims must have exactly one winner.
2. Re-check current recipient membership, block state, device registration/verification/revocation, sender exclusion, message/asset binding, and expiry inside the claim transaction.
3. Return a short-lived, narrowly scoped stream authorization for ciphertext only. Do not return object-store credentials or public object URLs.
4. Enforce the opening window and independent hard expiry on the server. Expiry must deny future claims/streams and schedule object + metadata cleanup. A recipient who already decrypted plaintext cannot be made to forget it; do not promise screenshot prevention.
5. Abort streams when authorization expires where supported; deny cache/CDN storage and direct-origin access. Test concurrency, retries, replay, token theft across devices, membership removal, block changes, expiry races, and cleanup retries.

### Phase D — chat integration (last)
1. Keep image/video view-once controls hidden/disabled behind a server-owned capability that defaults false.
2. Integrate composer encryption before upload; upload ciphertext only; publish envelopes only for verified active recipient devices.
3. On open, claim first, fetch ciphertext through the authorized stream, decrypt locally, render via revocable object URL, and stop playback/revoke URLs on close, navigation, page hide, and expiry.
4. Do not change text view-once behavior or its timer menu. Add regression tests proving existing text send/open/keep flows are unchanged.
5. Enable capability only after independent security review and all desktop/mobile, API, database concurrency, and storage tests pass, with separate production approval.

## Protocol invariants
- No plaintext media, content key, or private device key crosses the client/server boundary.
- Recipient keys must come from the authenticated, verified directory; never trust caller-supplied unverified JWKs.
- The server authorizes delivery but cannot decrypt ciphertext.
- Asset IDs and metadata are immutable once published. Every envelope is bound to its asset and recipient device.
- All failure paths are fail-closed. Unknown versions, malformed envelopes, revoked devices, stale membership, expired claims, and storage errors must not fall back to plaintext/public uploads.
- Large video encryption/decryption must use bounded-memory streaming before any production enablement; the current PR #60 primitive buffers the complete asset.

## Repository implementation gate
Before writing migrations or endpoint code, inspect the current main-branch schema, RLS policies, Edge Function conventions, upload pipeline, and chat authorization helpers. Derive exact table/column names and migration order from those sources; do not guess schema or run production SQL. Every database change remains a migration in a feature branch and is validated against an isolated test project first.

## Release gate
PR #60 and all follow-up work remain unmerged until reviewed. No production Supabase/Cloudflare changes, secrets, gateway allowlisting, deployment, or feature-flag enablement are authorized by this implementation plan.
