# The fork's build environment (Atelier): Rust with the musl target for the sidecar,
# Node 22 and pnpm (the version package.json names) for the extension, pixi for the
# unit test that runs R from pixi.toml's environment, the way the
# release workflow builds on GitHub. Used by scripts/atelier-check.sh and
# scripts/atelier-package.sh, so a host needs only Docker.
FROM rust:1-bookworm
# Downloads are pinned by checksum: change a version and its checksum together.
ARG NODE_VERSION=22.20.0
ARG NODE_SHA256=00bbd05e306ea68b6e13e17360d0e2f680b493ef95f2fea1c4296ff7437530bc
ARG PNPM_VERSION=11.24.0
ARG PIXI_VERSION=0.59.0
ARG PIXI_SHA256=5155e776a75d9e9a79e672eca119154572a8641614afcf70b634b71ad9e5f4f2
# python3-pandas and polars (pinned in python-test-requirements.txt): the Data Explorer's
# tests (resources/python) need them.
COPY python-test-requirements.txt /tmp/
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools unzip xz-utils python3-pandas python3-pip \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --break-system-packages --no-cache-dir --no-deps --require-hashes -r /tmp/python-test-requirements.txt \
 && curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm /tmp/node.tar.xz \
 && rustup target add x86_64-unknown-linux-musl \
 && rustup component add clippy rustfmt \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && curl -fsSL -o /tmp/pixi.tar.gz "https://github.com/prefix-dev/pixi/releases/download/v${PIXI_VERSION}/pixi-x86_64-unknown-linux-musl.tar.gz" \
 && echo "${PIXI_SHA256}  /tmp/pixi.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/pixi.tar.gz -C /usr/local/bin && rm /tmp/pixi.tar.gz
ENV LANG=C.UTF-8
