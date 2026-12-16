# E2EE device signing-key binding protocol

Status: design contract for the private 1:1 text E2EE draft. This document does not enable text encryption, alter production, or authorize a deployment.

## Security invariant

A device is eligible to sign private-message payloads only when the device directory has an immutable, server-verified binding between its existing P-256 ECDH identity and a P-256 ECDSA signing identity. A submitted signing JWK or matching client-supplied fingerprint is never proof of possession.

The directory must publish the signing JWK and fingerprint alongside the ECDH JWK, but consumers must reject a trusted device whose signing binding is absent or inconsistent. Legacy trusted devices remain usable for existing media flows, but are not eligible for signed private-text E2EE until they complete the one-time binding flow.

## Canonical challenge transcript

Use UTF-8 bytes of a JSON array (not an object) in this exact order:

`["freeupper-device-signing-binding-v1", challengeId, accountId, deviceId, action, targetDeviceIdOrEmpty, nonce, String(expiresAtEpochMs), ecdhFingerprint, signingFingerprint]`

The array representation fixes field order and avoids JSON object-key ordering ambiguity. The server constructs every field from the persisted challenge row and authenticated account context; clients may only sign the transcript they receive. Expiry is milliseconds since Unix epoch, matching the existing challenge response contract.

Sign with WebCrypto ECDSA P-256 / SHA-256. Encode the raw signature as unpadded base64url. Verify the signature against the public JWK selected by the operation below. Require a canonical P-256 public JWK with no private `d` member and validate the 64-character lowercase SHA-256 fingerprint by recomputing it server-side.

## Operation rules

### New registration

1. Client creates/persists a non-extractable ECDH private key and a non-extractable ECDSA private key in the same IndexedDB device record.
2. Challenge request submits both public JWKs and both recomputed fingerprints.
3. Server persists both candidate public JWKs/fingerprints in the one-use challenge.
4. Verify requires both the existing ECDH proof-of-possession HMAC and the ECDSA transcript signature using the candidate signing JWK.
5. The registration transaction inserts both public keys atomically. First-device trust-anchor vs subsequent pending status remains unchanged.

### One-time legacy binding

1. The account's existing trusted ECDH device requests a bind-signing challenge with its current ECDH fingerprint and the proposed ECDSA public key.
2. Verify requires the existing ECDH HMAC proof and the proposed ECDSA transcript signature.
3. A database transaction binds signing fields only when both signing columns are still NULL and the ECDH fingerprint still equals the challenge snapshot.
4. Binding is one-way. A second binding attempt is rejected; replacing a signing key uses the rotation operation.

### Approval and revocation

1. Challenge creation loads the actor's ECDH and signing JWKs from the trusted device row. The client does not choose either actor key.
2. Verify requires ECDH possession and an ECDSA signature under that persisted actor signing key.
3. Approval additionally requires the target device to have a verified signing binding before it can become eligible for private-text E2EE. The actor's approval authority remains the existing trusted-device policy.
4. Revocation uses the same dual proof. A revoked device cannot re-register or bind a new signing key to regain trust.

### Key rotation

1. Create two ordered challenges: rotate-old snapshots both currently registered public keys; rotate-new stores both replacement public keys.
2. Verify requires four proofs: old ECDH HMAC, old ECDSA signature, replacement ECDH HMAC, replacement ECDSA signature.
3. One database transaction locks the trusted device row, checks both old fingerprints, appends both old public keys/fingerprints to key history, and updates both key pairs plus one incremented key version.
4. If local persistence fails after the server commits, retain both replacement CryptoKeys in a recoverable temporary slot. Recovery must compare both directory fingerprints before copying either key into the active slot.

## Database requirements

- Add nullable `signing_public_key_jwk`, `signing_fingerprint`, and `signing_key_version` to `e2ee_devices`; existing rows remain NULL until bound.
- Add signing public-key/fingerprint snapshots to `e2ee_device_challenges`; challenge action constraints must include `bind-signing`.
- Add signing public-key/fingerprint columns to `e2ee_device_key_history`.
- Add atomic service-role-only RPC paths for bound registration, one-time binding, and dual-key rotation. Each RPC must re-check row state and old fingerprints while holding the account/device transaction lock. Do not rely on Edge Function preflight as the only concurrency control.
- Keep all device tables inaccessible to anon/authenticated direct SQL. No private CryptoKey, private JWK, or signature secret is stored server-side.

## Fail-closed verification and tests

Reject: absent signing fields for a new registration; malformed/private JWK; fingerprint mismatch; signature from a substituted key; signature over a different account/device/action/target/nonce/expiry/ECDH fingerprint; expired or replayed challenge; unbound actor attempting approve/revoke; second legacy bind; signing-key replacement outside rotation; rotation with either old or new proof missing; stale old fingerprint; and revoked-device reactivation.

Concurrency tests must prove that two simultaneous registrations/binds/rotations cannot both win. Database tests must verify that key history and the active ECDH+ECDSA pair change atomically. Browser tests must cover two accounts and at least two devices per account, including a legacy device binding and a complete rotation recovery.

## Release boundary

This protocol is not complete until the migration, Edge Function, IndexedDB persistence, client proof generation, operation lifecycle, directory response, and adversarial tests are implemented together and pass CI. The existing private-text sender-signature helper must not be wired into message send/receive until every trusted device used for that conversation has a verified signing binding. Keep PR #68 draft; do not merge, deploy, or apply any migration to production as part of this work.
