# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working on the desktop app.

## What this is

A Tauri 2 + React 19 + TypeScript + Zustand desktop application (`apps/desktop`) that drives the `rc` sidecar over ACP. The Rust shell in `src-tauri/` is its own Cargo workspace (excluded from the root workspace, with its own `Cargo.lock`).

Start from `docs/desktop.md` for architecture and roadmap, and follow `docs/design.md` for visual decisions.

## Commands

Run from `apps/desktop/`:

```sh
bun run check          # ensure-deps, typecheck, biome lint, unit tests, vite build, bundle budget
bun run typecheck      # tsc --noEmit -p .
bun run lint           # biome check --error-on-warnings
bun run format         # biome check --write
bun run test           # bun test src scripts --parallel
bun run mock-window    # headless mock-engine browser window for visual verification
```

For `apps/desktop/src-tauri/` (outside the VPS):

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

Before pushing, run `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py` from the repository root.

## Layout

### Frontend (`src/`)
- `src/acp/` — ACP JSON-RPC transport, typed protocol client (`v2.ts`, `rustcode.ts`, `remote.ts`, `outside.ts`), and the mock engine (`mock.ts`, `mock*.ts`) used by unit tests and `mock-window`.
- `src/state/` — Zustand store (`store.ts`) and focused domain slices (threads, pulls, machines, settings, review, workflows, schedules, notifications, sidebar). Keep new logic in a slice of its own rather than growing `store.ts`.
- `src/ui/` — React views, components, and co-located tests (sidebar, transcript, composer, right panel, review, pull requests, settings, dashboard, machines, onboarding, modals).
- `src/smartui/` — Smart UI (`rustcode-ui v1`) parser, shorthand compiler, sandboxed host, and chart/kit renderer (`docs/smart-ui.md`).
- `src/lib/` — pure frontend utilities (highlighting, markdown, themes, keyboard navigation, focus management, formatting, native Tauri wrappers).
- `src/index.css` — `--rc-*` design tokens and theme palettes (also mirrored by `apps/mobile`).
- `src/fileSize.test.ts`, `src/deadModules.test.ts`, `src/design.test.ts` — automated structural, dead-code, and design-token guardrails.

### Tauri shell (`src-tauri/src/`)
- `engine.rs`, `engine_mux.rs` — spawning and multiplexing the `rc` sidecar over stdio ACP.
- `machines.rs`, `machine_link.rs`, `machine_lifecycle.rs` — paired remote machines using `rustcode-client`.
- `git_review.rs`, `threads.rs`, `links.rs`, `hub.rs`, `service.rs` — native host commands exposed to the webview.
- `native.rs`, `webview.rs`, `notify.rs`, `updater.rs`, `url_scheme.rs`, `microphone.rs`, `computer_worker_host.rs` — OS integration.

## Invariants

- **File size budget:** no new non-test `.ts`/`.tsx` file under `src/` may exceed 1,500 lines (`src/fileSize.test.ts`); `src-tauri/src/` follows the 2,000-line Rust budget.
- **Dead modules:** `src/deadModules.test.ts` fails if an unreferenced source file is left behind.
- **Visual verification:** check UI changes in the headless mock window (`.rustcode/skills/desktop-check/SKILL.md`), never pass `open --show`, and attach before/after screenshots to UI PRs.
- **ACP contract:** any protocol change must update both `src/acp/` and `rustcode/engine/src/acp/` in the same PR.
- **Theme tokens:** reuse `--rc-*` variables in `src/index.css` instead of hard-coding colours.
