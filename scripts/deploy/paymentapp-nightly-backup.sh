#!/usr/bin/env bash
# Nightly pg_dump -Fc of paymentapp on the Hostinger VPS, run by
# scripts/deploy/systemd/reconcentral-paymentapp-backup.timer (install steps in
# docs/HOSTINGER_DEPLOY.md). It logs in and checks the archive exactly like the
# pre-deploy dump in hostinger-deploy.sh, whose helper functions are copied
# here verbatim (scripts/deploy/test-hostinger-deploy.sh fails if they drift).
#
# The unit runs it under flock on the deploy lock, so it never overlaps a
# deploy, which moves the release directory this script reads its .env from.
#
# Never enable `set -x` here: .env holds secrets.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/reconcentral/ReconCentral}"
PG_CONTAINER="${PG_CONTAINER:-postgresql-6k6a-postgresql-1}"
BACKUP_DB=paymentapp
BACKUP_DIR="${BACKUP_DIR:-/opt/backups/reconcentral-nightly}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"
# Free space required on top of the database's on-disk size before dumping.
BACKUP_HEADROOM_MB="${BACKUP_HEADROOM_MB:-2048}"

log() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# Deletes all but the newest $2 files matching $3 in directory $1.
keep_newest() {
  local old
  find "$1" -maxdepth 1 -type f -name "$3" -printf '%T@ %p\n' \
    | sort -rn \
    | tail -n +"$(($2 + 1))" \
    | cut -d' ' -f2- \
    | while IFS= read -r old; do
        rm -f -- "$old"
        log "Removed old file $(basename "$old")"
      done
}

# Percent-decodes $2 into the variable named $1, as the app's pg driver does
# (decodeURIComponent). printf -v is a builtin that assigns directly: the value
# never reaches argv, and no command substitution strips a trailing %0A.
pct_decode() {
  local s="${2//\\/\\\\}"
  printf -v "$1" '%b' "${s//%/\\x}"
}

# Sets the caller's `role` and `password` from DATABASE_URL in the release
# .env (the server's working credentials, see preserve_server_db_env). The
# Postgres container's pg_hba requires a password on its local socket too.
# Never print these values or put them on a command line.
database_credentials() {
  local url authority userinfo
  url="$(sed -n 's/^DATABASE_URL=//p' "$APP_DIR/.env" | tail -n 1)"
  case "$url" in *://*) ;; *) return 1 ;; esac
  authority="${url#*://}"
  authority="${authority%%[/?#]*}"
  case "$authority" in *@*) ;; *) return 1 ;; esac
  userinfo="${authority%@*}"
  pct_decode role "${userinfo%%:*}"
  password=""
  case "$userinfo" in *:*) pct_decode password "${userinfo#*:}" ;; esac
  [ -n "$role" ]
}

main() {
  local role="" password="" db_bytes avail_kb need_kb file partial started size_bytes

  database_credentials || die "Could not read the database user from DATABASE_URL in $APP_DIR/.env."
  { mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"; } || die "Cannot create $BACKUP_DIR."
  # Leftovers from an interrupted run are incomplete by definition.
  rm -f "$BACKUP_DIR"/*.partial

  # `-e PGPASSWORD` without a value copies it from docker's own environment,
  # so the password stays off argv and out of every other command.
  db_bytes="$(PGPASSWORD="$password" docker exec -e PGPASSWORD "$PG_CONTAINER" psql -w -X -U "$role" -d "$BACKUP_DB" -Atc 'SELECT pg_database_size(current_database())')" \
    && [[ "$db_bytes" =~ ^[0-9]+$ ]] || die "Could not read the size of $BACKUP_DB."
  avail_kb="$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 { print $4 }')"
  [[ "$avail_kb" =~ ^[0-9]+$ ]] || die "Could not read free disk space for $BACKUP_DIR."
  need_kb=$((db_bytes / 1024 + BACKUP_HEADROOM_MB * 1024))
  ((avail_kb >= need_kb)) \
    || die "Low disk space: $((avail_kb / 1024)) MB free for $BACKUP_DIR, need $((need_kb / 1024)) MB ($BACKUP_DB size + ${BACKUP_HEADROOM_MB} MB headroom). No backup taken."

  file="$BACKUP_DIR/${BACKUP_DB}_$(date -u +%Y%m%dT%H%M%SZ).dump"
  partial="$file.partial"
  log "Nightly backup: pg_dump -Fc $BACKUP_DB ($((db_bytes / 1048576)) MB on disk, $((avail_kb / 1024)) MB free)..."
  started=$SECONDS
  umask 077
  if ! PGPASSWORD="$password" docker exec -e PGPASSWORD "$PG_CONTAINER" pg_dump -w -U "$role" -d "$BACKUP_DB" -Fc --lock-wait-timeout=60s > "$partial"; then
    rm -f "$partial"
    die "pg_dump of $BACKUP_DB failed."
  fi
  # Read the whole archive (every data block), not just its table of
  # contents, so a truncated file is caught now rather than at restore time.
  if [ ! -s "$partial" ] || ! docker exec -i "$PG_CONTAINER" pg_restore -f /dev/null < "$partial"; then
    rm -f "$partial"
    die "Nightly backup of $BACKUP_DB is not a complete archive; discarded."
  fi
  mv "$partial" "$file" || { rm -f "$partial"; die "Could not finalize $file."; }
  size_bytes="$(stat -c %s "$file" 2> /dev/null || echo 0)"
  log "Nightly backup written: $file ($((size_bytes / 1048576)) MB, $((SECONDS - started))s)"
  keep_newest "$BACKUP_DIR" "$BACKUP_KEEP" "${BACKUP_DB}_*.dump"
}

main "$@"
