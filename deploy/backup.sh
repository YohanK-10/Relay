#!/bin/sh
# Saves a compressed copy of the database and keeps the newest 14.
#
# Restore into an empty database:
#   gunzip -c backups/<file>.sql.gz | deploy/compose.sh exec -T db \
#     psql -v ON_ERROR_STOP=1 -U relay relay
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p backups
target="backups/relay-$(date -u +%Y%m%dT%H%M%SZ).sql"
# Dump first, compress after: a pipe would hide a failed dump.
deploy/compose.sh exec -T db pg_dump -U relay relay > "$target.part"
gzip "$target.part"
mv "$target.part.gz" "$target.gz"
# shellcheck disable=SC2012 # the names are ours and have no odd characters
ls -1t backups/relay-*.sql.gz | tail -n +15 | xargs -r rm --
echo "Saved $target.gz"
