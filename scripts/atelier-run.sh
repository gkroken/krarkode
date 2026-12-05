#!/usr/bin/env bash
# Runs a command in the fork's build container (atelier/builder.Dockerfile) with this
# checkout at /src, as the calling user, with pnpm's store, cargo's registry (CARGO_HOME;
# the toolchain stays in the image) and the target dir cached under ~/.cache/krarkode-atelier. Host needs only Docker.
#   scripts/atelier-run.sh pnpm test:unit
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cache=${KRARKODE_CACHE:-$HOME/.cache/krarkode-atelier}
mkdir -p "$cache"/{home,cargo,target}
image=krarkode-atelier-builder
docker build -q --network host -t "$image" -f "$root/atelier/builder.Dockerfile" "$root/atelier" >/dev/null
tty=(); [ -t 0 ] && tty=(-t)
exec docker run --rm "${tty[@]}" --network host --user "$(id -u):$(id -g)" \
  -e HOME=/cache/home -e CARGO_HOME=/cache/cargo -e CARGO_TARGET_DIR=/cache/target \
  -e CI=true -e npm_config_store_dir=/cache/home/pnpm-store -e pnpm_config_store_dir=/cache/home/pnpm-store \
  -v "$cache:/cache" -v "$root:/src" -w /src "$image" "$@"
