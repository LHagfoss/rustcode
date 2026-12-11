# Frontends

One core, one UI per platform. All feature and agent-loop work happens in the
`rustcode` library (`rustcode/engine/src` plus `rustcode/core/*`); each
frontend carries only its own rendering and input code.

## Current frontends

| Frontend | Location | How it links core |
| --- | --- | --- |
| Terminal UI (its own product, separate from `rc`) | `rustcode/tui/` (`rustcode-harness`, owns the `rustcode` binary) | `rustcode = { path = "../.." }` |
| Desktop (Tauri, React) | `apps/desktop` | spawns `rc --acp` (ACP over stdio) |
| ACP | in-tree (`engine/src/acp.rs`, driven by the CLI) | same crate |
| Daemon / headless | in-tree (`engine/src/daemon/`, `rc daemon`) | same crate |
| Mobile (web app) | `apps/desktop/src/mobile/` served by a hub | ACP over the hub's WebSocket (`/app/acp`), same code as the desktop's |
| Mobile (Expo) | `apps/mobile` | remote only — see `docs/mobile.md` | JSON protocol, never links Rust |

The experimental `rc serve` command is the TCP transport for remote
frontends. It drives `rustcode::controller` and is documented in
[`mobile.md`](mobile.md).

## The seam

`rustcode::controller` (`engine/src/controller/`) is the UI-neutral contract
for controlling and observing a session: `InteractiveController`,
`ControllerHandle`, `ControllerEvent` / `ControllerUpdate`,
`ControllerSnapshot`, `Command`. Frontends that link the crate drive this. The
desktop apps instead run `rc --acp`, whose surface is wider (see
[`acp.md`](acp.md) and [`desktop.md`](desktop.md)).

The terminal UI lives in its own crate and follows the same seam
(enforced by `scripts/check-frontend-seam.sh`). It drives `controller` for
turns, config, skills, background tasks, and shared domain types. Its render
layer renders from `controller::RenderState`, a per-frame owned projection of
a live session (`controller::render_state`), in place of the `AppState`
snapshot bridge it used to read. Anything that needed an `AppState` method —
whether the turn is interruptible, whether an overlay owns the screen, the
active model profile / context window / tool protocol, the unexpired transient
notice — is resolved into the view by the engine, so a frontend never
re-derives engine policy. The TUI's event loop (`rustcode/tui/src/runtime`) is
out of scope by design: it moves with the frontend and drives turns directly.
The update prompt renders a binary-local `env!("CARGO_PKG_VERSION")` helper
plus the shared `rustcode_core::update` leaf, and render tests spawn
background tasks through `controller::spawn_background_task` — neither path
names engine internals. Treat `controller` as the stable seam for anything
new.

`controller` also re-exports the shared domain types a frontend renders —
session status, chat history and tool records, live tool calls, subagents,
pending confirmations, approval/question answers, and `UiRect`. Prefer
extending the view over reaching past `controller`.

## Rules

- Nothing under `rustcode/core/` or `rustcode/engine/` may reference `ratatui` or `crossterm`; the terminal
  stack lives only in `rustcode/tui/`.
- Dependency direction is strictly frontend → core. `rustcode` must never
  depend on a frontend crate, not even optionally: Cargo rejects the cycle
  (`error: cyclic package dependency`) regardless of feature flags.
- Adding a frontend: add a package that depends on `rustcode`, drive
  `controller`, and add its paths to `scripts/ci-relevant-changes.sh` so CI
  triggers on it.

## Optional fullscreen terminal mode (Phase 0)

