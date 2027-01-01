#!/bin/sh
# Encrypted database backup, including uploaded files. Usage: DATABASE_URL=... BACKUP_PASSPHRASE=... scripts/backup.sh /folder
# Copy the result to storage the College controls, in another location from the database.
set -eu
: "${DATABASE_URL:?}" "${BACKUP_PASSPHRASE:?}"
umask 077
out="${1:?Give a folder}/iamco-$(date -u +%Y%m%dT%H%M%SZ).dump.gpg"
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
pg_dump --format=custom --no-owner --dbname="$DATABASE_URL" > "$tmp"
gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 --output "$out" "$tmp" 3<<EOF
$BACKUP_PASSPHRASE
EOF
echo "$out"
