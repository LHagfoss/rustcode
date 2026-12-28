# Orchestration tools v3–v17

Part of [docs/orchestrator.md](../orchestrator.md).

## Explicit thread renames (v27)

`update_session` accepts `requested_by_user: true` when the user explicitly asks for a rename. This replaces a user-set title and records the new title as theirs. Automatic naming omits the flag and preserves their title. Older apps do not receive the argument.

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
| `list_projects` | `{ after? }` | `{ projects: [{ path, name, threads, working }], total, returned, has_more, next?, counts: { projects, returned_projects, threads, unassigned_threads, worktree_threads, child_threads } }`: every project the user has a thread in, most recently updated first, one page at a time (issue 4856). `unassigned_threads` counts the threads no project row holds because they have no project folder, which the listing used to drop | None |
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
| `thread_usage` | `{ since?, group_by?, project?, sections?, machine? }` — `harness` (default), `model`, `day`, `project`, `thread`, `account`, `machine`; `since` is `YYYY-MM-DD` or `YYYY-MM`; `sections` names `timing`, `failures`, `delivery` and/or `tokens`; `machine` (v24) reads another paired machine's store | `{ group_by, since, project, scope, rows, totals, truncated, note, machine, machine_id, not_recorded, other_machines?, machines_note? }`: tokens, the USD a harness reported and `best_cost_usd` (a cost for every turn, with its parts), per group, with `turns_without_tokens` so a silent harness is visible. Each requested section adds itself: `timing` (`rows` with `wall`/`model`/`tools`/`to_first_token`/`unmeasured` as `{ sum_ms, p50_ms, p95_ms, p99_ms, sample }`, `wall_missing`, `cumulative_ms`, `elapsed_union_ms`, `outliers`, `coverage`, `percentiles: "nearest rank"`), `failures` (`rows` with `calls`, `failed`, `classes` and `tools`, `totals`, the class meanings) and `delivery` (`rows` with `merged_prs`, `pull_requests`, `delegation`, the delivery vocabulary) — issue 4858, `docs/data-store.md` › Timing, failures and delivery — or `tokens` (raw counters beside normalized `uncached_input`, `cached_read`, `cache_write`, `output` and `reasoning`, each a number, `unknown` or `not_applicable`, with `counted`, `unknown`, `not_applicable`, `reasons`, the per-harness `semantics` table, and three costs that stay apart: `cost_usd` as reported, `estimated_api_equivalent_usd` from `prices.toml`, `billed_usd` unknown) — issue 4855, `docs/harness-usage.md` | None |
| `query_data` | `{ sql, limit?, machine? }`, one read-only statement, at most 1000 rows; `machine` (v26) selects an explicitly authorized directly paired machine | `{ columns, rows, truncated, machine, machine_id, not_recorded, other_machines?, machines_note? }` | None for a read-only outside grant; thread access rules still apply |

