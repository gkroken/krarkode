# jupyter-protocol 0.11.0, vendored

From crates.io (`jupyter-protocol` 0.11.0, the version runtimelib 0.30.2 uses), part of
the runtimed project (https://github.com/runtimed/runtimed), licensed BSD-3-Clause, as
its Cargo.toml says. Used through `[patch.crates-io]` in `ark-sidecar/Cargo.toml`.

One change, in `src/messaging.rs`: `CommClose.data` is `#[serde(default)]`. Ark sends
comm_close without a `data` field, which 0.11.0 can't parse, so the sidecar never saw
which comm closed (the Connections pane needs that: a connection R disconnected).
Upstream (runtimed main, 2026-12) is the same, so the change is worth proposing there;
once released, drop this folder and the patch.
