# Orchestrator v2

Builds on orchestration M1 ([cross-session-orchestration.md](architecture/cross-session-orchestration.md)):
the engine offers orchestration tools to an agent, forwards each call to the
client as a `_rustcode/orchestration` request, and the client (which hosts the
threads) checks the rules, asks the user, and carries the call out. v2 adds
worktree threads, thread status, starting threads on any harness, fan-out,
per-turn checkpoints, and the same tools for external harnesses.

Long, multi-step work (an objective) runs as a workflow run whose starting
thread coordinates it: [ADR 0009](adr/0009-objectives-and-coordination.md).

## Worktree threads

A thread can run in its own git worktree, so parallel threads never edit the
same checkout.

### `_rustcode/worktrees/create` → `Worktree`

```jsonc
// request
{ "repo": "/abs/repo", "branch": "feat/login-form",   // optional; suggested from title when absent
  "title": "Add the login form", "base": "HEAD" }     // base: ref to branch from, default HEAD
// Worktree
{ "path": "/abs/worktrees/<repo-name>/<branch-slug>", "branch": "feat/login-form",
  "repo": "/abs/repo", "base": "abc123…", "created_at": "…" }
```

Worktrees live under `~/.config/rustcode/worktrees/<repo-name>/<slug>`
(outside the repo). Branch names are suggested from the title
(`<type>/<slug>`, lowercase, deduplicated with `-2`, `-3`).

### `_rustcode/worktrees/list` `{ "repo": "/abs/repo" }` → `{ "worktrees": [Worktree & { "dirty": bool, "ahead": n, "behind": n, "session_ids": [...] }] }`

### `_rustcode/worktrees/remove` `{ "path": "…", "force": false }` → `{ "removed": true }`

Refuses (`error.data.reason = "dirty"` or `"unpushed"`) when the worktree has
uncommitted changes or commits not on any remote branch, unless `force`.
Removes the branch only when it is merged into the base.

### `_rustcode/worktrees/state` `{ "paths": ["…"] }` → `{ "worktrees": [WorktreeState] }`

Where each worktree stands now, read with local git only (no network, no
approval): `{ "path", "exists", "branch"?, "against"?, "ahead"?, "behind"?,
"dirty"?, "last_commit"?, "last_commit_subject"?, "error"? }`. `dirty` is the
number of files with uncommitted changes (untracked ones included), `against`
is the ref `ahead`/`behind` count from (the branch's upstream, else
`origin/<branch>`, else the base it branched from), `last_commit` is the
committer time (ISO 8601) with its subject, and a path whose folder is gone is
a row with `exists: false` rather than an error. A git that cannot answer
leaves the counts out and puts `error` on that row, never on the others. At
most 64 paths are read in one call, in order.

### `_rustcode/worktrees/handoff` `{ "sessionId": "…", "to": "checkout" | "worktree", "title"?, "branch"? }` → `{ "session_id", "to", "moved", "worktree_removed"?, "switched"?, "branch"?, "path"?, "repo"?, "detail"? }`

Moves a thread's work between the repository's main checkout and a worktree of
its own, refusing rather than forcing (see *Worktree handoff*). `sessionId` is
the only input the engine needs: it resolves the worktree record, the
repository and the branch itself, so the app cannot hand it a stale path.
`title` and `branch` name the worktree a `to: "worktree"` handoff creates.

Built (`rustcode/engine/src/worktrees.rs`). Details:

- Errors are `invalid_params` with `data: { "reason", "message" }`; besides
  `dirty` and `unpushed`, `reason` is `not_git`, `no_base`, `not_managed`
  (remove of a path RustCode did not create) or `failed`.
- `Worktree` also carries `base_ref`: the branch `HEAD` pointed at (or the
  `base` given), which remove checks "merged" against. Remove answers
  `{ "removed": true, "branch_removed": bool }`.
- `<repo-name>` is the main checkout's directory name, so a worktree made
  from inside another worktree files under the same repository. A record
  beside each worktree (`worktrees/<repo-name>/.<slug>.json`) keeps `base`,
  `base_ref` and `session_ids`; git is the source of truth for which exist.
- Title suggestion: the leading verb picks the type (`fix…`, `docs…`,
  `refactor…`, `test…`, `perf…`, `chore`/`bump`/`update…`, else `feat`),
  filler words are dropped, the slug is cut at a word within 40 bytes;
  an empty title gives `feat/thread`.
- `unpushed` counts commits of the branch that are neither on a remote
  branch nor in `base`; `ahead`/`behind` are against the upstream when set,
  else `base`.

### Starting a thread in a worktree

`session/new` `_meta.rustcode.worktree = { "repo": "/abs/repo", "branch"?: "…", "title"?: "…" }`
creates the worktree first and uses its path as the session cwd. The response
`_meta.rustcode.worktree` carries the `Worktree`. `session/list` entries carry
`_meta.rustcode.worktree` (path, branch, repo) and `_meta.rustcode.status`.

Built for the built-in and every external harness (the worktree is made
before the harness starts, `base` is also taken). The thread's worktree is
kept in its directory (`worktree.json`) and `session/load` answers carry it
too, with `_meta.rustcode.status` and `_meta.rustcode.checkpoints`. A failed
create fails `session/new` with the error above. The worktree is created on
the request's dispatch, so a very large checkout delays other requests
while git checks it out.

### Builds in a worktree

Parallel delegates compiling a Rust project in their worktrees at once each
start from an empty `target/`, queue on cargo's locks for minutes and slow the
machine. An external harness started in a worktree that has a `Cargo.toml`
therefore runs with (`harness/build_env.rs`):

