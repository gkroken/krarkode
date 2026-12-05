# The fork's build environment (Atelier): Rust with the musl target for the sidecar,
# Node 22 and pnpm (the version package.json names) for the extension, pixi for the
# unit test that runs R from pixi.toml's environment, the way the
# release workflow builds on GitHub. Used by scripts/atelier-check.sh and
# scripts/atelier-package.sh, so a host needs only Docker.
FROM rust:1-bookworm
ARG NODE_VERSION=22.20.0
ARG PNPM_VERSION=11.24.0
ARG PIXI_VERSION=0.59.0
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools unzip xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1 \
 && rustup target add x86_64-unknown-linux-musl \
 && rustup component add clippy rustfmt \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && curl -fsSL "https://github.com/prefix-dev/pixi/releases/download/v${PIXI_VERSION}/pixi-x86_64-unknown-linux-musl.tar.gz" \
    | tar -xz -C /usr/local/bin
ENV LANG=C.UTF-8
