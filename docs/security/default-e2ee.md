# Default end-to-end encryption

FreeUpper encrypts one-to-one and group text messages by default. There is no
enable toggle: devices are trusted automatically on sign-in, and the database
rejects new plaintext text in one-to-one and group conversations. Personal
notes are not encrypted conversations.

- One-to-one messages use per-device key wraps.
- Group messages use per-group epoch keys wrapped for each member device, so
  groups scale to thousands of members with one encrypted copy per message.
- A new group member receives every epoch key once a member device is online,
  which makes the full group history readable after joining.
- Removing a member rotates the epoch key; the removed member keeps history
  they already had and cannot read new messages.
- An optional recovery kit lives in Settings under Security.
- Media, voice notes, documents, and polls are a later phase.
