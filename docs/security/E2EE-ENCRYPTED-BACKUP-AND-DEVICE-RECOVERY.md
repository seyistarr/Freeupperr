# FreeUpper E2EE Encrypted Backup and Secure Device Recovery

Status: WhatsApp-style device trust (approved by Mia 2026-12-26). Restoring with the recovery kit plus a recent authenticated session trusts the recovered device immediately, like a WhatsApp backup PIN; approval from an existing trusted device remains the path for linked devices without a kit; an explicit reset covers having neither. Production rollout requires the WhatsApp-style trust migration and the updated `e2ee-devices` Edge Function before the frontend merges, followed by two-account, multi-device verification. Text history only: photos, videos and View Once media are not backed up yet.

## Security invariants

1. Message plaintext and private key material are encrypted/decrypted only on trusted clients.
2. Supabase, Cloudflare Workers, R2, operators, and backup jobs never receive plaintext messages, raw recovery secrets, or unwrapped private keys.
3. A backup is an opaque, authenticated ciphertext object. Its metadata contains only the minimum required for versioning, integrity, and retrieval.
4. Account authentication alone (email, SMS, OAuth, or a fresh session) never grants access to historical message keys. A device becomes trusted only as the account's first device, by restoring with the recovery kit under a recent authenticated session, by approval from an existing trusted device, or by an explicit user-confirmed trust reset. The reset path is the one exception where fresh authentication plus explicit confirmation trusts a device without historical keys — and it revokes every other device and destroys the old recovery material, so it can never be silent.
5. Recovery requires proof of possession of a user-held recovery secret (or a previously trusted device). Lost-device revocation is separately authenticated and audited.
6. No silent plaintext fallback. If keys cannot be restored or recipient devices cannot be verified, private sending fails closed.
7. Recovery never claims to restore history that was not backed up. Unrecoverable old ciphertext remains inaccessible.

## Product model

Offer two explicit recovery methods during E2EE setup:

- **Recovery phrase / recovery kit (primary):** generate a high-entropy random secret client-side; encode it for the user as a one-time recovery phrase/kit. The secret is not derived from the user's password and is never uploaded.
- **Trusted-device transfer (convenience):** an already trusted device may authorize a new device using a signed, short-lived challenge. This is not the only recovery route.

Do not use email/SMS-only recovery. Do not implement server escrow or a server-readable message archive.

## Cryptographic design

### Recovery secret and wrapping

- Generate at least 256 bits of entropy with Web Crypto `crypto.getRandomValues`.
- Encode with a well-defined, versioned recovery format and strict alphabet/length validation; add a checksum if the format later becomes a human-word phrase. Do not invent an ambiguous word dictionary.
- The current recovery kit is a uniformly random 256-bit secret, not a human-chosen password. Derive its wrapping key locally with HKDF-SHA-256 and a unique random salt; a password KDF such as Argon2id is needed only if a future product accepts lower-entropy human passphrases. Never treat a short PIN as the recovery secret.
- Use AES-256-GCM with a fresh 96-bit nonce per object and authenticated associated data binding: account UUID, backup ID, schema version, key purpose, and key version.
- Never reuse a nonce with the same wrapping key.
- The recovery secret wraps a versioned key bundle containing only exportable backup copies of required private key material and conversation key-encryption material. The active runtime keys remain non-extractable CryptoKeys.
- On restore, validate every field, authenticate/decrypt locally, import runtime keys as non-extractable, and zero temporary byte buffers where practical.
- Do not store the recovery secret, KDF output, unwrapped bundle, or plaintext message content in localStorage, logs, telemetry, URLs, or server requests.

### Key lifecycle compatibility

Current device ECDH/ECDSA keys are stored as non-extractable CryptoKeys in IndexedDB. They cannot be exported retroactively. A migration must not pretend that existing keys can be backed up. For existing users:
- require a trusted device that still has the old private keys to create the first encrypted recovery backup; OR
- perform an explicit cryptographic reset that starts a new trust epoch and clearly warns that old ciphertext may remain unreadable.
Never bypass this by changing a pending device to trusted in SQL.

### Message history backup

- Back up ciphertext plus the minimal routing/version metadata required to reconstruct history.
- Preserve original message ciphertext and cryptographic envelope; do not decrypt and re-encrypt on the server.
- Back up conversation key material only inside the client-encrypted key bundle.
- Use immutable/versioned backup objects, authenticated manifests, monotonic generation numbers, and checksums.
- R2 object names must be opaque random identifiers; object metadata must not expose message text, participant names, or key material.
- RLS/authorization permits only the account owner to create/list/delete their backup references. The storage object remains ciphertext even if access controls fail.
- Add retention, deletion, and backup freshness indicators. Deleting an account must delete its backup objects and references, subject to documented retention policy.

## Secure recovery protocol

