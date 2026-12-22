# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working in the standalone terminal harness.

## What this is

`rustcode-harness` (`rustcode/tui/`), which builds the standalone `rustcode` binary: the interactive terminal UI (TUI), `-p`/`--loop` headless modes, and standalone ACP mode. Keep all local dependencies under this directory. The private library `terminal_agent` lives in `agent/` and its domain crates in `core/`. Use stdio ACP for integrations. Run `python3 scripts/check-harness-boundary.py` from the repository root to verify isolation.

All terminal UI dependencies (`ratatui`, `crossterm`, `syntect`, `pulldown-cmark`) live here and must never leak into `rustcode/core`, `rustcode/engine`, or `rustcode/cli`. See `docs/tui.md` and `docs/frontends.md`.

## Checks

- Locally (outside the VPS): `cargo check --workspace --tests` and `cargo fmt --all -- --check`.
- On the VPS: run `cargo fmt --all -- --check` only and leave Rust compilation to CI.
- Before pushing: `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
- Keep every non-test `.rs` file under 2,000 lines (`scripts/rust-size-baseline.txt`).

## Layout

- `src/main.rs`, `src/cli.rs`, `src/run.rs` — CLI entry point and mode dispatch (`rustcode`, `-p`, `--loop`).
- `src/inline_terminal.rs`, `src/terminal_probe.rs` — terminal capability probing and inline viewport handling.
- `src/runtime/` — event loop and state orchestration:
  - `mod.rs`, `events.rs`, `render.rs`, `terminal.rs` — main loop, frame scheduling, and terminal lifecycle.
  - `input.rs`, `input/` — keyboard and mouse input handling.
  - `composer.rs`, `transcript.rs`, `sessions.rs`, `orchestration.rs`, `decisions.rs`, `updates.rs` — runtime features bridging the engine and TUI.
- `src/ui/` — pure rendering, layout, and widgets:
  - `render.rs`, `render_snapshot.rs`, `frame_requester.rs` — frame projection and immutable snapshots.
  - `conversation_render.rs`, `assistant_render.rs`, `history_cell.rs`, `transcript.rs`, `tool_transcript.rs`, `tool_result.rs`, `scrollback.rs`, `follow_control.rs` — virtualised transcript scrolling and cell caching.
  - `selection.rs`, `composer_selection.rs`, `composer_render.rs` — mouse selection and composer layout.
  - `markdown.rs`, `highlight.rs`, `theme.rs`, `status_render.rs`, `context_usage.rs`, `modals.rs`, `modals/` — presentation helpers and overlays.
  - `tests.rs`, `fixtures/` — UI rendering and interaction tests.

## Invariants

- **Transcript scrolling:** zero scroll offset follows the newest row; manual scrolling preserves the reading anchor across streamed output, completion handoffs, and height changes (`docs/architecture.md` › TUI transcript scrolling).
- **Immutable selection snapshots:** mouse selections project from an immutable render snapshot so streaming output never mutates selected or copied text.
- **Test isolation:** use `src/test_isolation.rs` so tests never touch `~/.config/rustcode-cli` or the user's real terminal state.
- **Separate from `rc`:** `rustcode` is its own product. It never starts, finds or updates `rc`, and remote access (phone sharing) belongs to the RustCode app.
