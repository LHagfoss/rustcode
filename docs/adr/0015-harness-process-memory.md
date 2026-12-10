# 0015: Harness processes stay attributed to RustCode, which shows their memory itself

Status: accepted, 2026-12-10. Code:
`rustcode/engine/src/acp/machine_memory.rs`,
`apps/desktop/src-tauri/src/app_memory.rs`,
`apps/desktop/src/ui/DiagnosticsMemory.tsx`. Issue:
https://github.com/LHagfoss/rustcode/issues/5020.

## Why

Activity Monitor showed "RustCode 5 GB" while RustCode's own processes were a
fraction of it. macOS holds the app that started a process responsible for it,
so every harness, its MCP servers and anything a thread opened counted as
RustCode.

## Decisions

**RustCode explains its own memory.** Settings › Diagnostics › Memory lists
the app, its window and the server apart from each harness's process tree.

**Harnesses are not disclaimed.** `responsibility_spawnattrs_setdisclaim`
would list them separately, but responsibility also decides whose privacy
grants apply. A disclaimed harness stops using RustCode's Files and Folders,
Full Disk Access and Automation grants, so each harness binary would prompt
again, and an `npx` one would prompt as `node`. The call is private, and
neither `std` nor `tokio` exposes the spawn attributes it needs, so harness
spawning would need an implementation of its own on macOS. A better label in
Activity Monitor is not worth that.

**MCP servers are not shared between sessions.** Each harness starts the
servers in its own configuration, with that thread's folder, environment and
sign-in, and a stdio server holds one client's state. Sharing one would need a
proxy that rewrites the user's harness configuration and mixes threads.

**`npx` wrappers stay.** They cost about 10 MB each. Most start MCP servers
the user configured, which are not RustCode's to rewrite. For the adapters
RustCode starts, `npx` installs the pinned version and is retried online when
npm's cache is stale (`harness/npx.rs`); starting the cached script directly
would mean owning that. Stopping idle harnesses, which RustCode already does,
ends their wrappers and MCP servers with them.

## Revisit when

Apple ships a public way to disclaim a child without losing grants, or Claude
Code can use an MCP server another process runs.
