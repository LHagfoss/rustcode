# ACP server integration

The desktop launches `rc --acp` for the ADE protocol described here.
The [terminal agent](../rustcode/tui/README.md) exposes its own ACP v1
server over stdio. It supports sessions, model selection, prompts, cancellation
and permission requests. The ADE-specific extensions belong to `rc`.

To start the ADE server, run

```bash
rc --acp
```

ACP stdout is reserved for protocol traffic. Launch the process as a child,
initialize it, create a session, and submit prompts through the ACP v1 methods.

## Sessions and configuration

`session/new` creates an isolated RustCode session. The request's working
directory becomes the task working directory and default project scope. The
trusted default permits paths outside the launch workspace. Explicitly
restricted modes retain the workspace boundary; YOLO overrides those restrictions
and auto-approves tool permissions without changing the saved configuration. Model and tool settings come from
the normal RustCode configuration stack:

```text
CLI overrides > nearest .rustcode/config.toml > global config.toml > defaults
```

Configured MCP servers start before ACP prompts are handled. The optional
MCP-over-ACP transport is not required.

RustCode advertises session-close support. `session/close` removes the session
route, cancels its active prompt, aborts pending task-start barriers, and stops
that session's live background processes. Closing the stdio transport performs
equivalent cleanup for all sessions.

## Prompt serialization and cancellation

Prompts within one session are serialized. Separate sessions remain isolated.
A cancel notification targets the active turn for that session.

Turns of different sessions can run at the same time in one engine. Each
turn's debug lines and `[op]` events, including those logged by its tools,
are filed under that turn's own session (`sessions/…/<id>/logs/debug.log` and
the `session_id` field), not under whichever session most recently became the
process's active one. When reading a session's log, a sudden jump in
`rendered_history_messages` between rounds is therefore real history, not
another chat's turn.

Cancellation stops model/tool execution for the prompt, but a command already
detached into the background is not implicitly discarded solely because the
model turn was cancelled. Its eventual completion is persisted independently.
The cancelled prompt is never resumed. Use `manage_task`, session close, or an
explicit session stop to terminate detached work.

## Background tool calls

ACP background calls follow this sequence:

1. RustCode registers the provider's original tool-call ID before spawning.
2. The client receives `ToolCall` with `InProgress`.
3. The detached command runs while the logical prompt is paused.
4. RustCode persists the terminal result in session history.
5. The client receives exactly one terminal `ToolCallUpdate` using the same
   provider tool-call ID.
6. If the prompt remains active, RustCode resumes it with the existing turn
   context, tool-round budget, and verification state.

Fast commands cannot publish a terminal update before `InProgress`; a start
barrier enforces ordering. Synthetic completion history remains visible to the
model but is not replayed as a duplicate ACP terminal update.

Terminal statuses reflect the real outcome: completed, failed, or cancelled.
The generated RustCode task ID remains an internal task-management identifier
and is not substituted for the provider call ID in ACP updates.

## Thread access

A prompt's `_meta.rustcode.access` (`ask`, `edits` or `full`) says what the
thread may do without asking. With `accessUpdates: true` beside it, the client
promises to send `_rustcode/session/access` `{ "sessionId", "access" }` when
the user changes it during a turn, and the engine answers the approvals the
access covers without sending `session/request_permission`. Without it every
approval goes to the client. Questions, secrets and plan reviews always do.

External private requests with `_meta.rustcode.secretReceipt: true` stay live
across normal turn completion until the caller disconnects, the thread stops,
or the user answers. An empty agent message chunk carries
`_meta.rustcode.secretResult` with the tool call `id` and a `status` of
`saved`, `failed`, `declined` or `cancelled`. Only the submitting desktop
queues a follow-up for an idle thread on save success or failure. A receipt
contains no value or path. Older requests keep their turn lifetime.

## Questions

ACP v1 has no method for asking the user a question, so a pending
`ask_question` is sent as `session/request_permission`. Its options are the
question's answers (`question_option_<index>`, kind `allow_once`) plus
`question_cancel` (kind `reject_once`); choosing Cancel, or answering
`cancelled`, cancels the turn, as Escape does in the terminal. Every question in
a chain is sent in turn, each at most once.

