#!/usr/bin/env bash
# Wipe a PostgreSQL database in a local Docker container: drop it and create it
# again, empty, with the same owner. No confirmation: this is for local use.
#
#   ./reset_database.sh                      pick container + database from a menu
#   ./reset_database.sh <database>           pick the container from a menu
#   ./reset_database.sh -c <container> <database>
#
# Wiping DeltaPostgres's own database (dashboard-db) stops the dashboard first
# and starts it again afterwards, so it recreates its schema.
set -Eeuo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

die() { echo "error: $*" >&2; exit 1; }
info() { echo "==> $*"; }

usage() { sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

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

CONTAINER="" PG_USER="" DB=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|--container) CONTAINER=${2:?}; shift 2 ;;
    -U|--user) PG_USER=${2:?}; shift 2 ;;
    -y|--yes) shift ;; # accepted for compatibility; there are no prompts
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) [[ -z $DB ]] || die "only one database at a time"; DB=$1; shift ;;
  esac
done

command -v docker >/dev/null || die "docker is not installed"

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

sql() {
  docker exec ${PGPASSWORD:+-e PGPASSWORD} "$CONTAINER" \
    psql -U "$PG_USER" -d "$1" -v ON_ERROR_STOP=1 -Atq -c "$2" </dev/null
}
VERSION=$(sql postgres "SHOW server_version_num") || die "can't connect to PostgreSQL in $CONTAINER as '$PG_USER'"

# ---- database ----------------------------------------------------------------
if [[ -z $DB ]]; then
  mapfile -t ROWS < <(sql postgres "SELECT datname || E'\t' || pg_size_pretty(pg_database_size(datname))
    FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY datname")
  (( ${#ROWS[@]} )) || die "no databases to reset in $CONTAINER"
  LABELS=()
  for row in "${ROWS[@]}"; do LABELS+=("${row%%$'\t'*}  (${row#*$'\t'})"); done
  choose "Database" "${LABELS[@]}"
  DB=${ROWS[$CHOICE]%%$'\t'*}
fi
[[ $DB =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$ ]] || die "invalid database name: $DB"
[[ $DB != postgres ]] || die "refusing to drop the 'postgres' maintenance database"
[[ $(sql postgres "SELECT 1 FROM pg_database WHERE datname = '$DB'") == 1 ]] \
  || die "database \"$DB\" doesn't exist in $CONTAINER"
OWNER=$(sql postgres "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$DB'")

# ---- is this DeltaPostgres's own database? -----------------------------------
compose() { docker compose --project-directory "$HERE" "$@"; }
DASHBOARD=0
DASH_ID=$(compose ps -q dashboard-db 2>/dev/null || true)
if [[ -n $DASH_ID && $DASH_ID == $(docker inspect -f '{{.Id}}' "$CONTAINER") &&
      $DB == $(docker exec "$CONTAINER" printenv POSTGRES_DB 2>/dev/null) ]]; then
  DASHBOARD=1
  info "This is DeltaPostgres's own database: stopping the dashboard"
  compose stop dashboard >/dev/null 2>&1 || die "couldn't stop the dashboard service"
  trap 'info "Starting the dashboard"; compose start dashboard >/dev/null 2>&1 || true' EXIT
fi

# ---- wipe --------------------------------------------------------------------
info "Wiping \"$DB\" in $CONTAINER"
if (( VERSION >= 130000 )); then
  sql postgres "DROP DATABASE \"$DB\" WITH (FORCE)"
else
  sql postgres "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB' AND pid <> pg_backend_pid()" >/dev/null
  sql postgres "DROP DATABASE \"$DB\""
fi
sql postgres "CREATE DATABASE \"$DB\" OWNER \"$OWNER\""

if (( DASHBOARD )); then
  trap - EXIT
  info "Starting the dashboard (it recreates its schema on startup)"
  compose start dashboard >/dev/null 2>&1 || die "database wiped, but the dashboard didn't start: run docker compose start dashboard"
  info "Done. Create an admin again with: docker compose exec dashboard npm run create-admin"
else
  info "Done: \"$DB\" is empty."
fi
