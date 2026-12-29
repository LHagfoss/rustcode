# Desktop architecture

Part of [docs/desktop.md](../desktop.md).

## Architecture

```
React UI (webview)  ──Transport──▶  Tauri shell (src-tauri)  ──stdio──▶  rc --acp
   state/store.ts                     engine.rs: spawn, relay,             (harness layer,
   state/thread.ts (reducer)          restart with backoff                  sessions, tools)
   acp/jsonrpc.ts, acp/types.ts       native.rs: links, git, login
```

- **Sidecar** (`src-tauri/src/engine.rs`). The shell starts `rc --acp`,
  relays each stdout line to the webview over a Tauri `Channel`, takes
  outgoing lines with the `engine_send` command, and forwards stderr as `log`
  events (Settings › Diagnostics shows them). When the engine exits it restarts
  with backoff (0.5 s doubling to 30 s, reset after a minute up) and the UI
  initializes a fresh connection. Quitting closes the engine's stdin so it
  cleans up its sessions (every running turn is cancelled and each harness and
  delegate ended), then kills it after 10 s; a restart gives it 2 s. The
  shell does not read or
  forward credentials; the webview sees only what the engine prints. The
  engine starts with the app, while the page loads; the first page adopts
  it. Lines already buffered on stdout go out together as one `lines`
  message (up to 1,024 lines or 4 MB).
- **Run state follows the engine** (`state/runState.ts`, issue 3652). The
  engine's thread list is the truth about what runs. While the window is
  visible it is read every 5 s when anything runs or is in doubt and every 30 s
  otherwise (and on focus, on every turn end and on each reconnect). A thread
  the window shows running that the list calls idle on two reads in a row,
  more than 10 s into the turn, is closed locally and read again; a thread
  the list shows running that the window holds no turn for reads as running
  (`engineRunning`) until the engine says otherwise. **Stop** always answers:
  with the engine away it says so, it reaches a turn this window lost track of,
  and a turn still running 10 s after `session/cancel` is forced (the thread is
  closed in the engine and read again). Moving a running thread to the Trash
  stops it first the same way. The link book is read again from the data store
  on every connect.
- **Native helpers**, each validated in Rust:
  - `native.rs`: `open_url` (http, https, mailto only), `reveal_path`,
    `git_changes` (the Changes panel: `git diff HEAD` plus untracked files;
    a thread on a paired computer reads the same answer from that machine's
    engine, `_rustcode/git/changes`),
    `read_image` (an absolute path to a PNG, JPEG, GIF or WebP of at most
    20 MB, for attachments), `open_login_terminal`, which runs a
    harness's own login in Terminal and accepts only known harness tools,
    `open_path` (an existing folder, or a Markdown, TOML, JSON, YAML or
    text file, in its editor; nothing that runs) and `skill_create` (a
    valid skill name, user or project root, never overwriting) and
    `open_in_editor` (an existing file, at a line).
  - `links.rs`: `link_meta`, a page's title, favicon (as a `data:` URL) and
    `theme-color` for link chips. http(s) only; the host must resolve to
    public addresses only (checked after DNS and pinned, so neither a
    redirect nor DNS rebinding reaches localhost or the LAN); redirects
    followed by hand (3, each re-checked); 3 s per request; 512 KB of HTML,
    64 KB of icon; no cookies. Cached in memory and in the app's cache
    folder for a week (failures for an hour).
  - `threads.rs`: `thread_rename` and `thread_trash`, done as the SwiftUI
    app does them: the folder comes from `rc threads path <id>` and
    must be that thread's folder in the store. Rename writes `title.txt`;
    Trash moves the folder to `~/.Trash` after `session/close`.
  - `smartui.rs`: `smartui_page` and the `rcui://` scheme that serves a
    Smart UI page once, with its own CSP header (see Smart UI below).
  - `notify.rs`: `notify_show` and `notify_badge`, the
    system notifications and the Dock badge (Features, Notifications); a
    click on one brings the window forward and emits `notify:open` with the
    thread's id. The page never touches the notification plugin, so
    capabilities stay as they are.

  Capabilities allow only core APIs, window dragging and the folder picker.
  The app's CSP allows no remote content; `frame-src` allows only `rcui:`.
