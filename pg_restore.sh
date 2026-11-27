#!/usr/bin/env bash
# Restore a PostgreSQL dump into a local Docker container.
#
#   ./pg_restore.sh                          pick the dump, container and database from menus
#   ./pg_restore.sh <dump-file> [database]
#   ./pg_restore.sh -c <container> -j 4 <dump-file> <database>
#
# Dumps are looked up in the current folder and the project folder: .dump
# (any compression), .sql and .sql.gz. An existing target database is replaced.
set -Eeuo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

die() { echo "error: $*" >&2; exit 1; }
info() { echo "==> $*"; }

usage() { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# choose "<what>" option...  -> sets CHOICE to the 0-based index picked.
choose() {
  local what=$1; shift
  if (( $# == 1 )); then CHOICE=0; info "$what: $1"; return; fi
  [[ -r /dev/tty ]] || die "found several; pass the ${what,,} as an argument"
  echo "$what:" >&2
  local i=1 opt answer
  for opt in "$@"; do printf '  %2d) %s\n' "$i" "$opt" >&2; i=$((i + 1)); done
  while :; do
    read -r -p "Choose 1-$#: " answer </dev/tty
    if [[ $answer =~ ^[0-9]+$ ]] && (( answer >= 1 && answer <= $# )); then
      CHOICE=$((answer - 1)); return
    fi
    echo "  enter a number between 1 and $#" >&2
  done
}

CONTAINER="" PG_USER="" JOBS="" DUMP="" DB=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|--container) CONTAINER=${2:?}; shift 2 ;;
    -U|--user) PG_USER=${2:?}; shift 2 ;;
    -j|--jobs) JOBS=${2:?}; shift 2 ;;
    -y|--yes|--overwrite) shift ;; # accepted for compatibility; there are no prompts
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) if [[ -z $DUMP ]]; then DUMP=$1; elif [[ -z $DB ]]; then DB=$1; else die "too many arguments"; fi; shift ;;
  esac
done
[[ -z $JOBS || $JOBS =~ ^[1-9][0-9]*$ ]] || die "--jobs must be a positive number"
command -v docker >/dev/null || die "docker is not installed"

