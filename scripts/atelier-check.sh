#!/usr/bin/env bash
# The fork's gate, in Docker (scripts/atelier-run.sh): what upstream's CI runs (lint,
# typecheck, unit tests) plus the sidecar's cargo tests. Prints one line on success,
# the failing step and its log's tail otherwise; full logs in .logs/.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"; mkdir -p .logs
run() { scripts/atelier-run.sh "$@"; }
step() {
  local name=$1; shift
  if ! "$@" >".logs/check-$name.log" 2>&1; then
    echo "FAIL $name (.logs/check-$name.log):"; tail -25 ".logs/check-$name.log"; exit 1
  fi
}
step install run pnpm install --frozen-lockfile
step lint run pnpm lint
step typecheck run pnpm typecheck
step pixi run pixi install
step unit run pnpm test:unit
step cargo-test run cargo test --manifest-path ark-sidecar/Cargo.toml
step notices run node scripts/third-party-notices.mjs --check
step python-test run env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s resources/python -p "test_*.py"
echo "check: ok — lint, typecheck, unit ($(sed 's/\x1b\[[0-9;]*m//g' .logs/check-unit.log | grep -aoE 'Tests +[0-9]+ passed' | tail -1)), cargo test, python test, notices"