- **Transport** (`src/acp/transport.ts`): `TauriTransport` in the app,
  `WebSocketTransport` to `scripts/engine-bridge.ts` for `dev:web` (bound to
  127.0.0.1, accepts only the Vite origin, one engine per connection, same
  restart rules), and `MockTransport` (`src/acp/mock.ts`), an in-process
  fake engine with canned threads, a streamed turn with a plan, a running
  command, an edit approval and a question, the full harness contract,
  subagents, pull requests, usage limits, rewind and a Smart UI reply
  (a prompt with "view"; "agents" starts two subagents; "yolo" skips the
  approval). Native helpers go through `src/lib/shell.ts`: Tauri commands
  in the app, `scripts/bridge-native.ts` (the same rules in Bun, dev only)
  under `dev:web`, canned answers in the mock.
- **ACP client** (`src/acp/jsonrpc.ts`, `src/acp/types.ts`): a typed
  JSON-RPC peer and parsers ported from `RustCodeKit` (`ACPTypes.swift`,
  `ACPConnection.swift`, `FileDiff.swift`, `Subagents.swift`,
  `PullRequests.swift`, `PlanUsage.swift`; `src/acp/rustcode.ts`).
  `initialize` advertises no client fs or terminal; of the
  `_meta.rustcode` features, `smartUi` (1 while the setting is on, else 0),
  `visualizations: 2`, and `orchestration: 2` only while Settings ›
  General › *Threads can start and message other threads* is on.
- **Reducer** (`src/state/thread.ts`): pure functions fold `session/update`s
  into a thread: streamed reply and thought chunks, tool calls updated in
  place (output deltas, diffs, exit codes), plans, usage, config options,
  replayed turn timing, steers and the queue.
- **Store** (`src/state/store.ts`, Zustand): the engine controller. It drives
  sessions (`session/list|new|load|prompt|cancel|set_config_option`),
  `_rustcode/steer`, permission requests, the harness methods and the
  Settings requests. Components read slices with `useApp(selector)`.
- **Harness logic** (`src/state/harness.ts`): what can be chosen and why
  something is greyed out, from capability flags only, never a harness id.
  Before an engine implements `_rustcode/harnesses`, the app shows only the
  built-in harness and says so in Settings. One product choice names an id:
  Claude Code (`PREFERRED_HARNESS`) is listed first and suggested on a
  first run, and the built-in harness is listed last as the *Local*
  harness, kept for the TUI, testing and local models.
- **First-run setup** (`ui/Onboarding.tsx`, rules in `state/onboardingFlow.ts`):
  One dialog shows installed agents, their next action and an expandable
  default harness, model and effort. First run enables signed-in agents
  and prefers a verified login over an unknown one. *Start a thread*
  saves the default and completes setup before opening the composer.
  When nothing is installed the install list opens automatically.
  *Install* runs the engine's
  package-manager hint in a terminal; the Tauri shell (`install.rs`) accepts
  only the known harness installs word for word, and a `curl … | bash` hint is
  shown to copy. *Sign in* runs the harness's own login. A harness waiting on
  either is checked again when the window regains focus and every 10 s.
  Defaults offer only harnesses that are on and passed their last check.
  A first run cannot be closed or skipped until it is done: no *Set up
  later*, and Escape and a click outside do nothing. *Run setup* in Settings
  opens the same dialog with *Cancel* and *Save default*.