The request carries `_meta.rustcode` with `kind: "question"`, `version: 2`, the
`questionId` and `answerKinds: ["options", "text", "attachments"]`, and the full question in
`toolCall.rawInput`. A RustCode-aware client can answer with several options or
free text by selecting any answer option and adding `_meta.rustcode.answer`:
`{"options": ["A", "B"]}` or `{"text": "..."}`. The engine validates that answer
like a terminal answer; one it cannot take cancels the question.

An answer can include `attachments` beside text and options. The engine saves
pasted images on the thread’s computer and records the same image markers as
a regular prompt. Asynchronous Codex answers and their follow-ups include the
images as input blocks. Only images saved with the answer batch are eligible.
Text-only replies retain the markers, and inline files use Markdown fences
longer than any backtick run in the file.

Codex can emit asynchronous questions just as its turn completes. RustCode
advertises `_meta.rustcode.followUpQuestions: 1` and sends a revisioned
`agent_message_chunk` with an empty text block and `_meta.rustcode` fields
`followUpDeliveryId`, `followUpRevision`, `followUpQuestion` and
`followUpQuestions`. The array preserves each question's ID, request and any
answer already accepted. A client submits an answer or dismissal through
`_rustcode/session/followUpAnswer` with `sessionId`, `deliveryId`, `toolCallId`
and the usual permission `response`. The reply reports `accepted`, `replayed`
or `conflict` and may include a newer update. The first accepted answer wins;
a repeated identical answer is idempotent. `followUpActiveAnswers` reports
answers accepted while the turn is still running, and `followUpResolved`
reports a claimed, finished or dismissed batch. Revisions belong to a delivery
ID, so clients track them separately when several batches remain open.

The engine retains these questions and answers in the thread's storage and
replays their current state on load. A completed batch uses its delivery ID as
a queued-prompt receipt so clients cannot each start a separate follow-up.
If two clients race to send a saved answer, the losing prompt receives
`error.data` with `code: "follow_up_already_claimed"` and the matching
`deliveryId`. It removes its own pending copy and follows the winning turn.
If the engine exits while a question is active, reopening the thread recovers
the unanswered portion as a follow-up; an ownership lock prevents a load from
recovering a question whose original turn is still alive. A successful Codex steer is
recorded immediately so a restart skips that item even if the turn is still
running. If a steer or queued follow-up was interrupted before confirmation,
RustCode shows the saved answers and asks before sending them again.
When an interrupted delivery is retried, a new delivery ID is issued and
`followUpReplaces` lists the old IDs; clients clear their obsolete queued copies.
Sending a normal prompt dismisses unanswered follow-ups, but keeps interrupted
answers until the user decides what to do. An automatic follow-up leaves other
batches intact.

A harness without a question tool of its own gets `ask_user_question` from the
`rustcode` MCP server (`docs/orchestrator.md`). The engine sends each of its
questions to the client as this same `session/request_permission` request, one
at a time, so a client that renders `ask_question` renders these too.

## Thread browser

The desktop uses `_rustcode/browser/state` to discover a running browser
without starting one and `_rustcode/browser/stream` to subscribe by session
and client. Panel results include `tabs` (thread-local numeric IDs), `active`
(0 when idle) and `revision`. A changed revision on a `_rustcode/browser/frame`
notification signals the client to refresh navigation and viewport state.
Clients tolerate older responses without these fields.

Alongside goto, reload, back and forward, `_rustcode/browser/navigate`
accepts new, switch and close (the latter two take `tab`), hardReload,
clearCache, clearCookies,
appearance (system, light or dark in `appearance`) and find (`query` and
optional boolean `backwards`, returning `found`). All requests use the thread's
`sessionId` on its engine. See [Computer use](computer-use.md).

## Localhost preview

