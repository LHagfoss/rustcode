# Outside agents

Another agent platform (Claude Desktop, Cursor, Codex, a script) can use
RustCode's orchestration tools as an independent MCP client, with a token and
an access level of its own. This is separate from the tools RustCode injects
into its own harness threads (`docs/orchestrator.md`): an outside agent is not
a thread, has no thread's token, and its token opens nothing else.

Connections on this computer use stdio (`rc mcp-connect`) or localhost
HTTP with OAuth. Hosted agents (ChatGPT, Claude.ai, other cloud MCP clients)
reach the same endpoint through a public HTTPS address that a tunnel serves;
see [Hosted agents](#hosted-agents-chatgpt-claude-and-other-cloud-clients).
The engine checks every call either way.

## Connect an app

Settings › Outside agents › Connect an app:

1. Pick the app (Claude Desktop, Cursor, Codex or another), give it a name and
   choose its access.
2. RustCode shows the config to paste, once: JSON for Claude Desktop and
   Cursor, TOML for Codex. It contains the token.
3. Paste it where the app says (Claude Desktop's `claude_desktop_config.json`,
   `~/.cursor/mcp.json`, `~/.codex/config.toml`) and restart that app.

The snippet runs `rc mcp-connect` with the token in
`RUSTCODE_MCP_TOKEN` (not in the arguments, so it is not in `ps`). RustCode
keeps only the token's SHA-256, in `<config>/outside-agents.json` (mode 0600).

## Access levels

| Level | May |
| --- | --- |
| Read-only (default) | `whoami`, `list_threads`, `search_threads`, `list_projects`, `read_thread`, `wait_thread`, `thread_status`, `thread_todos` (read), `thread_usage`, `query_data`, `read_activity`, `list_harnesses`, `list_machines`, and the lists and reads of `manage_settings` and `manage_capabilities` |
| Threads (`delegate`) | Read-only, plus `start_thread`, `fan_out`, `message_thread` and `interrupt_thread` |
| Manage | Threads, plus `create_loop`, `update_loop`, `run_loop`, `delete_loop`, `merge_when_green`, `cleanup_worktree`, `update_thread` and `configure_thread` |
| Full (`admin`) | Manage, plus the changes of `manage_settings` (`set`, `reset`) and `manage_capabilities` (skills, MCP servers, the default harness and the theme) |

A tool's level can depend on what the call does: `manage_settings` and
`manage_capabilities` read at Read-only and write only at Full (`required_scope_for`), and a refusal names
the level the call needs. `list_loops` is available at Read-only. Harness accounts, connections and outside-agent
tokens are never offered to an outside agent at any level.

The engine checks the level on every call, so lowering an app's access or
revoking it applies to its next call. A tool that is not classified in
`orchestration/outside.rs` (`required_scope`) is refused to every level, so a
new internal tool is never exposed by accident. A tool that is allowed by level
but that the engine cannot run without a thread behind it (`manage_queue`,
`handoff_worktree`, `transfer_thread` and projects) is not
listed, and a call says so. `whoami` lists the projects the app can start
threads in.

An outside agent has no thread, so the tools that change another thread run in
the engine (`orchestration/outside_manage.rs`) on the operations the app uses
for its own threads, and each one takes the thread's `thread_id` (there is no
"own thread" to default to):

| Tool | What it does for an outside agent |
| --- | --- |
| `thread_todos` | Read the named thread’s to-dos. With Manage access, pass the whole `todos` array to replace it, `merge: true` to update some of them, or `remove` to delete some by id. |
| `fan_out` | The same task on two to four harnesses, as standalone threads of yours. Nothing is linked or delivered back; use `wait_thread` or `read_thread` |
| `interrupt_thread` | Stops the turn running on a thread, as its stop button does. `{ thread_id, interrupted, status }`; `interrupted` is false when no turn was running |
| `merge_when_green` | Waits for the checks of the pull request on the thread's worktree branch and squash-merges it, as `scripts/pr-merge.sh` does. Requires `thread_id`; `number` is optional and checked against the thread's branch. The schema has no top-level `oneOf`, which OpenAI refuses in a tool's parameters |
| `cleanup_worktree` | Removes a merged thread's worktree and branch with the same checks the app makes (clean, merged, nothing unique), and settles the thread unless `settle` is false |
| `update_thread` | `title`, `pinned` and `status` (`active`, `review`, `settled`). `unread` and `snoozed_until` need the app and are refused |
| `configure_thread` | Reports the thread's harness, access, model and effort, and changes `model` or `effort` on the thread's own harness; a value the thread does not list is refused with its choices |

Work an outside agent starts is the ceiling of its level: threads are
standalone threads of yours (not delegates of a thread), and run at Auto-edit
under Threads (files can change; a command that needs approval is declined)
and up to Full under Manage or Admin for local starts. Reads follow Settings › Delegation › "Let agents
read threads in other projects": with it off, outside agents cannot read across
projects, `thread_usage` or `query_data`.

## Approval

