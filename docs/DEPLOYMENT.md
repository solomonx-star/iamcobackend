# Checks, staging, production and monitoring

## Automatic checks

`.github/workflows/checks.yml` runs on every pull request and on `main`: lint, migrations up, down and up again, the data dictionary, all tests, known weaknesses in production packages, and the container build. To stop anything merging without it, an administrator of the repository makes `test` and `image` required under **Settings, Branches**.

After a new migration, run `npm run docs:dictionary` and commit the result, or the check fails. New tables are described in `db/dictionary.js`.

## Three environments

| | Development | Staging | Production |
|---|---|---|---|
| Data | Made up | Made up, or trial imports that the College agreed to | Real |
| `NODE_ENV` | empty | `staging` | `production` |
| Email | Queued only | Caught by a test mailbox | Sent |
| Pretend payments | Allowed | Allowed | Never run |
| Secrets | Own | Own | Own |

Never copy production data to staging without the College's agreement: staging has fewer protections.

## Staging on one machine

Everything in it is open source: PostgreSQL, the API, the jobs, Mailpit (test mailbox) and Prometheus.

```bash
cp .env.staging.example .env.staging      # fill in the secrets
docker compose --env-file .env.staging -f compose.staging.yml up -d --build
```

| Address | What |
|---|---|
| `http://localhost:8080` | API |
| `http://localhost:8025` | Every message the system sent |
| `http://localhost:9090` | Figures and alerts |

Migrations run by themselves before the API starts. The ports listen on that machine only; put the host's HTTPS proxy in front of 8080 to share it, and set `TRUST_PROXY=1`. Make the first accounts with:

```bash
docker compose --env-file .env.staging -f compose.staging.yml run --rm -e ADMIN_PASSWORD='...' api node scripts/seedSuperAdmin.js "First Last" first@example.com
```

## Production

The same `Dockerfile` runs on any container host. No host has been chosen or set up.

1. Try the release on staging.
2. Make a backup (`scripts/backup.sh`).
3. Run `npx knex migrate:latest` as the database owner. The app itself uses a login with fewer rights; see the README.
4. Start the new version and wait for `GET /health` to answer 200.
5. Run `node scripts/runJobs.js` every 5 minutes, from one place only.

To go back, start the earlier version. Undo a migration only on advice: `down` can drop what was recorded since.

## Monitoring

`GET /health` answers 200 when the API and its database work. Point an uptime check at it from outside the host.

`GET /metrics` gives figures in the Prometheus format. It answers 404 until `METRICS_TOKEN` is set, and needs `Authorization: Bearer <token>`.

| Watches | Figure |
|---|---|
| Uptime, speed and errors | `http_request_duration_seconds` by route and status |
| Queues | `iamco_messages_waiting`, `iamco_messages_oldest_waiting_seconds`, `iamco_messages_failed` |
| Outside services | `iamco_payments_stuck`, `iamco_payments_to_check`, `iamco_similarity_checks_failed` |
| Jobs | `iamco_job_last_success_timestamp_seconds`, `iamco_job_failures` |
| Backups | `iamco_job_last_success_timestamp_seconds{job="backup"}`, written by `scripts/backup.sh` |

`ops/alerts.yml` has eight alerts. Their limits are starting points for the College and its host to adjust. Alerts show in Prometheus; to receive them by email or chat, run Alertmanager and name it in `ops/prometheus.yml`. A job that has never run at all raises no alert, so check the list once after setting up.

**Logs hold no personal data by design.** A request is logged by its route (`GET /api/v1/students/:id 200 12ms`) and a request number, also sent as `X-Request-Id`. Addresses, searches, bodies and names are left out. Unexpected errors add a technical trace with the same number, so read access to logs should still be limited.
