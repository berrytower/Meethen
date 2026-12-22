# Security and privacy

Meethen's personal desk is designed for one trusted user on a local computer. It has no general login or tenant isolation. Keep it bound to loopback. Avoid exposing the desk, recordings or database through a public proxy or shared directory.

## Protect meeting material

- Use a separate store for each installation. Keep the database, media, exports and backups private. Recordings are kept until you delete them. Removing a recording from the desk leaves source files and older backups intact.
- Use synthetic or properly licensed material for development. A screenshot or log may contain names, file paths or excerpts.
- Check the provider, model and data scope on import and in meeting settings. Enabling automatic processing allows background transcript review, minutes generation and updates after corrections. Optional audio review automatically sends all flagged or all eligible clips in the chosen range, up to 30 seconds per clip. Each clip includes its transcript and up to five visible passages on either side (1,200 characters per side). This text may extend beyond the selected range within the meeting. Voice samples stay local and are included in full backups. Remote transcription sends the full audio track in parts for each confirmed file. Local transcription can be followed by remote text processing. Check the review and minutes destinations separately. Chats are stored locally. Including history sends recent exchanges in scope to the selected model. A remote comparison after organizing has its own confirmation. Stopping a request cannot recall sent material.
- Backups are unencrypted. The backup tool excludes the sign-in database and service keys. Audio review settings can retain a subscription client identifier, and model preferences can retain a hash of it. Treat the entire backup as private, including any secrets pasted into notes or transcripts. After a restore, verify the destination and reconfigure the connections you intend to use. See [backup and recovery](docs/zh-TW/guide/backup.md).

## Report a concern privately

In the project's GitHub repository, use **Security → Advisories → Report a vulnerability** when available. If the button is missing, open a blank issue titled “Private security contact requested” with only a request for a private channel. Wait for a private channel before sharing any details.

In the private report, include the affected version, operating system, expected behavior and a minimal synthetic example. Never attach real meeting content, account files, keys or private databases. This is a spare-time project with no guaranteed response or fix time.
