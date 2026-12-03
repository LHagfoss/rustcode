# Device-started sessions, architecture, and limits

Part of [docs/remote.md](../remote.md).

## Sessions started from a device

A paired device can browse the host's directories and start a new session in
one (`list_directories`, `create_session`). It sees and may use only folders
inside your home folder and the `roots` listed under `[remote]` in
`config.toml` (see [configuration](../configuration.md#remote-gateway-address));
a folder elsewhere, one that does not exist, or a file is refused with
`invalid_request` and a message that says which, and nothing is started. The
device attaches to the new session as soon as it has registered. It is listed
for every device at once.

### Started in the app

While the RustCode app is running with Remote access on, the session a device
starts is created **in the app**: the thread appears in the app's sidebar
within a second and the phone is attached to it. It runs on the harness the
device names — Claude Code, Codex, Pi, OpenCode or any other external harness,
or the built-in one — and on the model it names, exactly as a thread started in
the app. `create_session` takes optional `harness` and `model`; a device offers
that choice only when the gateway advertises `thread_create_options`, which it
does while the app shares at least one thread. An unknown harness, a harness
that is turned off, or a model the harness does not list is refused with
`invalid_request` naming the value, and nothing is started.

A thread started this way is the app's, like any other: it is shared while
Remote access is on, it ends when the app closes it, and it is `open` in the
app until then, so reopening it from a device or with `rustcode --resume` is
refused with `open_elsewhere`. The app runs it, so it follows the app's
harness settings, accounts and models; a device cannot name an account, an
effort or a worktree.

### Started as a session owner

With no such share live — Remote access off, an app with no thread open, or a
terminal's engine, which never hosts threads — no terminal is involved either: the gateway starts a **session owner**, a
`rustcode` process without a terminal that runs in that directory, owns the
session and registers it like `/remote` does. It keeps running after the
device disconnects and across gateway restarts, and ends when it is killed or
the machine restarts. It always runs on the built-in harness, ignores
`harness` and `model`, and its session appears in the Mac app and the
terminal's session lists after its first exchange.

- Each owner writes to `remote/owners/<session id>.log`: its start, its
  registration and the reason whenever it gives up. The request's receipt is
  `remote/created/<hash>.json`.
- The device always gets an answer within 15 seconds of asking, well inside
  the app's own limit for starting a session (75 seconds; older apps 20), including any time spent waiting for another
  session to start.
- An owner that exits before registering is reported at once: the device gets
  an `internal` error with receipt `rejected` that names the session, the
  reason, the owner's last output and its log. Nothing is left behind, so the
  device may ask again, with the same request ID or a new one.
- An owner that is still starting after 15 seconds (a slow login shell, say)
  is not stopped yet: the device gets `owner_unavailable` with receipt
  `unknown`, naming the session, and asks again with the same request ID.
  The gateway keeps waiting for that owner for up to 60 seconds; once it
  registers, the receipt holds the session and the retry is answered with it.
  An owner that has not registered by then is stopped and the receipt
  withdrawn, so the next attempt starts afresh.
- A session has at most one owner process. A retry that finds the owner of an
  earlier attempt still running (after a gateway restart, say) waits for that
  one instead of starting another; if it still does not register, the answer
  is `owner_unavailable` with receipt `unknown`, naming the receipt and the
  log. `get_request_status` with the request ID reports `applied` and the
  session once the owner has registered.
- An owner never starts or replaces a gateway. One whose first registration is
  refused exits with the reason in its log. A registered owner that the
  gateway drops (the machine slept, for example) registers again by itself;
  after five refusals in a row it exits.
- `rc remote stop` stops the gateway only. Owners keep running and
  register with the next gateway. `rc remote status` lists owners that
  are running without being shared under `idle owners`.

### Saved sessions

A device also sees the sessions saved on the host that are not shared right
now, newest first and searchable (`list_saved_sessions`), and can reopen one
(`resume_session`). Reopening works exactly like starting a new session: the
gateway starts a session owner on the saved session, in the workspace
recorded with it, and the device attaches once it has registered. The owner
picks up the transcript, the session's settings and its task worktree. The
same receipt, retry, 20-second start limit and owner log rules apply.

Only sessions in the host's session store can be reopened, by their full ID.
A session that a terminal, the RustCode app or another owner has open without
sharing it is refused instead of being opened twice (the app shows where it is
open: turn on Remote access for it in the Mac app, or run `/remote` in the
terminal), and so is one with no recorded
workspace or whose workspace directory no longer exists: reopen those in a
terminal with `rustcode --resume`. The gateway advertises this with the
`saved_sessions` capability; an older gateway lists only shared sessions.

### Reviewing a session's changes

From a shared session, More ▸ Review Changes on the phone shows the session's
uncommitted changes: how many files and lines changed, when they were read,
the branch and commit, each changed file, and each file's diff. Tap lines to
select them, then **Ask About … Lines** to quote them, with their numbers,
in the session's message field. Nothing is sent until you send it, and the
draft stays through a disconnect. Reading the changes runs no Git command
that writes. Large diffs are cut and say so. The gateway advertises this with
the `session_changes` capability.

To continue a device-started session in a terminal, run
`/adopt <session-id>` there: it asks the detached owner to exit (gracefully,
saving history first), waits for its lease to release, then opens the session
exactly like a resume. The terminal shares it again by itself; devices
re-attach with a fresh epoch. `/adopt` needs the full session id, never runs
from a device, and refuses when the owner cannot be identified safely.

## Reachable with the app closed

The gateway is its own process, and whoever starts it is only its launcher.
With the RustCode server installed (`docs/server.md`), the **server** starts
the gateway whenever remote access is on and starts it again if it stops, so
quitting the app leaves port 17879 answering and this machine's server threads
reachable from the other machines. Only one gateway runs at a time: the app
uses the running one instead of binding its own, and the server adopts the
app's, so the port never has two owners (`rc server status` › `Gateway`
says which one runs and who started it). What the server starts it with —
bind, port, advertised address, interface preference — is the settings the
last gateway recorded in `remote/settings.json`, which only the gateway that
won the owner lock writes, or `[remote]` in `config.toml` on a machine that has
not run one since that file existed.

Two honest limits: the threads *this app* starts run in the app's own engine
and still end with it, because they are not the server's threads; and a
gateway the app or a terminal started keeps running only as long as that
process tree does, until the server restarts it.

On macOS an installed `rustcode` runs the gateway as a login agent when no
server is installed. The agent keeps the search path it was installed with, so
asking for the gateway from a terminal with another environment no longer
rewrites the agent and restarts the gateway under its devices. Installing the
RustCode server removes the agent: the server supervises the gateway instead,
and two supervisors would race for the same port. Only the process launchd was
running for the agent is replaced — its pid is read before the job is booted
out — so a plist left behind after the job was unloaded never stops a gateway
the app or a terminal started, which the server adopts as usual. `rc remote stop`
removes the agent; the next start installs it with the current environment.

## Choosing the address a device dials

- **Same Wi-Fi or LAN:** nothing to choose. `auto` picks this machine's private
  IPv4 address, the QR code carries it, and the listener follows DHCP changes
  by itself (see [Automatic address selection](pairing-and-access.md#automatic-address-selection)).
- **Do not type the `.local` name.** `mac.local` resolves over mDNS to every
  address the machine has, IPv6 and VM bridges or VPNs included, and a phone
  may try one where the gateway does not listen (`-1004 could not connect` in
  the app). Use the IPv4 address from the QR code or `remote status`.
- **IPv6:** `auto` prefers IPv4 and uses a routable IPv6 address only when
  the machine has no LAN IPv4 address. Link-local `fe80::` addresses are never
  used: they need a scope the phone cannot know. `--bind <ipv6>` chooses one
  explicitly; pairing details then show it as `[address]:port`.
- **Away from home:** join the same NetBird, Tailscale or ZeroTier network on
  both machines. With an `auto` bind the gateway already listens on the
  overlay address (see [Automatic address selection](pairing-and-access.md#automatic-address-selection)),
  and a paired client learns it from `routes` and tries it after the LAN
  (see [Machines](machines.md#machines)). Nothing has to be typed. If the overlay still
  does not answer, `rc machines list` says what to check on that machine:
  NetBird's **Block inbound connections**, a NetBird access policy that allows
  TCP `17879` between the two machines, Tailscale's ACLs or grants for that
  port, or ZeroTier's flow rules.
- **A fixed setup:** `rc remote serve --bind <netbird ip> --advertise <host>.netbird.cloud`
  (or the same two values as `[remote] bind` and `advertise`) pins the mesh
  address and a name that never changes. On Linux `--prefer-interface netbird`
  makes the mesh address the advertised one while LAN and overlay listeners
  stay open.
- **Bonjour** announces the service name, port, protocol version,
  gateway identifier and optional handshakes (`caps=connect_requests,desktops`), but
  no address on purpose: the phone resolves the
  announcement itself on the network it is on, so the record cannot go stale
  after a DHCP change and never points at an interface the phone cannot
  reach. A paired phone that finds its gateway identifier at a new address
  reconnects there with its token.

### Bonjour

The gateway announces itself with its own mDNS responder (the `mdns-sd`
crate) on macOS, Linux and Windows alike; it needs neither `dns-sd` nor Avahi
installed. The record:

| Field | Value |
| --- | --- |
| Service type | `_rustcode._tcp` in `local.` |
| Instance name | the machine's name (the computer name on macOS and Windows, the host name on Linux), else `RustCode` |
| Host | `rustcode-<gateway id prefix>.local.`, RustCode's own name, so it never competes with the name the system's responder already answers for |
| Port | the gateway's port |
| TXT | `protocol=1`, `gateway=<gateway id>`, `caps=connect_requests,desktops` |

Each network interface answers with its own addresses, and the record follows
address changes. A gateway that listens on loopback only is not announced:
no phone could reach it. Stopping the gateway (`remote stop`, Ctrl-C,
SIGTERM, or the console closing on Windows) withdraws the record with a
goodbye, so phones drop the machine from their nearby list at once; a gateway
that is killed outright disappears when the record's lifetime runs out.

To see the announcement from another machine: `dns-sd -B _rustcode._tcp` on
macOS, `avahi-browse -r _rustcode._tcp` on Linux. Windows has no built-in
browser for it; the phone app's nearby list is the check there. Windows
Firewall must allow `rustcode` on private networks, for UDP 5353 (mDNS) and
the gateway's TCP port; Windows asks the first time the gateway listens.

## Security posture

- **Transport:** the gateway's own TLS for computers, pinned by fingerprint;
  plain WebSocket for the phone app (the full threat model is in
  [remote-security.md](../remote-security.md)). On a plain LAN anyone on the
  network can read and alter a plain connection. Use it only on a network you trust; NetBird encrypts the
  traffic end to end and is the recommended path off the home LAN. Never
  forward the port to the internet. The app shows an unencrypted-LAN banner
  for a plain address.
- **Pairing:** a 2-minute, single-use challenge with five wrong codes; ten
  failures in five minutes lock pairing for the host. Only the local user can
  ask for a challenge (control socket `0600`, or on Windows the endpoint's
  token; see [Local sockets](#how-it-holds-together)).
- **Access is per host.** A paired device can read and drive every session
  this machine shares, now and later, for 30 days or until revoked. There are
  no per-session grants and no per-session opt-out. Per-session grants have
  been considered; they are not planned for now.
- **Ending access:** `rc remote revoke <device>` closes that device's
  connections in the same step and forgets its token; `/remote off` or
  `rc remote stop` ends access for every device (see
  [Revoking and stopping](machines.md#revoking-and-stopping)).
- **Browsers** cannot reach the gateway: an upgrade request with an `Origin`
  header is refused, except the exact `rustcode-mobile://app` a native phone
  app sends, which no browser can produce.

## How it holds together

**Settings.** Every gateway writes what it listens on and announces to
`remote/settings.json` as it starts: `bind` (`auto` or an address), `port`,
`advertise`, `prefer_interface` and who started it. The RustCode server reads
it to start the gateway at login with no app or terminal around. The address
an `auto` bind resolved to is never stored; it belongs to the machine of the
moment.

**Local sockets.** The gateway has two Unix sockets in `remote/` under the
configuration directory (`0700`), each `0600`: `control.sock` for the
`rc remote …` commands and `owner.sock` for terminals that share a
session. Only the user who runs the gateway can connect; the owner socket also
checks the peer's user ID. If the configuration path is too long for a socket
address, both sockets go to `/tmp/rustcode-<uid>/<hash>/` instead, created
`0700` and verified to belong to you.

On Windows, where Tokio has no Unix sockets, each endpoint listens on
`127.0.0.1` at a port the system picks, and `remote/control.endpoint` and
`remote/owner.endpoint` hold that port and a random 256-bit token. Those files
are in your profile, whose permissions admit only you (and the system and
administrators), like the device store. A client sends the token before
anything else; a connection that sends anything else, or nothing within five
seconds, is closed unanswered. The token is new every time the gateway
starts.

**Liveness.** A terminal's connection to the owner socket is what keeps its
session listed. The terminal sends a heartbeat every five seconds; after 15
seconds of silence the session is listed as `unresponsive`, after 45 it is
removed. When the terminal exits, stops sharing or switches session, the
session is removed at once.

**Receipts.** Every mutation a device sends carries a `request_id`. The
terminal that owns the session keeps, per device and request ID, what it did
with it. Sending the same request again returns the original outcome and
applies nothing; the same ID with different content is refused. Because the
receipts live in the terminal, they survive a gateway restart. If the terminal
is gone, the answer is `unknown`: the device shows that it does not know and
never resends on its own.

**Ordering and reconnect.** Each terminal numbers its updates. The gateway
keeps the last snapshot and up to 4 MiB of the updates after it per session.
A device that reconnects with its last sequence number gets exactly the
updates it missed when they are all still there, and a fresh snapshot
otherwise. A cursor from before a gateway restart always gets a snapshot.

**Slow devices.** Each device has its own bounded queue. A device that does
not read fast enough is held back, told to resynchronise and given current
state when it catches up; one that stops reading altogether is closed. Neither
delays the terminal or another device.

## Limits

| Bound | Value |
| --- | --- |
| Handshake, from TCP accept to first frame | 10 s |
| Unauthenticated sockets | 16 in total, 4 per peer address; extra sockets are dropped on accept |
| Handshake frame | 8 KiB |
| Any frame from a device | 256 KiB for a request; 1 MiB closes the connection |
| Any frame to a device | 256 KiB |
| Authenticated connections | 32 |
| Paired devices | 32 |
| Shared sessions | 32 |
| Frames queued for one device | 64; responses that overflow close that device with `slow_consumer` |
| Requests one connection may have waiting on terminals | 16; more are refused with `rate_limited` |
| Wait for a terminal's answer | 30 s, then `owner_unavailable` |
| Answer to `create_session` or `resume_session` | within 15 s of the request; an owner still starting then gets `owner_unavailable` |
| Answer to a `create_session` the desktop app starts | 30 s; a harness that needs longer gets `owner_unavailable` with receipt `unknown`, and `get_request_status` reports `received` until the thread exists |
| Wait for a new session's owner to register | 60 s, then the owner is stopped and its receipt withdrawn |
| Interval at which the listen address is resolved again | 5 s |
| Replay kept per session | 4 MiB of events |
| Mutation receipts per registration | 1024; more mutations are refused with `receipt_capacity` |
| Silence before a device connection is closed | 90 s; any frame or WebSocket ping from the device counts (the gateway pings every 30 s) |

An upgrade request with an `Origin` header is refused with 403, unless it is
exactly `rustcode-mobile://app`: browsers send an `http(s)` origin and a page
cannot set headers on a WebSocket, so a web page cannot reach the gateway. The
native app sends that value because React Native always adds an `Origin`
header; see [the connection step](../remote-protocol/README.md#connection).

## Windows

The gateway, pairing, connection requests, Bonjour and Settings › Remote
access work as on the other systems. What differs:

- **No gateway login service of its own.** Remote access started from the app,
  `/remote` or `rc remote start` runs the gateway as a detached
  background process (no console window, its own process group); macOS also
  installs a LaunchAgent for it when no RustCode server is installed. With the
  server installed, the server's own logon task hosts the gateway, so the
  machine stays reachable the same way as on the other systems. Without a
  server, the gateway stops when you sign out or restart, and the next
  RustCode start brings it back while Remote access is on.
- **Local endpoints** are loopback ports with a token instead of Unix sockets
  (see [How it holds together](#how-it-holds-together)).
- **`/adopt`** of a thread a device started is refused: Windows cannot ask
  its session owner to exit gracefully. End it on the device, then resume it
  from `/history`.
- **Firewall:** allow `rustcode` on private networks when Windows asks, or a
  phone can neither find nor reach the gateway.