- **A shared build directory per project**: `CARGO_TARGET_DIR` is
  `~/.config/rustcode/build/<repo-name>/slot-1`, outside the worktree, so a new
  worktree starts from a warm build. A `CARGO_TARGET_DIR` the user set (in the
  environment or the harness's own variables) is kept.
- **Background priority** for the harness and everything it starts: the macOS
  background policy (what `taskpolicy -b` sets), `nice -n 10` on Linux, below
  normal priority on Windows.
- **A build queue** (macOS and Linux): a `cargo` wrapper first on `PATH`
  (`~/.config/rustcode/build/bin/cargo`) lets at most `RUSTCODE_BUILD_SLOTS`
  builds run at once across all delegates, default 2. `build`, `check`, `test`,
  `clippy`, `run`, `bench`, `doc`, `nextest` and the like take a slot; `fmt`,
  `metadata` and `--version` do not. Each slot builds in its own
  `~/.config/rustcode/build/<repo-name>/slot-N`, so two builds never wait on the
  same build-directory lock. A delegate that has to wait prints `cargo: waiting
  for a build slot …` every 30 s, so the wait is output, not silence. A slot
  whose build died is taken over. Cargo never prunes a target directory, so a
  slot past `RUSTCODE_BUILD_SLOT_MAX_GB` (default 40, `0` turns the cap off)
  is deleted before its next build, checked at most once an hour; the build
  then starts cold. Windows has no wrapper: it gets the shared
  directory and the priority only.

Threads that are not a worktree of a Rust project, and the built-in harness,
are untouched.

## Thread status

`_meta.rustcode.status` on a thread: `"idle" | "running" | "needs_input" | "stalled" | "review" | "done"`.

- `running` while a turn runs, `needs_input` while it waits on an approval or
  question (engine-derived, not stored).
- `stalled` marks a saved first message that did not receive a response.
  The desktop offers to retry the first message in the same thread.
- `review` and `done` are set by the user or automatically, and stored with the
  thread: `_rustcode/session/status` `{ "session_id", "status": "review" | "done" | "idle" }` → `{}`.
- A thread whose worktree branch has a PR that merges becomes `done`
  automatically (engine checks via the existing PR watch, `_rustcode/pulls/watch`),
  and sends `session/update` with `_meta.rustcode.status`.
- A watched pull request that changed in a way its thread has not read marks
  the thread `review` the same way (#3369), so the user sees it without a turn
  running.

Built (`rustcode/engine/src/threads/status.rs`). Every change of a thread's
status, derived or stored, is sent as `session/update` with a
`session_info_update` whose only content is `_meta.rustcode.status`.
`needs_input` covers tool approvals and questions of built-in turns and
permission requests of external harnesses. A new turn on a `review` or
`done` thread clears the stored status (it is worked on again; `idle` once
the turn ends). The stored status is `status.json` in the thread's
directory. Auto-`done` needs a watch on the pull request
(`_rustcode/pulls/watch/start` from that thread): when a check of it sees the
pull request merged and the thread runs in a worktree, the thread becomes
`done`. Without a watch nothing polls GitHub; `manage_pull_links` (below) is
how a thread starts one without the app.

The same check also cleans up a merged thread's worktree on its own, so
nobody has to call `cleanup_worktree`. That happens only when the worktree
sits exactly at the merged head, and only once no turn is running and the
thread is not waiting on the user. It runs the same safe cleanup as
`cleanup_worktree`: a dirty worktree, unpushed commits or stray ignored files
still refuse it. The worktree and its branch are removed and the thread moves
back to its repository. Each attempt is logged as a `worktree.auto_cleanup`
operational event with its `outcome`, and each thread is tried once per
engine run.

### Paired machines and snooze

The desktop sends status changes to the thread's owning machine using its
paired ACP connection. The gateway permits the exact status and snooze methods
under the same authorization as other desktop thread operations. An offline
owner, or an older gateway that rejects the method, leaves the thread visible
and reports an error.

`_rustcode/session/title` takes `{ "session_id", "title", "user": <bool> }` and
returns `{ "title", "kept" }`: how the app names a thread that runs on another
machine, whose thread folder only that machine's engine writes. `user` is a
name the user typed, recorded as theirs; without it a name the user chose stays
and `kept` is true. The owner broadcasts the new title in `session_info_update`.

`_rustcode/session/snooze` takes `{ "session_id", "until": <Unix milliseconds or null> }`
and returns `{}`. The owner stores the deadline in `snooze.json`, includes it as
`_meta.rustcode.snoozedUntil` in session lists, and broadcasts it in
`session_info_update`. Null wakes the thread. Apps ignore elapsed deadlines.
Engines re-read status and snooze files for known threads every five seconds,
so an owner's separate desktop engine and the gateway's engine also observe
writes from each other and from the CLI.

### From the CLI

A shell changes the same stored status, through the same engine function the
app's `_rustcode/session/status` and the MCP `update_session` use (#3151):

```bash
rc threads settle <id>...      # done: Settled in the app
rc threads unsettle <id>...    # idle: back to Active, from Settled
rc threads review <id>...      # review: needs a look
rc threads pin <id>...         # pinned to the top of the list (unpin too)
rc threads rename <id> "New title"
rc threads move <id> --harness codex [--account work] [--model gpt-5]
rc worktree list [--repo <folder>] [--json]
rc worktree status <path>
rc worktree remove <path> [--force --yes]
rc worktree prune [--repo <folder>]
```

`threads move` asks the running server, which runs the thread, to switch it
(`_rustcode/session/harness`, as the app's harness picker does); without a
server it refuses. `worktree remove` removes only a worktree RustCode made and,
without `--force`, keeps one with uncommitted or unpushed work; `--force` asks
on a terminal and needs `--yes` otherwise. `worktree prune` runs `git worktree
prune` and never touches files.

Each prints one line per thread (`settled <id> <title>`, `active <id> <title>`,
`review <id> <title>`), so a script sees which ones changed. Ids may be unique
prefixes, as in `rc threads settle 018f0`, or a full id whose thread
folder exists but holds no `history.json` yet (a settle right after a start); an
ambiguous or unknown id is reported on stderr and exits non-zero, and the other
ids on the line are still applied. `unsettle` only moves a thread out of
Settled: a thread in review is left as it is, and prints `kept <id> review`,
because settling (or the app's Review board) is what ends a review. Only the
stored status is written (`status.json` in the thread's directory), so a thread
with a turn running stays `running`; the app shows the change on its next
`session/list` refresh (connect, window focus, or after a turn), and the
terminal picker shows it on its next list.

## Linked pull requests

Built (`rustcode/engine/src/pull/watch.rs`). A thread links itself to a pull
request and keeps working; the engine checks the pull request on the same
schedule as the manual watches (`_rustcode/pulls/watch*`, #2648) and the
thread reads what changed instead of polling `gh` itself (#3369).

`manage_pull_links` is listed by `rc mcp-orchestrator` for every
external harness thread, and the server answers it itself — no
`_rustcode/orchestration` request, no user approval — because a link only
writes the watch store and reads GitHub through `gh`. The engine answers the
built-in tool too (`tools/misc.rs`), so a RustCode thread has it as well: it
was left out only while the built-in block was at its byte budget, and
shortening the schemas freed the room for it (#3376).

| Args | Answer |
| --- | --- |
| `{ action: "link", number, repo? }` — `repo` is `owner/name`; omit it to read the pull request through the thread's folder | `{ link, detail }`. `link` is `{ repo, number, title, url, status, stopReason, state, checks: { failing, pending, passed }, conflicts, lastActivity, checkedAt, failures, lastError, expiresAt, events }`. `link` reads the pull request once, so the answer holds its state now, and that first read is the baseline: nothing already true is reported |
| `{ action: "status", number? }` — omitting `number` answers every link of this thread | `{ links: [link] }` with the state last read and, in `events`, what the thread has not been told yet. Each event is handed over once and never replayed |
| `{ action: "unlink", number }` | `{ number, unlinked, detail }` — stops checking and forgets the link |

Lifecycle and limits:

- A link is a `Watch` (`link: true`) in `storage/pull_watches.json`, so it
  survives a restart: a new engine resumes the same schedule and reports what
  changed while RustCode was closed on the first check, once. The checking
  loop starts with the engine, so a link is picked up even when no client asks
  for watches.
- It stops by itself when the pull request merges or closes (`merged`,
  `closed`), after six failed GitHub reads in a row (with the reason in
  `stopReason`, and the failure count and message in `failures` and
  `lastError`, which a recovery then clears and reports once as
  `sync_recovered`), or after two weeks (`linked for 14 days`).
- A thread keeps at most 5 links and 20 are linked across the engine; a link
  counts against the same schedule as a manual watch, which keeps working as
  before with its own 7-day limit, its own 10 slots and `_rustcode/pulls/watch*`
  methods. A manual watch and a link of the same pull request in one thread are
  separate records: unlinking the one leaves the other.
- GitHub is read at most three pull requests per round, one round every 30 s
  (`PER_ROUND`), so polling is bounded whatever the list holds: a fully linked
  engine (20) is swept every few minutes, and one pull request several threads
  link is read once per round with each of them getting its own events, so no
  thread sees the same event twice and no pull request is read twice.
- A link records `owner/name` and is read with `gh --repo`, so it keeps working
  after the worktree it was made in was removed (a folder that is gone, or
  belongs to another repository, is skipped for the next one; with none left
  the engine's own folder is used when the link names its repository).
- A change the thread has not read marks its thread `review` — the existing
  stored status, sent to every connected client as `session_info_update` — so
  the user sees that the link wants a look even with the thread closed. A
  thread with a turn running is left alone (the mark would be cleared when the
  turn ends); the events wait for its next turn either way. The thread then
  reads them, one delivery each, with `manage_pull_links status`; nothing is
  replayed.
- Every stop the engine makes by itself is delivered as one event, never
  silently: the pull request merging or closing as `closed`, six failed reads,
  an unreadable GitHub (no `gh`, sign-in or repository) and the 14-day limit as
  `stopped` with the reason; `failures`, `lastError` and `stopReason` stay on
  the link for `status` to report. Unlinking is the caller's own action, so it
  needs no event.
- The events are also published on `_rustcode/pulls/watch` to a client that
  subscribed (`_rustcode/pulls/watch/start` or `_rustcode/pulls/watches`); the
  Tauri app has not ported watches yet, so this is not how a linked thread
  hears about a change today — the `review` status and the next `status` call
  are. A worktree thread whose linked pull request merges becomes `done`
  (`threads::status::on_pull_watch`).

## Checkpoints

Before every turn of any thread (built-in or external harness; the engine sees
both), the engine snapshots the thread's cwd into a hidden ref
`refs/rustcode/checkpoints/<session_id>/<turn>` (a commit of the working tree
including untracked, non-ignored files, built with a temporary index; the
user's index, HEAD and stash are never touched). Not in a git repo → no
checkpoints, capability `checkpoints: false`.

- `_rustcode/checkpoints/list` `{ "session_id" }` → `{ "checkpoints": [{ "turn": 3, "ref": "…", "created_at": "…", "prompt": "first 80 chars", "files_changed": 2, "insertions": 10, "deletions": 1 }] }`
  — plus `"attempt": true` on a checkpoint kept for the state a rewind
  abandoned (see `keep` below); it has no prompt and belongs to no turn.
- `_rustcode/checkpoints/diff` `{ "session_id", "turn" }` → `{ "files": [{ "path", "status": "added|modified|deleted|renamed", "insertions", "deletions", "patch": "unified diff" }] }`
  — what that turn changed: its checkpoint vs the next one (or the working
  tree for the latest turn).
- `_rustcode/checkpoints/restore` `{ "session_id", "turn", "rewind": bool, "keep": bool }` → `{ "restored": true }`
  — puts the files back to before that turn. With `rewind: true` it also calls
  the existing rewind for the conversation when the harness supports it
  (`capabilities.rewind`); otherwise files only, and the response says
  `"conversation": "kept"`.
- With `keep: true`, the work tree is checkpointed **before** anything changes
  and answered as `"kept": { "turn": N, "ref": "…" }`: the state the rewind
  abandons, so "go back to this attempt" can restore it with a second
  `restore` of that turn (files only; a conversation cannot be brought
  forward). If it cannot be kept, the request fails and nothing has changed,
  so the client can ask before restoring without a way back. `restore` of a
  kept attempt is allowed, and rewinds nothing.
- Refs are pruned when the thread is deleted, and kept to the last 50 turns.

Built (`rustcode/engine/src/checkpoints.rs`). Details:

- The snapshot is taken once the turn holds the thread (a queued prompt waits
  for the turn before it), for built-in turns from the app or a remote, and
  for external harness turns. It covers the whole work tree of the
  repository the cwd is in, starting from a copy of the user's index so
  unchanged files are not hashed again. It is skipped, with a debug line,
  past 3 s or when the repository's index is over 48 MiB; the turn runs
  either way. The commit's message holds the prompt (up to 4 KiB) and, for
  built-in turns, the chat position `_rustcode/rewind` takes.
- `turn` numbers count checkpoints (1, 2, …), not chat messages, and a kept
  attempt takes the next number like a turn's. The initialize meta carries
  `checkpoints: 2` for `keep` (and `"attempt"` on the list); `1` is the
  version without it, so a client asks before a rewind it cannot undo.
- `list` also answers `"available": bool` (whether the thread's cwd is in a
  git repository); per-thread `checkpoints: false` is in the `session/new` /
  `session/load` answer (`_meta.rustcode.checkpoints` and
  `_meta.rustcode.harness.capabilities.checkpoints`).
- `diff` files carry `old_path` for a rename and `"truncated": true` when the
  patch was cut (256 KiB per file, 2 MiB in all).
- `restore` refuses while the thread runs. It writes back the files the
  checkpoint has that changed, and deletes files that are new since and not
  ignored (with directories that end up empty); ignored files, the index,
  HEAD and the stash are left alone. It answers
  `{ "restored": true, "conversation": "rewound" | "kept" }`: `rewound` only
  for an open built-in thread whose message still matches, otherwise `kept`
  (with `rewind_error` when the rewind was refused). The rewind runs first,
  so a busy chat changes nothing.
- Pruned on thread delete where the engine deletes it
  (`config::delete_session_file`: the TUI and CLI). A client that deletes a
  thread's directory itself leaves its refs; they are ordinary refs under
  `refs/rustcode/checkpoints/<session_id>/`.

## No app attached

The app is the host of the orchestration tools: it asks the user, runs the
call and keeps the retry receipts. A thread with no app attached — a terminal
or `rustcode -p` run, a session owner the gateway started for a paired
machine, or a server thread whose app has closed — still gets the tools, and
the engine answers the ones that need no approval itself
(`rustcode/engine/src/orchestration/local.rs`, #3422). A thread on a paired
machine is served the same way while the app is connected to it: the app
refuses that machine's tool calls, so its connection's `initialize` sends
`_meta.rustcode.engineOrchestration: 1` (while the app's orchestration setting
is on) and that machine's engine attaches its own tools:

| Tool | Without the app |
| --- | --- |
| `list_sessions`, `read_session` | The same thread store the app reads, under the same project gate: `all_projects` and reading another project need the app's "Let agents read threads in other projects" setting, and an Ask-mode thread's read needs the app's approval card, so it is refused. `read_session` renders and pages its turns as the app does. |
| `list_harnesses` | The engine's own `_rustcode/harnesses` snapshot, with the model cap and `model`/`harness` filters. |
| `list_machines` | This computer and the machines in `machines.json`. The app owns the live connections, so each saved route is tested now with a TCP connect to its gateway port (no token is sent, 1.5 s per route, all at once) and the answer says `probed: true`: a machine with a route that answers is `reachable`, else `offline` with a `reason`. Reachable is not connected: acting there still needs the app. |
| `thread_status` | Status, project, worktree and branch from the thread and link records; pull requests and checks are the app's to read, and the answer says so. |
| `wait_session` | The link book the app saves; `needs_user` settles the wait so the caller sees the question. Nothing advances a link the app started while the app is closed, so a wait can time out where an open app would have answered; a link the engine started itself settles when its turn ends. |
| `thread_status` with a `session_id` | The same reach a read needs: a thread in the caller's project, one the caller started, or any thread when "Let agents read threads in other projects" is on (the app's `checkManage`); otherwise `not_allowed`. |
| `start_session`, `fan_out` | The engine starts the thread itself (below), only when the caller runs at Full access. |
| `update_session` on the caller's own thread | Its `status` (settling it), `pinned` and `title`, stored and told to every client; a title the user chose stays, and the answer says `title_kept` (#4094). A read mark, a snooze or another thread needs the app, and then nothing changes. |
| `thread_usage`, `query_data` | This machine's data store through `_rustcode/data/usage` / `_rustcode/data/query`'s readers, the ones `rc usage` and `rc data query` use, under the app's cross-project rule below (#4094). |
| `merge_when_green` | An engine-hosted harness validates the PR against the target thread’s branch and asks through its permission channel. A numbered own-PR merge returns `watching` after approval; the engine waits for CI and delivers the outcome as a follow-up turn. The outcome is also saved as `merge-<number>.json` in the thread folder. With no permission channel, nothing is merged. |
| `interrupt_session` | The engine stops the target's running turn over the loopback, and the engine links that thread works through (and theirs), once each, settled `cancelled` and not reported; the answer says how many (`stopped`). A thread stops a delegate it started at any access, which is how `stop_workflow` and a workflow's timeout end their workers; any other target needs the caller at Full access and in reach (same rule as `thread_status`). (#4381) |
| `message_session` (incl. `steer`) | The engine opens the target thread and runs the message as its next turn (below), only at Full access, and only for a thread the caller reaches (same rule as `thread_status`). |

Any other tool says it needs the app, and names the shell command that answers it where there is one (`rc worktree` for `list_worktrees` and `worktree_status`, `rc data query` for `read_activity`, `gh pr list` for `list_pull_requests`).

`start_session`, `message_session` and `fan_out` open a loopback ACP connection
to the endpoint this same engine published (`run/engine.json`) and send the
same `session/new` and `session/prompt` the app sends
(`rustcode/engine/src/orchestration/local_threads.rs`), so the new thread is an
ordinary engine thread on any harness: it is saved in the store, listed by
`session/list`, announced to every connected client that lists threads
(`_rustcode/threads/created`: the engine announces every `session/new`, whoever
asked for it) and opens in the app later like any other.
The link is written to the same link book the app saves, and the turn that
ends it runs in the engine, so `wait_session` settles it (`done` with the
reply, `cancelled`, or `failed`) with no app to update it. Slots follow the
app's settings (delegates per thread, delegates in total), delegation goes two
levels deep, and `harness`, `model`, `effort`, `account`, `title`, `project`,
`worktree` (default true for a git project) and `standalone` mean what they
mean in the app. A `standalone` thread has no link and nothing comes back.

What it does not do, and says so by name:

- **Access.** With no app there is no card to ask on, so these three proceed
  only when the caller runs at Full access; anything less answers
  `unavailable`: "… was not run. Refused by this thread's access level … To allow it: set the access to Full in the thread's Permissions menu …".
  The new thread runs at Full access too, and any permission request it makes
  is allowed by the engine; a question to the user (`ask_question`) is
  cancelled, not answered in the user's place.
- **Another machine.** A `machine` that is not this computer is refused;
  server-to-server delegation is not built.
- **Attachments.** `message_session` with `attachments` needs the app.
- **A thread open elsewhere.** A thread open in another RustCode process is not
  opened a second time: the answer says to open the app or close it there.
- **Per-thread access.** The engine keeps the access each prompt carries
  (`_meta.rustcode.access`: `ask`, `edits`, `full`) beside the thread
  (`config::save_session_access`), and reads it for the caller and for a
  message's target. `/yolo` in a terminal or
  a paired device writes the same record (on is Full, off is Ask). Only a thread
  no client has prompted since this was kept falls back to its own `/yolo` flag, else Settings › Permissions › Default access (or the project's own default)
  — and so a thread the app narrowed to Ask under a Full default can read as
  Full until its next prompt. A missing or unknown setting reads as Ask.
- **Targets run at their own access.** A `message_session` turn runs at the
  target's access, never above it. A target at Ask is refused ("needs the
  RustCode app open"): nobody is here to approve its tools. At Auto-edit the
  turn runs, and a permission it asks for is denied; at Full it is allowed
  once, never as a standing rule.
- **Messaging rules.** As in the app: a thread cannot message itself, a
  thread above it (a loop) or one another thread is already working with
  (`target_linked`); a follow-up to a thread it already works with takes no
  new slot; delegation is two levels deep. There is no queue without the app:
  a message to a thread that is working is refused as `busy`, unless it
  carries `steer: true`, which joins the running turn (if the steer is not
  taken, nothing is sent as a new message either). `fan_out` takes 2 to 4
  harnesses. Calls that open links check the slots and hold them (a reservation)
  one at a time, and start their threads outside that lock, so parallel calls
  cannot overshoot the limits and one slow harness start blocks no other call.
- **Who owns the link.** A link the engine opens carries `engine: true`, and
  the engine settles it in the store with a write of that link alone
  (`data_store::open_link`, `change_link`), never a read-and-replace of the
  whole book. While its turn runs, the app that attaches does not interrupt it
  (`_rustcode/data/links/load` answers `engineLive`, and `syncLinkBook` skips
  those), and the app's whole-book save cannot replace it or move a counter
  back (`docs/data-store.md`). The app reads the store every few seconds while
  one is active and takes what settled. Each link names the process that opened it (`engineOwner`),
  and that engine stamps it (`engineBeat`) every 10 seconds. A link is running
  if the process holds it in its live set, or if anyone stamped it in the last
  45 seconds — so the app's engine and the background server, which share one
  store, never interrupt each other's links, and `engineLive` lists the links
  running in either. Only a link no engine has stamped for 45 seconds is
  interrupted, by the next reader (the engine at start, any read of the book,
  so `wait_session` and the slot count never see it as working, or the app).
  After a sleep or a clock jump (the wall clock moves further than the
  monotonic one) nothing is swept for 25 seconds, until every engine has
  stamped again. A settled engine link stays in the book even when
  a stale app copy never saw it.

- **Model and effort.** `configure_session` works with no app (issue 4144).
  Without `model` or `effort` it reads the thread's harness, access, model and
  effort from the engine's records, with no approval. A change opens the thread
  over the same loopback (`session/load`) and sends the
  `session/set_config_option` the app's pickers send, for the built-in harness
  and for external ones, so it takes effect exactly as a pick in the app does
  (an idle thread runs its next turn on it). Values are checked against the model and
  effort choices the thread itself lists (an exact value, else one value or
  name that matches regardless of case); anything else is refused as
  `invalid` with the choices. Its own thread needs no approval; another
  thread needs the caller at Full access, and reach follows the thread tools'
  ("Let agents read threads in other projects" for another project). A thread
  open in another RustCode process is refused. From a shell,
  `rc threads configure <id> [--model] [--effort]` does the same through the
  running server.

Other management and merge tools (`transfer_session`,
`merge_when_green`, `cleanup_worktree`, `handoff_worktree` and the rest) still
need the app: with no app they are listed, and a call answers `{"error": {"code": "unavailable", "message": "…
needs the RustCode app open to approve and run it …"}}` instead of "unknown
tool".

The app stays first whenever one is attached, including by reconnecting to a
running server. A thread registered locally keeps its running
`mcp-orchestrator` and its token when an app loads it: only the hub's client
is swapped, in place. A call made while the app is between connections falls
back to the same reads; it is only used when no connected client hosts the
call.
Retry receipts are kept in memory for the life of the process, keyed by the
caller and `client_request_id`, so a retry under the same key and arguments
returns the first answer (marked `replayed`) and the same key with another
call or other arguments is refused.

## Orchestration tools v2

Built (`rustcode/engine/src/orchestration.rs`). Offered to root coding turns
while the client advertises `_meta.rustcode.orchestration >= 2` (and
delegation is on, as in M1). M1 clients send `1` and get exactly the M1
tools, descriptions and prompt hint; a version 2 call from a version 1
session (a made-up one) is refused in the engine and nothing is sent. Plan
mode and subagents never get any of them. Each call is forwarded as today:
`_rustcode/orchestration` `{ "tool": <name>, "args": {...}, "sessionId": <calling session>, "callId": <the engine's name for this call> }`, plus `clientRequestId` and `argsHash` when the call carries a retry key (see [Retrying a call](#retrying-a-call)).

The engine drops a call when the harness stops waiting for it (its own tool
timeout, a cancel, the MCP server closing). It then sends the client
`_rustcode/orchestration/cancelled` `{ sessionId, callId }`, and the client ends
that call where it is: a `wait_session` releases its links without marking
anything heard — an answer the wait had already sent is handed back to the
ordinary wake, since the engine threw it away unread — so nothing is lost and
nothing arrives twice. A harness whose drop the engine never sees has a second
signal: the caller's own `wait_session` row ends in the app's transcript, and
the wait is released the same way.

| Tool | Args | Answer |
| --- | --- | --- |
| `list_sessions` | M1 + `all_projects?: bool` | M1 + `harness`, `status`, `worktree`, and `project` with `all_projects` |
| `read_session` | `{ session_id, last_turns?: 1..10, offset?: bytes }` (default 3 turns, offset 0) | `{ session_id, title, status, project, offset, text, next_offset?, complete }`: the rendered answer as text, one page at a time (16 KiB); when `next_offset` is present, pass it as `offset` for the rest. Pages join with nothing lost or repeated, cut on a UTF-8 character boundary. Any project's thread |

| `start_session` | `{ prompt, title?, harness?, model?, effort?, account? (v5), worktree?: bool, project?: path, client_request_id? }` | `{ session_id, link_id, harness, account?, access, model?, effort?, links_left, replayed? }` — `links_left` is the smaller of this thread's room and the app's total — the client asks the user once, creates the thread (in a new worktree when `worktree: true`, default true for a git project), sends `prompt` as its first message. `harness` must be installed, on and signed in, `model` one the harness lists (a missing provider prefix is filled in when only one model fits), and `account` a named login that harness's `list_harnesses` entry lists; otherwise nothing starts and the error names the usable harnesses, the closest models or the accounts it does have. Without `account` the child runs on the caller's own account when it stays on the same harness, else on the login a new thread would start on. The answer reports the access, account, model and effort the thread actually runs, and the approval card shows harness · account name (id) · model · effort |
| `message_session` | M1 + `client_request_id?`, `attachments?: [absolute path]` and `return_to?: "me" \| "none"` (v17, default `none`) | A one-way message creates no link and no reply. `return_to: "me"` returns a `link_id`, puts the sender in Waiting and delivers the reply. Sender and link IDs travel in prompt metadata. Attachments must be absolute paths inside the caller's project or worktree, at most 10 files of 5 MB each. |
| `wait_session` (a settled link whose child still works) | — | answers that link as `state: "working"` with `turns`, `last_tool` and `idle_ms`, and keeps waiting: the answer it would carry is not the child's last |
| `wait_session` | M1 (`link_id` / `link_ids`) | M1 + `status`, `files_changed`, and per link `turns`, `last_tool` and `idle_ms` (how long the child has done nothing) so a timeout says whether it thinks or is stuck; a timeout also carries `status: "timeout"`, `waited_until` and a note that a wake will come. With no `timeout_ms` a wait lasts 20 minutes: it returns as soon as a link finishes, and each wait that ends with nothing done is another request that resends the caller's whole context. An answer cut at 8 KiB carries `answer_truncated: true` and the `session_id`, whose `read_session` has the rest |
| `fan_out` | `{ prompt, harnesses: [{ harness, model?, effort?, account? (v5) }] (2..4), title?, client_request_id? }` | `{ links: [{ session_id, link_id, harness, account?, access, model?, effort? } \| { harness, error }], fan_out_id, links_left, replayed? }` — one worktree thread per harness, same prompt, each checked like `start_session`; the user compares results in the app |

Checked in the engine before anything is sent (`validate`): `prompt` and
`message` are required and at most 32 KiB; `title` at most 200 characters;
`harness`, `model`, `effort` non-empty strings when given; `account` is the
same but only a version 5 client may send it (below); `worktree` a boolean;
`project` an absolute path; `offset` a whole number of bytes; `fan_out` takes
2 to 4 entries, each with a `harness`, and no entry twice (the same harness on
two models, or on two named accounts, is fine); `client_request_id`, when
given, is 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`
(see [Retrying a call](#retrying-a-call)). The engine waits for the
client's answer 15 min for `start_session` and `fan_out` (approval, worktrees,
harness start),
`timeout_ms` + 30 s for `wait_session`, and 10 min otherwise.

A blocking call never outlives its cap. `wait_session` and `merge_when_green`
wait at most 25 minutes per call: a longer `timeout_ms` is cut to that, not
refused, and the descriptions tell the model to call again to keep waiting. An
MCP client aborts a call that sends neither an answer nor progress (Claude Code
did after about 1950 s: `sent no response or progress for 1956s; aborting`), so
while any call is pending, `rc mcp-orchestrator` sends
`notifications/progress` `{ progressToken, progress, message }` every 30 s when
the `tools/call` carried `params._meta.progressToken` (`progress` rises with
each one; nothing is sent for a call answered sooner, and none after its
result). The server also bounds the wait itself: if the app has not answered
`timeout_ms` + 5 s after a `wait_session` began (a slow or suspended app, a
machine that slept; the check also reads the wall clock, which the runtime's
timers do not follow during sleep), it answers `{ status: "timeout", links: [],
note }` on its own and drops the forwarded call, which ends the wait in the
app. `merge_when_green` gets `{ state: "pending", merged: false, detail }` at
`timeout_ms` + 3 min, the engine's own deadline for it.

A dropped `merge_when_green` never merges afterwards. The client tracks it by
`callId`: a drop while the approval card is up takes that card away (a late
click changes nothing), and a drop while the engine waits for checks sends
`_rustcode/pulls/merge/cancel` `{ mergeId }` (the merge request carries the same
id as `mergeId`), which ends the loop with a `cancelled` error before
`gh pr merge` starts. The deadline check reads `CLOCK_MONOTONIC` on macOS and
`CLOCK_BOOTTIME` on Linux, which keep counting through sleep, and a reading that
went backwards counts as the deadline passed. The client bounds
an answer: `wait_session` at 8 KiB (with `answer_truncated`), `read_session`
at a 16 KiB page (with `next_offset`).

The version 2 prompt hint replaces the M1 one (about 110 tokens, tested), and
it says what the tools make a thread: one started with `start_session` or
`fan_out` is a delegate of the caller, shown nested under it, so it gets a
whole task, while a quick read-only lookup belongs to the harness's own
subagents.

Delegates inherit neither the caller's conversation nor its local
instructions. Repeat the repository rules that apply, the acceptance criteria
and any file:line pointers in the prompt, and tell the delegate to read
`AGENTS.md`. Never rebase a delegated branch: merge `origin/main` with
`--no-edit`, and pass `-m` to commits rather than expecting an editor. A
delegated shell has no TTY and no default timeout, so a command that waits for
input, or a one-off script whose timers keep it alive, holds the turn until
someone interrupts it: make scripts exit and bound anything that can block with
`timeout`, using a longer explicit limit for a known long check. A command that
timed out leaves the worktree mid-state, so inspect it before rerunning.

Rules (enforced by the client, as M1): same project unless `project` is given
and the user approves it, or `all_projects` reads it (see the v3 note below);
at most 8 delegates working for one thread at once by default, set to 2 to 32
in Settings › Delegation, and at most 16 delegates running at once across this app
instance, set to 2 to 64 (a `busy` refusal names the limit it hit and the
current count, says `links_left` and that `wait_session` on one comes first).
The CLI and TUI start no delegates, so the total is one app's own. A message
to a thread it already works with is a follow-up: it queues on that thread and
takes no slot, though its link is still created and waitable. Delegation
goes two levels deep — a top-level thread may start children, and they may
start grandchildren, while a thread at that depth is refused with the limit in
the reason (`MAX_DEPTH` in `state/orchestration.ts`); both limits count live
delegates at every depth and free a slot as soon as one finishes; a message
that would close a loop — to a thread that already works for the caller,
directly or further up — is refused; the user can stop any link;
nothing starts without the user's approval (*Allow for This Thread* / *Allow
Once* / *Don't Allow*). A delegated thread's login is never chosen silently when
the agent named one: an `account` that harness does not list is refused with
the ids it does list, and an ambiguous one is refused with the ids it matches
instead of picking one. The approval card names the login's display name and
id. `fan_out` refuses two entries that resolve to the same harness, model,
effort and login, however they were spelled. `account` and the answers'
`account` are version 5 only: an older client is not shown the field, and the
engine refuses one it sends rather than letting that app ignore it (see
[Orchestration tools v5](#orchestration-tools-v5)).

### Retrying a call

An agent's `start_session`, `message_session` or `fan_out` can time out at the
MCP layer after the app already started the thread or delivered the message,
and a blind retry starts or delivers a second time. Those three tools take an
optional `client_request_id`: a key the caller picks, which makes the call safe
to repeat.

- Same key, same tool, same arguments: the call is not made again. The app
  answers with the result it recorded the first time, plus `replayed: true`, so
  the retry gets the same `session_id` and `link_id` as the original.
- Same key, another tool or other arguments: refused with
  `client_request_id reused with different arguments`. Nothing is started or
  sent; the model should use a new key for a different call.
- No key: exactly the behaviour above, unchanged.
- A second copy of the same call while the first is still running (the user
  has not answered the card yet) waits for the first and answers with its
  result, marked `replayed`, instead of asking the user twice.
- Only a call that succeeded is recorded, so a refusal or a failure leaves
  nothing behind and a corrected call under the same key runs.

The check happens in the app **before** it acts and the receipt is written
**right after** the call succeeds, before the answer goes back — which is what
makes it work when the answer is what got lost. Receipts live in the engine's
data store (`command_receipts` in `docs/data-store.md`), so they survive an app
restart: a key is usable for 7 days and the store keeps the newest 10,000. The
engine forwards `clientRequestId` and an `argsHash` (sha256 of the tool and the
call's arguments, keys sorted, so a reordered retry matches) with the request;
the app asks `_rustcode/data/receipts/get`
(`rustcode/engine/src/acp/data.rs`) and writes `_rustcode/data/receipts/put`.
Nothing about the prompt or message is stored: only the tool, the hash and the
answer. Keys are scoped to the calling thread, so two threads may use the same
one.

The field is additive and needs no new orchestration version: an app that does
not know receipts ignores it, and such a retry behaves as it did before. The
dropped-call errors the engine returns say whether the call carried a key.

### A delegated thread's access

A thread started by an agent runs at `effectiveMode(parentAccess, defaultAccess)`
(`state/permissions.ts`): the lower of the access of the thread that started it
and Settings › Permissions › Default access (or the project's own default), which is what a new thread would get
anyway. So a thread at Ask or Auto-edit never hands out Full access, whatever
the default is, and the cap holds at every depth — a grandchild is capped by its
own parent, which is already capped by the thread above it. The app sets it
before the child's first turn (`newThread` in `state/host.ts`), and it is stored
for that thread like the composer's own choice, so changing the default later
does not move it.

- The approval card says the access the new thread will run at, and
  `start_session` / `fan_out` answer with `access`, so an agent is not misled
  about what it started. `configure_session` reports it and never changes it.
- A person can still raise a child above its parent in that child's own
  composer (the shield under its message box): that is the user's explicit
  choice, not an agent asking for more. Lowering a parent later leaves the
  children it already started as they were — the grant was made when they
  started, as with every other grant in the link book.

### Delegate presets

A preset is a named set of `start_session` / `fan_out` arguments the user keeps
in Settings › Delegation › Delegate presets (#3391), so an orchestrator does not
restate the harness, model, effort, account, access, worktree and the same
boilerplate instructions in every call. They are the `delegate-presets` server
setting (`acp/settings.rs`), a list of
`{ name, harness?, model?, effort?, account?, access?, worktree?, instructions? }`,
empty by default, edited per machine or on all of them like any other server
setting (`ui/DelegatePresets.tsx`, `state/delegatePresets.ts`).

- `start_session` takes `preset`; each `fan_out` entry takes `preset` for its
  harness, model, effort and account, and a top-level `fan_out` `preset` gives
  the shared prompt's instructions and the access (every `fan_out` thread has
  its own worktree anyway).
- The engine expands the name before the call is forwarded to the app or
  answered with no app attached (`orchestration/presets.rs`, called from
  `orchestration::execute` and the hub), so every client version sees ordinary
  arguments, and checks the result like any other call.
- An argument the call passes itself (non-empty) wins over the preset's. The
  preset's `instructions` go before the prompt, with a blank line between.
- An unknown name is an `InvalidArguments` error that lists the saved names;
  nothing is sent. Names match without regard to case.
- `access` (`ask`, `edits` or `full`, also a plain argument now) only lowers
  what the thread gets: the app takes the lower of it and the access above
  (`narrowed` in `state/host.ts`).
- `list_harnesses` ends with the saved presets, by name and what each sets, so
  an agent learns what it can pass.

### Switching a delegate at a limit

By default a delegate that stops on a subscription limit waits for the reset
and carries on (Settings › General › Continue threads on their own,
`state/limitResume.ts`). With the opt-in `limit-fallback` server setting
(Settings › Delegation › Switch a delegate at a limit, #3392) it instead goes on
at once on the other provider, at the same tier, from a table the user keeps.

- The table is the `limit-fallback-map` server setting, a list of
  `{ from: { harness, model? }, to: { harness, model?, effort?, account? } }`,
  empty by default. A row's `from.model` matches part of the thread's model id or
  name, without regard to case, and beats a row for the harness alone; the
  harnesses of a row must differ (moving between the user's own accounts of one
  harness stays manual). The reading and checking live in
  `state/limitFallback.ts`.
- Only a plan limit, not an overload or a network stop, and only a delegate
  (a thread another one drives, that the user has not written in) on this
  computer. The thread must have a row for what it ran on, and the target must
  be an installed harness; otherwise it waits for the reset as before.
- The app does it as `transfer_session` does, with `_rustcode/session/harness`
  and the mapped model, effort and account (the target harness's usual account
  when the row names none), then sends the thread the turn's continuation. The
  links the stop settled are reopened and answered by that turn, exactly as
  after a reset (`switchOnLimit` in `state/store.ts`). A thread never goes back
  to a harness it already left on a limit, so two providers at their limits do
  not trade it; the one it ends on waits for its reset.
- The thread shows the harness divider the engine writes and a notice, “Moved to
  Codex · gpt-5.5 because Claude Code hit its usage limit.”, and the engine
  records a `thread.limit_switch` event (`from_harness`, `from_model`,
  `to_harness`, `to_model`, `reason`) that `read_activity` returns
  (`docs/data-store.md`). `_rustcode/session/harness` takes the optional
  `reason: "limit"` for it.

### Forks and side chats

The parent record carries a `relationship`: `delegate` (an agent started the
thread), `fork` (the user copied the conversation) or `side_chat` (a question
asked beside the parent). A record from before the field has none and is a
delegate. `session/new` takes it in `_meta.rustcode.relationship` beside
`.parent` (a delegate when absent or unknown), `/fork` records `fork` itself,
and `session/list` returns it in `_meta.rustcode.parent.relationship`. Only a
delegate belongs to orchestration: the reach rules (`startedBy`), the
auto-compaction guard and the Statistics roll-up (`threads.parent_id`) ignore
forks and side chats, which are the user's own threads with their own cost.

The app nests both under the parent like a delegate, with a fork or
message glyph, and lists them as indented rows under it. Writing in a fork
makes it a row of its own, as for a delegate; a side chat stays under its
parent. The parent's transcript draws `Forked to ‹title›` and `Side chat
‹title›` lines and the fork's header says `Forked from ‹title›`, all read from
the recorded parents (`state/branches.ts`), so they survive a reload and the
parent's history stores nothing. "Ask in a side chat" on a reply opens the
new thread in the right panel's Thread tab (`openSideChat` in
`state/store.ts`): same harness, model, effort and folder, no worktree, the
reply quoted in a field of its own. Closing the panel keeps the thread.

### A delegated thread's place in the sidebar

A thread an agent started is never a stray top-level row. The parent is kept in
the child's own `metadata.json` (`parent` in `rustcode-session`, written at
`session/new` from `_meta.rustcode.parent`), so pruning the link book's oldest
finished links (`prune` in `state/orchestration.ts`) cannot forget it.
`topLevel` (`apps/desktop/src/state/topLevel.ts`) picks one of two places:
*nested* under a parent that exists, with no row of its own (the parent's row
shows the ones still working or waiting on you as a stack of marks,
`ui/AgentStack.tsx`); or *shown* where it would be anyway, which is what a
child whose parent is gone from the app entirely gets — with no parent row to
sit under anywhere, hiding it would take it out of the app. Nesting is resolved
against every session, not the filtered list: a project filter or a search
changes what is drawn, never who a thread belongs to, so neither can turn a
delegate into a top-level row. While the user has a delegated thread open it is
drawn as an indented row, with a subtle tree line, directly under its parent's
row (and the threads between it and its nearest row of its own); navigating away
folds that row out again and leaves the child in the parent's stack of marks.
If the parent sits in the Settled shelf, the shelf opens and its slice grows far
enough to show the row the child hangs under. A search still lists every match,
including delegates, and each such row says `in <parent title>` instead of
un-nesting the tree. The same
record is on the row `session/new` adds to the list, so a thread being spawned
is nested from its first frame instead of showing as a row of its own until the
engine lists it. The user's own actions win: a
pinned child stays in Pinned, and one the user sent a message to is a row of its
own — a message a person typed, not a wake, a restart resume, a link or the turn
that continues after a usage limit (`userTypedPrompt`).
Threads started before the record existed are classified once, before
the first session list, from the first message's `From thread “…” (agent):`
heading, with a surviving `thread_links` row for the parent's id when there is
one (`rustcode/engine/src/threads/parent.rs`).

### Who sent a message

A message another thread delivers and the wake a parent gets are `user`
messages in the receiving thread's transcript, told apart by their text alone:
`delivered` starts one with `From thread “<title>” (agent):`, `wakeMessage`
ends one with `<!-- rustcode:wake -->`, and the continue prompt after a
compaction ends with `<!-- rustcode:continued -->`. The text is what every
harness keeps, so it is the record. The engine reads it back in one place
(`rustcode/engine/src/message_origin.rs`) for clients that did not write it:

- The remote protocol sends `origin` on each `user` message of a snapshot or a
  history page and on `turn_started` (`docs/remote-protocol/README.md` › "Who
  sent a message"), so the phone draws a delegate's report as a notice.
- ACP carries the same in `_meta.rustcode.origin` on a `user_message_chunk`
  the engine builds from a whole message: the built-in harness's history
  replay, the prompt a client that loads mid-turn is sent, and the echo of one
  client's prompt to the session's other clients.
  `{"kind": "delegate", "threads": [{"sessionId": "…", "title": "…", "status": "done", "linkId": "…"}]}`,
  with `kind` one of `user`, `agent`, `delegate` or `system`. A chunk an
  external harness replays itself has no `_meta`, and the app reads the text
  there, as it does today (`isWakeMessage` in `state/thread.ts`).

The wake's lines are the contract the engine parses: one
`- link_id <id> · <state> · “<title>” · … · session <thread id>` per delegate
(`linkLine` in `state/orchestration.ts`), with a delegate's answer indented
under it. Change them together with `message_origin.rs` and its tests.

### A link's events

Each link keeps a short list of what happened to it (`LinkEvent` in
`apps/desktop/src/state/orchestration.ts`): the thread started on a harness and
model, the message sent, the turn it began, the question it asked the user, the
answer with the time it worked, the failure, a stop or a restart's interruption,
and a merge or a cleanup of its branch. The list is written where the link's
state changes — `addLink`, `updateLink`, `waitStarted` / `waitEnded`,
`linksFinished`, `interruptActive`, `failQueuedLinks`, and `noteLinkEvent` after
`merge_when_green` / `cleanup_worktree` — so a link settled by one path reads
the same as one settled by another. It is saved with the book (the data store
and the local copy), merged between two windows by `kind@at`, and bounded to
the last 12 (`MAX_LINK_EVENTS`), so a long-lived link does not grow its saved
row.

The strip above the composer — and the same row in the details tree and the
Agents panel — shows the last event as its status word instead of the state's
(`linkStatusText`): `Started`, `Message sent`, `Asked you`, `Answered`,
`Failed`, `Stopped`, `Merged`. Its hover tip lists the events oldest first,
each with how long ago it happened (`relativeAge`); a link saved before the
list existed keeps its state word. A wait reads `Asked you` while its child
waits on the user, whatever the link's own state says. Clicking the row still
opens the child.

A delegation that starts or answers is also a row in the parent's transcript,
not only a chip: the threads a turn started read as one row (or a group card)
once they settle (`StartedThreadsRow`), and a finish or a question the app woke
the parent for is a divider row (`WakeRow`), both derived from the history, so
they survive a reload. The strip is the live place until then and does not draw
the same thread twice.

## Waking a parent thread

Built in the app (`apps/desktop/src/state/host.ts`, rules in
`state/orchestration.ts`). With no app that hosts orchestration connected to
the engine, the engine wakes a parent for the links it ran itself
(`engine: true`) and the workflow runs it drove
(`orchestration/local_wake.rs`, #4382): finished and failed links are
gathered per parent for `wake-batch-seconds` from the first, claimed with
`notifiedAt` so an app that attaches later does not repeat them, and told in
one turn shaped like the app's (*Delegate finished: …*), after the parent's
current turn. A parent at Ask access is not woken that way. Stall notices
and questions stay the app's. A thread that starts or messages others is told when
they finish or ask, instead of having to poll with sleeps.

- **Batched (issue 3649).** Every wake is a model turn that resends the
  parent's whole context, and one wake per finished delegate was about a fifth
  of all reported spend. So wakes are merged: the parent hears nothing until the
  *oldest* unreported finish or stall of its delegates is `wake-batch-seconds`
  old (default **60**, Settings › Harnesses › Delegation › *Merge delegate wakes
  within*, 0 to 600; 0 is off), and then one turn lists every delegate that
  finished, failed or stalled in that window, each with its answer summary. The
  window runs from the first event, not from the last, so a steady trickle
  cannot hold a wake back forever, and an event after the flush starts the next
  window. A delegate that **asks the user** is never held: it goes at once and
  takes whatever else is waiting along. A busy parent still gets one queued row
  that later wakes fold into (`queueWake`). A stall is announced once per
  silence: the mark is the activity timestamp it covered (`stallNotifiedFor`),
  so it repeats only after the delegate showed new activity and went quiet
  again, and a delegate that finished inside the window is reported as
  finished, not as stalled. The silence that counts is still
  `STALL_NOTICE_MS` (10 minutes). The app cannot tell a stalled turn from a
  child process that is still running a long command, so no stall is withheld on
  that ground; that signal belongs to issue 3650. Each wake the engine sees is
  recorded as a `thread.wake` event with the delegate counts
  (`docs/data-store.md`), and its tokens and cost are on that turn's `turns`
  row. The rules are pure (`wakesDue`, `nextWakeAt` in `state/orchestration.ts`,
  `batchMs` on `WakeContext`) and tested there.
- **Done or failed.** When every link under a parent has settled, the parent
  gets one message in a turn of its own (with the window off). While any of its
  links is still running, a settled child waits in a coalescing window of 3 s
  (`WAKE_COALESCE_MS`) for its siblings, so a fan-out that finishes together is
  one message. A settled child is reported only when its own subtree is quiet:
  no link of its is active, none of its own children waits to be reported to
  it, and no turn of it runs (`quietTree` in `state/orchestration.ts`). A
  middle thread that ended its turn after starting a leaf has *not* finished
  for its parent then — its answer was "I started it" — so the parent waits
  through the leaf's result and the wake turn that follows, and is told the
  middle's **latest** answer: a settled, not-yet-reported link takes the answer
  and `settledAt` of each later turn of its target (`restateLinks`). The message
  names each delegate: `link_id`, status, title, harness, how long it worked,
  its `session`, files changed, how long ago, and its answer cut to 1 KiB each
  (`WAKE_ANSWER_CHARS`); a link that settled without one (its reply's rows
  reached the app a moment later) is completed from the child's last reply
  before anyone reads it, and a later turn
  that answers nothing never erases an answer; it says
  the rest is in `read_session` on the child's session or `wait_session` on a
  `link_id`, and that the message is the notification. A child that was
  stopped, or interrupted and left interrupted, is no result to wait for:
  nothing ever reports it, so it does not hold its parent back.
- **No progress.** A child whose turn runs but that has shown nothing for 10
  min (`STALL_NOTICE_MS`) wakes its parent once per silence. The processes the
  child's harness started count as progress: while the turn runs, the engine
  samples its process tree every 30 s (`harness/child_activity.rs`) and sends
  `_rustcode/session/childActivity` `{ sessionId, processes, cpuMs, busiest?,
  activeAgoMs? }` (capability `childActivity`). A tree that added at least
  500 ms of CPU between two samples is active, and its time resets the stall
  timer like a line of output, so a `cargo test` that compiles for half an hour
  is no stall. The notice names the last tool and its command, and when child
  processes exist, how many, the busiest, and the CPU they used in all. `wait_session`'s
  `idle_ms` and `stalled` read the same activity. The built-in harness runs its
  commands in-process and sends no sample.
- **A delegate on another machine whose channel goes.** The prompt request that
  ran a remote turn dies with its machine's connection; the turn there does
  not. Nothing is settled from the rows that had arrived — a half-written
  answer is not an answer — so the links keep working and the machine is asked
  how the thread ended once its channel is back (`state/store.ts`
  `lostTurn`): a turn still running there is followed, and its rows and answer
  are read through a reload of the thread (`openThread`'s replay) when the
  machine reports it stopped; a thread that is idle settles `done` with its
  last turn's answer, or `failed` with the error it ended in. A machine that
  stays unreachable for two minutes (`LOST_MACHINE_MS`) fails the links with
  `MACHINE_LOST_TURN`, the sentence the thread's own row carries. A `Failed`
  row is the turn's own failure, never a channel that blinked.
- **A thread a machine has not listed yet.** `session/new` answers at once,
  while that machine's own `session/list` lists the thread only from its next
  read. A list read from before it is not news that it is gone: a thread this
  window made is kept listed until its machine lists it (`state/store.ts`
  `justMade`, `mergeMachineLists`), and `wait_session` fails a working link as
  `That thread is gone.` only when no project lists it **and** the app holds no
  copy of the thread. A wrong `Failed` here carried the answer as its preview
  and no reason anywhere (issue 3523). A failure says why wherever it is read:
  `link.error` is in `wait_session`'s answer, in the chip's line under its
  state, and in the `Failed` event the hover card lists.
- **After a restart.** A restart resumes the threads it cut off
  (`state/store.ts` `resumeInterrupted`), and the resume is what answers the
  links the quit severed: it is tied to that one turn, never to a turn that
  merely happens later. As the resume turn starts, each interrupted link to
  that thread goes back to `working` with its clock, its wait and a `resumedAt`
  mark reset from the resume (`host.ts` `linksResumed`), and the turn carries
  the links, so the ordinary link path settles them when it ends
  (`linksFinished`) — the parent that was waiting reads the answer in a wake,
  and the time it says the branch worked is the time after the restart, not
  the time before the quit. Several links one resume turn answers settle in one
  write to the book and one wake tick, so a parent hears about them in one
  message that says each was *resumed after a restart* (`orchestration.ts`
  `linkLine`). A user's own turn in the child never settles an interrupted
  link; one whose message the quit caught still queued is no resume's (its row
  is read back and run on its own, see *Across a restart*). A thread whose own
  turn outlived the window takes the resume behind it as a queued row, which
  starts a turn that does carry the links, and at most 8 resumes are started.
  A resumed turn the user stops is a stopped link, and reports nothing.
- **Waiting on the user.** A child that goes `needs_user` (an approval or a
  question) is reported the same way, once per pending request (its rpc id):
  the parent is told to use `list_pending_requests`, and that only the user
  answers an approval unless the parent answers it itself with v10's
  `answer_request` (below). The user sees the same card in
  the child's chat and at the foot of the parent's transcript, and answers it
  in either place.
- **Not twice.** Each link is marked in the link book (`notifiedAt`,
  `askedRequest`), which now lives in the data store (`docs/data-store.md`),
  so a restart does not deliver it again. A queued row is guarded the same
  way on its own: the id of a row that left a loaded thread's queue is kept as
  spent in app storage, so a queue read back after a restart holds nothing that
  was already sent (see *Across a restart* below). A parent blocked in `wait_session`
  on that link already has the answer — the wait marks it heard — and is not
  sent a second copy. That hold lasts only while the turn that asked runs: a
  wait whose turn ended (the user stopped it, or the harness dropped the call)
  stops at its next poll and marks nothing, so the result still comes as a wake
  instead of being answered into a turn nobody reads. A thread that is itself a child is woken the same way a
  top-level parent is: its children's results are its to read, and its own
  parent hears about it when its own subtree is quiet, not before. A wake turn
  carries no link, so being woken never settles the woken thread in its
  parent's book while that turn runs. A link that was already reported and whose
  target then answers again is reported a second time only when that turn was
  started by the wake from the target's own child — once, marked by
  `answerChangedAt`, so nothing loops and a user's own turn in the child does
  not wake the parent again. A parent whose thread is gone is dropped, and the
  link is marked so a thread reopened under the same id cannot be woken for old
  work.
- **Stopping takes the tree.** Stopping a thread — `interrupt_session`, or the
  user's own stop — also stops the links it is working through, and theirs, once
  each; the tool's answer says how many (`stopped`). A normal finish does not
  cascade: the children keep running and are woken into the thread that started
  them.
- **No loops.** A wake is a message from the app, not a delegation: it creates
  no link and grants nothing, and waking a parent does not in turn wake anyone.
  A wake turn that starts new children is ordinary work and its own completion
  is reported when it settles.
- **Delivery.** If the parent is idle the wake starts a turn at once. While it
  is running, a child that **needs the user** (an approval or a question) is
  steered into that running turn when its harness takes a live steer that leaves
  its tools running — Codex, and an ACP agent that advertised
  `_session/steering` — by the same rule a typed ⌘⏎ message follows
  (`sendDecision` / `wakeDelivery` in `apps/desktop/src/state/queue.ts`, read in
  `state/host.ts` `sendWake`): the parent sees the request now, no tool call is
  interrupted and no turn is stopped. Its links are marked heard once the engine
  takes the steer, exactly as a queued row's marks are written when its turn
  starts. Where the harness takes no live steer, a steer would have to stop the
  turn (`interrupt_restart`) or there is none (`queue`), the wake is **queued**
  behind the turn as a typed message is — a child's notice never takes a
  parent's tool calls down. A turn that waits on the user reads no steer on the
  built-in harness (`while_awaiting_user`), and it stays queued there too. A
  **completion** still waits for the next turn, so a busy parent is not steered
  by every finished grandchild.
- **Across a restart.** A queue is the app's memory, so what waits in one is
  kept in app storage per thread id (`state/queues.ts`, `state/host.ts`): the
  id, text, attachments, kind (`user` or `wake`), order and `created_at` of
  every row, written as the queue changes and read back when a thread is opened
  again. A thread that kept a queue is opened at start-up and, once idle, its
  head starts a turn (`resumeQueue`), so a message or a child's result queued
  before a quit, a crash or an update is not left sitting in storage. An id that
  left a loaded thread's queue was sent or dropped, and is recorded as spent: a
  restart never delivers it twice. A wake row whose links the parent already
  heard — the marks were written and the queue was not — is dropped when the
  queue is read back (`wakeStillOwed`), and one whose links another waiting row
  already reports is not added beside it. Edit, remove and send now work on a
  restored row as on any other. Settings' *Threads can start and message other
  threads* turns the waking half off with the rest of orchestration; the queue
  itself is kept either way.
- **In the transcript** a wake turn is a quiet divider row built from the
  message, not a message that reads as the user's own. Its first line names the
  delegate ("Delegate finished: Fix composer focus") and its detail lines add
  the harness and how long it worked; the row shows all of it. Several
  delegates show up to three harness marks, their titles and the longest worked
  time. A wake steered into a running turn is a steer row there, which says the
  turn reads it after its current step.

## Live delegate status and `status` (issue 3651)

An orchestrator thread (one with delegates) shows where they stand without a
model turn:

- **The panel.** While any delegate works or waits on the user, a panel is
  pinned above the composer (`ui/DelegateStatus.tsx`, mounted in `ChatView`),
  with a header line (`Status · 2 working · 1 needs you`) that folds it. Each
  delegate is a row: its state and, while it works, how long it has shown
  nothing (`active`, `idle 2m 5s`), then its last tool, model and account,
  branch, and pull request number with its checks (`#3649 · checks passing`,
  `· 2 failing`, `· 3 pending`, `· merged`). Clicking a row opens that thread.
  Everything but the pull request is read from the app's own state every two
  seconds; the pull request is the same read `thread_status` makes
  (`readDelegatePull` in `state/host.ts`, `_rustcode/pulls/state`), shared and
  kept for 30 s, repeated every 25 s while the panel is open and the window is
  visible, and skipped for a delegate outside a worktree.
- **`/status`.** Typing `/status` alone in a thread with delegates adds a
  *Status* card to the transcript, marked **Local reply · no model turn**. When
  the harness answers `/status` as a report, that report still opens in its
  panel above the composer; otherwise the message goes into the transcript
  with the card and nothing is sent to the harness. The card carries the same
  rows as the panel and fills in the pull requests as they arrive. A plain
  `status` is a message for the model, and `/status` in a thread with no
  delegates goes to the harness as before. The card is the app's, not the
  thread's: it is not stored by the engine, so a reload drops it. The matcher
  and the rows are pure (`state/delegateStatus.ts`).

## Orchestration tools v3

Built. Clients advertising `_meta.rustcode.orchestration >= 3` also get these,
so an agent can see what can run, find threads and manage them. Forwarded and
validated like the others; the client carries them out (`state/host.ts`).

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `list_harnesses` | `{ harness?, model? }` | `{ current, harnesses: [{ id, name, available, reason?, usage?, accounts? (v5), efforts?, models?, omitted_models?, filter? }] }`, at most 12 models each (50 with `model`): each harness leads with the model a new thread on it starts with, then the models this project's threads used recently, then its own order, and `omitted_models` counts the rest (`filter` says to pass `model` for them, or that nothing matched); `efforts` sits once on the harness when every listed model shares them, else on each model. `harness` (an id, else a display name; a name several harnesses share is refused, naming their ids) narrows to one harness, `model` a case-insensitive substring of a model id or name and lists every match. `accounts` is `[{ id, name, auth, signed_out?, usage? }]` for a harness with named logins, where `signed_out` is what the plan read found (and what makes naming it fail), `usage` is a login's plan windows (below), and `current` names the harness, account, model and effort this thread runs on | None |
| `search_sessions` | `{ query, all_projects? }` | `{ sessions: [{ session_id, title, status, project?, snippet? }] }`: this project, or every project with `all_projects`, title and full text, at most 30 | None |
| `list_worktrees` | `{ all_projects? }` | `{ worktrees: [{ session_id, title, project?, branch, path }] }`: this project, or every project with `all_projects` | None |
| `update_session` | `{ session_id?, title?, pinned?, unread?, status?, snoozed_until? }` (`active`, `review`, `settled`; `1h`, `evening`, `tomorrow`, `next_week`, an ISO 8601 time, or `null` to wake). `unread` is two-way: `true` marks it unread, `false` marks it read | `{ session_id, title, pinned, status, snoozed_until, title_kept? }`; `title_kept` when the caller renamed its own thread and the user had named it (the title stays) | Own thread none. Another: asked, allowed by Auto-edit and Full access |
| `interrupt_session` | `{ session_id }` | `{ session_id, interrupted, stopped, status? }`, with `stopped` the links under it that stopped too; a thread cannot stop itself | Asked, allowed by Full access |
| `configure_session` | `{ session_id?, model?, effort? }` | `{ session_id, harness, access, model?, effort? }`; no `model` or `effort` only reads. A value the thread does not list is refused with its choices | Reading and its own thread none. Another: asked, allowed by Full access (with no app: Full access, no card) |
| `transfer_session` | `{ session_id, harness, account?, model? }` (`account` and `model` from version 18) | `{ session_id, harness, moved, account?, model?, effort? }`; the thread must be idle, and a thread cannot move itself. Another project's thread moves when "Let agents read threads in other projects" is on, and the card names its project. An unknown account is refused with the harness's accounts | Asked, allowed by Full access |
| `list_pending_requests` | none | `{ requests: [{ session_id, request_id, title, kind, asks, options }] }`: approvals and questions this project's open threads wait on, oldest first. `request_id` is what `answer_request` (v10) takes, and `options` the choices an approval and the answers a question offer, in the order its card lists them | None |
| `list_projects` | none | `{ projects: [{ path, name, threads, working }] }`: every project the user has a thread in, most recently updated first, at most 50 | None |
| `list_pull_requests` | `{ state?: "open" \| "closed" \| "merged" \| "all" }` (default `open`) | `{ pull_requests: [{ number, title, state, branch, url? }] }`: this project's, at most 30 | None |

**Agents name their thread** (#3599). The hint every agent gets asks it to
call `update_session` once, when it starts work on a thread whose title is
still automatic, with a short title (6 words or fewer) describing the task;
the sidebar shows it at once. A name the user typed (the sidebar's Rename, or
`/change_title`) is recorded as `user_titled: true` in the thread's
`metadata.json` (absent, so false, for older threads), and an agent renaming
its own thread then leaves the title alone and answers `title_kept`. Renaming
another thread is the user's approval, so it is not held back.

Every tool that writes, or that hands work to another thread, stays within the
caller's project. A project is the repository a thread runs for — a main
checkout and every worktree of it, resolved by the engine from the folder
(`_meta.rustcode.repo`, `git rev-parse --git-common-dir`) — so a thread working
in a worktree reaches the repository's other threads and its own worktree
delegates; a thread it started itself is reachable wherever it runs. Reads — `list_sessions`, `search_sessions`, `read_session`,
`list_worktrees`, `list_projects` — reach any project while **Let agents read
threads in other projects** is on (Settings › Harnesses, on by default;
`rustcode.readAcrossProjects`). With it off, an `all_projects: true` call and a
`read_session` of another project's thread answer `not_allowed`. An
`all_projects` answer names each thread's `project` path, so two threads with
the same title are told apart. A grant is per thread and per kind of change
(*Allow for This Thread*): it is not per harness, model or login, so a thread
already allowed to start threads may name another harness, model or account
without another card. The choice is still named on every card it does ask
(`harness · account name (id) · model · effort`) and in the answer's `account`,
and the grant goes away with the thread (`forget` in `state/orchestration.ts`).
`list_projects` spans projects since it only reads
names and counts. `list_pull_requests` uses the same
`_rustcode/pulls` request as the panel and answers its failures (`gh_missing`,
`not_connected`, `not_a_repository`, `timed_out`) as an error with that
reason, so the agent can say what to fix.

A login's `usage` is `{ status, as_of?, windows: [{ label, used_percent,
window_minutes?, resets_at? }] }`: how much of each plan window is used, so an
agent can pick an account with room left before it delegates or fans out. It
sits on the harness entry for its own login (what a thread runs on with no
`account`) and on each named account for that account's own numbers — two
logins never share them. `as_of` and `resets_at` are ISO 8601 UTC times, and
`as_of` is when the numbers were read (for numbers RustCode recorded before a
login's access token lapsed, when that read was). `status` is `ok`;
a login nothing was read for yet carries no `usage` at all, and a window whose
reset passed since the read is reported as nothing used with no reset time, the
way the composer's meter draws it (a read can be older than the window it
describes). The app answers it from the cache Settings › Usage and the
composer's meter fill (`apps/desktop/src/state/harnessUsage.ts`): a tool call
never starts a Keychain read or an Anthropic request of its own, so a stale
cache is refreshed in the background for the next call, and `as_of` says how old
an answer is. That background refresh reads the default login and the account of
the thread on screen (the app's own poll), plus every named login that was read
before and has since gone stale — the accounts an agent is choosing between.
A login nothing was read for is never asked for (reading an unseen Keychain item
can prompt macOS), nor is one a failed read paused (`denied`, `forbidden`,
signed out). It happens at most once per 180 seconds however often the tool is
called — that one call covers the app's own ask as well as the named logins —
one login at a time, and the answer itself is never waited on. An entry is
treated as stale fifteen seconds before the poll interval, since a read stamps
its time when it finishes: the app reads every three minutes, not every six.

## Orchestration tools v4

Built. Clients advertising `_meta.rustcode.orchestration >= 4` also get the
local data store (`docs/data-store.md`) as two read tools. The version is
bumped rather than the tools added to v3 because the *client* carries them out:
a v3 app has no `_rustcode/data/*` to ask and would answer "unknown tool", so
an old app keeps exactly the v3 set (and the v3 prompt hint).

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `thread_usage` | `{ since?, group_by?, project?, machine? }` — `harness` (default), `model`, `day`, `project`, `thread`; `since` is `YYYY-MM-DD` or `YYYY-MM`; `machine` (v24) reads another paired machine's store | `{ group_by, since, project, scope, rows, totals, truncated, note, machine, machine_id, not_recorded, other_machines?, machines_note? }`: tokens and the USD a harness reported, per group, with `turns_without_tokens` so a silent harness is visible | None |
| `query_data` | `{ sql, limit? }`, one read-only statement, at most 1000 rows | `{ columns, rows, truncated, machine, machine_id, not_recorded, other_machines?, machines_note? }` | None |

Each store is one machine's, and holds only the turns RustCode ran there: a
harness used outside RustCode (pi or Claude Code run in a terminal) is in no
store. So every answer names its machine (`machine`, `machine_id: "local"`),
says what is never recorded (`not_recorded`), and, when `machines.json` lists
other paired machines, names them in `other_machines` with `machines_note`
saying how to read theirs. `thread_usage` with `machine` (version 24) is sent
to the app, which reads that machine's `_rustcode/data/usage` over its
connection; an older app never sees the field and has a call with one refused.
`query_data` takes no `machine`: a paired device may not send raw SQL
(`remote_gateway/acp_relay.rs`), so its note points at `run_machine_command`
with `rc data query` instead.

The engine answers them itself, with or without an app attached
(`orchestration::engine_answers`, `orchestration/local.rs`): it passes the
caller's project while **Let agents read threads in other projects** is off —
`thread_usage` then reports `scope: "this project"` — and refuses `query_data`,
which cannot be scoped to a project safely, with a `not_allowed` that names the
setting. It reads through the same `_rustcode/data/usage` / `_rustcode/data/query` readers
(`engine/src/acp/data.rs`), which only ever read: the one-time backfill runs
on first use, and `query` keeps the read-only connection, the single-statement
rule, no `ATTACH` and the two-second stop.

## Orchestration tools v5

Built. Version 5 adds no tool: it adds named-account targeting to two existing
ones, and the accounts to discovery. Clients advertising
`_meta.rustcode.orchestration >= 5` get `account` on `start_session`, on each
`fan_out` entry, and in `list_harnesses` (plus in `start_session` / `fan_out`
answers when the thread runs on a named login). The app advertised 5 from
`CAPABILITY_VERSION` while v5 was newest, and a v6 app (below) still answers
it.

An older client must not silently ignore the argument: it would start the
child on whatever login it inherited. So the engine does both halves:

- **Schema.** The built-in native schema (`ToolSchemaPolicy`,
  `tools/schema.rs`) and the MCP server's `tools()` (`orchestration/mcp_server.rs`)
  build through `orchestration::schema_for(name, version, schema)`, which strips
  `account` from `start_session` and from `fan_out`'s entries below version 5.
  A v4 client is never offered a field its app cannot answer, and its prompt
  hint stays `PROMPT_HINT_V4`; v5 gets `PROMPT_HINT_V5`, which names the argument.
- **Execution.** `orchestration::execute_versioned` refuses a call that carries
  `account` from a client below 5 with *needs a newer RustCode app. Nothing was
  sent.* (`UnavailableDependency`) before anything reaches the client. The
  app's own `CAPABILITY_VERSION` is 6, so a matching app and engine agree; an
  older app on a newer engine gets the older schema and a clear refusal instead
  of a child on an unexpected login. The MCP server also refuses the argument in
  its own `call` before forwarding, and the hub registers every external thread
  with that thread client's version and passes it to `execute_versioned` — not
  the engine's newest version — so a v4 thread cannot reach the app by calling
  the socket directly.

On the app side, an explicit login is resolved before the approval card
(`state/logins.ts`, `state/host.ts`). An exact account id wins, even when
another login's display name is the same, so an id stays reachable; failing
that it matches an id or display name case-insensitively, and refuses an
**unknown** one (with the ids it has), an **ambiguous** one (more than one
case-insensitive id, or more than one display name matches, with those ids) and
a **signed-out** one (`harness#account` in the plan read's sign-out record).
`list_harnesses` reports that `signed_out` flag per account, so an agent can
choose a login that will run before it asks. The approval card shows both the
display name and the id, e.g. `Claude Code · Work (work) · opus`; the fan-out
Compare card shows the same label next to the harness, so two logins of one
harness read apart. Omitting `account` keeps the inherited behaviour exactly as
before (the parent's login on the same harness, else what a new thread would
start on). `fan_out` resolves every entry before asking and refuses two entries
that land on the same harness, model, effort and login — including `work` and
`Work`, which the engine cannot see as the same.

## Orchestration tools v6

Built. Clients advertising `_meta.rustcode.orchestration >= 6` also get
`read_activity`, a page over what the store recorded about one thread. The
version is bumped rather than the tool added to v5 for the same reason as v4:
the *client* carries it out, and a v5 app has no `_rustcode/data/activity` to
ask. The app advertised 6 from `CAPABILITY_VERSION`
(`state/orchestration.ts`; v7 raised it to 7, v8 to 8, v9 to 9), and a v5 client keeps exactly the
v5 set and `PROMPT_HINT_V5`.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `read_activity` | `{ session_id, after?, limit?, order? }` — `limit` 1..200 (default 50); `order` is `oldest` (default) or `newest`; pass `next` as `after` with the same order | `{ session_id, items, next, has_more, last_provider_error }`: operational events, provider attempts and harness messages merged in time order, with `source` on each item and no payload columns. `next` encodes the last item's `(at, source, row id)` | None |

Provider attempt details are recorded for the built-in harness. External harnesses
make their own provider requests; their errors are available only when the harness
reports them to RustCode.

The app gates it like `read_session`'s reach — any project while **Let agents
read threads in other projects** is on, this project's threads otherwise, and
the calling thread itself is refused — but it asks no approval, since it only
reads metadata and never a prompt or payload. It asks the engine
`_rustcode/data/activity` (`engine/src/acp/data.rs`), which reads through the
same read-only connection as `query` with at most 200 items and no payload
column selected. The allowlist of projected events is in `docs/data-store.md`
(§ Request and protocol telemetry).

## Orchestration tools v7

Built. Clients advertising `_meta.rustcode.orchestration >= 7` also get
`manage_queue`: the messages this thread queued on another one with
`message_session`, and the three things it may still do to them. Until v7 a
message to a busy thread waited unread and uncorrectable: the agent that sent it
could neither see nor change what it had queued. The version is bumped rather
than the tool added to v6 for the same reason as v4 and v6 — the *client* holds
the queue (`state/queues.ts`, delivered by `state/host.ts`). The app advertises
7 from `CAPABILITY_VERSION` (`state/orchestration.ts`), and a v6 app keeps
exactly the v6 set and `PROMPT_HINT_V6`.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `manage_queue` | `{ session_id, action, queue_id?, text? }` — `action` is `list`, `edit`, `cancel` or `steer`; `queue_id` is required but for `list`; `text` is required by `edit`, at most 32 KiB, the same limit as `message_session` | `list`: `{ session_id, title, running, held?, queued: [{ queue_id, preview, queued_at? }], others? }` — this thread's own messages in send order, at most 50, `preview` the first 200 characters, `others` how many wait there that a person or another thread queued (a count only: their text is not this thread's to read). `edit`, `cancel`, `steer`: `{ session_id, queue_id, preview \| cancelled: true \| steered: true }` | `list` none, like `read_session`. The three that change something: asked, allowed by Full access, with the grant `message_session` keeps for that thread |

A queued row carries the thread that queued it (`from` on
`QueuedPrompt`/`QueueRow`, written by `deliver`), so only that thread's own
messages are listed in full and only those can be edited, cancelled or steered;
a row queued before this change, or by a person, has no `from` and belongs to no
caller. Anything that has left the queue — because it started, or because a
person removed it — answers `conflict: that message has already started`;
an id that was never in that queue answers `not_found`. `edit` replaces the text
and keeps the `delivered` attribution line (`From thread “…” (agent):`) and the
link, so the target still knows who asked and the answer still goes back;
`cancel` is the row's own ✕, so its link settles as cancelled; `steer` delivers
it into the running turn by the same rule ⌘⏎ follows (`sendDecision`,
`state/queue.ts`) and refuses with `not_allowed: this harness cannot steer`
where the harness takes no message mid-turn — including a harness that would
have to stop the turn (`interrupt_restart`), which is not steering. The queue
lives in the app, so the engine only validates the call
(`orchestration.rs` `validate`, `QUEUE_ACTIONS`).

## Orchestration tools v8

Built. Clients advertising `_meta.rustcode.orchestration >= 8` get no new tool:
v8 is the prompt hint and the MCP server's `instructions`. It says a Claude Code
thread has no subagent tool, so delegate even a quick lookup through
`start_session` or `fan_out`, while a harness that has its own subagent tool may
use it for quick lookups. A `claude-code` thread RustCode starts with the
orchestrator attached has `Task` and `Agent` disallowed in the adapter's session
`_meta` ([harnesses.md](harnesses.md#starting-a-thread-on-a-harness)), so every
subagent it starts is a RustCode delegate; without the orchestrator its own tool
stays, since there is nothing to delegate through. The app advertises 8 from
`CAPABILITY_VERSION` (`state/orchestration.ts`), and a v7 app keeps exactly the
v7 set and `PROMPT_HINT_V7`.

## Orchestration tools v9

Built. Clients advertising `_meta.rustcode.orchestration >= 9` also get the
three tools that take a delegate from *PR open* to *merged, cleaned up and
settled* without a background shell (#3152, #3153). Before them an orchestrator
combined `read_session`, `list_pull_requests` and `gh pr checks`, then ran
`scripts/pr-merge.sh`, `git worktree remove` and `branch -d` by hand and settled
the thread; merged delegate worktrees piled up under
`~/.config/rustcode/worktrees`. The version is bumped for the same reason as v4,
v6 and v7: the *client* reads the threads, asks the user and carries the calls
out, and a v8 app has neither the code nor the engine methods.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `thread_status` | `{ session_id? }` — omit for every delegate this thread started or messaged; at most 12 are reported (`omitted_delegates` says how many more) | `{ delegates: [{ session_id, title, status, project, idle_ms?, last_provider_error?, worktree? { path, branch }, branch?, pull, error? }], omitted_delegates?, note? }`, newest first. `pull` is `{ number, title, state, merged, draft, url?, branch, head_sha, ci, failing, pending, passed }`: `state` is `open`, `closed` or `merged`, `ci` is `none`, `passing`, `pending` or `failing` (advisory portability jobs excluded, like the merge), and `failing` names the checks that failed. `pull: null` means no pull request for the thread's branch; an unreadable one carries `error: { code, message }` on that delegate and not on the others, and all delegates are read concurrently | None: it asks nothing; a read of this project's threads, like `read_session` |
| `merge_when_green` | `{ session_id, timeout_ms? }` — the wait defaults to and is at most 25 minutes (a longer value is cut to it), 75 rounds of 20 s | `{ session_id, number, state, merged, url?, failing?, waited_secs, detail }`; `state` is `merged`, `failing` (with the names), `closed`, `no_checks` (there is nothing to wait for, returned after two empty rounds) or `pending` (still waiting when the time ran out) | Asked, allowed by Full access, grant `merge:<session id>:<PR number>` (a new PR asks again) |
| `cleanup_worktree` | `{ session_id, settle? }` — `settle` is true by default | `{ session_id, removed: true, branch, branch_removed, recorded_branch?, recorded_branch_removed?, settled? }`. A refusal is `conflict`, with the reason (`dirty`, `unmerged`, `ignored_files`, `branch_changed`, `protected_branch`, `no_base` or `not_managed`) and, for unmerged commits, their subjects; `branch_changed` also names the merged-pull-request check that failed (no pull request for the branch, one that is not merged, a dirty tree, or commits not in its head). `unknown` means git could not answer and is an `unavailable` failure | Asked, allowed by Full access, grant `cleanup:<session id>` |

`thread_status` asks the engine `_rustcode/pulls/state` `{ cwd, branch? }`
(`engine/src/pull/requests.rs` `for_branch`) for the branch the worktree is on
now (`cwd` is the worktree, so the engine resolves its `HEAD`): a delegate that
renamed its branch still shows its pull request, and `merge_when_green` and
`cleanup_worktree` use that same branch. The match keeps only a pull request
whose head is this repository (`headRepository`, `headRepositoryOwner`,
`isCrossRepository`): `gh pr list --head` also matches a same-named branch on a
fork, which is refused rather than reported as the delegate's, and an entry gh
cannot place in a repository fails the read instead of guessing. The chosen
pull request is an open one first and then a merged one, and its
`statusCheckRollup` is mapped to `pending`/`passing`/`failing`/`none`.
`merge_when_green` asks
`_rustcode/pulls/merge` and reuses the same rollup: its wait is also how an
orchestrator learns that CI finished without a shell poll loop, and a failing
check ends it with the names. It ignores the advisory `portability coverage`
jobs exactly as `scripts/pr-merge.sh` does, needs two
quiet rounds so a path-filtered job that registers late is still caught, stops
before anything merges on a failing check, and then runs
`gh pr merge <n> --squash --delete-branch`. Nothing is forced and no other
repository is touched. `cleanup_worktree` asks `_rustcode/worktrees/cleanup`
(`engine/src/worktrees.rs` `cleanup`), on a blocking thread like
`_rustcode/worktrees/remove`. It sends the recorded branch and the pull
request's `head_sha`; the engine refuses if the worktree's `HEAD` is on another
branch, unless that branch is the head of a merged pull request. A delegate may
rename its branch to the name its task asked for, so the engine reads the
branch the worktree is on now with `for_branch`, as `thread_status` does, and
accepts the change only when the tree is clean, the pull request merged, and
the branch is provably its head: `HEAD` is the pull request's `headRefOid`, or
every local commit is already in it (an ancestor, or the same patch per `git
cherry <headRefOid> <branch>`). An empty `git cherry <base> <branch>` alone is
no proof, and a head this repository does not have refuses instead of assuming.
The branch it was recorded on is deleted too when it still exists and holds
nothing unique, so a rename leaves neither branch behind. It also refuses a worktree that is not under the
config directory, one
on the base or default branch (the branch delete would otherwise remove it), a
dirty one, ignored files that are not known build output (`target/`,
`node_modules/`, `dist/`, `.turbo/`, …; `.env.local` or notes are refused and
listed), and commits `git cherry -v <base> <branch>` marks `+` — unless the
branch's tree already equals the base, or every one of those commits is an
ancestor of the pull request's head (so a squash merge whose local `main` has
not caught up is not mistaken for lost work, while a commit made after the
merge still blocks). A git that cannot answer (a failed `status`, `cherry` or
tree read) refuses with `unknown` instead of assuming clean. It then runs `git
worktree remove`, `worktree prune` and `branch -D`, moves the threads that ran
there back to the repository, and removes the worktree record; the app settles
the thread afterwards (`_rustcode/session/status`), like `rc threads
settle`. A running thread is refused, and so is the calling thread's own
checkout.

A delegated thread writes temporary files in its own directory under
`$TMPDIR/rustcode/<session id>`, never a shared `/tmp/pr-body.md`: two delegates
writing the same path overwrote each other's pull request bodies (#3143,
#3144). The delegation guidance says so, and the v9 prompt hint repeats it.

The app advertised 9 from `CAPABILITY_VERSION` (`state/orchestration.ts`)
while v9 was newest, and a v8 app keeps exactly the v8 set and
`PROMPT_HINT_V8`; v10 and v11 are below.

## Orchestration tools v10

Built. Clients advertising `_meta.rustcode.orchestration >= 10` also get the two
tools that close the loop v3 opened: `list_pending_requests` showed what a
thread waits on but said only the user could answer it, and managing several
threads meant one `update_session` call each. The version is bumped for the same
reason as v9: the app carries the calls out, and a v9 app has neither the code
nor the card it clicks.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `answer_request` | `{ session_id, request_id, choice?, answer? }` — for an approval, `choice` is `allow_once`, `allow_always` or `deny`; for a question, `answer` is free text or the id of one of its `options`, and `choice: "deny"` takes the Decline its card offers. One of the two, never both | `{ session_id, request_id, thread, kind, choice?, option?, answer? }` — `kind` is `approval` or `question`; a question answered by id or text reports `answer` (and `option` when it named one), a declined question and every approval report `choice` with the option it picked. A request that is no longer waiting is `not_found` (“list_pending_requests again”), one already answered is `conflict` | Asked, allowed by Full access, grant `answer:<session id>:<kind>:<what it asks>`. Only a thread in the caller's own delegation tree can be answered — a thread below it, never itself — and a choice the request does not offer is refused, with the scopes it does offer named, rather than answered with another |
| `organize_threads` | `{ session_ids: [id] (1..50), title?, pinned?, unread?, archived? }` — `archived: true` settles the threads and `false` brings them back, the same status `update_session`'s `settled` sets; `unread: true` marks them unread, `false` marks them read. At least one change | `{ changed, threads: [{ session_id, title, pinned, unread, status, archived }], skipped?: [{ session_id, reason }] }`. A thread this caller cannot manage is skipped with the reason and the rest still change; a list with none it can manage is `not_allowed`. `changed` counts the threads one of the changes actually reached, and `threads` lists those: a value a thread already has is not a change, and a call that would change nothing writes nothing and raises no card | Asked once for the batch, allowed by Auto-edit and Full access, grant `organize:<sorted ids>` |

`answer_request` answers with the store call the user's own click makes
(`state/store.ts` `answerPermission`, `answerQuestionOptions`,
`answerQuestionText`): the card leaves the thread's queue, the answer is
written into its transcript exactly as a typed one is, and a timed grant the
engine keeps is listed again. A question takes the option whose id the answer
names, and plain text otherwise. The delegation-tree rule is the user's: a
delegate does not answer what the thread above it was asked, because that
thread's approval is not its to hand out.

`organize_threads` is `update_session` over a list: the same store operations
(`renameThread`, `togglePin`, `markUnread`/`clearFinished`, one `setThreadsStatus`
for the whole batch), the same project rule, and one card for the lot. The card
names the changes and every thread they reach, and only the ones that will
happen: a batch whose listed threads already look like that writes nothing,
raises no card and answers `changed: 0`.

An approval's answer picks the option whose scope the choice names — once,
always, or decline — and nothing else. An engine that offers only a standing
answer refuses `allow_once` instead of recording a grant that outlives the
call, and the refusal names the scopes the request does offer.

`message_session` takes `attachments` from v10 on. The app checks each path
against the caller's project and worktree (`state/attachments.ts`), the shell
measures the file and refuses one over 5 MB or one that resolves outside them
(`src-tauri/src/native.rs` `attached_files`), and the message carries the
composer's own `file` attachment — so an attachment that waits in a busy
thread's queue still carries its files when it starts.

The app advertises 10 from `CAPABILITY_VERSION` (`state/orchestration.ts`),
and a v9 app keeps exactly the v9 set and `PROMPT_HINT_V9`; v11 and v12 are
below.

## Orchestration tools v11

Built. Clients advertising `_meta.rustcode.orchestration >= 11` also get the
user's projects and the scheduler daemon's work. The version is bumped for the
same reason as v4, v6, v7, v9 and v10: the app asks the user and carries the
call out, and a v10 app has neither the code nor the engine methods.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `read_project` | `{ path }` | `{ project: { path, name, is_git, remote?, branch?, default_branch?, threads, working, harness?, model?, registered } }` | None: a read, of this project or any while **Let agents read threads in other projects** is on |
| `create_project` | `{ path, init? }` — `init` is true by default | `{ project: { …, created, initialized } }`: an existing folder is registered, a missing one is made, and a folder that is not a repository gets `git init` unless `init: false` | Asked, allowed by Full access, grant `project:<path>` |
| `clone_project` | `{ url, parent?, name? }` | `{ project: { …, created: true } }`; a ten-minute `git clone`, then the folder is registered | Asked, allowed by Full access, grant `project:clone:<url>` |
| `update_project` | `{ path, destination?, name?, harness?, model? }`, at least one | `{ project: { path, name, harness?, model? } }` | Asked, allowed by Full access, grant `project:<path>` |
| `remove_project` | `{ path }` | `{ path, removed: true, known, files_deleted: false }` | Asked, allowed by Full access, grant `remove-project:<path>` |
| `schedule_task` | `{ prompt, schedule, project?, name?, model_profile? }` — `schedule` is `{ kind: "cron", expression, timezone? }` or `{ kind: "at", at }` (ISO 8601 with its offset) | `{ daemon_running: true, task: { id, name, paused, schedule, workspace, next_due_at } }`; the prompt is never echoed back | Asked, allowed by Full access, grant `schedule:new` |
| `list_scheduled_tasks` | none | `{ daemon_running, tasks: [{ id, name, paused, schedule, workspace, next_due_at }], omitted_tasks? }`, at most 100. `daemon_running: false` means nothing will run until `rc daemon start` | None |
| `delete_scheduled_task` | `{ id }` | `{ id, deleted: true }` | Asked, allowed by Full access, grant `schedule:delete:<id>` |
| `run_scheduled_task_now` | `{ id }` | `{ id, state }` (`claimed`, …), with the schedule left as it is | Asked, allowed by Full access, grant `schedule:run:<id>` |

A project is still what v3 says it is — the repository a thread runs for — so
a project tool never invents a second table. `list_projects` counts threads and
sorts by when they last moved; the app keeps the rest in app storage
(`state/projectBook.ts`, since `state/projects.ts` is the cross-machine lookup
#3403 added): a display name, the harness and model new threads in that folder
start on, and folders registered before any thread runs there, so
`create_project` and `clone_project` land in `list_projects` with `threads: 0`.
The display name is what the sidebar's project group says (`projectLabel`), and
the harness and model are what the new-thread screen shows and ⏎ starts
(`newThreadChoice` and `projectThreadChoice`, in that order of precedence) — a
harness that is turned off or signed out falls back to the usual default rather
than failing the start. A new harness with no model clears the stored model, so
the pair always names one the harness offers.
`remove_project` only forgets the entry: the folder, every file in it and its
threads stay, and the description says so.

The engine does the filesystem work, since the app is a web view with none:
`_rustcode/project/read`, `_rustcode/project/create` and
`_rustcode/project/clone` (`engine/src/acp/projects.rs`) read git
(`remote get-url origin`, the branch `HEAD` is on, `origin/HEAD` else `main`
then `master`) and run `git clone` through the same `worktrees::git` the
worktree tools use, bounded at ten minutes. `read_project` is refused for
another project while the setting is off, like the other reads; the four
changing tools ask first.

Scheduled work originally went through `_rustcode/scheduled/list|create|delete|run`
(`engine/src/acp/scheduled.rs`) for built-in-harness `prompt` actions (`schedule_task`).
Jobs on any harness (with `harness`, `account`, `model`, `effort`, `read_only`,
and optional `thread_id`) now use `_rustcode/loops/*` (`engine/src/acp/loops.rs`)
and are exposed over MCP as `list_jobs`, `create_job`, `update_job`, `run_job`,
and `delete_job` (with `*_loop` and legacy `*_scheduled_task*` aliases in
`orchestration/mcp_names.rs`; see `docs/daemon.md`). Both share the same daemon
store (`daemon/jobs.sqlite`) used by `rc jobs` (aliases `loops`, `cron`) and
`manage_scheduled_jobs`. A cron with no `timezone` is read in the user's own zone,
which the app fills in from `Intl.DateTimeFormat().resolvedOptions().timeZone`
before the call; a machine-only caller gets the engine's guess (`TZ`, else
`/etc/localtime`, else UTC). An `at` time is ISO 8601 with its offset, so it is
never ambiguous. Nothing starts the daemon: `list_jobs` answers
`daemon_running: false` and the mutating calls refuse with a hint to start it
from Loops or run `rc daemon start`.

The app advertises 11 from `CAPABILITY_VERSION` (`state/orchestration.ts`),
and a v10 app keeps exactly the v10 set and `PROMPT_HINT_V10`.

## Orchestration tools v12: other machines

Built. Clients advertising `_meta.rustcode.orchestration >= 12` also get
`list_machines`, and the eleven tools that read or act on a thread take an
optional `machine`: the id or name `list_machines` returned. A call without it
is this computer, never a "main" machine. This is the app-routed v1 of the
machine network (design §8, linked machines): the desktop app already holds one
connection per paired machine
(`state/store.ts` `connectionFor`, #3400), so it executes the call over that
machine's connection. A server-to-server link that works with this app closed
is the follow-up (§10, phases 3.1 and 3.2).

| Tool | With `machine` |
| --- | --- |
| `list_machines` | This computer (`current: true`) and each paired machine: `{ id, name, platform, version?, state, reason?, cause?, retry_in_secs?, route?, routes?, last_connected?, running_threads, pending_requests, harnesses, projects }` (v16 fields below). `state` is `connected`, `connecting`, `reconnecting` (no route answered; the app retries on its own), `unavailable` (a route answered and the machine would not serve this computer), `revoked` or `offline`. A machine that is not connected says why in `reason` (the app's words), names it in `cause` (`unreachable`, `server_not_running`, `version_mismatch`, `not_allowed`, `rejected_token`, `busy`, `rejected`, `dropped`), and gives the seconds to its next attempt. `route` is the route in use, else the one that answered last. `routes` is each saved route, `{ kind, address, encrypted, probe }`, where `probe` is the last test (`{ result: reachable \| refused \| timeout \| unreachable, latency_ms?, tested_at }`) or `null`; `probe: true` tests every route first, then tries every machine that is not connected again at once and waits up to ten seconds for each to connect or say why not, and the answer says `probed: true`. `harnesses` is that machine's list (`[{ id, name, available }]`). `capacity`, when the machine's fleet report has one, is `{ cores, load1, memory_free_mb, on_battery, running_turns, at, age_secs, stale }` (stale past three minutes; see `docs/remote.md` › Machine names and the fleet). `projects` is its project names: the folders its threads really run in, never the home folder or root its engine lists for a thread that recorded none, and never two spellings of one folder (Windows' `\\?\` prefix is dropped, issue 3425) |
| `start_session`, `fan_out` | Start on that machine, in its project. `harness`, `model`, `effort` and `account` are that machine's own (never this app's logins or remembered choices). `project` is an absolute path there; without it, the caller's path when the machine has it, else the project there that is a checkout of the caller's repository (v16, below); otherwise the error lists each project with its repository, and a machine with none is refused with a hint to pass the path or clone it. A thread never starts in `/`, in the app's own data folder, or in the app's install folder (issues 3425, 3524). `title` reaches the thread that machine makes, in `session/new`'s `_meta.rustcode.title`, so it is named there and not from its first message |
| `list_harnesses` | That machine's harnesses, models and named accounts, without this app's plan numbers |
| `list_projects`, `list_sessions` | That machine's projects or threads. Its folders are not this one's, so its threads are listed whether or not they share this project |
| `read_session`, `message_session`, `interrupt_session` | On that machine's thread. A machine's threads are not narrowed to the caller's project: the user named the machine, and the approval card is the gate. A thread the caller started on a machine is reachable even when `machine` is omitted |
| `wait_session` | Any: the link ids carry their machine already. `machine` must match every link, and a mismatch is refused naming each link's machine; it does not require the machine to be online, so a wait on a link that went away still reports what it last said |
| `thread_status` | With `session_id`, that thread's machine; without one, the named machine's delegates (this computer's when `machine` is omitted), and `omitted` counts the rest of that set. A remote delegate's `last_provider_error` and idle time are asked of that machine's own store |
| `read_activity` | That thread's activity, from the store on the machine it runs on. A machine that cannot answer it (an older engine, a channel that went away) answers `unavailable` naming it, rather than an empty list that reads as a thread that did nothing (issue 3525) |
| `list_pending_requests` | That machine's waiting requests. Without `machine`, every thread this thread reaches, wherever it runs (the v10 answer) |

A thread id answers as `‹machine id›/‹thread id›` (`state/threadKeys.ts`), so
every later call on it routes without `machine`; `machine` also refuses an id
that carries another machine. Answers carry `machine` (the name) and
`machine_id`, read from the target's key rather than the call: a call on a
keyed id without `machine` still says where the thread runs, and a wait's
answer names the one machine its links share when they all do.

An offline machine is refused by name and the time it was last connected
(`Studio is offline since 09:12; nothing was sent`), and a machine that is no
longer paired says to pair it again; a `wait_session` on its links still waits,
as its row above says. Nothing falls back to this computer.

Acting on another machine is a call that changes other threads, so the same
approval gate applies, and the card names the machine ("On Studio, not this
computer"). The grant is per machine (`start@‹machine id›[:‹project›]`,
`interrupt:‹machine id›/‹thread›`), so a grant for a local start never allows a
remote one. Running a thread at the caller's access level still applies: a
remote delegate is never broader than its parent here.

A delegate started on another machine is a link like any other: nested under
the caller (no row of its own while it works, and its row and its parent's
stack mark say `Studio`), settled by the turn that runs there, and its parent
is woken with the answer exactly as for a local one. Read-only threads on a
disconnected machine stay readable and refused to act on.

Limits of v1, and what is left:

- The machine's own app need not run: the engine runs the threads. But this
  app must: with it closed nothing is answered.
- `merge_when_green`, `cleanup_worktree`, `handoff_worktree`,
  `transfer_session` and `organize_threads` have no `machine`; they refuse a
  thread on another machine with "runs on ‹machine›: do that there". They act
  on a checkout and a GitHub login that live on the other machine, and the
  delegate there can run them itself. v16 (below) adds the rest.
- A link's access mode (full vs only threads it starts) arrives with machine
  links (§8.1); until then every paired machine is at the user's own trust, as
  the rest of the multi-machine app is.
- A thread started on another machine takes its title from its first message
  there: the rename this app does for a local child is its own shell's write.
  It is renamed by the user or itself there.

The app advertises 12 from `CAPABILITY_VERSION` (`state/orchestration.ts`);
a v11 app keeps exactly the v11 set and `PROMPT_HINT_V11`, and this engine
refuses `machine` from it rather than acting on the wrong computer.

## Orchestration tools v17: one-way messages

v17 adds `return_to` to `message_session`. The default `none` sends a one-way message; `me` creates a link and delivers the reply. An older app cannot send one-way messages, so the engine refuses them rather than silently creating a link. The prompt carries the sender's session ID and optional link ID as structured origin metadata; older messages still use text-based origin detection.

## Orchestration tools v16: the rest of the thread tools on another machine

v16 adds no tool. It gives `machine` to `answer_request`, `manage_queue`,
`search_sessions`, `read_activity`, `configure_session`, `update_session`,
`worktree_status`, `list_worktrees`, `list_pull_requests`, `read_project` and
`clone_project`, so an orchestrator here can delegate a whole task to another
computer: start it in the right project, answer what it asks, manage what it
queued, read its activity and worktree, and clone a repository there. Like
v12, a v15 client never sees the field, and this engine refuses a call that
carries one, rather than acting on this computer.

| Tool | With `machine` (or an id that carries one) |
| --- | --- |
| `answer_request` | Answers that thread's approval or question on that machine's connection. The own-tree rule still holds (a thread below the caller in its link book); the project rule does not, since a remote thread is in none of this computer's projects. The card names the machine |
| `manage_queue` | The caller's queued messages on that thread. The queue is this app's own record, so a machine that is away still has it |
| `search_sessions` | That machine's threads, by title and by its own `_rustcode/threads/search` index, each with its project there |
| `read_activity` | As v12, now with a bare id plus `machine` |
| `configure_session`, `update_session` | That thread's model and effort; its pin, unread mark, status and snooze. `session_id` is required with a machine. A rename is refused: a thread's name lives on the computer that owns it |
| `list_worktrees`, `worktree_status` | That machine's worktree threads; the git state is read by its engine (`_rustcode/worktrees/state`) and each pull request by its own `gh` |
| `list_pull_requests` | The pull requests of the caller's project, read in that machine's checkout of the caller's repository, with its `gh` login |
| `read_project` | That folder's git facts, read there |
| `clone_project` | `git clone` there. `parent` is the call's, else the one folder that machine's projects share; with several it asks. The clone is remembered as one of that machine's projects, so the next start finds it by its repository. The grant is `project:clone@‹machine id›:‹url›` |

`thread_status` also reads a remote delegate's pull request and checks with
that machine's `gh` (`_rustcode/pulls/state`), instead of its branch only.

**Which project a thread starts in.** With no `project`, `start_session` and
`fan_out` on a machine take, in order: the caller's own path when the machine
has it; the project there that is a checkout of the caller's repository (its
`origin`, compared as `host/owner/repo` by `remoteRepository`, so
`git@github.com:o/r.git` and `https://github.com/O/r` match), preferring the
one named like the caller's folder and else the most recently used; and, for a
caller outside git only, the one folder of the same name that is outside git
too. Nothing else: never the machine's only or most recently used project,
which could be an unrelated repository (B6 in the machine-connect audit). The
refusal lists each project with its repository and suggests `clone_project`.
Each folder's repository is read once per app run with `_rustcode/project/read`
on that machine (a failed read is retried on the next call).

**`list_machines` to choose by.** Each row now carries `version` (the
RustCode version it last reported; this app's own for this computer), `state`
(`connected`, `connecting`, `offline` or `revoked`) and, when it is not
connected, `reason` (what Settings › Machines says, with its hint) and
`retry_in_secs`; `running_threads` and `pending_requests` (what this app lists
for it); `harnesses` with `default`, the first eight model ids
(`omitted_models` counts the rest; `list_harnesses` with `machine` has them)
and named `accounts` (`signed_out` when signed out), or `reason` for one that
cannot run; and `projects` as `{ path, name, remote }`, where `remote` is the
repository (`null` for a folder with no `origin`, absent when it could not be
read; a machine that is not connected says what was read last).

The gateway allows `_rustcode/threads/search`, `_rustcode/data/activity`,
`_rustcode/project/read`, `_rustcode/project/clone` and
`_rustcode/worktrees/state` from a paired desktop for these
(`docs/remote.md` › Desktop ACP channel). A machine on an older RustCode
refuses them: its search finds titles only, and the other calls answer that
they could not be read there.

## Orchestration tools v14

`message_session` reaches a thread in any project through the existing user
approval policy. The approval card names the target project when it differs.
With `steer: true`, a running target receives input mid-turn when its harness
supports it; otherwise the message queues. An idle target starts a turn.
The result's `delivered` is `steered`, `queued` or `started`.
`manage_queue` can list and change only the caller's own queued messages,
also across projects; changes use the same approval grant as messaging.
Older clients are not offered `steer` and calls carrying it are refused with
an instruction to upgrade. Existing chain, delegate, mailbox and machine
routing rules still apply. No new tools are added in v14.

## Orchestration tools v13

Built. Clients advertising `_meta.rustcode.orchestration >= 13` also get the
pair that answers "where does this work stand, and can the user continue it
here?" without a shell: `worktree_status` reads it, `handoff_worktree` moves it.
Before them an orchestrator ran `git status`, `git log` and `gh pr list` in a
`run_command` per worktree, and moved work by hand — `git worktree remove`,
then remembering to `git switch` in the checkout, which is exactly the step
that loses a user's uncommitted work when it is done carelessly. The version is
bumped for the same reason as v4, v6, v7 and v9: the *client* reads the threads,
asks the user and carries the calls out, and a v12 app has neither the code nor
the engine methods.

| Tool | Args | Answer | Approval |
| --- | --- | --- | --- |
| `worktree_status` | `{ session_id?, all_projects? }` — omit `session_id` for every worktree thread this thread can reach (at most 20; `omitted_worktrees` says how many more) | `{ worktrees: [{ session_id, title, project?, status, branch, path, exists?, against?, ahead?, behind?, dirty?, last_commit?, last_commit_subject?, error?, pull, pull_error? }], omitted_worktrees?, pulls_omitted?, note? }`. `dirty` is a count of changed files and `against` the ref `ahead`/`behind` are counted from; `pull` is `{ number, title, state, merged, draft, branch?, url? }` and `null` when the branch heads no pull request. Pull requests are read for the first 12 worktrees (`pulls_omitted` counts the rest), one `gh` call each, run together and mapped exactly as `thread_status` maps them | None: a read of this project's threads, like `list_worktrees` |
| `handoff_worktree` | `{ session_id, to?: "checkout" \| "worktree" }` — `to` is `checkout` unless it says `worktree` | `{ session_id, to, moved: true, worktree_removed?, switched?, branch?, path?, detail? }`. `to: "checkout"` answers `worktree_removed: true` and `switched: true` when your checkout took the branch; `switched: false` with a `detail` means the worktree is gone and the branch kept, but the checkout stayed where it was. A refusal is `not_allowed` (`no_worktree`, `has_worktree`, `not_checkout`), `conflict` (`dirty`, `dirty_checkout`, `unpushed_checkout`, `ignored_files`, `detached_checkout`) or `target_unavailable` (`unknown`, `not_git`, `no_folder`), each with the engine's own words after the reason | Asked, allowed by Full access, grant `handoff:<session id>:<to>` |

### Worktree handoff

`to: "checkout"` is the one an orchestrator uses when the user says they will
take over: the delegate's branch is checked out in **the user's own checkout**,
so work continues there under the user's hands rather than in
`~/.config/rustcode/worktrees`. `to: "worktree"` is the reverse — a thread that
runs in the checkout gets a worktree of its own, branched from the checkout's
`HEAD`, so the next delegate does not edit the user's folder.

Both keep every commit and neither ever discards work. AGENTS.md's rules — no
stash, no rebase, no `reset --hard`, no force — are the engine's
(`worktrees.rs` `to_checkout` / `to_worktree`), and they are checked in this
order, before anything moves:

- A **running thread** is refused (`conflict`): it would keep writing in a
  folder it is losing.
- The **worktree** must have no uncommitted files (`dirty`, with the count) and
  no ignored files that are not build output (`ignored_files`, named, like
  cleanup): `git worktree remove` would delete them. Build output
  (`target/`, `node_modules/`, …) is expected and does not block.
- The **checkout** must have no uncommitted changes (`dirty_checkout`, with the
  count) and must not be on a detached HEAD (`detached_checkout`): the switch
  would hide them. It must not be on another branch that holds commits no
  remote has (`unpushed_checkout`, with the count and the branch): those
  commits would stay on that branch, out of sight, and pushing or switching is
  the user's call. A repository with no remote at all is not refused for it —
  every branch there is local by nature.
- A `to: "worktree"` handoff also refuses a thread that is not in the
  repository's **main checkout** (`not_checkout`) and a **checkout with
  uncommitted changes** (`dirty_checkout`): the new worktree would start
  without them.

The order matters. The worktree goes first, because a branch cannot be checked
out in two worktrees; then the checkout switches to it; then the thread's
folder follows (`session_move`), so the thread opens where its work is and no
stale worktree record is left. Only `git worktree remove` runs — never
`branch -D` — so a failure after the removal still leaves the branch and every
commit. If `git switch` fails at that point, the answer says `switched: false`
with the reason rather than failing after the move: the branch is intact, and
the user can check it out themselves. `to: "worktree"` creates the worktree
through the same `create` a `session/new` uses, and if the thread's folder
cannot be moved, the new worktree is removed again so nothing is left behind.

A grant is per thread and direction, so the same user who allowed a delegate to
be started still answers one card before their checkout is switched. The app
refuses before asking when it already knows the answer — the thread has no
worktree, is in one already, or is working — and the engine refuses again on
the real git state, which may have changed since the app read it. Both act on
this computer's folders: a thread on a paired machine is answered "that runs on
<machine>: do that there", as `merge_when_green` and `cleanup_worktree` are,
because the git that decides a handoff is the one holding the worktree.

Like every versioned tool, the pair reaches an orchestrator through the
`rustcode` MCP server an external harness runs, and through the built-in
block for a RustCode thread whose client advertises v13. The cap is high
enough for the newest version again (57 KiB, room to spare after #3376), and
`the_orchestration_tools_fit_the_hard_cap` loops every version and fails if
one loses a tool or the newest has no room for the next.

The app advertises 15 from `CAPABILITY_VERSION` (`state/orchestration.ts`); a
v12 app keeps exactly the v12 set and `PROMPT_HINT_V12`, a v13 app its exact
set and `PROMPT_HINT_V13`, and a v14 app `PROMPT_HINT_V14`.

## Orchestration v15: a thread of the user's own

Built. Version 15 adds no tool: it adds `standalone` to `start_session` and
`fan_out`, because those two could only ever start a delegate — a child nested
under the calling thread, whose answer is delivered back and who is settled
with its parent. When the user asks an orchestrator for "a brand new thread",
that thread landed under the orchestrator and disappeared with it.

`standalone: true` starts the thread at the top level of its project: no parent
link, no delivery back, no `wait_session` (there is no link to wait on), so an
orchestrator names the session id to the user instead, and the thread survives
the caller being settled or archived. It takes no delegation slot and is not
bounded by the caller's depth, which bounds how much work one thread hands out;
it runs at Settings › Permissions › Default access (or the project's own default), what a thread the user starts
by hand gets. Its prompt is delivered as the user's own first message, without
the `From thread …` header or the delegate report a child gets. The approval
card says **New thread** rather than **Delegate**, and the grant key is the
same `start`/`start:‹project›`.

A client below 15 is never shown the argument and has a call that carries one
refused (`start_session with standalone needs a newer RustCode app`), so an
older app cannot file the thread under the caller and then wait for an answer
that never comes. `PROMPT_HINT_V15` teaches it to a v15 orchestrator.



## External harnesses as orchestrators

Apps that are not threads of RustCode (Claude Desktop, Cursor, Codex) use the tools through their own scoped token: see `docs/mcp-outside-agents.md`.

Built (`rustcode/engine/src/orchestration/{hub,mcp_server}.rs`). When the
client advertises orchestration `>= 2`, an external harness thread gets the
same tools through an MCP server the engine injects into the harness:

```
RUSTCODE_ORCHESTRATOR_TOKEN=<t> rc mcp-orchestrator --session <thread id> --socket <path>
```

The per-thread token travels in the server's environment (ACP `env`, Codex
`env`), never in its arguments, so other local users cannot read it from the
process list. `--token` still works for manual testing.

MCP discovery and instructions use thread names, such as `list_threads`,
`read_thread` and `start_thread`, with `thread_id` or `thread_ids` for targets.
The server accepts the earlier tool names and ID fields as aliases. Calling
an older tool name still returns its legacy fields. Tools whose names
stayed the same can include both field names for calls without an ID argument.
Built-in tools and the engine-to-app ACP route use the legacy names documented
above.

With the desktop app attached, `compact_thread` requests native context
compaction. Omit `thread_id` to compact the calling thread, or pass the ID of
another thread reachable through the usual thread management rules. Compaction
waits for an active turn to finish and leaves the thread idle by default. Pass
`resume: true` to continue the task after compaction, for example between pull
requests. Queued work takes priority over the continuation.

The same environment carries `RUSTCODE_ORCHESTRATION_VERSION` (the client's
version), so the server lists exactly that version's tools and prompt hint — a
v3 app is never offered `thread_usage` or `query_data`, which it could not
answer, a v5 app is never offered `read_activity`, a v6 app is never offered
`manage_queue`, a v9 app is never offered `answer_request` or
`organize_threads` nor told that `message_session` takes `attachments`, and a
v12 app is never offered the v13 worktree pair, a v13 app is never told
`message_session` takes `steer`, and a v14 app is never told `start_session` or
`fan_out` takes `standalone`.

While the user has Smart UI on, the same environment carries
`RUSTCODE_SMART_UI=1` and the server also lists **`smart_ui_check`**
(`smart_ui::CHECK_TOOL_NAME`): a static check of a `rustcode-ui v1` block — its
size, a missing title, unclosed tags, an unbundled `rustcode-lib`, and what the
page's sandbox refuses (network, storage, `vh`, system colours on a canvas),
each with its line. The server answers it itself, without the socket, so it
works on a thread whose client never advertised Smart UI at all; the engine and
the harness pay one tool description for it. It does not run the page, so it
returns no script errors, height or screenshot (`docs/smart-ui.md`).

A thread on a harness with the orchestration tools (version 2 and up) also gets
**`run_workflow`**, **`workflow_status`** and **`stop_workflow`** (`workflow.rs`, #3394), answered by
the hub like the question tool: a JavaScript script, run in a sandbox with no
files, network or clock, calls `agent(prompt, options)` to start delegates under
the thread, and keeps its finished calls on disk so a restart continues it. See
[workflows.md](workflows.md).

A harness with no question tool of its own (Pi, OpenCode, Gemini CLI, a custom
ACP agent; `harness::needs_question_tool`) also gets **`ask_user_question`**
(`orchestration/ask_user.rs`, #3393), through `RUSTCODE_ASK_USER=1` in the same
environment. Claude Code (`AskUserQuestion`), Codex (`request_user_input`) and
the built-in harness (`ask_question`) never see it. A call carries 1 to 4
questions, each with 2 to 4 options (`label`, `description`), `multi_select`
and an optional `header`; the app adds the free-text answer itself, so the
agent does not list an "Other". The server checks the call and forwards it to
the hub, and the hub asks it through the thread's own permission channel as the
same question card Codex's `request_user_input` uses (`docs/acp.md`,
"Questions"). The thread reads "Needs you" and the question is in
`list_pending_requests` like any other. The agent gets
`{"answers": [{"question", "selected": [labels], "text"?}]}`. If the user
dismisses a question the call fails with a message to continue on its own
judgement and say which choice it made. A question sets no time limit of its own: it waits until the
user answers or the harness gives up the call, and cancelling the call or the
turn withdraws it.

Every thread that has the server also gets **`manage_pull_links`**
([Linked pull requests](#linked-pull-requests)), answered by the server
itself out of the watch store, for the same reason: it needs no client and no
orchestration version.

It also gets project memory: **`remember`** (`key`, `value`, optional
`category` and `scope`), **`recall_memory`** (`query`, optional `scope`) and
**`forget_memory`** (`key`, optional `scope`). The server answers them itself
against the calling thread's folder with the built-in tools' own handlers, so
an external thread and a built-in one on any worktree of the same repository
read and write one memory file, with the same limits (64 facts, 768 bytes a
value, 32 KiB a file) and refusals. No orchestration version gates them.

a stdio MCP server (`tools/list`, `tools/call`, `ping`; server name
`rustcode`), started by the harness with the engine's own executable:

- ACP children: one stdio entry in `session/new` / `session/load`
  `mcpServers` (`{ name: "rustcode", command, args, env: [] }`).
- Codex: `thread/start` / `thread/resume` `config` override
  `"mcp_servers.rustcode": { command, args, tool_timeout_sec }`, for that
  thread only. `tool_timeout_sec` is 1740, since Codex stops MCP calls after
  60 s by default and a wait may take 25 minutes plus the app's answer.

- Pi: `pi-acp` ignores `mcpServers`, so the engine starts it with
  `PI_ACP_PI_COMMAND` set to a small script that runs `pi --extension`. The
  extension (`harness/pi_extension.ts`) starts the same server (deferred, as
  for every harness but Claude Code) and the workspace's own MCP servers
  (stdio and Streamable HTTP, with RustCode's saved sign-ins), registers what
  each lists as `mcp__<server>__*`, and removes the token and the server list
  from the environment the agent's shell commands inherit. The workspace
  servers' tools are registered with Pi's `deferred` exposure: the extension
  keeps Pi's built-in `tool_search` declared, and the first prompt of a session
  carries one hidden message naming the servers, so a model loads only the
  tools it searches for (530 declared tools once put 260k tokens in front of a
  one-line task). A Pi without `tool_search` declares them all, as before. A
  `/compact` Pi declines ("Nothing to compact", "Already compacted") ends the
  turn with "Nothing to compact yet" instead of an error
  (`harness/compact_noop.rs`).

Each tool call goes to the parent engine over a local unix socket,
`<config>/run/orchestrator-<pid>.sock` (socket 0600, directory 0700; sockets
of engines no longer running are removed). The engine binds it lazily, when
the first external thread with orchestration starts or loads. Wire format: one
connection per call, one JSON line `{ session_id, token, tool, args }` in, one
`{ success, content }` out; closing early cancels the call, and so does MCP's
own `notifications/cancelled` for a call in flight. The engine checks
that the session is registered and the token (256 random bits, one per thread,
dropped when the thread closes) matches, then forwards through the same
`_rustcode/orchestration` request a built-in call uses, with the external
thread's id as `sessionId`, so the client rules and approvals apply unchanged.
The MCP server also validates arguments, so a bad call fails without
reaching the engine.

A harness that does not defer MCP tools sends every listed definition with
each request, so the server lists a core set by default (including `list_loops`
and `create_loop`) and leaves out the 14 tools few threads call: the project
tools (`read_project`, `create_project`, `clone_project`, `update_project`,
`remove_project`), loop mutations and legacy scheduling (`schedule_task`,
`update_loop`, `delete_loop`, `run_loop`), the workflow tools (`run_workflow`,
`workflow_status`, `stop_workflow`) and worktree handoff (`worktree_status`,
`handoff_worktree`). That is about a third of the list's bytes. The setting
`orchestration-all-tools` (off by default; `manage_settings`, or
`settings.json`) lists them too, for threads started after it changes, and the
server's instructions tell the agent so. A left-out tool that is called anyway
is answered as before. The built-in harness and `rc mcp-connect` are not
affected: they pick their tools another way.

On top of that, a harness other than Claude Code (which keeps MCP schemas out
of its prompt until ToolSearch loads them) gets a deferred list
(`RUSTCODE_DEFER_TOOLS=1`, from `harness::defers_mcp_tools`): only
`list_threads`, `read_thread`, `thread_status`, `update_thread`,
`request_secret`, `smart_ui_check` and `ask_user_question`, plus
`tool_search` and `call_tool`. `tool_search` returns the whole entries of up to
five matching tools, and `call_tool {name, arguments}` runs one through the
usual call path, so a harness that never refreshes its tool list can still
reach every tool. The list drops from about 32 KB to about 6 KB, roughly 6,500
tokens off each request. The desktop shows a `call_tool` row as the tool it ran
(`toolNames.ts` › `unwrapCallTool`), so nesting, waits and labels work as for
a direct call.

Capability flag `orchestration` (see below): in the `session/new` /
`session/load` answer, `true` only when the server was injected. Not on
Windows (no unix socket): `false`.

## Capabilities added

`checkpoints: bool`, `worktree: bool` (always true for external harnesses
too, since the engine prepares the cwd), `orchestration: bool`: always `true`
for the built-in harness (the tools still need a version 2 client); for an
external one, `true` in the `_rustcode/harnesses` snapshot where the engine
can inject the server (unix), and in a thread's answer whether it did.
`checkpoints` and `worktree` are `true` for every harness in the snapshot (the
engine does both); a thread's answer sets `checkpoints` to whether its cwd is
in a git repository. `initialize` also advertises `_meta.rustcode.worktrees`,
`checkpoints` and `threadStatus` (each `1`). The app advertises
`_meta.rustcode.orchestration = 17` while threads may orchestrate
(`state/orchestration.ts` `CAPABILITY_VERSION`), and the newest client gets the
v4 data-store tools, the v6 activity read, the v7 queue control, the v9
delegate pull-request tools, v10's `answer_request` and `organize_threads`, the
v11 project and scheduled-task tools, the v12 machine tools and the v13 worktree
pair, plus the v14 mid-turn `steer`, the v15 standalone argument, the v16
`machine` on the rest of the thread tools and the v17 one-way `return_to`; v8 adds no tool, only its prompt
hint.

## Keeping an orchestrator's context small

Every request an orchestrator makes resends its whole context, so what it
reads costs again on each later call. In measured Opus orchestrator threads,
most of that context came from the orchestrator reading diffs, files and logs
itself, then from delegates' final answers. Four things keep it small:

- The version 10 through 15 hints tell the orchestrator to leave reading,
  reviews and CI triage to delegates, check pull requests with `thread_status`,
  wait on all links in one long `wait_session` (or end the turn and be woken),
  and call `list_harnesses` once. Version 13 adds where worktrees stand
  (`worktree_status`) and handing one back to the user (`handoff_worktree`),
  which replace a `run_command` per worktree and the shell steps that used to
  move work by hand.
- A thread `start_session` or `fan_out` starts as a delegate gets its task
  with one more paragraph after it (`DELEGATE_REPORT`,
  `state/orchestration.ts`): end with a report of about 12 lines, with no code,
  diffs or logs. A standalone thread gets the prompt as the user's own, with
  neither the header nor the report. `message_session`
  messages are delivered as written.
- Answers are compact JSON, and `thread_status` names a worktree's or pull
  request's branch only where it differs from `branch`.
- Once the caller's context passes 25%, 50% and 75% of its window, the next
  successful answer carries a `context_note` saying how full it is and
  suggesting a handoff to a new thread. It is told once per quarter
  (`contextNote`).

### Private secret requests

Harness MCP tool `request_secret` takes `name` (an environment variable key),
`reason`, and `destination` (a dotenv file in the thread workspace), `env:
true`, or both. The user answers in a private card. Only confirmation or decline
reaches the harness; the value travels directly on the permission response and
is not a chat answer. Existing parent directories are required. Tracked files,
links and paths outside the workspace are refused. Files are replaced with
owner-only permissions. Agents should use this tool instead of asking for
credentials in chat, and must not read or print the destination. Commands can
still expose a value stored in a file if they print it.

With `env: true` the value is passed to commands instead (use case: an agent
needs an API key to run a deploy or a test, and the user pastes it once without
it showing in chat). The engine keeps it in memory for that thread only, never
on disk, and adds `NAME` to the environment of every later `run_command` the
thread runs, foreground or background. The tool result only says `$NAME` is
set. Any tool result, live command output and background completion that
contains the value shows `***` instead, before it reaches the model, the
transcript or `history.json`. Values shorter than four characters are not
masked. The value is dropped when the thread closes or the engine stops; ask
again after that. Only RustCode's built-in harness runs its commands, so an
external harness (Claude Code, Codex, …) that passes `env` is refused and told
to use `destination`. A background command's own log file under the thread's
task directory holds its raw output, as it did before.

### Relocating a project through MCP

`update_project({ path: "/code/old", destination: "/code/new" })` moves or renames
that folder on the same filesystem. Its destination parent must exist and the
destination must not exist. The approval names both paths; a display-name approval
never authorizes a folder move. Project names/defaults follow the folder.

Close every affected thread first, including idle threads still open in the engine.
Ask from a thread in another project: a running thread cannot move its own folder.
Thread IDs, transcripts and native harness session IDs stay intact; workspace,
additional-directory, repository and harness paths follow the folder. Harnesses
that scope native resume to a directory may start a fresh native session, as with
changing a thread's project folder. Linked worktrees, submodules, shared Git
objects, bare repositories and custom Git worktree paths are refused. A failed
record write restores earlier records and the folder and reports rollback errors.

### Read and replace thread to-dos

Use `thread_todos` through MCP or
`rc tools call thread_todos '{"thread_id":"<id>"}'`. Omit `thread_id` for the
calling thread. With a hub link, pass the target's `machine` from
`list_machines`. The result includes `todos` and `writable`.

From a local shell, `rc threads todos <id>` prints the list. Use
`rc threads todos <id> --set '[{"content":"Review changes","status":"pending"}]'`
or pass a path to a file containing the array. In MCP, send the same array in
`todos`. The array replaces the whole list in order. Pass an empty array
to clear it. See [harness support](harnesses.md#thread-to-dos).
