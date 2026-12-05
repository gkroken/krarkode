# The Atelier fork of krarkode

This is [TTTPOB/krarkode](https://github.com/TTTPOB/krarkode) (MIT), forked for
[Atelier](https://github.com/gkroken), which runs it in code-server for R in its VS
Code sessions. The upstream author's license and copyright stay as they are.

The fork has its own extension ID, `gkroken.krarkode-atelier`, so VS Code never
replaces it with the upstream version from a marketplace. Releases are on this
repository's GitHub releases page (linux-x64 only); nothing is published to a
marketplace.

## Building

The host needs only Docker. The build runs in `atelier/builder.Dockerfile`:

- `scripts/atelier-check.sh` runs what upstream's CI runs (lint, typecheck, unit tests)
  plus the sidecar's `cargo test`.
- `scripts/atelier-package.sh` builds `krarkode-linux-x64.vsix`.
- `scripts/atelier-run.sh <cmd>` runs any command in the build container.

## Changes from upstream

Changes that fix upstream bugs are kept separate, so they can go back upstream as
pull requests. The rest is Atelier's own.