The terminal UI stays inline by default. Set `fullscreen = true` in the
configuration file or pass `--fullscreen` to opt in. The startup capability
check is passive (`rustcode/tui/src/terminal_probe.rs`): it reads terminal
attributes and environment variables without sending queries or reading stdin,
so it cannot delay the UI or consume a user's first keypress. Cursor-report,
color, and keyboard support are estimates until a later phase negotiates those
protocols. Fullscreen remains opt-in; no default flip is planned here (#1450).

### Terminal matrix (#1450, code-verified 2026-09-30)

Source of truth is `terminal_probe::infer` plus the `terminal_probe` and
`terminal_runtime` unit tests and the `fullscreen_inline_fallback` golden.
Entries below describe implemented behavior, not hardware lab results — record
new terminal-specific bugs against #1450 instead of assuming one terminal
generalizes.

| Environment | Fullscreen | Mouse / selection / copy-paste | Fallback |
| --- | --- | --- | --- |
| macOS Terminal (`xterm-*`, direct TTY) | Alternate screen when requested; standard keyboard input | Wheel scroll, drag selection with edge scrolling, composer click-to-place; drag keeps highlight, copy only on explicit action (#1492); composer selection/copy/replace (#1493) | Inline when not requested; alternate screen released on exit/panic/Ctrl-Z suspension/handoff, scrollback preserved |
| Ghostty (`TERM_PROGRAM=ghostty`) | Alternate screen when requested; keyboard enhancement inferred | Same mouse/selection/clipboard path as above; clipboard reports confirmed vs. terminal-sent feedback in the footer | Same release guarantees as above |
| Kitty (`kitty`, `KITTY_WINDOW_ID`) | Alternate screen when requested; keyboard enhancement inferred | Same mouse/selection/clipboard path as above | Same release guarantees as above |
| WezTerm (`TERM_PROGRAM=wezterm`) | Alternate screen when requested; keyboard enhancement inferred | Same mouse/selection/clipboard path as above | Same release guarantees as above |
| tmux / screen (`TMUX`, `TMUX_PANE`, `screen*`) | Inline fallback (no takeover) | Mouse/selection/clipboard still handled by the inline surface where the multiplexer forwards events; no fullscreen dependency | Passive probe forces inline; `fullscreen_inline_fallback` golden covers it |
| SSH (`SSH_TTY` / `SSH_CONNECTION` / `SSH_CLIENT`) | Inline fallback (remote forwarding unverified) | Same inline interaction path; no remote-specific protocol assumed | Passive probe forces inline |
| Non-TTY, `TERM=dumb` / `unknown` / `emacs`, legacy `vt100` | Inline fallback | Keyboard-only path; no alternate-screen or cursor-report claims | `TerminalCapabilities::unsupported()` |

Follow-up interaction issues #1492 (drag keeps highlight, explicit copy),
#1493 (composer selection/copy/replace), #1494 (adaptive activity spacing), and
#1495 (truthful Preparing/queued/running tool status) are all closed; their
behavior is covered by TUI render/interaction tests. Palette contrast and
reduced-motion remain covered by the render goldens
(`rustcode/tui/src/ui/fixtures/render_snapshot_*.txt`) and the
reduced-motion activity-label tests. Headless/serve behavior is unchanged.

Fullscreen releases the alternate screen on normal exit, panic, Ctrl-Z
suspension, and the terminal runtime's external-command handoff. The main
screen scrollback is never cleared as part of fullscreen exit.

### Inline exit clears the session projection (#1544)

Inline sessions paint into the normal screen and commit finished transcript
rows into native scrollback while they run, so an exit used to leave the whole
conversation on screen above the handoff. The exit erase now covers every row
the session painted: from the row the session started at, shifted up by the
rows the session scrolled the screen, down to the bottom of the screen. After
`/exit`, `Ctrl-C`, or `Ctrl-D` the terminal therefore shows only the exit
handoff and the shell prompt.

Two properties are deliberate, and hold on every terminal without probing it:

- **Scrollback is preserved, never purged.** The erase is `ClearType::AfterCursor`
  from the anchor, not `ESC[2J`+`ESC[3J`, so the conversation stays scrollable
  and output from before the session survives. The erased rows are the
  conversation's last screenful; `rustcode --resume <session>` in the handoff is
  how the rest is read back.
- **Rows the session never painted survive.** A session that fits on screen
  erases only its own rows, so earlier terminal output above it stays.

This is inline-mode behavior only. Fullscreen already discards everything via
the alternate screen. A panic is not treated as an exit: the projection and
the panic message stay on screen while the terminal is restored.

### Umbrella closeout (#1450, 2026-09-30)

The umbrella's remaining scope is settled. Recorded here so it is not re-opened
by assumption.

Complete, code-verified:

- Follow-up interaction issues #1492 (#1497), #1493 (#1501), #1494 (#1498), and
  #1495 (#1499) are closed by merged PRs, each with focused tests.
- Large paste behavior is implemented end to end:
  `Composer::handle_paste` collapses payloads of 300 characters or more into a
  `<!--PASTE:…-->` marker (`rustcode/tui/src/runtime/composer.rs:27`), the
  composer renders it collapsed, and the provider boundary expands it
  (`rustcode/engine/src/network/payload.rs:96`).
- Palette contrast and reduced motion stay covered by the render goldens and
  `reduced_motion_renders_the_activity_label_without_a_sweep`.

Not performed — needs a hardware lab run:

- The matrix above has never been exercised on real macOS Terminal, Ghostty,
  Kitty, WezTerm, tmux, or SSH sessions. Every entry is inferred from
  environment variables and terminal attributes. A lab pass should record
  per-terminal results and file terminal-specific bugs against this epic.

Split into reviewable follow-ups:

- #1527 — one insert path for pasted text and images. The Ctrl/Cmd+V fallback
  duplicates the 300-character threshold and the marker format.
- #1528 — one shared sizing rule for the inline pickers. Eleven pickers
  hand-roll their column budgets, and only one picker has sizing tests.
- #1529 — hints degrade by content at narrow widths. The footer hint is clipped
  by `fit_to_width` and loses its dismiss affordance first.

Descoped:

- Flipping fullscreen on by default. The epic asked for that to be revisited
  only after the rest is stable, so fullscreen stays opt-in — `--fullscreen` or
  `fullscreen = true` (`rustcode/tui/src/run.rs:479`), guarded by
  `fullscreen_is_opt_in` (`rustcode/tui/src/cli.rs:272`). Revisit it as its own
  change backed by a lab pass, never inside an unrelated bug fix.
