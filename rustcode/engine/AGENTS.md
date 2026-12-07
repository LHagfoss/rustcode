# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working in the engine.

## What this is

The root `rustcode` library crate (`Cargo.toml` declares `[lib] path = "rustcode/engine/src/lib.rs"`). It owns ACP, harness adapters, orchestration, storage, remote access, tools, and the opt-in built-in agent loop. It must never depend on terminal UI crates (`ratatui`, `crossterm`, `syntect`, `pulldown-cmark`): those belong exclusively in `rustcode/tui/`.

## Checks

- Locally (outside the VPS): `cargo check --workspace --tests` and `cargo fmt --all -- --check`.
- On the VPS: run `cargo fmt --all -- --check` only and leave Rust compilation to CI.
- Before pushing: `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
- Size cap: keep every non-test `.rs` file under 2,000 lines (`scripts/rust-size-baseline.txt`). Put new code in a submodule rather than growing a capped file.
- If a change crosses the ACP protocol boundary (`src/acp/`), update `apps/desktop/src/acp/` and `docs/acp.md` in the same PR.

## Layout

### Protocol and client boundaries
- `src/acp.rs`, `src/acp/` — ACP server, client mux, remote ACP bridge, and desktop protocol contract (`docs/acp.md`).
- `src/remote/` — remote gateway wire protocol v1, contract schemas, and golden frames (`docs/remote-protocol/`).
- `src/remote_gateway/` — WebSocket host, Noise sealing, pairing, devices, and shared workspaces (`docs/remote.md`).
- `src/remote_relay/` — relay transport for hosts behind NAT.
- `src/server/`, `src/serve/`, `src/service/`, `src/daemon/` — HTTP/daemon lifecycle and background service management (`docs/server.md`, `docs/daemon.md`).

### Harnesses, turns, and tools
- `src/harness/` — adapters for Codex, Claude Code, Gemini CLI, OpenCode, Pi, and the built-in harness (`docs/harnesses.md`).
- `src/network.rs`, `src/network/` — built-in agent loop: streaming requests, history, context compaction (`docs/compaction.md`), and tool execution.
- `src/tools/` — built-in tool registry (`src/tools/mod.rs`), search/filesystem/exec/misc tools, command policy, and sandbox (`docs/sandbox.md`, `docs/shell-approvals.md`). Adding a built-in tool only requires defining `pub const …: Tool` in `src/tools/{search,filesystem,exec,misc}.rs` and registering it in `TOOLS` in `src/tools/mod.rs`.
- `src/command_guard.rs`, `src/command_guard/` — `.rustcode/command-policy.toml` shell enforcement (`docs/command-guard.md`).
- `src/mcp.rs`, `src/mcp/` — MCP client integration and MCP Apps (`docs/mcp-apps.md`).
- `src/computer_use/`, `src/computer_worker/` — computer-use execution and worker bridge (`docs/computer-use.md`).

### Orchestration, threads, and state
- `src/orchestration.rs`, `src/orchestration/` — MCP orchestrator server, local/remote delegation, outside-agent connect, secrets, and thread to-dos (`docs/orchestrator.md`, `docs/multi-agent.md`, `docs/mcp-outside-agents.md`).
- `src/app/`, `src/controller/` — shared runtime state and event controllers.
- `src/sessions.rs`, `src/sessions/` — thread persistence, history storage, and metadata.
- `src/threads.rs`, `src/threads/` — thread search index, parent links, and lifecycle status.
- `src/data_store.rs`, `src/data_store/` — local SQLite telemetry, outcomes, links, receipts, and activity store (`docs/data-store.md`).
- `src/workflow.rs`, `src/workflow/` — scheduled and multi-step workflows (`docs/workflows.md`).
- `src/fleet.rs`, `src/fleet/` — multi-machine fleet coordination.

### Workspace, git, PRs, and configuration
- `src/worktrees.rs`, `src/worktrees/` — git worktree lifecycle, include copy rules, and setup scripts.
- `src/pull.rs`, `src/pull/` — pull request inspection, watch loops, outcomes, review, and auto-merge.
- `src/storage.rs`, `src/storage/` — storage migrations, cleanup, and disk usage reports.
- `src/config.rs`, `src/config/` — configuration loading, schema, and synced config files (`docs/configuration.md`).
- `src/provider_auth/` — provider credentials and account switching (`docs/provider-auth.md`).
- `src/skills.rs`, `src/skills_builtin/` — skill discovery and built-in skills.
- `src/themes/` — built-in theme definitions (`docs/themes.md`).

## Invariants

- Never read or write `~/.config/rustcode` directly from tests: isolate storage with temp directories (`rustcode/engine/tests/` shows the pattern).
- Never copy or log secrets (`credentials.json`, `provider-accounts.json`, tokens); redact tool and background-task outputs via `crate::orchestration::secret::redact_output`.
- Use "thread" in user-facing copy and remote wire surfaces (`docs/terminology.md`); internal ACP and storage identifiers still use "session".
- Keep cross-platform portability: Windows portability tests live in `rustcode/engine/tests/` and link only the library.