Above Read-only, each call that changes something (`start_thread`,
`fan_out`, `message_thread`, `interrupt_thread` and the Manage tools) waits for you by default. A card appears anywhere in the app
and in Settings › Outside agents › Waiting for you, with the app, the tool and a
short description (a project, a thread, the first words of a prompt). Allow
runs it; Decline, no answer in two minutes, revoking the app, or lowering its
access while you decide, refuse it. Turn "Ask me first" off per app to let it
act without asking.

When no RustCode app is connected to the machine to show the card (a headless
server, or the app closed), such a call is refused at once instead of waiting
two minutes for nobody, and the agent is told to open the app or run
`rc outside update <id> --ask false` there. A paired app that has the
machine online counts as connected.

A local `start_thread` can also need permission to spend a login’s usage.
An outside app has no thread login of its own. When a harness has named
accounts, even its default sign-in can need this separate approval at Full
access. Open **Needs you** on a desktop authorized to manage the machine, or
**Settings › Outside agents**. Check the app, machine, project and login.
Allow resumes just that launch. Declining, cancelling, or leaving the card
unanswered for two minutes ends the call before a thread is created.
With no connected approval app, the launch fails immediately. Connect an
authorized desktop to the machine serving the request before asking for a
retry. No originating thread needs to be open.

`whoami.access.asksBeforeChanging` covers the connection prompt only.
`localStartMayRequireAccountApproval` flags a separate login check.
Neither Admin nor `--ask false` waives it. For unattended local starts,
specify an account already authorized for that caller and harness. The
machine’s **Let delegates use my named accounts without asking** setting
also covers explicitly selected named accounts. It is a broad trust setting
and does not cover an outside agent omitting the account. For safe retries, reuse the same `client_request_id`
and arguments. A pending response means the original call is still waiting.

## Share restrictions once

Outside-agent MCP grants live in each machine’s `outside-agents.json`.
Sharing is local only by default. To tighten access for the same app on
other machines, run `rc outside list` on each machine and check the app and
grant ID yourself. Names can repeat. Get exact host IDs from
`rc machines list --json` on the source. Each target needs its own grant
and must give the paired source Full access.

```sh
rc outside share "$source_grant" --to "$host_id:$target_grant" --to "$other_host:$other_grant"
rc outside share "$source_grant" --local-only
```

Each invocation takes one snapshot of the source. Only Read-only and
Ask me first turned on can travel. For example, a Threads grant with Ask
enabled only turns on Ask at the destination. A Read-only destination stays
Read-only. No credentials, account consent, pairing keys or approvals are
copied. The target applies the requested fields to its current grant.
Its local restrictions and per-call checks still apply. Later manual edits
on either machine stay local.

Each selected pair shows pending, then the confirmed grant level and Ask
setting or a failure. A grant does not prove that the app holds its token.
Sign in or approve the app separately where needed. A lost reply can mean
the update succeeded. Check the target before retrying. Offline, paused or
unauthorized machines have no queued work. After reconnect, run the command
again for the affected targets. Successful updates on other machines stand.

There is no saved association, background sync or rollback. Local only
sends nothing. Revoking a grant prevents future use there and leaves other
machines’ grants intact. Revoke each separately to remove access everywhere.
An in-flight snapshot can still apply. Sharing never creates a grant.
Continuous sync would require durable grant mappings, versioned updates and
revocation handling across disconnects. GitHub and model sign-ins, connector
configuration, hub membership and thread discovery are outside this command.

## What the agent is told

The server instructions say what RustCode is, the app's name and level, and
what asking involves. `tools/list` shows only the tools the level allows, with
the level each needs in its description. `whoami` returns who is calling, the
tools it can and cannot call (and what each needs), the projects, the machines
and the harnesses.

## Audit

Every outside call is recorded in the data store (`outside_agent_calls`): time,
app, level, tool, outcome (`ok`, `error`, `denied`, `declined`,
`unavailable`), duration and a short reason. Arguments and answers are never
stored. Rows are kept 90 days. The newest show in Settings › Outside agents ›
Recent activity, and `rc data query "select * from outside_agent_calls"`
reads them.

## Failure recovery

| You see | Do |
| --- | --- |
| "RustCode is not running" | Open the RustCode app (or start `rc server run`). The app publishes its socket in `<config>/run/orchestrator.json`. |
| "did not accept this token" | The app was revoked or the token was mistyped. Connect it again for a new one. |
| "needs Threads access" | Raise its access in Settings › Outside agents. |
| "the user did not answer" | Open RustCode, then ask the agent to try again. |

## Other paired machines and the hub

