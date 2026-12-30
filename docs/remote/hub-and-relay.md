# The hub, the relay, and remaining gaps

Part of [docs/remote.md](../remote.md).

For desktop, CLI and iPhone failover, see [authorized peer routes](fleet-mesh.md).

## The hub

A hub is an ordinary machine that stays on (a VPS, a desktop that never
sleeps) and that the rest of the fleet keeps a link to, so hosted agents
signed in on it reach every machine, and work for a sleeping laptop waits
on it. It is a role, not a different install, and never required: machines
still pair and talk directly when there is no hub or it is down. The design
is phase 5 of [the hub plan](../architecture/hub-plan.md).

On the hub:

```sh
rc machines hub on
```

On each other machine, after pairing with the hub as usual (`rustcode
machines add`, a connect code, or over SSH):

```sh
rc machines hub join vps --access threads
```

- **The link is outbound.** The member's own remote gateway connects to the
  hub's gateway over a saved route, as the paired computer it already is, and
  switches that connection to the hub link (`hub_join`). The hub needs no
  route to the member and the member opens no port. Give the hub a route the
  member reaches from anywhere, such as its public `wss://` address
  ([Hosted agents](../mcp-outside-agents.md#hosted-agents-chatgpt-claude-and-other-cloud-clients)).
  The member's gateway must run (remote access on, or `rc remote
  start`); it reconnects with jittered backoff from 1 to 60 seconds while the
  hub is away, resetting to 1 second whenever a live link drops.
- **Only computers join.** A paired desktop or command line with its machine
  identifier may join; a phone cannot. The hub names the member by the device
  record it paired as, never by what the join frame says.
- **Each member sets a ceiling.** `--access` takes the
  [outside-agent levels](../mcp-outside-agents.md#access-levels) (`full` by
  default, since the hub is your own computer; also `read-only`, `threads` and
  `manage`), and `--ask true` asks in the app on the member before each call
  that changes something. A call
  forwarded by the hub passes the hub's gate for the agent that made it, then
  the member's own gate at that ceiling, and is in the member's outside-agent
  audit log as "*agent* via the hub *name*". With `--ask` on and no app open on
  the member, a change is refused at once with how to stop asking.
- **Threads stay where they run.** The hub forwards calls and keeps the
  fleet list; nothing about a thread is copied to it.
- **Offline machines.** The hub remembers its members and when each was last
  seen (`remote/hub-members.json`). `start_thread` and `message_thread` for
  an offline member wait in a mailbox on the hub (`remote/hub-mailbox.json`:
  at most 32 per machine and 256 in all, dropped after 7 days) and are
  delivered when it links again, each with a retry key so a redelivery does
  not run twice. The member keeps those `hub-` keys in its data store, so a
  call it ran just before a restart is answered from the receipt, not run
  again. A call already sent on a live link is not sent on a second one. If
  the hub cannot save the mailbox, the call fails with "Nothing was queued".
  The hub keeps the last 20 deliveries per member with their outcome
  (ran, or refused and why). Anything else for an offline member fails at
  once, naming it and when it was last seen.
- **In the app**, Settings › Machines › *Hub* picks the hub for the whole
  fleet in one place: *No hub*, *This computer*, or any connected machine
  (a Linux one is marked *suggested*, since a server usually stays on). The
  app turns the hub on there (`rc machines hub on`, over
  `_rustcode/machine/exec` for another machine), and this computer and every
  connected machine join it at Full access without asking: they are your own
  machines. A machine that was offline keeps its old role until you pick the
  hub again; the toast names any that did not change and why. On the hub the
  group lists its members (linked or offline, their ceiling, calls waiting),
  and on a member *Leave* unlinks just that computer. A narrower ceiling or
  asking before each change stays a CLI choice (`rc machines hub join
  --access … --ask true`). The app runs these commands
  (`apps/desktop/src-tauri/src/hub.rs`, `apps/desktop/src/state/hubFleet.ts`).
- `rc machines hub status` shows the role and, on the hub, each member
  with its state, ceiling, waiting calls and its last three deliveries, for
  example `delivered message_session 2026-11-18 21:04 UTC: refused (approval
  needed and no app is open)` (`--json` has them all). `rc machines
  hub leave` and `rc machines hub off` undo each side; an open link closes
  within a minute.

The hub's frames are between two RustCode gateways and are not part of the
phone's [remote protocol](../remote-protocol/README.md): after `hub_join` and
`hub_joined`, the hub sends `hub_call {call_id, tool, arguments, caller}` and
the member answers `hub_result {call_id, success, content}`.

## The relay

A relay lets a phone or computer reach a machine when they share no LAN and
no overlay network, without a tunnel provider that can read the traffic. It
runs on any always-on host with a public address (a VPS) and only copies
bytes: the gateway's pinned TLS and the device-key challenge run end to end
through it ([ADR 0013](../adr/0013-machine-relay-and-nat-traversal.md)).

For the [RustCode Connect private pilot](../../services/connect/README.md),
use `rc machines relay connect` on a host without a relay. The pilot requires
host approval and existing device pairing. Use `rc machines relay status`
to inspect the registration and `rc machines relay leave` to opt out.

On the VPS:

```sh
rc remote relay --advertise relay.example.com   # default port 17880
```

It prints a join link, `rustcode-relay://relay.example.com:17880?fp=…&secret=…`.
The fingerprint pins the relay's own certificate (`relay/tls.json`); the
secret admits machines (`relay/relay.json`). Keep the link private. Open TCP
`17880` in the VPS firewall.

How a connection is made:

1. A machine keeps one control connection to the relay, over TLS pinned to
   the fingerprint, and registers its machine id with the secret and a
   signature of the relay's challenge by its Ed25519 key. The first key a
   machine id registers with is kept; another key under the same id is
   refused.
2. The machine tells the relay which paired devices' public keys may dial it.
3. A device dials the relay in the clear for the machine id and signs the
   relay's challenge with its device key. A key the machine did not list gets
   no pipe.
4. The relay asks the machine for a pipe; the machine opens a fresh
   connection naming it, and the relay splices the two. From then on the
   device speaks the gateway's TLS, pinned to the machine's certificate, and
   the relay reads none of it.

What the relay operator can see: machine ids, which device keys reach which
machine, when, and how many bytes. Not prompts, transcripts, files, tokens or
tool calls.

Limits: 32 pipes per machine, 256 connections still handshaking, ten seconds
to register or dial, ten seconds for the machine to open a pipe, and a pipe
quiet for fifteen minutes is closed. The relay pings members every 20 seconds
(and immediately after a timed-out pipe request); a machine heard from neither
frame nor pong for 60 seconds is dropped.

On each machine that should be reachable through it:

```sh
rc machines relay join 'rustcode-relay://relay.example.com:17880?fp=…&secret=…'
rc machines relay status     # the relay it registers with
rc machines relay leave
```

The link and a relay key of the machine's own are kept in `relay-link.json`
(private: it holds the secret). The gateway registers within a minute while
remote access is on, reconnects with a backoff while the relay is down, and
reports `rustcode-relay://relay.example.com:17880` to every device that
connects, next to its other addresses. A device that already pinned the
machine's certificate and signs in with its device key then tries the relay
after the LAN and overlay routes, labelled **Relay**; a device without either
skips it, so the first connection still needs another route. In the
machine's device list the connection shows as **Relay · Encrypted**.

### The hub's relay

The [hub](#the-hub) can be the relay, so no machine needs a command of its
own: in Settings › Machines › Hub, on the hub, turn on **Relay for machines
on other networks**, or run

```sh
rc machines hub relay on                         # on the hub
rc machines hub relay on --host hub.example.com  # name it when its routes do not
rc machines hub relay off
```

The hub's gateway then listens as a relay on TCP port 17880, with the same
identity and secret `rc remote relay` keeps in `relay/`, and sends every
member the join link over the hub link (a `hub_relay` frame, again whenever
it changes). The link names `--host` if given, else the hub's most widely
reachable route: a public address, then a name that is not `.local`, then
an overlay address, then the LAN. Each member saves it in
`relay-link.json`, marked as the hub's, and registers as above. A link the
owner joined with `rc machines relay join` is never replaced. When the hub
stops relaying, or the machine leaves the hub, the member drops the link
the hub gave. Let TCP port 17880 through to the hub.

## Not covered yet

- No TLS in the phone app yet; see the warning at the top.
- The terminal owns execution. Closing it ends the session's availability. A
  session started or reopened from a device is owned by its session owner
  process instead.
- A device starts sessions only in folders inside the home folder or a
  configured `[remote] roots` entry, and cannot create folders.
- A session the gateway started as a session owner shows up in the Mac app
  and the terminal's session lists only after its first exchange; one the app
  started is in the app's sidebar at once.
- Opening a thread the app started for a device from the app itself, while
  the app still runs it, answers "session is already active": a live session
  cannot be opened twice. Close the thread in the app and open it again.
- No push notifications.
- `rc machines` reaches a machine over its WebSocket, directly or through
  an [SSH route](machines.md#ssh-routes); the only relay is [the hub](#the-hub), and only
  for outside agents' calls, and a route list is not reordered or learned yet (steps 1.8 and
  1.11 of the machine network plan). Connect over SSH pairs one way unless *Both ways* is chosen
  ([Mutual access](machines.md#mutual-access)); a connect code or an address request
  still pairs one way, and agents cannot start a pairing yet (no
  `connect_machine` tool).
- Access is per host: a paired device sees every session open in a terminal.
  There are no per-session grants and no per-session opt-out.
- Reachability from a real iPhone (local-network permission, NetBird routing)
  is verified with the app, not by this repository's tests.

### Desktop ACP channel

After authentication, a device with the host-controlled `acp` grant can send
`{"type":"acp_open"}`. The gateway opens ACP on the engine running in its
configuration directory, taking the first that accepts a connection: an engine
the app started (`run/engine.json`, which holds the threads the app is showing)
or a shared server (`run/server.json`). A description left behind by an engine
that has since stopped is skipped. It answers `{"type":"acp_opened"}`. Subsequent
WebSocket text frames each contain one ACP
JSON-RPC message, in either direction. These additive frames keep protocol
version 1. The grant defaults to false, including for existing device records.
Self-reported device kind never grants access. Accepting a desktop's ask-to-connect
request grants ACP after it enters the request-bound code; the approval says
"Can see and run all threads on this machine". Pairing with a standalone short
code never grants ACP. The owner can run `rc remote devices allow <id> [--access read|threads|full]`
or `rc remote devices deny <id>`; deny immediately disconnects the device.

Each grant has a level, a ceiling on what the device may call
(`remote_gateway/access.rs`), set in Settings › Machines › ‹machine› ›
Access or with `--access`. The app names them Read-only, Threads and Full, the
same words as the [outside-agent levels](../mcp-outside-agents.md#access-levels):

- `read`: `initialize`, `session/list`, `session/load`, session status and
  replay, thread search, activity, project facts, worktree state, usage,
  harness listings, the fleet exchange and attachment reads. Its answers to
  the engine's own requests (permission prompts) are dropped.
- `threads`: `read` plus every other `session/*` method, steer, stop, title,
  snooze, repair, pin, a queued prompt's delivery receipt, harness switch,
  moving a thread's folder, attachment
  uploads, project browse/create/clone, pull request links and reading
  settings and skills.
- `full`: every method below, including settings, skills, harness accounts,
  jobs, outside agents, `machine/exec`, `machine/update`, and thread
  export/import/remove.

A method above the level is answered with error `-32601` whose message
names the level and how to raise it, with `data.code: "unauthorized_access"`
and `data.access`. A record from before levels has only `acp`: `true` reads
as `full`. A lowered level applies to the device's open connections at their
next frame; `none` closes them. `threads` is a ceiling on RustCode control,
not a sandbox: a prompt it sends still runs tools here under the thread's own
permission mode.
Devices without the grant receive a gateway
`error` with code `unauthorized_access` when opening ACP. When no engine is
running, or none of the described ones answers, the gateway started by
`rc remote serve` starts the server and relays to it once it listens
(within about 7 seconds; starts back off, see `docs/server.md`). When that
fails too, the connection is closed with `internal`, which a client reports as
`server_not_running`, and the gateway writes why to its log.

Client requests and notifications are restricted to these exact methods:

- `initialize`
- `_rustcode/session/status`, `_rustcode/session/snooze`, `_rustcode/session/title`,
  `_rustcode/session/repair`, `_rustcode/session/pin`, `_rustcode/session/todos`,
  `_rustcode/session/show` and
  `_rustcode/session/queuedPromptReceipt` (Threads access: what the paired
  app prepares before a queued send and reads back after a dropped
  connection, [`docs/acp.md`](../acp.md) › Queued prompt delivery)
- `_rustcode/session/replay`: a thread's transcript as `session/load` would
  replay it, without opening it (complete thread copies, `docs/data-store.md` ›
  Thread mirror)
- `_rustcode/harnesses`, `_rustcode/harnesses/default`, `_rustcode/harnesses/set`
- `_rustcode/settings/get`, `_rustcode/settings/set`
- `_rustcode/skills/add`, `_rustcode/skills/get`
- `_rustcode/config/files/list`, `_rustcode/config/files/get` (Threads access),
  `_rustcode/config/files/put`, `_rustcode/config/files/prune` (Full access):
  the config directory's skills, themes and prompt commands, one entry per
  request, for settings follow and **Fetch from ‹machine›**
  (`docs/desktop.md` › Settings on one machine or all)
- `_rustcode/environment/sync`: names, versions and last-seen times of the fleet
  ([Machine names and the fleet](machines.md#machine-names-and-the-fleet))
- `_rustcode/threads/search`, `_rustcode/data/activity`, `_rustcode/project/read`,
  `_rustcode/project/clone` and `_rustcode/worktrees/state`: what an agent on the
  paired computer reads and does here (`docs/orchestrator.md` › Machines)
- `_rustcode/worktrees/cleanup` (Threads access): an agent's `cleanup_worktree`
  for a delegate on this computer, with the same refusals as a local cleanup
  (a dirty worktree, or commits that are on no merged branch)
- `_rustcode/git/state`, `_rustcode/git/changes` and `_rustcode/issues`
  (Threads access): a thread's branch, its uncommitted changes (the diff
  capped at 400 KB to fit a frame) and its repository's GitHub issues, read by
  git and `gh` here, for the paired app's thread details, Changes panel and
  Issues panel. Committing and staging (`_rustcode/git/run`) stay denied.
- `_rustcode/project/browse` and `_rustcode/project/create`: the folders in one
  folder, and a new project folder with `git init`, for the picker's Browse
  Folders… on a machine with no project yet (`docs/desktop.md`). Neither
  reaches past what `session/new` in any folder already can.
- `_rustcode/usage/limits`: a thread's plan usage windows (percent used and
  reset time) for the account it runs on here, which the paired app's composer
  meter shows. Numbers only; no sign-in leaves this machine.
- `_rustcode/usage/shared` and `_rustcode/data/usage`: this machine's
  subscriptions (its Codex login, Antigravity quotas when installed, and its
  Claude Code logins where reading them asks nothing, that is, not from a macOS
  Keychain) and its turns' token and cost totals, which the paired app's
  Settings › Usage and Statistics merge with its own. Numbers, an opaque
  hashed account fingerprint for deduplication, and the thread titles a paired
  device already lists; no sign-in or token leaves this machine.

The only allowed prefixes are `session/`, `_rustcode/pulls` and
`_rustcode/capabilities` (which includes adding an MCP server, that is, running
a command on this machine: consistent with "can see and run all threads").
Everything else is denied, including provider credentials and login, pairing
and remote management, `_rustcode/server/*`, the older `_rustcode/data/query` method,
the full plans read (`_rustcode/usage/plans`, which can raise a Keychain prompt),
and worktree handoff. Denied requests receive a JSON-RPC
error with the same `id`, numeric code `-32601` and
`data: {"code":"unauthorized_access"}`. Denied notifications are dropped.
JSON-RPC responses pass through only for an outstanding server request ID,
once per request. Unknown or repeated answers are dropped. At most 1,024 server
requests may be outstanding; exceeding this closes with `slow_consumer`.
Batch messages are refused.

The separate `_rustcode/paired/query` method is available only on a direct
paired connection with an explicit per-device data-query grant and the target's
cross-project read setting enabled. It remains denied through the hub. See
[pairing and access](pairing-and-access.md) for granting and withdrawing it.

`session/load` resume metadata (`_meta.rustcode.resume: {cursor}`) passes through
without modification. The gateway translates WebSocket messages to the local
server's newline-delimited JSON; JSON is compacted without changing JSON string contents or resume metadata. Local-server frames retain the gateway's 1 MiB
frame limit. ACP has its own outbound queue capped at 1,024 frames and 16 MiB, including
the frame being written. Overflow
closes the device with `slow_consumer`; it never blocks other gateway clients.
Revocation and gateway shutdown still close ACP connections, and closing either
endpoint closes the other.