- **Settings › Harnesses.** Every harness is detected again (installed, signed in, version, each account's sign-in) when the page opens and whenever the window regains focus (`useAutoDetect`, at most once in three seconds); no start of a harness is involved. *New threads start on* saves as
  it changes (no Save button); picking an external harness lists its
  models at once (`ensureHarnessModels`). Above it, *Manage* shows one
  card per harness with its mark, status and version, *Sign in* only until
  the harness is known to be signed in, one *Check* and the on/off switch;
  turning a harness on checks it. *Check* (`state/harnessChecks.ts`) detects
  the install again, reads every account's sign-in, then starts the harness
  to list its models, and always ends in one of *Ready*, *Needs sign-in*, *Not
  installed* or an error with the harness's own text (`state/harnessCheck.ts`);
  it never leaves *Installed* or *Not checked* behind. On this machine, *Set up* shares installation, sign-in
  and retry actions with onboarding. *Manage* includes a search field
  above four harnesses. *Catalog* opens a searchable list of ACP coding agents RustCode
  does not ship with (`ui/HarnessCatalog.tsx`, entries in
  `state/harnessCatalog.ts`: GitHub Copilot CLI, Grok Build, Devin, Goose,
  Qwen Code, Kimi, Auggie, Cline, Kilo Code, Command Code, DeepSeek, Hermes,
  fx); one already listed shows *Added*. Picking one opens the form filled in,
  under its install and sign-in commands (each with Copy) and a *Docs* link;
  *Custom ACP command* opens it empty. The form (`ui/AddHarness.tsx`, rules in
  `state/harnessForm.ts`) has a name, an executable, one literal argument per row
  and environment rows. The command is started directly, never through a
  shell. It is added turned off, checked (the ACP handshake and a model list),
  and turned on only if that worked; a failure shows the engine's reason in the
  form, with the last lines the command wrote to stderr when it exited before
  the handshake (a wrong flag), and removes it again. While it is checked, the
  form's own entry in the list is not a name clash. A verified one lists under *Added by you*, appears in
  the model picker like any other harness, and has *Remove* under *Details*.
  RustCode fetches no ACP registry: the list is bundled. The command and what it supports fold under *Details*. On a card whose
  harness has named logins (Claude Code, Codex), *Accounts* lists each named login (its own `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME`) as *Signed in*, *Not signed in* or *Unknown*, with a remove
  that says the directory stays on disk. *Add account* asks only for a name and
  its *Add and sign in* creates `~/.claude-<id>` (or `~/.codex-<id>`) and runs
  the harness's own login in Terminal under it; the row says *Waiting for
  sign-in…* and checks again every three seconds for up to five minutes, then
  offers *Sign in*. The copyable `mkdir -p … && CLAUDE_CONFIG_DIR=… claude auth
  login` (or `CODEX_HOME=… codex login`) stays as the second way. Both the
  variable and the command come from the engine's snapshot (`account_env`,
  `account_login_command`), so the app holds no per-harness copy of them.
  *Found on this Mac* lists the logins the engine found for that harness
  (`~/.claude`, `~/.claude-personal`; `~/.codex`, `~/.codex-paral`), each added
  by its own path. RustCode never reads or copies those tokens. The model card's
  effort column lists the harness's named accounts, each with what is left of
  its plan, and offers a choice while there is more
  than one: a row starts a new thread on it, moves an idle thread with the
  conversation so far as a summary, and a running thread shows the rows
  disabled with *Stop the turn to switch*. A thread from before accounts shows its own login as
  *Original login*. The composer's model pill names the account whenever the
  harness has any. The composer's plan meter shows one meter per account: a
  thread's meter never shows another login's numbers, for Claude Code or
  Codex (the Codex CLI is asked with that account's `CODEX_HOME`). Settings ›
  Usage lists one row per Claude Code account; its ChatGPT row is the Mac's
  own `~/.codex` login. For Codex the section says each account has its own
  Codex settings, because `CODEX_HOME` replaces `~/.codex`. Separate accounts
  are chosen by hand, limits stay per account, and there is no pooling.
- **UI** (`src/ui/`): every colour, radius and shadow is a token from
  [design.md](../design.md), defined once in `src/index.css` (the Tailwind
  `@theme` maps `--rc-*` variables to classes; the palette is switched
  off) and mirrored for themes in `src/lib/themes.ts`. `src/design.test.ts`
  fails on a raw colour, a palette class, an arbitrary radius or a retired
  token name outside those files, and when `index.css` and the built-in
  themes disagree. The transcript is virtualized with
  `@tanstack/react-virtual` and stays pinned to the bottom unless you scroll
  up. Markdown is `react-markdown` + `remark-gfm`; code is highlighted lazily
  by Shiki with Xcode's colours.

Keys: ⌘N new thread, ⌘O the folder of the thread in front (a new thread starts there; an open one moves there through `_rustcode/session/move`, closed and reopened; also a click on the header's path), ⌘⇧O the default folder for new threads (also Settings › General; picking a folder for one new thread no longer changes it), ⌘K command palette (threads, and actions with `>`), ⌘, Settings, ⌘B sidebar, ⌘⇧B right panel, ⌘F find
in thread, ⌘+ / ⌘- / ⌘0 text zoom, ⏎ send (or queue while a turn runs), ⌘⏎ steer the
running turn, ⇧⏎ newline, ⌫ at the start of the field takes back the
command token. In an empty composer, ↑ edits the latest queued message and
Alt+↑ (Option+↑ on Mac) recalls a sent message. Alt+↓ moves forward again.
Esc preserves the draft and attachments. During a turn it arms Stop.
The composer shows "Esc again to stop" beside the Stop button while the two seconds count down, and a
second Esc inside them stops the turn (a slower one only arms it again; ⌘. stops it at once),
1–9 answer the visible approval or question.
An agent's question is a panel over the composer that leaves its draft alone:
pick an answer (↑/↓ or 1–9), write one, or attach files to it — Attach files,
paste or drop an image or a file, alone or beside an answer or words. Each
waiting question keeps its own draft (`state/questionDrafts.ts`) across thread
switches and a failed send. Files go in the answer's `_meta.rustcode.answer.attachments`;
the engine saves images where the thread runs and includes them in asynchronous
Codex answers as image inputs. Text-only replies retain image markers. Other
files arrive as paths or inline content at the end of the answer
(`rustcode/engine/src/acp/questions.rs`), so every harness gets them. A thread
on another computer takes images and small files but not one known only by a
path here, and an engine that does not list `attachments` in `answerKinds`
shows the paperclip as unavailable with a reason. A question that takes only
its own choices has no field and no files.

F6 moves focus to the next area and ⇧F6 to the previous one, wrapping: the
Threads sidebar, the conversation (or the open view: Needs you, the board,
a review, a comparison), the message input, then the right panel when it is
shown; a hidden area is skipped. Each area gets back
the control that last had focus in it, else its default (the highlighted
thread row, the message field) or its first focusable control. In Settings F6
moves between the section list and the open section. It does nothing while a
dialog, a menu, the command palette or a shortcut recorder has the keyboard.
Each area is a labelled landmark (`data-focus-area`, the
order and the restore in `src/lib/focusAreas.ts`), so a screen reader names
where focus went.

Every key above except the composer's is a command in one table
(`src/lib/keys.ts`) with an id, a label and a default binding, and Settings ›
Keyboard rebinds it: click the key, press the new combination, Esc cancels;
a row whose binding differs from its default offers a reset. A binding needs
⌘ (or ⌥) unless it is a function key; ⌘Q, ⌘H and ⌘Tab are refused
because macOS keeps them, and so are the editing keys (⌘C, ⌘V, ⌘X, ⌘A, ⌘Z,
⌘⇧Z) that the window's menu answers before the page sees the keydown. A key
another command already answers is refused with its name, so two commands
never share one. Only the overrides are kept, as `rustcode.shortcuts`
(`{ "command-id": "mod+alt+s" }`) in localStorage: an unknown id, a corrupt
value or a binding equal to the default is dropped, and the rest of the table
stays the default it ships with. `state/shortcuts.ts` runs a matched command;
the transcript matches "find in thread" against the same table. ⌘W (Ctrl+W elsewhere) settles the current thread with Undo and keeps the window
open. It does nothing on key repeat, without a selected thread, or while the focused
message or question answer field contains text.
⌘M (Ctrl+M elsewhere) opens the composer's model picker and focuses its search.
Press it again to close the picker. On macOS, Window › Minimize remains available.
On macOS the native menu (`src-tauri/src/lib.rs`) keeps the default editing
and app items but removes Close so its accelerator cannot hide the window; Linux and Windows
get no menu bar at all; ⌘R (reload the view, `ui/Recover.tsx`) and the
composer's keys stay outside the table.
