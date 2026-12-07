# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working in `rustcode/core`.

## What this is

Small, focused domain crates extracted from the engine so core edits do not rebuild heavyweight engine or frontend dependencies. None of these crates may depend on `rustcode` (the engine), `rustcode-cli`, `rustcode-harness`, or any terminal/UI stack.

See `docs/architecture.md` for the workspace dependency graph.

## Crates

- `rustcode-core` — stable shared domain types, token counting helpers, and executable-path utilities.
- `rustcode-session` — session/thread persistence primitives, history serialization, and on-disk layout.
- `rustcode-tool-protocol` — tool-call protocol parsing and envelopes.
- `rustcode-tools` — filesystem-oriented tool implementations and diff generation.
- `rustcode-command` — cross-platform command execution and bounded output capture.
- `rustcode-lifecycle` — turn lifecycle and stop-state types.
- `rustcode-tasks` — session-scoped background task state, cancellation, and event delivery (`docs/background-tasks.md`).
- `rustcode-loop-detect` — semantic loop, failure, progress, and reasoning guards.

## Checks

- Locally (outside the VPS): `cargo check --workspace --tests` and `cargo fmt --all -- --check`.
- On the VPS: run `cargo fmt --all -- --check` only and leave Rust compilation to CI.
- Before pushing: `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
- Keep every non-test `.rs` file under 2,000 lines (`scripts/rust-size-baseline.txt`).

## Invariants

- **Dependency direction:** core crates may depend only on other lower-level core crates (`rustcode-core`, `rustcode-command`) and lean external libraries — never on the root `rustcode` crate.
- **Task concurrency (`rustcode-tasks`):** OS process termination runs outside the task-state mutex; terminal transitions are idempotent and publish once; slow subscribers disconnect rather than blocking workers.
- **Cross-platform:** keep Unix-only code gated under `#[cfg(unix)]` so Windows portability builds stay green.