For pairing and private token storage on a server, see
[headless machine setup](remote/machines.md#one-command-for-a-headless-machine)
and [machine tokens](remote/machines.md#machines).

On a machine that is the fleet's [hub](remote/hub-and-relay.md#the-hub), an outside agent
passes `machine` (an id or name from `list_machines`) to act on a member. The
call needs the access on the hub as usual, and runs on the member at most at
the ceiling that member granted the hub, asking in the app there when it asks.
`list_machines` on the hub lists the members with `hub.linked`, `last_seen`,
the ceiling and the calls waiting. Starting or messaging a thread on an
offline member waits on the hub and the answer says so (`"queued": true`);
other calls for it fail at once. Without a hub, `list_projects`,
`list_harnesses`, `list_threads`, `read_thread`, `thread_usage`, `query_data`,
`interrupt_thread`, `start_thread`, `message_thread` and status changes via
`update_thread` can reach a paired computer directly as described below;
other remote calls still need a hub or an attached app.

### Checking a paired connection

On a headless server, `list_machines({"probe":true})` tests saved routes and,
when source access and approval permit, opens the normal authenticated paired
connection and requests one page of thread inventory with a limit of one. It
does not return that page. The peer must grant the device Read access and allow
cross-project reads. Authentication may refresh the existing paired credential.
The authenticated inventory probe skips paused machines, unpaired discoveries
and remembered hub members; the separate TCP route probe may still connect.

`authentication` reports what this probe established. A successful inventory
sets `inventory: "paired_read_verified"` and `actionable.scope` to
`"thread_inventory"`; it does not grant or prove permission for other calls.
A target Read-access or cross-project denial says `"paired_read_denied"`; an
unavailable or unsupported connection remains unknown. These results are live
for that call, and permissions can change afterwards. A capacity report is a
separate sample and can be cached or stale even when the connection is live.

### Remote project inventory without an app

Pass `machine` from `list_machines` to `list_projects` on the headless
server. It connects to the saved peer using the normal paired-machine
credentials and reads its `session/list` over ACP. The outside agent still
needs Read-only access, and the peer must have granted this computer at least
Read access. A revoked pairing, refused access or unreachable peer returns an
error; it never substitutes the local projects. Hub members retain their
existing hub route and membership permissions.

The result names the peer in `machine_id` and says `freshness: "live"`.
Its projects are derived from the peer's threads; folders registered in its
app without threads are not included. It refuses incomplete inventories rather
than returning partial counts. Passing `next` as `after` reads the next page.

After the first request, the headless engine keeps the authenticated inventory
connection open and reconnects over the saved routes with backoff if it drops.
After an engine restart, the next request opens it again. A request during
reconnection or another inventory returns an error to retry. Caller scope and
the peer's permission are checked for every request. Other direct operations
currently open their own connections.

### Remote harness inventory without an app

Pass the peer's `machine` selector to `list_harnesses`, optionally with
`harness` and `model` filters. The same Read-only caller grant and peer Read
access are required. The response identifies the peer and includes its
available harnesses, models and named account sign-in states, trimmed like the
desktop's remote inventory. `freshness: "live_snapshot"` means the request
reached the peer; its detection and learned model list can still be cached.
The peer's standard snapshot may refresh stale model lists in the background
by starting an installed harness, as it does for the desktop.
A denied, revoked, paused or unreachable peer returns an error and never the
local machine's harnesses. Hub members retain their existing route and access.

### Remote usage without an app

Call `thread_usage` with the peer's `machine` selector from `list_machines`,
and optional `since`, `group_by`, `project` and `sections` filters. The result
names that machine and reports `freshness: "live"`; it covers that machine's
store only, so it is not a fleet total. Its `truncated` field and missing-data
counts still apply.

The outside agent needs a Read-only grant, and the peer must grant this computer
Read access. Both machines must allow agents to read across projects; the peer
checks its setting for every request, including requests filtered to a project.
A denied, revoked, paused, unreachable or older peer returns an error, never
local usage or a zero for that peer. The peer must support the scoped paired
usage endpoint. Known hub members retain their hub route and membership limits.

For a partial fleet total, call `list_machines({"stats":true})` and inspect
each machine's `usage.coverage` and the `fleet_usage` counts alongside the
totals. Offline, denied and incomplete machines are not counted as zero.

### Query a paired machine's data without an app

An outside agent can call `query_data` with the peer's selector and one
read-only SQL statement, for example
`query_data({"machine":"<selector>","sql":"SELECT COUNT(*) AS turns FROM turns"})`.
The result names the peer in `machine_id`, says `freshness: "live"`, and
reports whether its bounded result was truncated. It covers that machine's
store only. SQL can read every project in that store; filtering a query does
not reduce the permission required.

The outside agent needs Read-only access, both machines must allow agents to
read across projects, and the target must grant this paired device Read access
and a separate data-query permission. That permission defaults to denied,
including for existing pairings. On the target, `rc remote devices` lists the
device IDs and query permission; its owner can grant or withdraw it with:

```bash
rc remote devices allow-data-queries <device-id>
rc remote devices deny-data-queries <device-id>
```

The target checks both grants for every request. A denied, revoked, paused,
unreachable or older peer returns an error, never local data. Known hub members
do not use this route, even when also directly paired; it does not expand hub
membership permissions. It requires the headless MCP query route; desktop
clients at orchestration version 25 do not offer the `machine` argument for
`query_data`.

### Find a thread to read

Use `list_threads` for metadata and counts. An outside agent can ask for
`{"view":"open","sort":"attention","harness":"codex","limit":5}` to find
open Codex threads. Pass the chosen `thread_id` and `last_turns: 1` to
`read_thread` to check the latest exchange. Keep the same machine selector
for a remote read. With a Threads grant, use `message_thread` to continue
existing work or `start_thread` to start separate work in a chosen project.

| View | Matches |
| --- | --- |
| `all` (default) | Every thread in scope |
| `open` | Active or in review, including snoozed threads unless `include_snoozed` is false |
| `working` | Running or waiting for input, including a settled thread still running |
| `done` | Settled |
| `snoozed` | A wake time in the future |

Filters combine. For example, `{"view":"open","execution":"running"}`
excludes both settled threads and requests for input. Use `sort` to order
the matches before paging. Options are `recent` (default), `oldest`, `title`
(case insensitive), and `attention` (needs input, stalled, in review,
running, other active, then settled). Within each attention group, recent
activity comes first. The thread ID breaks ties.

For counts alone use `{"summary_only":true}`. The result has no rows or
next page. Omit `after`. The top-level `total` and `counts.matching` cover
every match, while `counts.total` covers the project and machine scope
before filtering. Open and done partition the matches. Working overlaps
both. Execution counts include idle, running, needs input and stalled.

From a shell inside a thread the same tool is available with
`rc tools call list_threads '{"view":"working","all_projects":true}'`.
The calling thread is omitted. `rc threads list` reads saved folders.

### Remote thread inventory

Copy the target’s `selector` from `list_machines` into
`list_threads({"machine":"<selector>","all_projects":true,"limit":50})`
(legacy name `list_sessions`). The selector is the exact machine ID. Unique
names and saved display names also work, ignoring ASCII case. Omitting
`machine` or passing `local` selects this server. Keep the same selector and
filters and pass `next` as `after` while `has_more` is true. Check the returned
`machine_id`. Unsettled threads have lifecycle `active` or `review`.
Execution is separate, so an idle thread can still be unsettled.

For a directly paired peer, the outside agent needs a Read-only grant, and the
peer must grant this computer Read access. The “Let agents read threads in
other projects” setting must allow the read on both machines. The peer checks
its own setting for every page, even when a project is specified. The peer
must run a RustCode version with the scoped paired inventory endpoint. A
revoked, denied, paused, unreachable or older peer returns an error; no local
threads are substituted. A known hub member always uses its hub route, even
when it is also paired or offline, so its membership ceiling still applies.

A peer’s `capacity.running_turns` describes activity at `capacity.at`.
Check `analytics.state` for freshness. Even a fresh zero leaves the thread
list unknown. The `inventory` field reports the route. A linked hub member
still checks permission on each read. Local `query_data` cannot fill a gap.

Hosted MCP failures include `structuredContent.error.code` and recovery
guidance in `message`. For `INVALID_MACHINE` or `AMBIGUOUS_MACHINE`, copy the
exact selector. For `NO_ROUTE`, connect MCP to the hub (`rc machines hub on`
and `rc remote start`), pair the target with the hub, and run
`rc machines hub join <hub> --access read-only` (or pick the hub in
Settings › Machines › Hub) on the target. For `MACHINE_OFFLINE`, wake the
member or resume the paired machine. For `HUB_UNAVAILABLE`, enable the hub
with `rc machines hub on` and start its gateway with `rc remote start`. For
`PERMISSION_DENIED`, have the owner review cross-project access on both
machines and the member's membership or paired-device permissions. For `REMOTE_ERROR`, check the paired
connection and update the peer if it does not support scoped thread inventory.

### Read a remote thread without an app

Use `read_thread({"machine":"<selector>","thread_id":"<thread id>"})` with
an ID from that machine's inventory. The returned `thread_id` is qualified as
`<machine id>/<thread id>`, so subsequent calls can use it without `machine`.
Follow `next_offset` to read another page, keeping `last_turns` unchanged.
The caller grant, peer Read access and cross-project setting on both machines
are checked for each request. Thread callers in Ask mode still need an app to
approve the read. A known hub member keeps its existing hub route and access
ceiling. A denied, revoked, paused or unreachable peer returns an error; no
local thread is substituted. Both peers need a version supporting this endpoint.

### Interrupt a remote thread without an app

An outside agent can call
`interrupt_thread({"machine":"<selector>","thread_id":"<thread id>"})`, or
use the machine-qualified ID returned by a remote thread read. The caller needs
Threads access and any required approval on the source machine. The target must
grant the source device Threads access, and both machines must allow agents to
read across projects. The target must support the paired interrupt endpoint.
Known hub members keep their hub route and membership limits. This stops the
named thread's turn; it does not walk its descendants.

A denied, revoked, paused or unreachable peer never stops a local thread. If
the connection drops after the request is sent, the stop may have reached the
peer: check the remote thread before retrying.

### Start a remote thread without an app

An outside agent can call `start_thread` with the exact `selector` from
`list_machines` as a paired computer's `machine`,
the absolute `project` path from that computer's inventory, and a `prompt`.
The result identifies the machine and returns a machine-qualified thread ID.
The caller needs Threads access and any required approval on the source. The
target must grant the source device Threads access, and both machines must
allow agents to read across projects. The target checks that it knows the
project and that the selected harness and account are allowed there. This
direct route cannot show a target-side account approval card, so an account
that still needs one is refused.
Known hub members keep their existing hub route and membership limits.

The new thread is standalone and runs at Auto-edit or the requested Ask
ceiling; commands requiring approval are declined. Direct paired starts do not
support Full access, presets, or `client_request_id` retry keys. A denied,
revoked, paused or unreachable peer never starts a local thread. If the
connection drops after the request is sent, the peer may have started it:
check that project's thread list before retrying.

### Messaging a directly paired thread

An outside agent can call `message_thread` with the exact machine selector
from `list_machines` and a thread ID, or use a machine-qualified thread ID.
The caller needs Threads access and any required approval on the source; the
target must grant the source device Threads access. Both machines must allow
agents to read across projects. Known hub members keep their hub route.

Direct paired messages are one-way and only reach an idle Auto-edit thread.
The target declines permission requests during the turn. Ask and Full-access
threads, attachments, steering, reply links and retry keys are refused. A
thread open in another RustCode process is also refused, to avoid opening a
second copy. The target must support the paired message endpoint.

A denied, revoked, paused or unreachable peer never receives a local fallback.
If the connection drops after sending, the message may have arrived: inspect
the remote thread before retrying.

### Change a directly paired thread's status

An outside agent can call `update_thread` with a machine-qualified `thread_id`
from a remote thread read and `status` set to `active`, `review` or `settled`.
Alternatively, pass the exact selector from `list_machines` as `machine` and a
thread ID. The caller needs Manage access and any required approval on the
source. The target must grant the source device Threads access, and both
machines must allow cross-project access. The target must support the paired
status endpoint. Known hub members keep their existing hub route and membership
limits.

Direct paired updates support status alone: requests with a title, pin, unread
or snooze change are refused before changing the thread. A denied, revoked,
paused or unreachable peer never changes a local thread. If the connection
drops after sending, the status may have changed: inspect the target before
retrying. A peer with Read access cannot change status through the desktop
status endpoint either.

### Comparing desktop sidebar counts with hosted MCP

A desktop window renders threads from the computer it runs on and any paired
machines by default (subject to machine, folder and thread visibility), while
hosted `list_threads` queries one machine at a time (`scope.machine_id`,
defaulting to the server hosting MCP) across all projects unless `project` is
set. When comparing counts on the same machine and project, account for five
intentional sidebar rules:

- **Lifecycle vs execution**: the Working shelf (or top-of-Threads) counts
  execution (`running`, `needs_input`, or waiting on delegates), whereas
  `counts.active` and `counts.review` count stored lifecycle regardless of
  whether a turn is running.
- **Idle auto-settling**: the desktop sidebar moves untouched `active` threads
  older than the idle-settle window (default 3 days) into the Settled shelf
  visually without rewriting their stored lifecycle on disk; hosted MCP still
  reports them as `active`.
- **Snoozed threads**: snoozed threads sit in the desktop Snoozed shelf while
  keeping `lifecycle: "active"`. `list_threads` reports `counts.snoozed`,
  marks snoozed rows with `snoozed: true` and `snoozed_until`, and accepts
  `include_snoozed: false`.
- **Nested delegates and hidden items**: the sidebar nests delegated child
  threads under their parent and hides threads or folders excluded by local
  visibility preferences; `list_threads` includes them by default and exposes
  `include_children`, `include_worktrees`, `include_unassigned`, and `project`
  so callers can match scopes explicitly.
- **Caller exclusion**: an in-thread `list_threads` call omits the calling
  thread itself, whereas `query_data` SQL reads every row in the local store.

## Not in this release

- Remote tools other than the direct paired calls listed above still need a hub
  or an attached app.
- `unread` and `snoozed_until` in `update_thread` need the app.

`search_threads` matches titles and what was said; across projects it follows
the "Let agents read threads in other projects" setting, as `list_threads`
does. `list_projects` lists the projects that have a thread on this computer;
a folder registered in the app but with no thread yet shows only in the app's
own answer.

## Localhost HTTP and OAuth

The engine listens only on `127.0.0.1`, at `/mcp`, using stateless
Streamable HTTP (JSON responses; no SSE subscription). It prefers port
`43871`, chosen away from common development server defaults. On the first
start, if that is occupied, it tries successive ports and saves the selected
port in `<config>/outside-http-port`. A tunnel points at the saved port, so
it is never replaced: a restart waits up to 15 seconds for the engine before
it to release it, and if it stays occupied that run serves on the next free
port (logged) and the next start tries the saved one again.
Other bind errors stop the endpoint rather than exposing it on another interface.

Open Settings › Outside agents › Connection and press **Copy URL** to paste
the HTTP connection URL into your client. The stdio command is alongside it.
If startup fails, Settings says the HTTP endpoint is not running.
The `_rustcode/outside/list` response supplies `httpUrl`. Keep RustCode
running while connecting. See the client walkthrough below.

Discovery is at `/.well-known/oauth-protected-resource/mcp` (also the root
protected-resource path) and `/.well-known/oauth-authorization-server`.
An unauthenticated MCP request returns a Bearer challenge with the metadata URL.
A client either registers at `/register` (RFC 7591; see below) or uses a
public `client_id` naming itself, with a loopback HTTP callback (`127.0.0.1`,
`localhost` or `[::1]`). It sends `response_type=code`, `resource` equal to the
MCP URL (or none), `state`, an S256 PKCE challenge and `scope`: one or more of
`read_only`, `delegate`, `manage`, `admin`, of which the highest counts; other
words are ignored, and none means Read-only. Only S256 is supported.

Registration stores nothing: the `client_id` it returns carries the app's name
and callbacks, signed with a key kept in `<config>/outside-oauth-key`
(`0600`), so an unauthenticated caller cannot grow the server's state and
nobody can add a callback to an id. Deleting the key makes every app register
again. A registered client may use only the callbacks it registered (a
loopback one on any port, RFC 8252 §7.3; any other exactly). An `https`
callback, as hosted agents use, is accepted only through the public address.

Open `/authorize` with those parameters. In RustCode's Outside agents approval
list, the user sees the requesting app, callback destination and requested
access and approves or declines. The callback receives a single-use code
(valid for 60 seconds) and `iss` (RFC 9207). POST form fields to `/token`:
`grant_type`, `code`, `client_id`, the identical `redirect_uri`, `resource` (or
none) and `code_verifier`. The answer has an access token that expires after
one hour and a refresh token; send the access token only as an Authorization
Bearer header. It cannot authenticate the stdio bridge. Every request checks
expiry and the shared revocable grant store; every tool call uses the existing
scope, per-change approval and audit gate.

`grant_type=refresh_token` with `refresh_token` and the same `client_id`
returns a new access token and a new refresh token for the same connection,
with the same access. The used refresh token never works again, and a refresh
token works only for the client it was issued to. A sign-in lasts 30 days from
approval; after that, or after revocation or a declined or timed-out approval,
start authorization again with fresh PKCE and state. Connections whose sign-in
has ended are dropped from the store when the next app connects.
Revoke connections in Settings › Outside agents. Codes and tokens are never
logged. Remote hosted clients remain out of scope until #3199.


## Hosted agents (ChatGPT, Claude and other cloud clients)

A hosted agent runs in its provider's cloud, so it needs an HTTPS address on
the internet. RustCode does not listen on the internet itself: a tunnel such
as Cloudflare Tunnel (`cloudflared`) forwards one hostname to the loopback
endpoint, and RustCode answers requests for that hostname as well as its
loopback one. Run it on a machine that stays on, such as a VPS running
`rc server run` (`docs/server.md`).

1. Tell RustCode its public address, in the user `config.toml` (a project
   config cannot set it):

   ```toml
   [outside]
   public_url = "https://rustcode.example.com"
   ```

   Restart the server. Only a bare `https://` origin is accepted.
2. Point the tunnel at the endpoint's port (`43871` unless
   `<config>/outside-http-port` says otherwise). With `cloudflared`:

   ```sh
   cloudflared tunnel login
   cloudflared tunnel create rustcode
   cloudflared tunnel route dns rustcode rustcode.example.com
   ```

   and in `~/.cloudflared/config.yml`:

   ```yaml
   tunnel: rustcode
   credentials-file: /home/you/.cloudflared/<tunnel-id>.json
   ingress:
     - hostname: rustcode.example.com
       service: http://127.0.0.1:43871
     - service: http_status:404
   ```

   Run it as a service (`cloudflared service install`). The tunnel must keep
   the request's `Host`; a proxy that rewrites it to `127.0.0.1` is refused
   (set `httpHostHeader` back to the public host if it does).

   The same hostname also serves `/ws`, the remote gateway's WebSocket, so
   paired phones and machines can use `wss://rustcode.example.com` away from
   home without a VPN. It needs remote access on (`rc remote start`);
   without it `/ws` answers 503. What the tunnel provider can see is in
   [remote-security.md › The public address](remote-security.md#the-public-address).
3. In Settings › Outside agents, pick the machine (the page shows every
   connected machine, and starts on one with a public address). Under
   **Connect ChatGPT, Claude and other hosted agents**:
   - **Claude**: *Open in Claude* opens Claude's Add custom connector form
     with RustCode filled in.
   - **ChatGPT**: *Copy URL and open ChatGPT* copies
     `https://rustcode.example.com/mcp`; in ChatGPT's connector settings
     (Developer mode), create a connector with that URL and OAuth. Codex
     signed in to the same account offers it as `codex_apps.rustcode.*`;
     the Codex threads RustCode runs turn a connector named RustCode off,
     because there it would act as an outside agent instead of as the thread
     (`rustcode/engine/src/harness/codex_apps.rs`).
   - **Another agent**: add a remote MCP server (Streamable HTTP) with the URL
     and OAuth.

   No client ID or secret is needed: the app registers itself.
4. The app opens RustCode's sign-in page. It names the app (the name it gave
   itself), the machine, and where access goes (for example `chatgpt.com`:
   whoever runs that service gets the access). Pick what it may do (each
   level lists what it can and cannot), then either:
   - **Approve in RustCode.** The page waits and shows two words. A card
     with the same words appears in every RustCode app connected to that
     machine, in the window's corner and on Settings › Outside agents. Check
     the words, choose the level (the page's pick is only where it starts)
     and Approve. The page moves on by itself; it gives up after five minutes.
   - **Use a sign-in code.** Settings › Outside agents › *Get a sign-in
     code*, or on the machine

     ```sh
     rc outside code --access delegate
     ```

     Type the `XXXX-XXXX` code under *Have a sign-in code?*. It works once,
     for 10 minutes, and sets the most the app may do: the connection gets
     the lower of the page's pick and what the code allows. `--ask false`
     makes the app's changes run without waiting for approval in the app.
   - **Approve with passkey**, once you added one (below). The browser asks
     for your passkey (Face ID, a fingerprint, a PIN or a security key), and
     the app gets the level picked on the page, at most the one it asked for.
5. Ask the agent to call `whoami`.

### Approve with a passkey

A passkey of the machine's owner approves a sign-in on the page itself, from
any device, with no code and no RustCode window. To add one, on the machine
(or Settings › Outside agents › *Add a passkey* for that machine):

```sh
rc outside owner add-passkey --name "My phone"
```

It prints a link to `https://rustcode.example.com/owner/passkey?ticket=…`.
Open it on the device that keeps the passkey and press *Add passkey*. The link
works once, for 10 minutes, and only the local user (or a RustCode app with
access to that machine) can make one, so do not share it. From then on the
sign-in page shows *Approve with passkey*.

- RustCode checks every answer itself, with no service in between: the
  origin is the public address, the relying party is its host, you were
  present and verified, the signature matches the stored public key (ES256,
  EdDSA or RS256), the page's challenge is used once, and a passkey that
  keeps a counter only counts up. A passkey belongs to the public address it
  was made on: a new `public_url` needs new passkeys.
- Failed passkey answers count with wrong codes towards locking the page for
  a while.
- `rc outside owner passkeys` lists them; `rc outside owner
  remove-passkey <name or id>`, or *Remove* in Settings › Outside agents,
  stops one approving sign-ins at once. Agents it approved stay connected
  until you revoke them.
- Only public keys are stored, in `<config>/owner-passkeys.json`.

A sign-in only reaches the app after somebody chose *Approve in RustCode* on
the page, at most two wait at once and ten can start in ten minutes, and the
two words tell your sign-in from one somebody else started at the same time:
decline a card whose words you did not see. After ten wrong codes in ten
minutes the page stops checking codes for a while. Hosted agents show in
Settings › Outside agents as signed in from the web, with the date their
sign-in lasts until, and revoke like any other connection
(`rc outside list`).

**What the tunnel sees.** TLS ends at the tunnel's edge, so the tunnel
provider can read the traffic between the hosted agent and RustCode: prompts,
answers and tokens. The hop from the tunnel to RustCode is loopback HTTP on the
same machine. Use a tunnel you trust with that.

**Signing in from another computer.** An agent on your laptop (Claude Code,
Codex) can use the public URL as well; it signs in through the same page and
its loopback callback returns to the laptop.

### The web app at the public address

The same public address serves the RustCode app itself to a browser, so you
can use the machine (a VPS hub, a desktop that stays on) from any computer
with no app installed. You sign in with the owner's passkey (above).

1. Install the web app. `install.sh`, Homebrew and `rustcode update` put
   each release's in `share/rustcode/web` next to the binary's `bin/` (it is
   the `rustcode-web.tar.gz` release asset). The desktop app's own engine
   has none, so on a desktop, or from a checkout, build it instead:

   ```sh
   cd apps/desktop && bun run build:hub
   cp -R dist-hub ~/.config/rustcode/web
   ```

   The engine serves `$RUSTCODE_WEB_DIR` if set, else `<config>/web`, else
   `share/rustcode/web` next to the binary's `bin/`. Settings › Outside agents
   says when none is there. A copy in `<config>/web` wins over the installed
   one and is not updated with it.
2. Add a passkey for the public address, if you have none yet.
3. Open `https://rustcode.example.com`. It sends you to `/login`; press
   *Sign in with passkey*.

How it is guarded:

- **The cookie.** Signing in sets `__Host-rustcode-session`: `HttpOnly`,
  `Secure`, `SameSite=Strict`, this host only, for 30 days. Only its hash is
  stored, in `<config>/owner-web-sessions.json`, with the browser's name and
  the passkey that signed it in. The app's files go only to a signed-in
  browser.
- **The socket.** The page trades its cookie for a ticket at `/app/ticket`
  (from its own origin, single use, 30 seconds) and opens `/app/acp` with it.
  The socket is relayed to this machine's server with the same method list a
  paired desktop gets, so the browser can do what a desktop app connected to
  this machine can.
- **Separate audiences.** An outside agent's bearer token is refused on
  `/login`, `/logout` and `/app/*`, and a request with the app's cookie is
  refused on `/mcp`, both with `wrong_audience`.
- **Signing out.** *Sign out* on a browser's row in Settings › Outside agents,
  or `rc outside owner sign-out <id or all>` (`rc outside owner
  sessions` lists them), ends the session; its open socket closes within ten
  seconds. Removing a passkey signs out every browser it signed in. The row
  marked *this browser* signs the browser you are in out and returns to the
  login page.
- **What the browser cannot do.** There is no native shell in a browser, so
  what needs the desktop app (terminals, other machines in Settings ›
  Machines, opening files in other apps) is hidden as it is in `dev:web`, or
  says "Only the RustCode app on a computer can do this, not the browser".

## Client walkthrough and compatibility

Documentation checked 2026-11-14. These are documented client configuration
formats, **not yet verified with a live client**. The in-process wire tests
exercise RustCode's HTTP protocol, not the clients' OAuth implementations.
Use the copied connection URL if its port differs from these examples.

| Client | stdio configuration | HTTP configuration and current limit | Live verification |
| --- | --- | --- | --- |
| Codex CLI | `~/.codex/config.toml`, `command`, `args`, and `env` below | `url`, explicit OAuth client ID and one scope below; then `codex mcp login rustcode` | not yet verified with a live client |
| Claude Code | `claude mcp add-json rustcode` with the JSON below | `claude mcp add --transport http --client-id rustcode-claude rustcode http://127.0.0.1:43871/mcp`, then `/mcp`; its `localhost` callback is accepted | not yet verified with a live client |
| Claude Desktop | Settings › Developer › Edit Config; merge the `mcpServers` entry below and restart | Settings › Connectors › Add custom connector uses a remote URL. Anthropic connects from its cloud, so use the public URL; see [Hosted agents](#hosted-agents-chatgpt-claude-and-other-cloud-clients) | not yet verified with a live client |
| ChatGPT web (hosted custom MCP) | No stdio configuration in the documented custom MCP flow | Enable developer mode, then create a custom MCP app/plugin with the public URL (`https://<public_url>/mcp`) and OAuth authentication; see [Hosted agents](#hosted-agents-chatgpt-claude-and-other-cloud-clients) | not yet verified with a live client |

ChatGPT desktop also documents local MCP servers under Settings › MCP servers:
Add server, choose STDIO or Streamable HTTP, enter the command or URL, save
and restart. For stdio use `rc mcp-connect` and supply the generated
`RUSTCODE_MCP_TOKEN` in the server environment. For HTTP use the copied URL
and Authenticate. Its OAuth client ID/scope configuration and callback need
live verification; this is separate from the hosted custom MCP flow above.

### stdio on this computer

In RustCode, open Settings › Outside agents › Connect an app, choose Read-only
and copy the generated token/config. Use an absolute path to the `rustcode`
binary if the client does not inherit your shell PATH. Replace `TOKEN` below
with that connection's token; do not reuse an HTTP access token.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.rustcode]
command = "rustcode"
args = ["mcp-connect"]
tool_timeout_sec = 180

[mcp_servers.rustcode.env]
RUSTCODE_MCP_TOKEN = "TOKEN"
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "rustcode": {
      "command": "rustcode",
      "args": ["mcp-connect"],
      "env": { "RUSTCODE_MCP_TOKEN": "TOKEN" }
    }
  }
}
```

Claude Code accepts the inner server object:

```sh
claude mcp add-json rustcode '{"command":"rustcode","args":["mcp-connect"],"env":{"RUSTCODE_MCP_TOKEN":"TOKEN"}}'
```

In the client, inspect the available MCP tools and ask it to call `whoami`.
The answer identifies the connection and Read-only access. Revoke the connection
in RustCode and repeat: the next call must be refused.

### HTTP with Codex on this computer

Use this entry instead of the stdio entry (do not define the same name twice):

```toml
[mcp_servers.rustcode]
url = "http://127.0.0.1:43871/mcp"
scopes = ["read_only"]
tool_timeout_sec = 180

[mcp_servers.rustcode.oauth]
client_id = "rustcode-codex"
```

Run `codex mcp login rustcode`. With an explicit client ID Codex skips
registration; without one it registers itself at `/register`. Requesting one
scope keeps the level you chose (the highest scope requested counts). In RustCode's approval card, check the client, callback and
Read-only access, then press Allow. The browser returns to the client's
loopback callback. Ask Codex to call `whoami`; it should report Read-only.
This sequence still needs live verification, including the client's callback
host, resource parameter and OAuth exchange behavior. Do not treat a saved
configuration as a successful connection.

After expiration or restart, log in again; after revocation, authorize a new
connection. The saved port normally keeps the URL stable. If another process
occupies it, copy the updated URL from RustCode and update the client.
To reach this endpoint from another computer or a hosted agent, set
`[outside] public_url` and serve it through a tunnel, as described next; the
endpoint answers only its loopback Host and that one public host.

### Documentation sources

- [Codex MCP configuration and OAuth](https://developers.openai.com/codex/mcp)
- [Claude Code transports, JSON configuration and OAuth credentials](https://code.claude.com/docs/en/mcp)
- [Claude Desktop local MCP setup](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)
- [Claude custom connectors and cloud connectivity](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)
