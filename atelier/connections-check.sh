#!/usr/bin/env bash
# The Connections pane's R side (resources/scripts/connections.R) against real
# databases: a throwaway PostgreSQL in Docker, and Oracle when ORACLE_DSN is set. R
# runs in an R image (default: Atelier's code-server image; IMAGE=... for another),
# with DBI, RPostgres, pool and duckdb installed once into a cache folder.
#
#   atelier/connections-check.sh
#   ORACLE_DSN=//127.0.0.1:1521/FREEPDB1 ORACLE_USER=... ORACLE_PASSWORD=... \
#     ORACLE_RLIB=/path/to/a/library/with/ROracle atelier/connections-check.sh
#
# Prints one line; the full output is in .logs/connections-check.log.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-$(docker image ls 'atelier/code-server' --format '{{.Repository}}:{{.Tag}}' | head -1)}
log="$root/.logs/connections-check.log"
mkdir -p "$root/.logs"
if [ -z "$image" ]; then
  echo "connections: skipped (no R image; set IMAGE)"; exit 0
fi
cache="${XDG_CACHE_HOME:-$HOME/.cache}/krarkode-connections-check/rlib"
mkdir -p "$cache"
pg=krarkode-connections-pg-$$
trap 'docker rm -f "$pg" >/dev/null 2>&1' EXIT
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
{
  docker run -d --rm --name "$pg" -p 127.0.0.1:"$port":5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16 -c fsync=off
  for _ in $(seq 1 60); do docker exec "$pg" pg_isready -q -h 127.0.0.1 && break; sleep 0.5; done
} >"$log" 2>&1 || { echo "connections: FAILED starting PostgreSQL; see $log"; exit 1; }

libs=/rlib
extra=()
if [ -n "${ORACLE_RLIB:-}" ]; then
  libs=/rlib:/oralib
  extra+=(-v "$ORACLE_RLIB":/oralib:ro)
fi
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$cache":/rlib -v "$root/resources/scripts/connections.R":/t/connections.R:ro \
  -v "$root/atelier/tests/connections_test.R":/t/test.R:ro "${extra[@]}" \
  -e R_LIBS_USER="$libs" -e ORACLE_DSN="${ORACLE_DSN:-}" -e ORACLE_USER="${ORACLE_USER:-}" \
  -e ORACLE_PASSWORD="${ORACLE_PASSWORD:-}" "$image" sh -c '
    Rscript -e "need <- setdiff(c(\"DBI\", \"RPostgres\", \"pool\", \"duckdb\"), rownames(installed.packages())); if (length(need)) install.packages(need, lib = \"/rlib\", quiet = TRUE)" &&
    Rscript /t/test.R /t/connections.R 127.0.0.1 '"$port" >>"$log" 2>&1
status=$?
if [ $status -eq 0 ] && grep -q "^ALL OK" "$log"; then
  echo "connections: ok — $(grep -c '^ok' "$log") passed$(grep -q '^skip Oracle' "$log" && echo ', Oracle skipped')"
else
  echo "connections: FAILED; see $log"
  grep '^FAIL' "$log" | head -20
  exit 1
fi
