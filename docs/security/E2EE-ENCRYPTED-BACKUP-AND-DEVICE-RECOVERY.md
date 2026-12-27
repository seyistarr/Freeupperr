# FreeUpper E2EE Encrypted Backup and Secure Device Recovery

Status: default E2EE phase 2 (directed by Mia 2026-12-26/27). End-to-end encryption is ON BY DEFAULT for private 1:1 and group text: no enable toggle, no consent, no rollout allowlist, and no backup burden. Devices are provisioned silently and trusted automatically on registration; the optional recovery kit lives in Settings → Security → Encrypted backup. Supabase never receives new 1:1 or group text plaintext: the database guard rejects plaintext text inserts in a 1:1 or group (is_group and not is_note) conversation by shape, regardless of flags. Notes stay unencrypted. Group text uses per-group epoch keys: each message is encrypted under the current epoch key (payload v2, no per-message device fan-out, so groups scale to thousands of members), and epoch keys are wrapped per member device server-side as opaque wraps. New members and new devices receive wraps for every epoch, so they can read full group history once a member device distributes the keys. When a member is removed or leaves, the epoch rotates before the next message: the removed member keeps the history they already had but cannot read new messages. Key distribution needs a member device that holds the epoch keys to come online; until then a new device shows a waiting state. Media, voice, polls, documents and view-once text are later phases and keep their existing paths until then (document captions and poll content therefore still reach the server in plaintext). Legacy plaintext rows from before the rollout stay readable in place; only new text is encrypted. Restoring with the recovery kit plus a recent authenticated session trusts the recovered device immediately; approval from an existing trusted device remains the path for legacy unbound pending devices; an explicit reset covers having neither. Text history only: photos, videos and View Once media are not backed up yet.

## Security invariants

1. Message plaintext and private key material are encrypted/decrypted only on trusted clients.
2. Supabase, Cloudflare Workers, R2, operators, and backup jobs never receive plaintext messages, raw recovery secrets, or unwrapped private keys.
3. A backup is an opaque, authenticated ciphertext object. Its metadata contains only the minimum required for versioning, integrity, and retrieval.
4. Account authentication alone (email, SMS, OAuth, or a fresh session) never grants access to historical message keys. Under default encryption a device is trusted automatically when it registers with possession proofs under an authenticated session — that grants it future messages, never history. Historical keys still require restoring with the recovery kit under a recent authenticated session, approval from an existing trusted device (legacy unbound pending devices), or an explicit user-confirmed trust reset. The reset path trusts a device without historical keys — and it revokes every other device and destroys the old recovery material, so it can never be silent. Trade-off of auto-trust: anyone who can sign in as the account can register a device that receives future 1:1 and group text; they cannot read past ciphertext without a kit or an existing device.
5. Recovery requires proof of possession of a user-held recovery secret (or a previously trusted device). Lost-device revocation is separately authenticated and audited.
6. No silent plaintext fallback. If this device cannot encrypt, text sending fails closed and the text stays in a failed bubble for retry. If the peer (or some group members) has no device yet, the message is wrapped for the devices that exist (never plaintext), shown as waiting for them to open FreeUpper, and re-wrapped for their devices when they appear.
7. Recovery never claims to restore history that was not backed up. Unrecoverable old ciphertext remains inaccessible.

## Product model

Recovery is optional and lives in Settings; nothing is offered during chat setup. Two explicit recovery methods exist:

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
6. Client creates fresh device ECDH and ECDSA identities and signs a recovery challenge using a recovery-authorized key from the bundle. Server verifies the recovery-kit proof, consumes the challenge once, records the new device as **trusted**, and appends a `recovery_trusted` audit event. Kit possession plus the recent authenticated session is the trust proof; existing trusted devices are not revoked and can revoke the recovered device if the restore was not theirs.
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

## Known gap: history sync to a new device (phase 1.5)

Default encryption makes every signed-in device able to send and receive new 1:1 text immediately, but it does not sync history: a new device has no envelope for messages sent before it registered, and phase 1 does not fake this. Senders re-wrap their own recent sender-only messages when a peer device appears, and the optional recovery kit restores backed-up history keys, but there is no device-to-device key transfer channel yet. Phase 1.5 must add one (an existing trusted device transferring message keys, or an account history key wrapped per device, over an authenticated encrypted channel) so a new phone shows prior 1:1 history without a manual kit. Until then, old encrypted messages on a new device show as unable to decrypt on this device, and the kit in Settings is the supported restore path.

## Rollout plan

1. Cryptographic primitives and recovery-kit format with deterministic test vectors.
2. Client-side backup export/import and IndexedDB migration; no server trust changes.
3. Opaque R2 storage and owner-scoped backup metadata.
4. Recovery-authority registration, single-use challenge/RPC, trust-epoch validation, and kit-trusted device creation.
5. Existing trusted-device approval for linked devices, explicit trust reset, conversation key-envelope refresh, and peer notifications.
6. Two-account, multi-device, lost-device, wrong-phrase, replay, tampering, stale-backup, and interrupted-recovery tests.
7. Default-on rollout for 1:1 text (phase 1) and group text (phase 2), then media phases; each phase keeps the no-plaintext-fallback invariant for its scope.

## Mandatory test matrix

- Recovery secret has at least 256 bits of entropy and is never sent over the network.
- Ciphertext backup contains no recognizable plaintext or raw private key material.
- Tampered ciphertext, manifest, AAD, account binding, or version fails authentication.
- Wrong recovery secret fails without server-side verification oracle.
- New device cannot recover history with account login alone (it can send/receive new messages).
- Replay/expired challenge and concurrent recovery attempts fail safely.
- Lost-device revocation and new trust registration are atomic.
- A failure at every protocol boundary is retry-safe and does not strand the account.
- Restored device can decrypt backed-up history locally and send/receive new E2EE messages.
- Peer sees and verifies new device identity; no silent downgrade or plaintext fallback.
- Backup deletion removes all corresponding R2 objects and metadata.
- Existing non-extractable keys are never falsely reported as backed up.

## Production safety

This specification does not authorize production migrations, R2 bucket creation/configuration, Edge Function deployment, broad rollout, or trust-state changes. Those require a reviewed implementation, passing CI/security tests, and explicit production approval.
