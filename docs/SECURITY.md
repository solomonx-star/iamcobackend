# Security and continuity

## What the system does

| Risk | Protection |
|---|---|
| Stolen staff password | Two-step sign-in for every privileged role. Without it a session holds no privileged rights, whichever route is called |
| Password guessing | bcrypt, lock after 5 failures, limits per address, the same answer for known and unknown emails |
| Access after someone leaves | Suspending, revoking a role or resetting a password ends every session at once |
| One person acting alone | Second-person approval, enforced in the database as well |
| Scripts in website content | HTML is filtered to a list of allowed tags before it is saved; links may not run code |
| Cross-site request forgery | Tokens travel in a header, not a cookie. Set `CORS_ORIGINS` in production |
| Unsafe uploads | The type is read from the content, 5 MB at most, documents download instead of opening |
| Spam through public forms | Hidden field, limit per address, one acknowledgement a day to a mailbox |
| Quiet misuse | Append-only audit trail of sign-ins, refused requests, exports, decisions and openings of confidential cases |

Two-step secrets are encrypted in the database with `DATA_ENCRYPTION_KEY`. Encryption of the disk, and TLS, are the host's job: choose a PostgreSQL host with both and set `sslmode=verify-full` in `DATABASE_URL`.

## Keys

| Key | If it leaks | If it is lost |
|---|---|---|
| `JWT_SECRET` | Change it. Everyone signs in again, and links to pictures and unsubscribe links in old emails stop working | The same |
| `DATA_ENCRYPTION_KEY` | Change it, then clear `user_mfa`. Everyone sets up two-step sign-in again | The same |
| `SMTP_PASSWORD` | Change it at the provider | The same |
| `BACKUP_PASSPHRASE` | Change it and encrypt the backups again | Old backups cannot be opened |

Keep them in the host's secret store, with a sealed copy held by two College administrators. Never keep them beside the backups.

## Backups

`scripts/backup.sh` makes an encrypted copy of everything, files included. `scripts/verify-restore.sh` loads it into an empty database and counts the records.

Management must choose two figures. A suggestion to start from, not a decision:

| | Suggested |
|---|---|
| Most data that may be lost (RPO) | 24 hours with a nightly backup; minutes if the host offers point-in-time recovery |
| Longest time to be back (RTO) | 4 hours |
| Restore test | Monthly, by someone other than the developer |

## When something goes wrong

| Event | First steps |
|---|---|
| An account is misused | Suspend it (`PATCH /users/:id/suspend`). Read `GET /audit-logs/user/:id`. Reset its password and two-step sign-in |
| Data may have leaked | Keep the logs. Change the keys. List who is affected from the audit trail. Management decides whom to tell, with legal advice |
| The host is down | Restore the latest backup on another host, point the domain at it, then enter what was recorded on paper |
| Ransomware or deletion | Do not reuse the server. Restore from a copy kept elsewhere |
| No one can approve a two-step reset | `node scripts/resetMfa.js email` on the server. It is audited |
| The developer is unavailable | This repository, its `docs` folder, and the sealed keys are enough for another developer |

## Still to do before real student data

- An independent security test.
- A review of current Sierra Leone privacy, cybersecurity and education rules by a qualified person.
- Decisions: retention periods (`retention.*` settings, empty until set), `privacy.response_days` (30 is a placeholder), and the privacy notice text.
- Who handles a complaint about the Principal. Today the Principal can open every complaint.
