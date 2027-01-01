#!/bin/sh
# Proves that a backup can be restored. It loads it into an empty database and counts the main records.
# Usage: RESTORE_DATABASE_URL=... BACKUP_PASSPHRASE=... scripts/verify-restore.sh file.dump.gpg
set -eu
: "${RESTORE_DATABASE_URL:?}" "${BACKUP_PASSPHRASE:?}"
n=$(psql "$RESTORE_DATABASE_URL" -Atc "select count(*) from information_schema.tables where table_schema = 'public'")
[ "$n" = 0 ] || { echo "The restore database is not empty. Nothing was changed." >&2; exit 1; }
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
gpg --batch --quiet --yes --pinentry-mode loopback --passphrase-fd 3 --decrypt --output "$tmp" "${1:?Give a backup file}" 3<<EOF
$BACKUP_PASSPHRASE
EOF
pg_restore --no-owner --exit-on-error --dbname="$RESTORE_DATABASE_URL" "$tmp"
psql "$RESTORE_DATABASE_URL" -c "select (select count(*) from persons) as people, (select count(*) from students) as students, (select count(*) from applications) as applications, (select count(*) from files) as files, (select max(occurred_at) from audit_events) as last_event"