# ---- dump file ---------------------------------------------------------------
if [[ -z $DUMP ]]; then
  # Newest first; the current folder and the project folder, without duplicates.
  mapfile -t FILES < <(find "$PWD" "$HERE" -maxdepth 1 -type f -size +0 \
      \( -name '*.dump' -o -name '*.sql' -o -name '*.sql.gz' \) -printf '%T@\t%p\n' 2>/dev/null |
    sort -rn | cut -f2- | awk '!seen[$0]++')
  (( ${#FILES[@]} )) || die "no .dump, .sql or .sql.gz files in $PWD${HERE:+ or $HERE}"
  LABELS=()
  for f in "${FILES[@]}"; do
    LABELS+=("$(basename "$f")  ($(du -h "$f" | cut -f1), $(date -r "$f" '+%Y-%m-%d %H:%M'))")
  done
  choose "Dump file" "${LABELS[@]}"
  DUMP=${FILES[$CHOICE]}
fi
[[ -f $DUMP ]] || die "dump file not found: $DUMP"
[[ -s $DUMP ]] || die "dump file is empty: $DUMP"

MAGIC=$(head -c 5 "$DUMP" | od -An -c | tr -d ' \n')
GZ=$(head -c 2 "$DUMP" | od -An -tx1 | tr -d ' \n')
if [[ $MAGIC == PGDMP ]]; then FORMAT=custom
elif [[ $GZ == 1f8b ]]; then FORMAT=sql.gz
else FORMAT=sql
fi
[[ $FORMAT == custom || -z $JOBS ]] || die "--jobs only works with custom-format .dump files"

# ---- container ---------------------------------------------------------------
if [[ -z $CONTAINER ]]; then
  mapfile -t ROWS < <(docker ps --format '{{.Names}}\t{{.Image}}' |
    awk -F'\t' '{ n = split(tolower($2), p, "/"); sub(/[:@].*/, "", p[n]) }
      p[n] ~ /^(postgres|postgis|timescale|pgvector)/')
  (( ${#ROWS[@]} )) || die "no running PostgreSQL containers found"
  LABELS=()
  for row in "${ROWS[@]}"; do LABELS+=("${row%%$'\t'*}  (${row#*$'\t'})"); done
  choose "Container" "${LABELS[@]}"
  CONTAINER=${ROWS[$CHOICE]%%$'\t'*}
fi
[[ $(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null) == true ]] \
  || die "container '$CONTAINER' is not running"
[[ -n $PG_USER ]] || PG_USER=$(docker exec "$CONTAINER" printenv POSTGRES_USER 2>/dev/null || echo postgres)

pgexec() { docker exec -i ${PGPASSWORD:+-e PGPASSWORD} "$CONTAINER" "$@"; }
sql() { pgexec psql -U "$PG_USER" -d "$1" -v ON_ERROR_STOP=1 -Atq -c "$2" </dev/null; }
VERSION=$(sql postgres "SHOW server_version_num") || die "can't connect to PostgreSQL in $CONTAINER as '$PG_USER'"

LOG=$(mktemp)
REMOTE_FILE=""
cleanup() {
  rm -f "$LOG"
  if [[ -n $REMOTE_FILE ]]; then docker exec "$CONTAINER" rm -f "$REMOTE_FILE" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

if [[ $FORMAT == custom ]]; then
  # pg_restore needs a seekable file (for -j and to read the header), so copy it in.
  REMOTE_FILE="/tmp/restore-$$-$(date +%s).dump"
  docker cp "$DUMP" "$CONTAINER:$REMOTE_FILE" >/dev/null || die "docker cp failed"
fi

# ---- target database ---------------------------------------------------------
if [[ -z $DB ]]; then
  # Default to the database name recorded in the dump, else the file name.
  DEFAULT=""
  if [[ $FORMAT == custom ]]; then
    DEFAULT=$(pgexec pg_restore -l "$REMOTE_FILE" 2>/dev/null </dev/null | sed -n 's/^;[[:space:]]*dbname: //p' | head -1 || true)
  fi
  if [[ -z $DEFAULT ]]; then
    DEFAULT=$(basename "$DUMP"); DEFAULT=${DEFAULT%.gz}; DEFAULT=${DEFAULT%.*}
    DEFAULT=$(tr -c 'A-Za-z0-9_\n' '_' <<<"$DEFAULT" | cut -c1-63)
  fi
  DB=$DEFAULT
  if [[ -r /dev/tty ]]; then
    read -r -p "Target database [$DEFAULT]: " answer </dev/tty
    DB=${answer:-$DEFAULT}
  fi
fi
[[ $DB =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$ ]] || die "invalid database name: $DB"
[[ $DB != postgres ]] || die "refusing to restore over the 'postgres' maintenance database"

# ---- is this DeltaPostgres's own database? -----------------------------------
compose() { docker compose --project-directory "$HERE" "$@"; }
DASHBOARD=0
DASH_ID=$(compose ps -q dashboard-db 2>/dev/null || true)
if [[ -n $DASH_ID && $DASH_ID == $(docker inspect -f '{{.Id}}' "$CONTAINER") &&
      $DB == $(docker exec "$CONTAINER" printenv POSTGRES_DB 2>/dev/null) ]]; then
  DASHBOARD=1
  info "This is DeltaPostgres's own database: stopping the dashboard"
  compose stop dashboard >/dev/null 2>&1 || die "couldn't stop the dashboard service"
  trap 'cleanup; info "Starting the dashboard"; compose start dashboard >/dev/null 2>&1 || true' EXIT
fi

# ---- (re)create the database -------------------------------------------------
info "Restoring $(basename "$DUMP") ($(du -h "$DUMP" | cut -f1), $FORMAT) into \"$DB\" on $CONTAINER"
if [[ $(sql postgres "SELECT 1 FROM pg_database WHERE datname = '$DB'") == 1 ]]; then
  OWNER=$(sql postgres "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$DB'")
  info "Replacing the existing database \"$DB\""
  if (( VERSION >= 130000 )); then
    sql postgres "DROP DATABASE \"$DB\" WITH (FORCE)"
  else
    sql postgres "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB' AND pid <> pg_backend_pid()" >/dev/null
    sql postgres "DROP DATABASE \"$DB\""
  fi
  sql postgres "CREATE DATABASE \"$DB\" OWNER \"$OWNER\""
else
  sql postgres "CREATE DATABASE \"$DB\""
fi

# ---- restore -----------------------------------------------------------------
START=$(date +%s)
set +e
case $FORMAT in
  custom)
    ARGS=(--no-owner --no-privileges -U "$PG_USER" -d "$DB")
    [[ -n $JOBS ]] && ARGS+=(-j "$JOBS")
    pgexec pg_restore "${ARGS[@]}" "$REMOTE_FILE" </dev/null 2>&1 | tee "$LOG"
    STATUS=${PIPESTATUS[0]}
    ;;
  sql)
    pgexec psql -U "$PG_USER" -d "$DB" -q -o /dev/null <"$DUMP" 2>&1 | tee "$LOG"
    STATUS=${PIPESTATUS[0]}
    ;;
  sql.gz)
    gzip -dc "$DUMP" | pgexec psql -U "$PG_USER" -d "$DB" -q -o /dev/null 2>&1 | tee "$LOG"
    STATUS=${PIPESTATUS[1]}
    ;;
esac
set -e

ELAPSED=$(( $(date +%s) - START ))
TABLES=$(sql "$DB" "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')" || echo "?")
SIZE=$(sql "$DB" "SELECT pg_size_pretty(pg_database_size(current_database()))" || echo "?")

if (( DASHBOARD )); then
  trap cleanup EXIT
  info "Starting the dashboard"
  compose start dashboard >/dev/null 2>&1 || echo "warning: the dashboard didn't start: run docker compose start dashboard" >&2
fi

if [[ $STATUS -ne 0 ]] || grep -q 'ERROR\|pg_restore: error' "$LOG"; then
  echo
  grep -q 'unsupported version' "$LOG" && echo "hint: the dump comes from a newer PostgreSQL than $CONTAINER runs; restore into the same or a newer major version." >&2
  grep -qi 'compression.*not supported\|unrecognized compression' "$LOG" && echo "hint: lz4/zstd-compressed dumps need PostgreSQL 16+." >&2
  die "restore finished with errors after ${ELAPSED}s: \"$DB\" has $TABLES tables ($SIZE). See the messages above."
fi
info "Done in ${ELAPSED}s: \"$DB\" has $TABLES tables ($SIZE)."