Each store is one machine's, and holds only the turns RustCode ran there: a
harness used outside RustCode (pi or Claude Code run in a terminal) is in no
store. So every answer names its machine (`machine`, `machine_id: "local"`),
says what is never recorded (`not_recorded`), and, when `machines.json` lists
other paired machines, names them in `other_machines` with `machines_note`
saying how to read theirs. `thread_usage` with `machine` (version 24) is sent
to an attached app, which reads that machine's `_rustcode/data/usage` over its
connection; an older app never sees the field and has a call with one refused.
Without an app, a directly paired target with the scoped usage endpoint answers
through authenticated ACP. The source and target must both allow cross-project
reads and the target must grant this device Read access. A refusal, offline or
older peer returns an error rather than this computer's data. The answer names
the target and `freshness: "live"`; it covers that machine only, not the fleet.
Headless MCP `query_data` with `machine` (version 26) uses the authenticated
direct paired connection and a separate read-only query endpoint. The source
and target must both allow cross-project reads, and the target must grant this
device both Read access and the separate data-query permission. On the target,
use `rc remote devices allow-data-queries <device-id>` to grant it and
`rc remote devices deny-data-queries <device-id>` to revoke it. An offline,
older or refusing target returns an error, never this computer's data. Hub
membership does not grant this query route. Desktop clients before version 27 do not advertise the `machine` argument.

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
`_meta` ([harnesses.md](../harnesses.md#starting-a-thread-on-a-harness)), so every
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
| `cleanup_worktree` | `{ session_id, settle? }` — `settle` is true by default | `{ session_id, removed: true, branch, branch_removed, recorded_branch?, recorded_branch_removed?, settled? }`. A refusal is `conflict`, with the reason (`active`, `dirty`, `unmerged`, `ignored_files`, `branch_changed`, `protected_branch`, `no_base` or `not_managed`) and, for unmerged commits, their subjects; `branch_changed` also names the merged-pull-request check that failed (no pull request for the branch, one that is not merged, a dirty tree, or commits not in its head). `unknown` means git could not answer and is an `unavailable` failure | Asked, allowed by Full access, grant `cleanup:<session id>` |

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
repository is touched.

When a desktop thread repeats a numbered request for the same pull request
in the same window, it shares the active wait and its original deadline.
Once that wait ends, a new request starts a fresh approval check. The chat
names the failing check from the saved result. For three or more consecutive
completed replies to the same failures, open **Earlier updates** to read the
older replies. The newest stays visible. Recorded file changes break the run.

`cleanup_worktree` asks `_rustcode/worktrees/cleanup`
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
| `organize_threads` | `{ session_ids: [id] (1..50), title?, pinned?, unread?, archived?, show_on?, hide_on? }` — `archived: true` settles the threads and `false` brings them back, the same status `update_session`'s `settled` sets; `unread: true` marks them unread, `false` marks them read. At least one change | `{ changed, threads: [{ session_id, title, pinned, unread, status, archived }], skipped?: [{ session_id, reason }] }`. A thread this caller cannot manage is skipped with the reason and the rest still change; a list with none it can manage is `not_allowed`. `changed` counts the threads one of the changes actually reached, and `threads` lists those: a value a thread already has is not a change, and a call that would change nothing writes nothing and raises no card | Asked once for the batch, allowed by Auto-edit and Full access, grant `organize:<sorted ids>` |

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
raises no card and answers `changed: 0`. With `show_on` or `hide_on` (a machine
from `list_machines`, passed without other changes) it sets whether that
computer's sidebar lists the threads (`docs/desktop.md` › Several machines), and
reaches threads of every project and machine (`state/hostVisibility.ts`).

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
machine's connection. A headless engine can also read supported inventories,
thread excerpts and usage over the authenticated paired transport. An outside
agent with Threads access and any required approval can interrupt a directly
paired thread through that transport when the peer grants Threads access and
both machines allow cross-project access. A lost response leaves the stop's
outcome uncertain; check the thread before retrying.

After the first headless `list_projects` call to a paired machine, the engine
keeps its authenticated inventory connection open and reconnects through the
saved routes with backoff if it drops. After an engine restart, the next call
opens it again. A request during reconnect or another inventory returns an
error to retry, never this computer's inventory. The caller's scope and any
approval are checked for each call, and the peer's permission is checked for
each request. If the peer disables access, its owner can allow it again; a
revoked pairing must be paired again. Other headless operations still connect
for each call.

For a headless `list_machines(stats: true)`, each machine's `usage` reports a
live read or a reason it could not be included. `fleet_usage` sums recorded
turns and reported cost over included machines only, and counts incomplete and
unavailable machines separately. Each successful read carries the caller’s
receipt time in `usage.as_of`. Each machine’s usage and the fleet summary
also include raw `input_tokens`, `output_tokens`, `cached_tokens`,
`cache_write_tokens`, their `turns_without_*` counts and `turns_without_cost`.
`fleet_usage.counter_machines` counts contributors per field. Missing or
inconsistent fields are excluded independently. No contributors gives null.
Raw counters can overlap, so do not sum them to estimate total tokens.
Missing cost remains unknown. Remote usage
does not provide thread or project counts, so its `stats.coverage` is `partial`.
Hub members are left uncovered here: request their usage through the hub.
Source cross-project restrictions, caller read approval and target paired
permissions still apply; a TCP probe alone is not authentication.

| Tool | With `machine` |
| --- | --- |
| `list_machines` | This computer (`current: true`) and each paired machine: `{ id, name, platform, version?, state, reason?, cause?, retry_in_secs?, route?, routes?, last_connected?, running_threads, pending_requests, harnesses, projects }` (v16 fields below). Five answers sit beside `state`, each with its own reason, because one status cannot say whether a machine is listed, reachable, signed in, usable or current: `registration` (`state`: `this_computer`, `paired` or `listed_elsewhere`, with `source` and `paused?`), `reachability` (`state`: `reachable`, `unreachable` or `unknown`, `probed`, and `routes` with per-route `state`, `outcome`, `latency_ms?`, `last_probe` and `last_connected`), `authentication` (`authenticated`, `unauthenticated` or `unknown`), `actionable` (`state`: `true`, `false` or `null`, with `needs` naming what it would take) and `analytics` (`fresh`, `stale` or `unknown`, with `as_of` and `age_secs`). A machine with no saved route is `unknown`, never `unreachable`; a TCP probe sends no token, so a paired machine's `authentication` is `unknown` until an authenticated request succeeds; and a machine that published no capacity report is `unknown` rather than `0`. With `stats: true` each row also carries `stats`: `coverage` (`included`, `partial`, `unreachable`, `unauthenticated`, `unauthorized` or `unknown`), `reason`, and `threads`, `projects`, `turns` and `cost_usd` with the `as_of` they were read at — a machine that could not be read answers `unknown` for every one of those, never `0` — and the answer adds a `fleet` block (`machines`, `included`, `partial`, `unreachable`, `unauthenticated`, `unauthorized`, `unknown`, and a note about coverage). `state` stays for the app's own view, and is `connected`, `connecting`, `reconnecting` (no route answered; the app retries on its own), `unavailable` (a route answered and the machine would not serve this computer), `revoked` or `offline`. A machine that is not connected says why in `reason` (the app's words), names it in `cause` (`unreachable`, `server_not_running`, `version_mismatch`, `not_allowed`, `rejected_token`, `busy`, `rejected`, `dropped`), and gives the seconds to its next attempt. `route` is the route in use, else the one that answered last. `routes` is each saved route, `{ kind, address, encrypted, probe }`, where `probe` is the last test (`{ result: reachable \| refused \| timeout \| unreachable, latency_ms?, tested_at }`) or `null`; `probe: true` tests every route first, then tries every machine that is not connected again at once and waits up to ten seconds for each to connect or say why not, and the answer says `probed: true`. `harnesses` is that machine's list (`[{ id, name, available }]`). `capacity`, when the machine's fleet report has one, is `{ cores, load1, memory_free_mb, on_battery, running_turns, at, age_secs, stale }` (stale past three minutes; see `docs/remote.md` › Machine names and the fleet). `projects` is its project names: the folders its threads really run in, never the home folder or root its engine lists for a thread that recorded none, and never two spellings of one folder (Windows' `\\?\` prefix is dropped, issue 3425) |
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
