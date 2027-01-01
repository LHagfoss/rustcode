# External harnesses and orchestrator context

Part of [docs/orchestrator.md](../orchestrator.md).

## External harnesses as orchestrators

Apps that are not threads of RustCode (Claude Desktop, Cursor, Codex) use the tools through their own scoped token: see `docs/mcp-outside-agents.md`.

Built (`rustcode/engine/src/orchestration/{tool_socket,mcp_server}.rs`). When the
client advertises orchestration `>= 2`, an external harness thread gets the
same tools through an MCP server the engine injects into the harness:

```
RUSTCODE_ORCHESTRATOR_TOKEN=<t> rc mcp-orchestrator --session <thread id> --socket <endpoint>
```

On macOS and Linux `<endpoint>` is a `0600` Unix domain socket under
`<config>/run/orchestrator-<pid>.sock`. On Windows it is a local-only,
owner-restricted named pipe (`\\.\pipe\rustcode-orchestrator-<random>`). Both
carry the same per-thread token and JSON-line protocol.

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

`compact_thread` requests native context compaction, from the desktop app or,
with none attached, from the engine (`orchestration/local_compact.rs`). Omit `thread_id` to compact the calling thread, or pass the ID of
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
`RUSTCODE_SMART_UI=1` and the server also lists **`html_render`**, which shows
a page inline in the thread (`docs/smart-ui.md`), and **`smart_ui_check`**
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
[workflows.md](../workflows.md).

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
([Linked pull requests](threads-and-worktrees.md#linked-pull-requests)), answered by the server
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
`request_secret`, `html_render`, `smart_ui_check` and `ask_user_question`, plus
`tool_search` and `call_tool`. `tool_search` returns the whole entries of up to
five matching tools. Pass several tool names in one query to load just those
schemas in the order requested. Already listed core tools stay out of the
results. A query with purpose words also searches names and descriptions.
When more than five match, `omitted` lists the remaining names for a follow-up
search. Reuse a schema across calls to the same tool.
`call_tool {name, arguments}` runs one through the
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

Wait for the tool result, including after a harness yields a running call.
A yielded call has no result yet. If the turn finishes while the call is
still live, the desktop keeps the card open and reports the storage outcome.
A save that finishes while the thread is idle queues a value-free follow-up.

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
to clear it. With `merge: true` it updates the ids it names and adds items
without one, and `remove` lists ids to delete. See [harness support](../harnesses.md#thread-to-dos).
