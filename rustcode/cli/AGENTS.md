# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working in `rustcode-cli`.

## What this is

The `rc` binary (`rustcode/cli`), which serves as both the user-facing orchestrator CLI and the desktop app's ACP sidecar. It delegates domain logic to `rustcode` (engine) and `rustcode-client`, and must stay free of all TUI dependencies (`cargo tree -p rustcode-cli -i ratatui` must match nothing).

See `docs/cli.md` and `docs/architecture.md`.

## Checks

- Locally (outside the VPS): `cargo check --workspace --tests` and `cargo fmt --all -- --check`.
- On the VPS: run `cargo fmt --all -- --check` only and leave Rust compilation to CI.
- Before pushing: `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
- Keep every non-test `.rs` file under 2,000 lines (`scripts/rust-size-baseline.txt`).

## Layout

- `src/main.rs`, `src/cli.rs`, `src/cli_tests.rs`, `src/run.rs` — clap argument tree and top-level command dispatch.
- `src/server_command.rs`, `src/up.rs`, `src/relay_command.rs`, `src/hub_command.rs`, `src/hub_member.rs` — daemon, server, relay, and hub commands.
- `src/machines.rs`, `src/machines_revoke.rs`, `src/sync_from.rs` — remote machine management (`rc machines`).
- `src/agent_command.rs`, `src/thread_agent_command.rs`, `src/thread_todos_command.rs`, `src/manage_command.rs`, `src/pr_command.rs`, `src/status_command.rs`, `src/feedback_command.rs`, `src/terminal_command.rs`, `src/price_estimate.rs` — subcommand implementations.
- `src/test_isolation.rs` — temp-dir isolation helpers for CLI tests.

## Invariants

- **Thin CLI layer:** put reusable domain logic in `rustcode/engine` or `rustcode/client`, keeping `rustcode/cli` focused on argument parsing, formatting, and exit codes.
- **No TUI dependencies:** never depend on `rustcode/tui/`, `ratatui`, `crossterm`, `syntect`, or `pulldown-cmark`.
- **Consistent CLI surface:** user-facing capabilities added in the desktop app or MCP orchestrator should have a matching `rc` entry point when appropriate.
- **Separate from `rustcode`:** `rc` never starts, finds or updates the standalone `rustcode` harness. A device-started thread runs in `src/session_owner.rs`.
