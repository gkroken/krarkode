# jupyter-protocol 0.11.0, vendored

From crates.io (`jupyter-protocol` 0.11.0, the version runtimelib 0.30.2 uses), part of
the runtimed project (https://github.com/runtimed/runtimed), licensed BSD-3-Clause, as
its Cargo.toml says. Used through `[patch.crates-io]` in `ark-sidecar/Cargo.toml`.

Two changes, in `src/messaging.rs`:

- `CommClose.data` is `#[serde(default)]`. Ark sends comm_close without a `data` field,
  which 0.11.0 can't parse, so the sidecar never saw which comm closed (the Connections
  pane needs that: a connection R disconnected).
- `ExecuteRequest` has an optional `positron` field (left out when `None`): Positron's
  extension to execute_request, `{"code_location": {"uri", "range"}}`, which tells Ark
  where code run from the editor sits in its file, so Ark can put the file's
  breakpoints into it (R's debugger, `src/debug`).

Upstream (runtimed main, 2026-12) has neither, so they are worth proposing there; once
released, drop this folder and the patch.
