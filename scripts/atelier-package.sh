#!/usr/bin/env bash
# Builds krarkode-linux-x64.vsix in Docker (scripts/atelier-run.sh): Ark, the sidecar
# (musl; in ark-sidecar/target, where stage-sidecar.mjs looks), the extension. Full
# log in .logs/package.log. No stdin, so a vsce question ("continue?") fails the build
# instead of waiting forever.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"; mkdir -p .logs
if scripts/atelier-run.sh env -u CARGO_TARGET_DIR sh -c 'pnpm install --frozen-lockfile && pnpm run package:full -- --target linux-x64' </dev/null >.logs/package.log 2>&1; then
  echo "package: ok — $(ls -l --block-size=K krarkode-linux-x64.vsix | awk '{print $5}') krarkode-linux-x64.vsix, sha256 $(sha256sum krarkode-linux-x64.vsix | cut -c1-64)"
else
  echo "FAIL package (.logs/package.log):"; tail -25 .logs/package.log; exit 1
fi