No current client advertises this capability (the SwiftUI app that did was
removed in #2820; see #4370).

A client that sends `clientCapabilities._meta.rustcode.preview` (version 1) at
initialize gets the `localhost_preview` tool in its sessions; no other client
sees it. Each call is sent to the client as the extension request
`_rustcode/preview` with `{"sessionId", "operation": {"action", …}}`, and the
client answers `{"ok": true, …}` or `{"ok": false, "error": {"code",
"message"}}`. The engine reports success only for `"ok": true` and bounds every
call with a timeout and the turn's cancellation. The protocol, the client's
approval and origin rules, and the limits are in [preview.md](preview.md).

## Skills and MCP servers

These extension requests back the app's Settings pages:

- `_rustcode/capabilities` (`{}`) answers with `{"skills": [...],
  "mcpServers": [...], "configPath"}`. A skill has `name`, `description`,
  `path`, `source` (`workspace`, `universal`, `rustcode`, `configured`,
  `claude-project` or `claude-user`; the last two are a harness's own read-only
  roots), `readOnly` (true for exactly those two sources, so a client hides its
  Edit action) and `enabled`. A server has `name`, `transport` (`stdio` or
  `http`),
  `target` (credentials masked), `enabled`, `scope` (`user`, `project` or
  `session`), `connection` (`connected`, `not_connected`, `disabled` or
  `failed`), `tools` and `error`. Header and environment values are never sent.
- `_rustcode/capabilities/set` (`{"kind": "skill" | "mcp", "name", "enabled"}`)
  saves the toggle to the user config, starts or stops an MCP server in this
  engine, and answers with the fresh snapshot. An unknown skill or a server the
  user config does not declare is an `invalid_params` error; a server that
  fails to start is reported as `failed` in the snapshot.
- `_rustcode/capabilities/mcp/add` (`{"name", "target": [...], "transport"?:
  "stdio" | "http", "env"?: ["KEY=value"], "headers"?: ["Name: value"]}`)
  validates the server like `rc mcp add`, saves it to the user config,
  starts it in this engine and answers with the fresh snapshot. A duplicate
  name or a target that does not fit the transport is an `invalid_params`
  error; a server that fails to start is still saved and reported as `failed`.
- `_rustcode/capabilities/mcp/update` (`{"name", "env"?: ["KEY=value"],
  "retain_env"?: ["KEY"], "headers"?: ["Name: value"], "retain_headers"?:
  ["Name"]}`) replaces a configured server's env (stdio) or headers (http):
  listed keys take the new value, keys in `retain_*` keep their saved value,
  and keys in neither are removed. It reconnects an enabled server and answers
  with the fresh snapshot. Saved values are never returned; a server the user
  config does not declare or a field for the other transport is an
  `invalid_params` error.
- `_rustcode/capabilities/mcp/remove` (`{"name"}`) deletes a server from the
  user config, stops it, and answers with the fresh snapshot.

Semantics and scope are described in
[configuration.md](configuration.md#turning-skills-and-mcp-servers-on-and-off).

## Harnesses

A thread can run on an external coding agent (Codex, Claude Code, Gemini
CLI, OpenCode, any ACP agent) instead of the built-in harness. The
contract is in [harnesses.md](harnesses.md); the requests are:

- `_rustcode/harnesses` (`{}`): every harness with its detection,
  capabilities and models, the defaults and `onboarded`.
- `_rustcode/harnesses/models` (`{"harness", "refresh"?}`): `{"models": [...]}`,
  starting the harness briefly when its models are not known yet, or always
  with `refresh`.
- `_rustcode/harnesses/customModels` is local to the desktop engine. Pass
  `harness` (`rustcode`, `pi` or `opencode`) and `action`. Each entry has
  `url`, `model` and `key` strings. The key is an environment variable
  name or an empty string. `list` returns `{entries}`. `discover` reads
  `entry.url` and `entry.key` and returns `{models}` with model IDs.
  `save` takes `entry` and optionally the original `previous` entry for an
  edit. `remove` takes `previous`. Both mutations return `{}` and reject
  stale entries. Refresh the harness model listing after a change.
- `_rustcode/harnesses/set` (`{"id", "enabled"?, "command"?, "env"?, "name"?,
  "kind"?}`): turn a harness on or off, override its command, or add a
  custom ACP harness.
- `_rustcode/harnesses/remove` (`{"id"}`): remove a custom harness.
- `_rustcode/harnesses/default` (`{"harness", "model"?, "effort"?}`): what
  new threads start with.
- `_rustcode/onboarding/complete` (`{}`): first-run onboarding is done.

Each answers with the fresh snapshot (`models` with its list). `session/new`
with `_meta.rustcode.harness` starts a thread on that harness; the rest of
the thread is standard ACP.

## Orchestration

A client that hosts threads advertises `clientCapabilities._meta.rustcode.orchestration`
in `initialize`: `1` for the M1 tools (`list_sessions`, `message_session`,
`wait_session`), `2` to add `read_session`, `start_session` and `fan_out`
([orchestrator.md](orchestrator.md)). The engine sends each call to the
client as a `_rustcode/orchestration` request
(`{"sessionId", "tool", "args", "callId"}`); the client answers with the
result or `{"error": {"code", "message"}}`, and the engine sends
`_rustcode/orchestration/cancelled` (`{"sessionId", "callId"}`) when it drops
a call before that answer arrives. With `2`, external harness threads get the
same tools through the injected `rc mcp-orchestrator`, and their
calls arrive the same way under the external thread's id; the thread's
`_meta.rustcode.harness.capabilities.orchestration` says whether it has them.

## Worktrees, thread status and checkpoints

The contract is in [orchestrator.md](orchestrator.md); the requests are:

- `_rustcode/worktrees/create` (`{"repo", "branch"?, "title"?, "base"?}`):
  a git worktree under `<config>/worktrees/<repo-name>/<slug>`, answered as
  the `Worktree`.
- `_rustcode/worktrees/list` (`{"repo"}`): `{"worktrees": [...]}` with
  `dirty`, `ahead`, `behind` and `session_ids`. Optional `retention` summarizes
  the current cleanup check. Optional `overlap` lists a sample of file paths
  changed in more than one managed checkout.
- `session/new` accepts `_meta.rustcode.worktree.workflow` (`full-send` or
  `full-stop`). The worktree in the reply and on load/list carries the
  same value. Omit for ordinary worktrees. Older engines may ignore the field.
  See [parallel work and cleanup](orchestrator/threads-and-worktrees.md#parallel-work-and-cleanup).
- `_rustcode/worktrees/remove` (`{"path", "force"?}`): refuses a dirty or
  unpushed worktree (`error.data.reason`) unless `force`.
- `_rustcode/session/status` (`{"session_id", "status": "review" | "done" |
  "idle"}`): `{}`.
- `_rustcode/session/pin` (`{"session_id", "pinned": bool}`): `{}`. The pin
  is stored with the thread (`pin.json`), so the terminal UI and the apps
  agree; archiving a thread is the `done` status.
- `_rustcode/session/todos` (`{"session_id", "todos": [{"content", "status",
  "priority", "blocked_reason"}]}`): `{"todos", "writable"}`. Replaces the
  thread's to-dos; an empty list clears them. Clients get the new list as a
  `plan` update (threads access).
- `_rustcode/folders/sync` (Full access over the relay) merges optional
  `rows` and `groups` into the engine's private `sidebar/folders.json`. Send an empty
  object to read. A reply contains `revision` and the merged rows, omitting
  rows when the caller supplied that revision and nothing changed. Each
  folder ID maps to a label and optional repository name. Each
  `host/thread` key maps to a folder ID or `unassigned`, with `loose` for
  deliberate removals. `groups` holds the independent manual groups in the
  same row format. Older peers ignore it and keep syncing `rows`.
  Each `order:section` holds manually ordered `ids`.
  Every row has an integer `rank` and a `stamp` (14 decimal digits of
  logical milliseconds followed by a UUID). Greater stamps win per key.
  A row without its former label or assignment retains a deletion. Desktop
  seeds preexisting layouts at time zero. The serialized layout is bounded
  to 800 KiB to fit a relay frame. The replicated rows contain no workspace paths.
  The desktop can also send a separate optional `appearance` object to the
  owning machine. Its `machine` is a glyph name and `icons` maps that machine’s
  project paths to a `Symbol:Color` pair, a PNG data URL (up to 64 × 64),
  or an empty string to remove the icon. These updates stay in the host’s
  private `sidebar/appearance.json` (4 MiB limit) and never enter replica rows.
- `_rustcode/session/show` (`{"session_id", "machine", "shown": bool}`):
  `{"shownOn": {"<fleet id>": bool}}`. Whether the computer with that fleet id
  lists the thread; a computer with no entry lists its own threads only. Kept in
  the thread's `metadata.json`, carried as `_meta.rustcode.shownOn` on
  `session/list` (an empty object when there is no mark) and sent as a
  `session_info_update` when it changes. Threads access over the relay.
- `_rustcode/checkpoints/list` (`{"session_id"}`),
  `_rustcode/checkpoints/diff` (`{"session_id", "turn", "preview"?}`) and
  `_rustcode/checkpoints/restore` (`{"session_id", "turn", "rewind"?, "keep"?, "expected_tree"?}`).
  With `preview: true`, diff returns patches from the current worktree back to
  the checkpoint and a `preview_tree` id. Pass it as `expected_tree` to reject
  a restore if the worktree changed before confirmation. Older engines omit
  the id and return the normal single-turn diff.

`session/new` with `_meta.rustcode.worktree` starts the thread in a new
worktree. `session/new`, `session/load` and `session/list` carry
`_meta.rustcode.status` and `_meta.rustcode.pinned` (and `worktree` for a
worktree thread); a status or pin change is sent as `session/update`
`session_info_update` with `_meta.rustcode.status` or
`_meta.rustcode.pinned`.

`session/list` also carries `_meta.rustcode.execution` (`idle`, `running`,
`needs_input` or `stalled`), independent of the thread's settled status.
Older engines omit it; clients must treat its absence as unknown.

The desktop follows `nextCursor` until the owner returns a final page.
On startup, an empty local list shows the first page immediately. Older
threads are considered missing only after the final page. Refreshes keep
the existing list until all pages arrive. A newer read supersedes an older
one, and a repeated cursor or a page without progress stops the read.

A `session/list` request can hint at the page size with
`_meta.rustcode.pageSize`. The engine defaults to 50 rows and caps positive
integer requests at 200. The desktop asks for 200 on local continuation
pages to reduce repeated directory scans. Older engines ignore the hint.

Lists and status updates include `_meta.rustcode.statusVersion` on newer
engines. This counter belongs to one thread and persists across reconnects.
Changing or clearing the stored status increments it. Live activity alone
leaves it unchanged. The mirror uses it to order changes with identical
transcript times. Older engines may omit it.

The engine also broadcasts snooze deadlines and folder moves as
`session_info_update` metadata. Folder moves include the current worktree
descriptor, or null when the thread has left its worktree. Status, snooze and folder notifications carry
`statusRevision`, `snoozeRevision` and `folderRevision` respectively. A revision
increases for each notification from that engine process; clients compare it
per thread and field, and discard older or duplicate updates. Revisions start
over when the engine reconnects. Older engines omit them, so clients refresh
the authoritative list and ignore responses superseded by a newer read.

`session/list` includes `_meta.rustcode.waitingCommands` when a thread is
parked on background commands. Clients that list threads receive
`_rustcode/session/activity` changes even before attaching to the transcript.

## Replay cursor

Every update of a session's stream (what its turns, tools and title changes
send, and a prompt shown to its other clients) carries a cursor in
`_meta.rustcode.cursor`, a number that only grows. Each update is numbered,
logged and queued to every client under one lock, so a client gets cursors in
increasing order and never an update behind one it has not been sent.

What a load sends to rebuild a view (the transcript, the running turn, the
title, commands and usage, and the reset marker below) is not in that stream
and carries no cursor. The `session/load` answer carries the client's cursor
in `_meta.rustcode.cursor`: the newest update queued to that connection before
the answer, so everything up to it has been sent. A client keeps the greatest
cursor it has, with two rules:

- Do not store the cursor of a load before its answer has arrived. A load cut
  off halfway leaves nothing to resume from, so the next one is a full load.
- On a `reset`, drop the stored cursor along with the view, and store the
  answer's. (A cursor that was too old to resume stays too old, so asking
  again with it also rebuilds.)

Thread status updates sent to every client for the thread list have no cursor.

`session/load` accepts `_meta.rustcode.resume: {"cursor"}`, the cursor the
client last saw:

- The engine keeps the latest updates of each open session in memory (8,192
  updates or 8 MiB as JSON, whichever comes first). When every update after
  `cursor` is still kept it sends only those, each with its own cursor, then
  streams live, with nothing missed or sent twice. Nothing else is sent: not
  the transcript, and not the title, commands and usage a plain load adds.
- Otherwise the cursor is too old, from before the engine restarted or the
  session was closed (cursors start from the clock, so an earlier run's never
  fall in a later log, as long as the clock does not step back), or from the
  future. The engine sends an empty `session_info_update` with
  `_meta.rustcode.reset: true` (also in the answer), then everything a load
  without `resume` sends. The client clears what it shows of the session at
  the marker.
- A rewind (`_rustcode/rewind`, a checkpoint restore that rewinds the chat)
  cuts the history without an update, so it ends every resume from before it.
- A load without `resume` behaves as before, plus the cursors, and never gets
  a `reset`.

Each connection keeps its own position; the engine holds none for them. A
prompt shown to the session's other clients is logged too, but not sent to the
connection that sent it, so that connection's cursors skip it; if it drops
before the next update it gets its own prompt again on resume.

When an external harness accepts `_rustcode/steer`, the other attached clients
receive a `user_message_chunk` with `_meta.rustcode.steered: true`. It appears
inside the current turn and in its live replay. The sending connection already
shows the message. A rejected steer stays with the sender for queuing.

## Queued prompt delivery

`_rustcode/session/queuedPromptReceipt` takes
`{"sessionId", "deliveryId", "prepare"?: bool}` and returns
`{"status": "missing" | "ready" | "claimed" | "finished"}`. The client uses a
stable ID for the queued row. Preparing it on an open session creates a
durable receipt with status `ready`. Repeated preparation leaves the
receipt unchanged. The receipt belongs to the engine on this computer, and
a paired app prepares and reads it over the relay as it does
`_rustcode/session/pin` (threads access).

Send the prepared ID in `session/prompt` at
`_meta.rustcode.queuedPromptDeliveryId`. Only one request can claim a ready
receipt, even across connections. After the prompt returns, including on an
error, the engine records `finished` before answering. The client can clear its
copy after a response or after reading a finished receipt. A receipt records
the delivery state and does not store prompt text or attachments.

The optional `agentCapabilities._meta.rustcode.serverInstance` is an opaque
identifier shared by connections to the same process. The desktop saves it
with local running thread IDs. Reconnecting to that process skips recovery
prompts even for turns that finished while the window was closed. Older
servers omit it, so the desktop also checks live execution status.

The engine advertises `queuedPromptReceipts: 1` in
`initialize.agentCapabilities._meta.rustcode`.

After an interrupted connection, a lookup with `prepare` omitted can confirm
that a prompt finished or is still ready for submission. `claimed` can mean
the prompt is running or that the engine stopped before recording its result.
A previously prepared `missing` receipt can have expired or been pruned.
Keep the row for review in either case. Older engines respond with method
not found, and a client can use the original prompt flow for new deliveries.

## Slash commands

A session's commands arrive as `session/update` `available_commands_update`
when it starts (`session/new`) and when it is reopened (`session/load`), with
the RustCode action in `_meta.rustcode.action` and `_meta.rustcode.report` on
the bare read-only ones. `_rustcode/commands` (`{}`) answers the same update
as a single value (`sessionUpdate`, `availableCommands`), so a client can offer
the commands before it has a session to advertise them on: the desktop app's
new thread shows its drawer from it, then follows the harness that thread
starts on.

Every enabled skill is advertised too, with `_meta.rustcode.action: "skill"`
and an arguments input, so a client can offer `/release-automation` by name.
`discover_skills` leaves a harness's own roots out: Claude Code advertises the
skills under `.claude/skills` itself, and the app adds the engine's beside
them. A client sends a skill as `/name arguments`; the built-in harness keeps
that text as a prompt rather than reading it as an unknown command, and
`skills::skill_routing_hint` points the model at `use_skill`.

## Shared desktop appearance

`_rustcode/settings/get` advertises `desktop-appearance` as an object, empty
by default. Full-access peers use `_rustcode/settings/set` when settings
following is enabled. The optional fields are `theme` (system, light, dark),
`themeActive` (theme name), `textSize` (small, medium, large), `chatWidth`
(comfortable, wide, full), `density` (detailed, compact) and `working`
(boolean). The engine rejects unknown fields and project overrides.
`_rustcode/settings/changed` carries the snapshot. The receiving desktop
decides locally whether to apply it. Skip this key if the peer omits it.

## Themes

`_rustcode/themes` (`{"cwd"?}`) answers `{"active", "themes": [{"name",
"description", "source", "path"?, "mode", "tokens", "radius"}]}` with every
core desktop token resolved and optional component colours in `tokens`; `_rustcode/themes/set` (`{"name", "cwd"?}`) makes a
theme active and answers the same; `_rustcode/themes/new` (`{"name",
"from"?, "cwd"?}`) writes a user theme copied from `from` and answers
`{"path"}`; `_rustcode/themes/changed` carries the
same snapshot when a theme file or the active theme changes (debounced
200 ms). `_rustcode/themes/edit` previews a palette or creates a named
copy with desktop overrides and returns one theme entry. See [themes.md](themes.md).

## Subscription resets

Settings → Usage calls local-only `_rustcode/usage/reset` with the plan
`id` and opaque `fingerprint` from `_rustcode/usage/plans`. Without
`confirm` the call only checks availability. A usable offer returns
`{count, kind, key}`. After explicit confirmation, send the same parameters
with `confirm` set to the returned key. The engine rechecks the login and
offer, then uses that key for provider idempotency. Only `status: "reset"`
confirms success. Refresh plans after an attempt. The paired relay refuses
this method.

## Paired thread reads

`_rustcode/paired/read_thread` reads one local thread through an authenticated
paired ACP connection. It takes an unqualified `session_id`, optional
`last_turns` and optional byte `offset`, and returns the bounded `read_session`
page (`session_id`, `title`, `status`, `project`, `text`, `offset`, and either
`next_offset` or `complete`). The remote gateway requires device `read` access,
and the receiving machine checks its cross-project read setting before loading
the thread. The calling machine separately checks the agent's scope and read
approval. The endpoint does not expose raw queries or forward to another peer.

## Paired usage reads

`_rustcode/paired/usage` runs the existing usage reader for an authenticated
paired device with Read access. It accepts `since`, `group_by`, `project`,
`thread_id` and `sections` in the same form as `thread_usage`. The receiving machine checks
its cross-project setting before opening the store; the calling machine checks
its caller's scope and read approval separately. It does not accept a `machine`
argument or raw SQL and cannot forward the request to another peer.

## Machine stats

`_rustcode/machine/stats` (`{}`) returns a point-in-time sample of the host's
live load: `hostName`, `uptimeSecs`, `load` (`[1m, 5m, 15m]`), `cores`,
`cpuPercent`, `memoryUsedBytes`, `memoryTotalBytes`, `diskUsedBytes`,
`diskTotalBytes`, `networkReceivedBytes`, `networkSentBytes`,
`engineMemoryBytes`, `engineLagMs`, `sampledAtMs`, plus `pressure`
(`"ok" | "warn" | "high"`) and `warnings` (`[{ kind, severity, summary,
detail }]` for `memory`, `disk`, `cpu` and `engine_lag`). Read-only, so a
paired device at `read` access may query it.

`_rustcode/machine/memory` (`{}`) returns where RustCode's memory goes on this
computer: `{ engineBytes, harnesses: [{ pid, harness, thread, bytes, processes
}], other: { bytes, processes } }`, with `processes` as `[{ name, count, bytes
}]`, largest first. A harness's numbers cover its whole process tree; `other`
is what the engine started itself. It is not available to paired devices.

## Failure behavior

Per-session completion delivery is bounded so a disconnected or stalled client
cannot grow memory indefinitely. Overflow is explicit: the prompt returns an
error stating that the completion backlog overflowed and the session must be
reopened. RustCode does not silently drop a terminal completion and continue as
if delivery succeeded.

Malformed configuration and protocol errors are returned without overwriting
the user's configuration. Tool permission decisions continue to use the ACP
permission flow unless the server was deliberately started with `--yolo`.

### Text generation extensions

- `_rustcode/textGeneration/configure`: `{ action: "list" }` returns
  `{ generators: [{ id, provider, model, baseUrl }], selected }`. `set` takes
  `generator` and write-only `apiKey` (empty for keyless local services);
  `select` takes `id` (null disables); `remove` takes `id`. Credentials never
  appear in responses. Configuration is local-only, excluded from the relay.
- `_rustcode/textGeneration/generate`: `kind` is `thread_title`,
  `branch_name`, `commit_message`, `pull_request` or `dictation_cleanup`
  (takes `prompt`). An optional `project` folder picks that project's
  `text-generator` override (docs/configuration.md); commits and pull requests
  default to their `path`. Titles and branch names
  take `prompt`; commits take repository `path` and relative `files`; pull
  requests take `path` and compare HEAD to origin's default branch. The reply
  is `{ text }`, null when no generator is selected. PR text has a title on
  the first line and a Markdown body after a blank line. Inputs are bounded
  to 24,000 characters, requests time out after 45 seconds, and errors use
  ACP error data with a readable message.
### Voice transcription

- `_rustcode/voice/transcribe`: `{ generatorId, model, language?, audio,
  mimeType, durationMs, cleanup?, project? }`, with `audio` base64. With
  `cleanup`, the transcript goes through the text generator `project`
  resolves to, and the reply adds `cleanup`: `applied`, `unavailable` (no
  generator) or `failed`; in the last two `text` is the raw transcript. `generatorId` names a text
  generator whose provider is `openai` or `custom`; its key is read from the
  credential store. `mimeType` is `audio/webm`, `audio/mp4`, `audio/ogg`,
  `audio/wav` or `audio/mpeg` (codec parameters allowed). Audio over 10 MB or
  five minutes is refused before anything is sent; the request times out
  after 60 seconds. The reply is `{ text }`; errors use ACP error data with a
  readable message. The audio is never logged or stored. Local only, like the
  text generation methods.


### Optional usage readings

An external harness usage update can carry `promptTotalTokens` and
`promptThoughtTokens` for one prompt, or `sessionTotalTokens` and
`sessionReasoningTokens` for a cumulative session, in `_meta.rustcode`.
Missing and null values mean unknown. These fields do not change the
context gauge or add to the existing input and output counters.

### Optional plugins

`_rustcode/capabilities/plugin` operates on the addressed machine. `action: list`
returns `plugins` with name, title, provider, version, supported, installed and
enabled flags. For `name: 3d-design`, enable, disable, repair and remove return
the same snapshot. Doctor tries a drawing. Tools returns the available MCP
definitions. Call takes a tool and its arguments. Preview takes a design ID and
positive version, returning title, versions, version metadata and base64 STL
data. Resize takes those identifiers and sizes and returns a new version.
Export takes the identifiers and a format (stl, step or 3mf) and returns base64
data. The desktop uses the thread's host for model requests.

An authenticated thread can request a viewer with `manage_capabilities`,
kind `plugin`, name `3d-design`, action `show` and `arguments.view` set to
`panel` or `inline`. Optional `arguments.design` and `arguments.version` must
be supplied together. This does not install or enable the plugin.

The engine sends `_rustcode/model/changed` to clients attached to that thread.
`sessionId` comes from the authenticated session. `event` is `panel` or
`inline` for explicit requests, `building` while drawing or resizing, `saved`
after a revision is available, or `unavailable` if no revision was returned.
`source` is null or a design ID, one space and a positive version. Only a
request for the selected thread opens a view. Clients fetch the geometry
with preview. Notifications are transient and final replies retain the
`rustcode-3d` block for history.
