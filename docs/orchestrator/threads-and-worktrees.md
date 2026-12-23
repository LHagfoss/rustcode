# Worktrees, thread status, pull requests, and checkpoints

Part of [docs/orchestrator.md](../orchestrator.md).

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

### Parallel work and cleanup

In a new desktop thread in a Git project, start the message with
`Full send`, `Full stop`, `$full-send`, `$full-stop`, `/full-send` or
`/full-stop`. The composer shows **Clean after merge** or **Keep worktree**.
Click the branch control to name the branch. The engine uses the local
`origin/HEAD` ref when available and otherwise the main checkout's HEAD.
Check for upstream changes before integrating. A follow-up reuses the recorded
choice. Mentioning a skill in the middle of a message does not switch modes.

- Full Stop keeps the branch, worktree and thread after a merge. RustCode
  refuses automated merge requests from or targeting that thread and refuses
  worktree cleanup. Use manual worktree removal and Settle when ready.
- Full Send waits for the watched merged commit and safe cleanup before
  automatically settling. This preference grants no merge permission.
- Ordinary worktree threads keep the existing merge and settlement behavior.
  An idle thread that still shares the checkout can delay cleanup until it
  settles. A thread waiting for input also holds its checkout.

Open **Thread info → Project worktrees** to review branches, reasons to keep
them and files changed in multiple managed worktrees on that machine. Close
and reopen to refresh. `rc worktree list --json` includes the shared paths.
The comparison covers changes since each recorded base, plus untracked files.
The list samples at most 500 entries per Git query and 20 matches per worktree
within a three-second scan budget. Missing results are inconclusive.

A managed worktree turn can receive a brief Git summary for up to six other
unsettled worktrees in that repository. This uses local branch and file names,
without reading peer conversations or sending another model request. The
summary is advisory. Shared checkout turns can still edit the same files.

ACP turns take shared locks on their checkout. Git actions in the app,
checkpoint restores, handoffs and removal need exclusive access. An operation
that cannot get the lock reports a busy checkout. Locks coordinate processes
using the same RustCode configuration on one machine. External editors, shell
commands and independently opened terminals do not participate. Stop any
external processes yourself before removing their working directory.

### Starting a thread in a worktree

`session/new` `_meta.rustcode.worktree = { "repo": "/abs/repo", "branch"?: "…", "title"?: "…", "workflow"?: "full-send" | "full-stop" }`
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
operational event with its `outcome`, and each merged head is tried once per
thread per engine run. Settling during the final turn does not make the
checkout idle. Cleanup waits for all threads using it to finish.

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
| `merge_when_green` | An engine-hosted harness validates the PR against the target thread’s branch and asks through its permission channel, unless the caller runs at Full access and the target is itself or its own delegate. A numbered own-PR merge then returns `watching`; the engine waits for CI and delivers the outcome as a follow-up turn. The outcome is also saved as `merge-<number>.json` in the thread folder. With no permission channel, nothing is merged. |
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
