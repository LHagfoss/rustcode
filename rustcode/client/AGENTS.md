# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working in `rustcode-client`.

## What this is

The machine client crate (`rustcode/client`), shared by `rc machines` (`rustcode/cli`) and the desktop app's Rust shell (`apps/desktop/src-tauri`). It owns saved machines, route selection, ask-to-connect pairing, device keys and tokens, the WebSocket/Noise transport, and ACP over a remote machine's gateway.

See `docs/remote.md`, `docs/remote-security.md`, and `docs/remote-protocol/README.md`.

## Checks

- Locally (outside the VPS): `cargo check --workspace --tests` and `cargo fmt --all -- --check`.
- On the VPS: run `cargo fmt --all -- --check` only and leave Rust compilation to CI.
- Before pushing: `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
- Keep every non-test `.rs` file under 2,000 lines (`scripts/rust-size-baseline.txt`).

## Layout

- `src/lib.rs` — public crate exports.
- `src/registry.rs`, `src/config.rs`, `src/routes.rs` — saved machine registry, per-machine config, and local/overlay/relay route ordering.
- `src/machine.rs`, `src/reconnect.rs`, `src/forward.rs` — live machine connection lifecycle, backoff/reconnect, and ACP forwarding.
- `src/transport.rs`, `src/protocol.rs`, `src/relay.rs`, `src/tunnel.rs`, `src/ssh.rs` — WebSocket transport, wire frames, relay, tunnel, and SSH helpers.
- `src/connect_code.rs`, `src/device_key.rs`, `src/tokens.rs`, `src/unpair.rs` — pairing codes, Ed25519 device keys, OS keyring token storage, and unpairing.
- `src/discovery.rs` — mDNS (`_rustcode._tcp`) host discovery.

## Invariants

- **Secrets stay in the keyring:** device tokens and private keys must never be written to logs, plaintext state files, or copied from `~/.config/rustcode`.
- **No UI dependencies:** keep this crate usable from both `rc` and `src-tauri` without TUI or webview dependencies.
- **Wire compatibility:** protocol changes must stay consistent with `rustcode/engine/src/remote/` and `docs/remote-protocol/`.