1. Require recent authenticated session and verified account. This is necessary but not sufficient.
2. User enters/scans their recovery kit on the new device.
3. Client downloads the opaque backup and validates manifest, version, account binding, and integrity.
4. Client derives the wrapping key locally and decrypts the key bundle. A wrong phrase yields a generic failure and rate-limited attempts; the server cannot test guesses.
5. Client imports the recovered identity/conversation keys as non-extractable runtime keys and verifies public-key fingerprints against the signed backup manifest.
6. Client creates fresh device ECDH and ECDSA identities and signs a recovery challenge using a recovery-authorized key from the bundle. Server verifies the recovery-kit proof, consumes the challenge once, records the new device as **trusted**, and appends a `recovery_trusted` audit event. Kit possession plus the recent authenticated session is the trust proof, as with a WhatsApp backup PIN; existing trusted devices are not revoked and can revoke the recovered device if the restore was not theirs.
7. A device that does not restore with a kit stays **pending** until an existing trusted device approves it through the established two-proof approval protocol (linked-device path). Only trusted devices can use restored history keys or send encrypted messages.
8. Client confirms successful local key import and backup integrity before the server finalizes the recovery transaction. Recovery operations must be idempotent and replay-resistant.

If the user has neither a trusted device nor a valid recovery kit, historical keys cannot be recovered. The implemented reset (`e2ee_reset_device_trust`, recent authenticated session required) trusts the current pending device, revokes every other device, and deletes the recovery backups/authorities/challenges so the old kit stops working. Old encrypted history stays unreadable on the reset device, other devices must be approved again, and a new encrypted backup/kit must be created. Never represent reset as restoring old history.

## Required server-side controls

- Service-role-only RPCs with narrowly scoped arguments and explicit EXECUTE revocation from PUBLIC, anon, and authenticated.
- Verify Supabase JWT, account subject, session ID, recent-session status, recovery challenge expiry, nonce uniqueness, and proof signatures.
- Bind challenge to account, current trust epoch, new device IDs, key fingerprints, backup generation, operation, and expiry.
- Atomic transaction: consume challenge, validate authority/trust epoch, register recovered device as trusted, and append a `recovery_trusted` audit row. The kit proof must be a valid authority signature over the single-use challenge; a stolen session without the kit cannot use this path.
- No arbitrary account IDs supplied by clients; derive account identity from verified JWT.
- Rate-limit recovery attempts and alert on recovery/new-device events.
- Do not log bearer tokens, recovery phrases, decrypted bundles, or message content.

## Backup storage API

Proposed interface (all payloads are opaque ciphertext):
- `PUT /e2ee-backups/{opaqueBackupId}`: authenticated upload of encrypted bundle and manifest.
- `GET /e2ee-backups/{opaqueBackupId}`: authenticated download of ciphertext.
- `GET /e2ee-backups/current`: authenticated lookup of the latest backup reference.
- `DELETE /e2ee-backups/{opaqueBackupId}`: authenticated deletion.
Use short-lived scoped upload/download authorization or an authenticated Worker proxy. Never expose R2 credentials to clients.

## Rollout plan

1. Cryptographic primitives and recovery-kit format with deterministic test vectors.
2. Client-side backup export/import and IndexedDB migration; no server trust changes.
3. Opaque R2 storage and owner-scoped backup metadata.
4. Recovery-authority registration, single-use challenge/RPC, trust-epoch validation, and kit-trusted device creation.
5. Existing trusted-device approval for linked devices, explicit trust reset, conversation key-envelope refresh, and peer notifications.
6. Two-account, multi-device, lost-device, wrong-phrase, replay, tampering, stale-backup, and interrupted-recovery tests.
7. Limited opt-in production canary; keep broad E2EE activation disabled until all gates pass.

## Mandatory test matrix

- Recovery secret has at least 256 bits of entropy and is never sent over the network.
- Ciphertext backup contains no recognizable plaintext or raw private key material.
- Tampered ciphertext, manifest, AAD, account binding, or version fails authentication.
- Wrong recovery secret fails without server-side verification oracle.
- New device cannot recover with account login alone.
- Replay/expired challenge and concurrent recovery attempts fail safely.
- Lost-device revocation and new trust registration are atomic.
- A failure at every protocol boundary is retry-safe and does not strand the account.
- Restored device can decrypt backed-up history locally and send/receive new E2EE messages.
- Peer sees and verifies new device identity; no silent downgrade or plaintext fallback.
- Backup deletion removes all corresponding R2 objects and metadata.
- Existing non-extractable keys are never falsely reported as backed up.

## Production safety

This specification does not authorize production migrations, R2 bucket creation/configuration, Edge Function deployment, broad rollout, or trust-state changes. Those require a reviewed implementation, passing CI/security tests, and explicit production approval.
