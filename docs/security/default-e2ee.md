# Default end-to-end encryption

FreeUpper encrypts one-to-one and group messages by default, including
media, voice notes, documents, and polls. There is no enable toggle:
devices are trusted automatically on sign-in, and the database rejects
new plaintext content in one-to-one and group conversations. Personal
notes are not encrypted conversations.

- One-to-one messages use per-device key wraps. File bytes are encrypted
  on the sender's device before upload; storage only holds ciphertext.
- Group messages use per-group epoch keys wrapped for each member device, so
  groups scale to thousands of members with one encrypted copy per message.
- A new group member receives every epoch key once a member device is online,
  which makes the full group history readable after joining.
- Removing a member rotates the epoch key; the removed member keeps history
  they already had and cannot read new messages.
- History sync: after a reinstall or on a new device, one-to-one history
  unlocks automatically once any device that can already read the chat
  (your other device or the other person) opens or sends in it. That
  device wraps old message keys for the new device; the signed messages
  themselves are never rewritten. Until then, those messages show
  "Waiting to sync history…".
- Automatic encrypted backup lives in Settings under Security. Turn it
  on once and save the recovery code shown: devices that hold the code
  upload an encrypted snapshot of chat keys after sending/opening chats
  (debounced, rate-limited, and periodically while the app is open).
  Servers store only ciphertext. On a new device, entering the code
  restores history and trusts that device; it is the fallback when no
  device that can read the history ever comes back. Lose the code and
  all devices, and encrypted history cannot be recovered.
