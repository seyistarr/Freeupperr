# Private view-once media implementation plan

## Scope of this branch

This branch adds a cryptographic media primitive for both images and videos:
- AES-256-GCM authenticated encryption, chunked so each chunk authenticates independently.
- A unique random 96-bit nonce per chunk (random 64-bit prefix plus 32-bit chunk index).
- Per-recipient-device content-key envelopes using ephemeral P-256 ECDH, HKDF-SHA-256 and AES-256-GCM.
- Associated data binds every chunk to the immutable asset ID, chunk index/count, original size and MIME type.
- Decryption fails closed on wrong device, wrong asset binding, malformed lengths or ciphertext tampering.

## Not yet implemented (feature must remain disabled)

This primitive is not a complete E2EE product. The following must be implemented and reviewed before any capability endpoint may return enabled:
1. Authenticated device registration and signed device-key directory, including key transparency/trust, device verification, rotation, revocation and recovery.
2. Durable, non-extractable device private-key storage and account/device lifecycle. The primitive returns a non-extractable CryptoKey, but persistence and account recovery are not wired.
3. Private object storage and an authenticated ciphertext-only upload endpoint; no public Cloudinary URL or public bucket.
4. Immutable database asset/message/conversation/device bindings and atomic publication of message, encrypted asset metadata and reply target.
5. Atomic single-use claim plus authenticated ciphertext streaming endpoint; server-enforced 30-second opening window and independent hard expiry.
6. Current membership, blocking, recipient, sender exclusion and revocation checks at claim and delivery.
7. Cache/direct-origin denial, cleanup of abandoned staged ciphertext and response-body abort on expiry.
8. Integration into the chat composer and media lightbox, including object-URL revocation, playback stop and page-hide handling.
9. Gateway allowlisting only after tests pass, then separate production approval for secrets and deployment.

## Security boundaries

- The storage/API server stores ciphertext and wrapped key envelopes only. It must never receive the content key or plaintext media.
- A device key directory must authenticate recipient public keys; accepting attacker-substituted public keys would defeat E2EE.
- The backend single-use claim authorizes delivery but cannot revoke plaintext already decrypted by a recipient.
- Screenshots and external capture cannot be reliably prevented; UI must not promise otherwise.
- The chunked container currently materializes ciphertext in memory. Large-video streaming/encryption should be implemented with bounded streaming before enabling large files.
- The implementation intentionally does not modify the current text view-once flow or set the private-media feature flag.

## Verification

Run:
`node --test tests/chat-private-media-crypto.test.js`

The tests cover image/video round trips, wrong device, wrong asset binding, tampering and unrelated private keys. They are necessary primitive tests, not a substitute for the authorization, concurrency, storage and device lifecycle tests above.
