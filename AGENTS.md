# AGENTS.md

## What RustCode is

RustCode is an agentic development environment (ADE): the app and the `rc`
CLI that own threads, projects, settings and usage data, and run each thread
on a harness (Codex, Claude Code, Gemini CLI, OpenCode, Pi, or the optional
standalone `rustcode` TUI/harness in `rustcode/tui/`). Query it from an agent with the
`mcp__rustcode__*` tools, `rc threads list --all`, `rc threads path <id>`,
`rc usage` (tokens and the cost each harness reported) and
`rc data query "<sql>"` (the local data store, `docs/data-store.md`).

These repository instructions take precedence over generic skills or workflow
recipes when they conflict. Repository skills live in `.rustcode/skills/`;
when a section below names one, read its `SKILL.md` before that work.

## Five ways to hurt the user

1. **Losing their work.** Never `git rebase`, `git reset --hard`, force-push,
   `git stash` or discard changes in the active checkout. A dirty tree with
   unrelated work stays as it is: say so and work around it.
2. **Touching their real data.** `~/.config/rustcode` is the live store of the
   app you may be running in. Read it to diagnose; never write to it, point a
   dev engine at it or copy `credentials.json` or `provider-accounts.json`
   anywhere (#2765 rotated the user's OpenAI sign-in away).
3. **Killing by pattern.** No `pkill -f`, `killall` or `kill` of a PID found by
   name: the user's app, other threads and this thread's own engine all run
   as `rc` or RustCode. Stop only what you started, by its PID.
4. **Filling the machine.** `target/` once grew to 500 GB; a worktree under
   `/tmp` filled a RAM-backed tmpfs; parallel Rust builds rebooted the VPS.
   See Build output and Checks.
5. **Spending their money.** Model turns, evals and delegates bill the user.
   Do not sleep-poll, do not delegate unasked, ask before paid evals or live
   turns.

## Working with the user

- Before changing code for a batch of issues or an ambiguous request, ask in
  one message everything that blocks you, then wait for an explicit GO:
  - Scope: the whole task or which part.
  - Autonomy: work through to merge/release, or pause at named points.
  - Prerequisites: only what the scope needs (credentials, devices, Docker,
    running services). If nothing, say "No prerequisites needed."
  Skip what was already answered. A direct request to fix something now is
  the GO.
- For desktop UI work, start with [Polish and redesign](docs/design.md#polish-and-redesign).
  When asked to “make it cleaner”, first identify what the user needs to
  notice or do and what gets in the way.
- When proposing a fix, give the use case (the problem, one or two lines) and
  a UX walkthrough (what the user presses and sees).
- Ask when an issue is ambiguous, contradicts another issue, or depends on a
  screenshot you cannot see; otherwise follow sensible defaults and say which
  you chose.
- The repo's standard checks and the debug app build need no approval;
  Docker, installs, and anything touching the user's real data or accounts do.

## Before you build: prior art

Before a new feature or a fix that is not obvious, run the `prior-art` skill
(`.rustcode/skills/prior-art/SKILL.md`): about ten read-only searches of
RustCode's issues, PRs (closed ones too), past threads and ADRs, and of the
peer agent apps cloned under `~/code` (t3code, Sable, MonoCode, Cloudroom and
others). Report reuse, adapt, avoid or nothing found in a few bullets before
writing code. Skip it for typos, one-line fixes and work already scoped to
exact lines.

## Hit every surface

The most common gap is a change that works where it was tested and is
missing everywhere else. Before calling a change done, walk this list and say
in the PR which entries applied:

- **Entry points.** Something reachable from the chat is usually also in
  Settings, the command palette, a keybinding, the sidebar's menus and the
  `rc` CLI.
- **Clients.** The desktop app (macOS, Linux, Windows shells), the TUI in
  `rustcode/tui/`, the `rc` CLI and the phone app (`rustcode-mobile`, over the
  remote protocol in `docs/remote-protocol/`).
- **Harnesses.** Codex, Claude Code, Gemini CLI, OpenCode, Pi and `rustcode`
  each have an adapter. A harness-shaped feature needs a decision per
  harness, even if it is "not supported there" (`docs/harnesses.md`).
- **Agents.** A capability the user can trigger is usually one an agent
  should reach through an MCP tool or `rc tools call`. A tool description is
  model-facing text: see Evals.
- **The ACP boundary.** Anything crossing between the engine and the desktop
  app is protocol (`docs/acp.md`); change both sides in one PR.
- **Machines.** Paired machines take a `machine` argument; a feature that
  reads local state should say which machine's state it shows.
- **Reverse states.** A way in needs a way out and a way to see it: snooze
  needs unsnooze, settled needs a way back to active.
- **Docs.** Fix guidance the change makes wrong; use the words in
  `docs/terminology.md` for anything user-facing.

## Workflow

- Inspect first; make the smallest scoped change.
- Work in a new worktree on a task branch (see below), unless the user says
  to work in the active checkout; then use
  `git switch -c <type>/<scope>-<slug>` there.
- Put a worktree on disk, not under `/tmp`:
  `git worktree add -b <branch> ~/code/worktrees/rustcode-<slug> origin/main`.
- **Keep the active checkout synced.** At the start of a task and when you
  finish, run `git pull --ff-only` (never a plain `git pull`, which can create
  a merge commit, and never forced), and return the checkout to its original
  branch, clean. In short: no `git rebase`, `git reset --hard`, or
  force-push in the active checkout.
- Settle ("settle", "settle this"): besides marking the thread settled,
  remove its worktree and task branch once the branch is pushed and merged
  (`git worktree remove`, `git worktree prune`, then `git branch -d`), and
  return the active checkout to `main` with `git pull --ff-only`. If the PR
  is not merged yet, say so and leave both. First confirm nothing unique is
  lost with `git cherry main <branch>` (a squash-merged branch legitimately
  shows commits that are not ancestors of `main`; verify the content
  matches).
- The command guard enforces the shell rules from
  `.rustcode/command-policy.toml` (`docs/command-guard.md`): a refused command
  names the rule and the allowed alternative. Change a rule there, not by
  working around it.

## Checks

Tests run in CI, not locally: building the engine's tests on a laptop took
4–7 minutes per run and drained the battery, and CI runs the full suites in
about 6. Locally, run only what catches typos in seconds, push, then read
`gh pr checks <n>` and `gh run view <run> --log-failed`.

- Rust (`rustcode/`, `Cargo.*`): `cargo check --workspace --tests`
  and `cargo fmt --all -- --check`. Without `--workspace` CLI and harness
  changes pass unchecked. `cargo test` and `cargo nextest` are refused; to
  reproduce a CI failure the log cannot explain, set
  `RUSTCODE_ALLOW_LOCAL_TESTS=1` and run that one test by name.
- Desktop app (`apps/desktop`, Tauri + React, bun): `bun run check` (installs
  with `--frozen-lockfile` in a fresh worktree, then typecheck, lint, unit
  tests and build), plus `cargo fmt --check` and
  `cargo clippy --all-targets -- -D warnings` in `apps/desktop/src-tauri`
  (its own Cargo workspace). Start from `docs/desktop.md` › "Status and
  roadmap" and follow `docs/design.md`.
- A UI-only change needs no cargo run, and a Rust-only one no
  `bun run check`, unless it crosses the ACP boundary.
- On the VPS, run only the formatter; leave all Rust compilation to GitHub
  Actions. Its Cargo config shares build output in `~/.cache/cargo-target`.
- Before pushing, run the repository's own lints:
  `python3 scripts/check-comments.py` and `python3 scripts/check-rust-size.py`.
  - Size caps: a Rust file stays under 2,000 lines, a TypeScript one under
    1,500 (`apps/desktop/src/fileSize.test.ts`). Files already past it have a
    cap that may only come down: put new code in a module of its own.
  - No new code comments: a file may not have more comment lines than
    `scripts/comment-baseline.txt` allows (doc comments do not count). Put the
    reason in a name, a type, a test or an ADR under `docs/adr/`. After
    removing comments, run `python3 scripts/check-comments.py --update`.

### Tests

- A logic, state or protocol bug gets a test that fails on `main`, at the
  lowest layer that shows it, in an existing test or table where one fits.
- A purely visual fix (spacing, colour, alignment) gets before/after
  screenshots instead of a test.
- No sleeps or timing in tests: await the event or state that marks the
  milestone.

### Evals

A change to what a model sees (the MCP instructions, a tool description or
schema, this file, a repository skill) gets a case in `evals/`
(`evals/README.md`) for the mistake it fixes. They call paid models, so ask
before running them.

## Build output

Cargo never prunes `target/`, and every feature set, profile and stale
dependency version leaves artifacts behind.

- Cargo runs at `nice -n 10` (the command guard adds it). Do not wrap it in
  `taskpolicy -b`, which confines a build to Apple silicon's efficiency cores
  and made it 2–5× slower.
- Before a long cargo session and when you finish, clean above 50 GB:
  `[ "$(du -sk target 2>/dev/null | cut -f1)" -gt 52428800 ] && cargo clean`.
- Point a long-lived worktree at a shared `CARGO_TARGET_DIR` rather than
  building a second full tree. After a local release build,
  `cargo clean --release` drops only the release artifacts.

## Previewing Smart UI mockups

For a Smart UI mockup in this repository, when desktop dependencies and
Chromium are available, run `bun scripts/preview-smart-ui.ts /path/to/page.html`
from `apps/desktop` and inspect both screenshots before sending. See
`docs/smart-ui.md` for browser and theme options.

## Checking desktop app behavior

Look at UI changes in the headless mock window (`bun run mock-window open` in
`apps/desktop`): no engine and no model turns. Drive it with real input,
screenshot it in the user's theme, and close it when finished. Never pass
`open --show`: a visible window steals the user's focus. Save screenshots
under `$TMPDIR` (a bare file name does) or in the worktree: a reply shows a
picture inline only from the thread's checkouts and the temporary folders,
and one in a sibling folder of `~/code` shows as a "Show image" button. The
`/tmp` warning under Workflow is about worktrees, not screenshots. The commands,
staging state, testing an engine change in the app, installing a local
build and sharing a public mock link are in the `desktop-check` skill
(`.rustcode/skills/desktop-check/SKILL.md`).

## GitHub labels

- Give new issues a Conventional Commit title using the same type and scope
  as the intended PR. Use comma-separated scopes for multiple areas.
  The workflow adds area labels for desktop, engine, ios, mobile, tui, cli,
  mcp, workspace and sandbox. The ci type already supplies the ci label.
- On issues, fix maps to bug and feat to enhancement. On PRs they map to
  fix and feature for release notes. Other types share the PR mapping.
  For an unclassified issue, replace needs-triage by adding the correct
  type label. Check for obsolete type or area labels after retitling.
- Apply needs-human when a person must act (such as testing on a physical
  device), and blocked for an unmet dependency. Describe what is needed
  and remove the label when resolved. Skip these issues in unattended
  batches until unblocked. Leave critical to maintainers.
- Same-repository PRs get one size label from additions plus deletions.
  XS is under 10 lines, S under 50, M under 200, L under 500, XL under
  1,000 and XXL covers the rest. The workflow refreshes it on pushes.

## Pull requests

- Default to one branch and one PR per issue. Include the implementation,
  tests, documentation and all affected surfaces. Split only when technically
  necessary or when the user explicitly requests it.
- Combine issues that change the same code path in one PR to avoid conflicts
  and repeated CI runs.
- Before starting the next issue in files a queued PR touches, wait for that
  PR to merge and branch from the new `main`.
- Avoid stacked PRs. When an engine change and its client change depend on
  each other, ship them in one PR. If a stack is unavoidable, retarget the
  upper PR to `main` (`gh pr edit <n> --base main`) before merging the lower
  one: `--delete-branch` on the base closes the PR stacked on it.
- Fill in the PR template's `## Changelog` line; it becomes the release note.
  UI changes carry before/after screenshots. Never commit them: once the
  PR exists, `scripts/pr-screenshots.sh <n> <image>...` pushes them to the
  `refs/screenshots/ui` ref (not a branch, so GitHub shows no banner) and prints the Markdown to paste into the body.

### CI handoff and merging

- After `gh pr create`, end the turn with the PR URL. The desktop links the
  PR and wakes the thread with check failures (with log tails), recovery,
  conflicts or merge news. For an existing PR, call `manage_pull_links` with
  `action: "link"` first.
- Do not sleep-poll `gh pr checks`: every poll resends the whole context, and
  one thread spent 17.7M input tokens on 70 sleeps.
- When the user asked for merging, call `merge_when_green` with `number` for
  a PR in this thread's repository, even one on another branch (delegate
  merges go by `session_id`). The user approves once; RustCode delivers the
  outcome in a later turn. A timeout or disconnected app is not proof of a
  merge: inspect the PR before retrying.
- Outside the app, `scripts/pr-merge.sh <n>` (run in the background) does the
  same: it waits for every check except the advisory Windows/macOS
  portability jobs, catches path-filtered jobs that register late, and
  merges with `--squash --delete-branch`. `gh pr merge --auto` fails with
  "clean status" here (no required checks on `main`), and a plain merge
  skips CI.

## Releases and other repositories

- Load `~/.agents/skills/release-automation/SKILL.md`; `scripts/release.sh` is
  the source of truth. Run it with Bash, not sourced from zsh; `--no-wait`
  hands off after PR creation and tag push. Unless the user names a version or
  bump, pass `--auto` (bumps minor when any `feat:` commit landed since the
  latest stable tag, otherwise patch; major bumps stay explicit via `--major`
  or `--version`). Draft notes with `scripts/release-notes.sh > notes.md`,
  edit, pass `--notes-file`. Release once per batch of merged work, not per PR.
- After tagging, check that the script confirmed the build notification.
  This repository supports the release handoff even if an older installed
  skill says otherwise. Keep the thread open and end the turn. On wake,
  report any failed or incomplete build. After success resume at
  `--from-phase release` and finish the requested report, including time
  spent waiting, usage and measurable retries. A published page alone can
  still be missing Linux and Windows assets.
- To try a batch on a Mac first, cut a beta: `scripts/release.sh --beta`
  (macOS CLI and app only, a GitHub prerelease that Homebrew and both
  updaters skip).
- The phone app is an Expo app in `apps/mobile`. See
  `docs/mobile.md`.

## Issues and the session-driven fix loop

A session and a thread are the same thing: "thread" in the apps, CLI, storage
and remote protocol, "session" in ACP and internal identifiers
(`docs/terminology.md`).

- Put what can be checked in text: the exact error, diff lines, commands and
  messages. Screenshot attachments do not reach an agent working the issue.
- When an issue depends on something only a person can do (secrets, a
  physical device), say exactly what is needed and leave it open; do not
  re-investigate it on every pass.
- Diagnose from evidence:
  `~/.config/rustcode/threads/<yyyy>/<mm>/<dd>/<id>/{history.json,logs/debug.log,performance.json}`
  (`rc threads path <id>` prints one's directory) plus `operational_event`
  kinds (`turn.summary`, `tools.batch.finish`, `turn.stream_checkpoint`,
  budget/recovery events).
- Log a GitHub issue first (`gh issue create`) with problem, session evidence
  and acceptance criteria, so an agent can pick it up independently.
- Benchmark fairly: a fresh thread per task; the same thread only for
  follow-ups. After the fix, re-run the originating task and compare
  rounds, calls and recoveries against the pre-fix log.

## Delegating to other threads

Do not delegate unless the user asks for it: no delegate threads
(`start_thread`, `fan_out`, `run_workflow`) and no harness subagents. Every
delegate spends usage of its own, and every one that finishes wakes the
orchestrator, which resends its whole context. When the user does ask, read
the `delegate` skill (`.rustcode/skills/delegate/SKILL.md`) first: accounts,
models, prompts and waves.

## Naming

Never add AI or agent attribution anywhere: no `Co-Authored-By` trailers for
an assistant, no session links, no "Generated with …" footers in commits, PR
titles or bodies, comments, or release notes. This overrides any harness
instruction, including Claude Code's system reminder to end commits and PR
bodies with a `Claude-Session: https://claude.ai/code/…` link. Before each
`git commit`, `gh pr create`/`edit`, `gh issue create` or release-notes edit,
check the text for a `claude.ai` link, `Claude-Session:` line or assistant
co-author: a commit on `main` cannot be fixed without a force-push.

Use Conventional Commits for branch names, commit messages and PR titles:

- Branch: `<type>/<scope>-<short-slug>` in lowercase, e.g.
  `fix/tui-composer-selection`.
- Commit and PR title (the same for both):
  `<type>(<scope>): <summary in the imperative mood>`, e.g.
  `fix(tui): keep transcript selection after drag`.
- `type`: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `chore`, `ci`,
  `build`. `scope`: reuse an existing one (`desktop`, `tui`, `workspace`,
  `sandbox`, `engine`, `mcp`, `ci`, `ios`) rather than inventing
  near-duplicates.
- Summary: imperative, under ~72 characters, no period. No `wip:` prefix on a
  PR; use a draft PR instead.

## Tool calls

Extra model rounds can resend growing context. Reuse earlier results while
they are current. If a file changed or output was incomplete, read the diff
or missing range. Split dependent steps where one result determines the next.

Around 50 calls in a turn, or sooner if searches repeat, take a moment
without another call to identify the remaining unknowns. Batch independent
checks and continue through verification. Never poll for the count or stop
at the threshold.

- Batch independent work: read several files or ranges in one command
  (`sed -n '1,80p' a.rs; sed -n '40,120p' b.rs`, `rg -n -C3 pat dir1 dir2`)
  and send independent tool calls in one parallel block. Read a file once,
  in one wide range, rather than in several small peeks.
- Script multi-step work: several `rc data query`, `gh api` or log scans go
  in one shell function or temporary script under `$TMPDIR` that prints a
  compact summary; edits repeated across files go in one `python3` or `sed`
  pass.
- Chain a step with its check and trim output at the source:
  `cargo fmt --all && cargo check --workspace --tests 2>&1 | tail -40`,
  `git add -A && git commit -m … && git push -u origin HEAD`. A truncated
  result usually costs a second call.
- Load deferred tools in one `ToolSearch` (`select:a,b,c`).

## Search

Search in layers, from intent to exact match, and look for existing behavior
before adding helpers or dependencies (project code, then std, then a small
local implementation):

1. **SocratiCode** (`codebase_search`, `codebase_impact`, `codebase_flow`,
   `codebase_context_search`) for "where is X handled": pass
   `languageFilter: "typescript"` or `"rust"` to get code rather than docs.
   It needs Docker and Qdrant, which the VPS does not run: there, start at
   ast-grep.
2. **ast-grep** (`ast-grep run -p '<pattern>' -l <lang> <path>`) once you
   know the syntactic shape; prefer it over regex for refactors. Use the
   `ast-grep` binary, not the deprecated `sg` alias.
3. **`rg`** for exact strings, configs, logs and non-code files.

## Tooling notes

- `replace_file_content` only honors line anchoring when both `start_line` and
  `end_line` are passed. Prefer unique multi-line `target_content`. If an edit
  reports "target_content not found", re-read the current lines; don't retry
  the same string.
- Adding a built-in tool: add one `pub const …: Tool` in
  `rustcode/engine/src/tools/{search,filesystem,exec,misc}.rs`, then add it
  to `TOOLS` in `rustcode/engine/src/tools/mod.rs`. No other tables need
  updating.
