# Remote pairing, addresses, and access

Part of [docs/remote.md](../remote.md).

## Automatic address selection

Without `--bind` or a configured bind, `auto` chooses an active Wi-Fi/Ethernet
address to advertise, preferring private IPv4 LAN addresses over VPN addresses.
The OS route breaks ties between LAN interfaces. Virtual bridges and
link-local addresses are excluded.

The same plan also opens a listener on every other LAN address and on every
overlay address a tunnel interface has: a `100.64.0.0/10` address as NetBird,
Tailscale and ZeroTier hand out, and Tailscale's `fd7a:115c:a1e0::/48`. The
machine therefore answers at home on the LAN and away from home over the mesh,
without `--bind` or `--advertise`. Tunnel interfaces are recognised by name on
every OS (`utun*`, `tun*`, `wg*`, `wt0`, `tailscale0`, `zt*`, `wintun`, and the
Windows adapter names `NetBird`, `Tailscale`, `WireGuard Tunnel`,
`ZeroTier One`); a private address on one of them is an overlay address, and on
Wi-Fi or Ethernet it is the LAN. A `100.64.0.0/10` address on Wi-Fi or
Ethernet is a carrier's CGNAT address, not a mesh one: it is never a candidate,
never bound, and never reported as a route. `--advertise` still replaces the
address pairing details name.

To prefer the mesh instead (stable across Wi-Fi changes, reachable off-LAN),
set `[remote] prefer_interface = "netbird"` — or
`rc remote serve --prefer-interface netbird`. An `auto` bind then picks
the NetBird interface address first (`wt`-prefixed devices, or any interface
with netbird in its name) and falls back to the LAN default when NetBird is
down. On macOS NetBird uses a generic `utun` device shared with other VPNs,
so there prefer `--advertise <host>.netbird.cloud` instead.

With no usable network interface, it falls back to `127.0.0.1` and explains
that a phone cannot reach it. Explicit `--bind 127.0.0.1` keeps local-only
access for a Simulator or test client.

The selection is repeated every five seconds while the gateway runs. When the
answer changes (DHCP handed out another address, the machine joined another
network, Wi-Fi came up after the gateway did, a mesh VPN came up or went down)
the listeners follow on the same port, without a restart: the primary listener
moves to the new LAN address and the extra LAN and overlay listeners open and
close with their interfaces. Pairing details, the QR code, `remote status` and
`/remote status` name the new address, shared sessions stay registered and
devices stay paired. A device that still dials the old address
needs the new one: on the same network the app finds it by itself from the
Bonjour announcement, without a code; otherwise a fresh QR code gives it. An explicit `--bind <ip>` is never moved.

For an address that does not change at all, give the gateway a stable name
instead of an IP: `--advertise mac.netbird.cloud` (or `[remote] advertise`)
with the NetBird address as `--bind`, or `--bind 0.0.0.0 --advertise <name>`
on a trusted network. Prefer an IPv4 address or such a name over the Mac's
`.local` name: `.local` also resolves to IPv6 and to other interfaces (VM
bridges, VPNs) where the gateway does not listen. Bonjour announces the
service name, port, protocol version and the gateway's identifier, never
pairing material. The identifier lets a paired device recognise this host at
a new address and reconnect there with the token it already holds.

`rc remote status` and `/remote status` list the machine's current
addresses next to the listen and advertised address, and say whether the bind
is `auto` (follows address changes) or fixed and whether the advertised host
was given with `--advertise`. When the listener sits on an address the machine
no longer has, or a fixed advertised IP is gone, they warn and print the
command that recovers it:

```text
  warning        192.168.31.237 is no longer an address of this machine and the bind is fixed: no device can reach the gateway
  recover        `rc remote stop && rc remote serve --bind auto` (follows address changes from now on)
                 or `--bind 192.168.31.185` for the address it has now; a `[remote] bind` in config.toml needs the same change
```

With an `auto` bind the warning only says the gateway is about to move.

To choose another address by hand: `rc remote stop`, then
`rc remote serve` with an explicit `--bind`. Sessions that were shared
register with the new gateway on their own within two minutes; devices stay
paired.

## In the desktop app

Settings › **Remote access** is the same switch, without a terminal. Turn it
on and every thread this computer has is listed for paired devices — across
all projects, from the thread store, not only the ones the app has open. Every
open thread is shared live as well, on the built-in harness and on Codex, Claude
Code, Pi, OpenCode or any other external harness ([harnesses](../harnesses.md)); a
thread opened later is shared as soon as it exists, and closing it ends its
live share. Opening a thread that is not open reopens it the way a device
reopens a saved one (see [Saved sessions](sessions-and-architecture.md#saved-sessions)). Switching it off
stops the gateway and every device, exactly as `/remote off` does; pairings are
kept.

| In the app | What it does |
| --- | --- |
| **Remote access › Pair device**, and the **Remote access** row at the bottom | Pairing turns it on. On: starts the gateway and lets paired devices reach every thread on this computer, and installs the RustCode server as a background service first if it is not installed (after a confirmation: it stays up when the app closes and starts when you log in, see [server](../server.md)). Off: stops the gateway. |
| **Remote access › RustCode server** | Whether the RustCode server is installed to run in the background (*Installed · Running*), with *Install* when it is not. Installed, the shared engine stays up when the app closes and starts when you log in; the threads this app starts are still its own engine's and end with it, until the app is switched to the server. |
| **Remote access › Gateway address** | The `host:port` a device dials, how many devices are connected, and whether it is reachable from another machine at all. |
| **Remote access › Pair a device** | Calls the same pairing challenge as `/remote pair`: a QR code, the address, the manual code, the countdown and the wrong codes left. Remote access is switched on first if it was off. |
| **Pairing** | The challenge on screen, its countdown, the wrong codes left, a lockout, and *Paired ‹name›* once a device pairs. |
| **A phone asking to connect** | A card in the window's corner, over any page: *‹name› wants to connect*, the platform and address, *Deny* and *Accept*. Accept shows the code to enter on the phone (large, with *Copy* and its countdown) until the phone pairs or the code runs out. See [Connection requests](#connection-requests). |
| **Remote access › Asking to connect** | The same requests with the same answers, while any are open. |
| **Paired devices** | How many devices are paired, with their names and when each was last seen. A connected device also shows the route it arrived over and whether that route is encrypted (`LAN · Unencrypted`, `NetBird · Encrypted`, `VPN · Encrypted`, `This computer`), judged from the address it dialled. *Revoke* forgets one and disconnects it at once, as `rc remote revoke` does. |
| **Remote access › Refused connections** | Devices the gateway turned away, newest first, for a quarter of an hour after each stopped trying: an app that speaks another remote protocol version, a pairing code that did not work, an unknown or revoked pairing, or an app that was refused before it could say anything. Each says what happened and what to do, so a phone whose only message is that it cannot connect is answered here. See [Refused connections](#refused-connections). |
| **Routes** | The addresses the phone can dial this computer at, best first: each LAN address it listens on, each overlay address (NetBird, Tailscale or ZeroTier, with its provider when the interface name says) and the machine's `.local` name. The handshake reports the same list, so a phone learns it and keeps using the first route that answers. |
| A thread's header chip | Shown while a thread is shared; it carries the number of devices attached to that thread. |

Each shared thread tells a device which harness runs it and its model
(`harness` and `model` on the session list and on every snapshot), so a phone
labels a Claude Code thread as such. The app and a terminal share one setting:
`/remote on` in a terminal shares the app's open threads too, and the app's
switch shows that it is on. While a
thread runs on an external harness, a prompt sent from a device is run through
the harness exactly as the app's own message is, and the engine echoes it to
the app as a `user_message_chunk`, so the chat shows it live; cancelling,
steering, answering a question and resolving an approval work the same way.
One rough edge: an approval a device resolves leaves the app's approval card
on screen until the turn ends, because ACP has no way to withdraw a request
already sent to the client.

A host streams at most 32 live shares at once, the threads used most recently.
That bound limits streaming, not what a device sees: every thread on the
machine is in the paged `list_saved_sessions` list, newest first, with its
project, title, last write, state, status, pin and harness, `list_projects`
lists every project, `subscribe_saved_sessions` pushes their changes, and a
device opens one that is not
shared with `resume_session` (see [Saved sessions](sessions-and-architecture.md#saved-sessions)). Prompts a
device queues on a thread are dropped when sharing ends, and a share the
gateway turns down is retried no more than once a minute.

The ACP methods behind the page (`_rustcode/remote`, `/start`, `/pair`,
`/stop`, `/answer`, `/revoke`, in `engine/src/acp/remote.rs`) take an
optional `sessionId` (the first four): with it
they describe and drive that thread's share, without it the machine's own
switch, gateway and challenge. Their answers add `qrRows` (the QR code as rows
of `0` and `1`, quiet zone included), `target` (the harness a shared thread
runs on), `notShared` (why this thread is held back on a thread's answer, the
count of held-back threads on the machine's) and, for the machine,
`gateway.pairing`, `gateway.connectedDevices` and `gateway.routes` (each
route's `address`, `kind` `lan`, `overlay`, `hostname` or `public`, and the
`provider` of an overlay address) from the gateway's own status, plus `devices` (each paired device's `id`, `name`, `kind` `phone`,
`desktop` or `cli`, `platform`, `hostId`, `lastSeenAt` and, on the machine's
answer, `connected` and, while connected, `routes`: one entry per open
connection with `path` `loopback`, `lan`, `overlay` or `other`, the overlay's
`provider`, the `localAddress` it dialled and `encrypted`, true only for an
overlay), `connectRequests` (open: `id`, `deviceName`,
`deviceKind`, `platform`,
`remoteAddr`, `ageSecs`, `expiresInSecs`, `state` `pending` or `approved`) and
`endedConnectRequests` (the last eight: `id`, `deviceName`, `end`, `deviceId`
when it paired, `endedSecsAgo`) and `refusedConnections` (the last eight
attempts the gateway turned away, newest first: `reason`, `attempts`,
`deviceName`, `deviceKind`, `platform`, `protocolVersion`,
`supportedVersions`, `remoteAddr` and `refusedSecsAgo`). `_rustcode/remote/answer { id, accept }`
answers with the machine's status plus `connectAnswer` (`code`,
`expiresInSecs` and `instanceId` on acceptance) or `connectError`;
`_rustcode/remote/revoke { deviceId }` with `revoked` or `revokeError`. The
app reads the machine's status every 2.5 s while the gateway runs, and every
15 s otherwise, whichever page is open. The wire protocol to the gateway
([remote-protocol](../remote-protocol/README.md)) changed only additively:
session entries gained an optional `harness`, and every other field and frame
works as before.

## In the terminal

| Command | Behavior |
| --- | --- |
| `/remote` (`/remote on`) | Switch remote access on for this machine. Finds the running gateway or starts one and shares the session on screen; every other terminal shares its session within a couple of seconds, and so does every terminal started later. While no device is paired it shows the gateway address, a QR code and a manual pairing code; afterwards it shows the status. |
| `/remote pair` | Same, and always shows a fresh pairing challenge, to add another device. The panel counts the challenge down and shows the wrong codes left, a lockout, and how it ended (see [Pairing](#pairing)). |
| `/remote status` | Whether this session is shared, the gateway address, the devices attached to this session and the devices connected to the gateway, followed by everything `rc remote status` shows (addresses, paired devices, pairing state, shared sessions with this terminal's marked, log paths) once the gateway answers. Names only, never a credential. |
| `/remote off` | Switch remote access off for this machine: the gateway stops, every session disappears from every device, and nothing is shared until `/remote` is run again. Pairings are kept; running turns are not affected. |

The switch is remembered across restarts. While it is on, each interactive
terminal shares the session on its screen by itself: at start, and again under
a new registration after switching, resuming, forking or starting a session.
There is no per-session opt-out; a paired device can read and drive every
session that is open in a terminal. Headless runs (`-p`) are not shared.

A second terminal that tries to share a session another terminal already
shares is refused; the first one keeps it.

What a device can do with a shared session: read it, submit a prompt when it
is idle, steer or queue while it runs, cancel the running turn, answer a
question, approve or deny an approval batch, and run session slash commands
such as `/yolo`. What it cannot do: switch sessions, or read anything that is
not part of a shared session. The terminal's own draft, cursor and
attachments are never touched.

## Approvals and trusted mode

Every tool batch that needs confirmation waits for a tap on the device, which
is slow over intermittent links. `/yolo on` (also from the device) enables
full auto-approve for the session: batches run without asking. `/yolo off`
restores per-batch approval. The mode is per session: it is recorded with the
session (also when `--yolo` or a terminal toggle sets it), so the session owner
that serves it after a gateway restart or upgrade starts the same way. It never
changes your config. A fresh session starts asking unless `yolo = true` is set
in the user `config.toml` (see [configuration](../configuration.md#yolo-by-default)).
Plan mode still blocks mutating tools either way. Prefer `/yolo on` only on
sessions whose workspace you trust, and turn it back off when leaving the
device unattended.

A device can also ask a terminal to share a session it has open but never
shared (`request_share` with the session id). The terminal announces its open
session to a running gateway on its own; announcing shares nothing. The
terminal shows `Device '<name>' asks to share this session. Press y to share
it, n to decline.` Answering y runs `/remote` there and resolves the request
as accepted — the device attaches with a fresh epoch. No answer within two
minutes, a decline, or the terminal going away resolves it as denied, which
`get_request_status` on the request id also reports. Any paired device can
ask. This applies only while a terminal's session is not shared, which with
remote access on is the short moment before it has registered.

## Gateway commands

| Command | Behavior |
| --- | --- |
| `rc remote serve [--bind <ip>] [--port <port>] [--advertise <host>] [--prefer-interface <name>]` | Run the gateway in the foreground until Ctrl-C, SIGTERM or `remote stop`. |
| `rc remote on` | Enable the persistent background gateway (alias of `start`). |
| `rc remote off` | Stop the running gateway (alias of `stop`). |
| `rc remote pair` | Ask the running gateway for a pairing challenge and show it: QR code, address, code and expiry time. In a terminal it then counts the challenge down until a device pairs or it ends (Ctrl-C leaves earlier); otherwise it prints and exits. |
| `rc remote devices allow <id> [--access read\|threads\|full]` / `deny <id>` | Grant ACP access at a level (`full` by default), or deny it and immediately disconnect the device. |
| `rc remote devices [--json]` | List paired devices: identifier, kind (phone, desktop or cli), platform, how long ago each was last seen, pairing time, expiry and name. JSON includes the host-controlled `acp` grant. Never a token. |
| `rc remote revoke <device>` | Revoke by identifier, identifier prefix (four characters or more) or unique name. |
| `rc remote status` | The running gateway: every address the WebSocket listener is bound to, one line each with its interface and the kind of network it is on (so an `auto` bind shows its LAN and its overlay addresses), and the advertised address with whether each follows address changes; who started it (the RustCode server, the app or a terminal), the machine's current addresses with a recovery command when the gateway's address is gone, paired devices and which are connected (with the network each arrived over and whether it is encrypted), the state of pairing (time and wrong codes left, or the lockout), devices the gateway turned away recently with the reason, shared sessions and who is attached to each, session owners that run without being shared, and the paths of the gateway log and the session logs. |
| `rc remote stop` | Stop the running gateway. |

One gateway runs per configuration directory. A second `remote serve` is
refused while the first holds its lock; a gateway that died is detected by
its process birth time and its files are reclaimed. `remote start` adopts a
gateway that already runs — the RustCode server's, for instance — instead of
starting a second one.

## Addresses

`--bind` (or `[remote] bind`) is where the WebSocket listener accepts
connections: `auto` by default, port `17879`. `--advertise` is the host
that pairing details tell a device to dial; it takes an IP address or host
name and uses the listener's port.

- A loopback or specific bind advertises itself unless `--advertise` is given.
- `auto` selects the LAN-first address to advertise and opens the other LAN
  and overlay listeners, as described above; `bind = "auto"` also works in the
  user configuration.
- `0.0.0.0` and `::` are never advertised. Binding a wildcard requires
  `--advertise` unless exactly one interface address is a candidate; the
  error lists the candidates.
- The pairing details and the QR code carry the listener's other addresses as
  `alternates`, so a device that cannot reach the advertised address (say, a
  mesh address on a phone without the mesh VPN) tries the LAN instead: private
  IPv4 on Wi-Fi/Ethernet first, then private and mesh addresses on tunnel
  interfaces (100.64.0.0/10 included), then global IPv6, at most four. The
  advertised address, loopback, link-local and container/VM bridges are left
  out. A wildcard bind offers every candidate of its family; an `auto` bind
  offers the addresses it opened; a specific bind offers none.
- The `[remote]` section is read from the user configuration only. A project's
  `.rustcode/config.toml` cannot choose the interface your sessions are
  exposed on.

After authentication the gateway reports every address it answers on
(`routes` on `paired` and `authenticated`), best first: the advertised
address, each LAN address, each overlay address on a tunnel interface, and the
machine's `.local` name. Each is `{ "address": "host:port", "kind": … }`, where
`kind` is one of

| Kind | What it is |
| --- | --- |
| `lan` | a private IPv4 address on Wi-Fi or Ethernet |
| `overlay` | an overlay or VPN address, with `provider` `netbird`, `tailscale` or `zerotier` when the interface name says which; absent on macOS's shared `utunN` |
| `hostname` | a name, such as the machine's `.local` name |
| `public` | a public address or name; a client refuses to send a token over one until there is encrypted transport (#2651) |

Only addresses the gateway is actually listening on are reported: an address
it does not answer on is not a route. A device adds them to the routes it
keeps for this host, so pairing once is enough to reach it on another network.
The same list is in `rc remote status` and Settings › Remote access; the
pairing QR code's `alternates` stay compatible with it, and with an `auto` bind
they name the LAN and overlay addresses a device may dial instead.

## Pairing

A pairing challenge (from `/remote` or `rc remote pair`) has two
representations:

- a QR code. It encodes compact JSON with `protocol_version`, `address`,
  `gateway_id`, a 256-bit `credential`, the host's name and, on a wildcard
  bind, `alternates` (see Addresses);
- the advertised address plus an eight-digit code, for typing by hand.

The code is drawn with half-block characters in explicit black on white with a
four-module quiet zone, so it scans in light and dark terminal themes. If the
terminal is too narrow for it the panel says so; use the address and code, or
`rc remote pair` in a wider window. When output is not a terminal,
`rc remote pair` prints the payload as text instead.

A challenge lasts two minutes and is single use: pairing with either
representation destroys both. It tolerates five wrong attempts, shared by
the code and the credential, and a new challenge replaces the previous one.
Ten failed attempts within five minutes, counted across all connections and
challenges, lock pairing for the rest of that window; while locked, even a
correct code is refused. A peer on the network can therefore block pairing for
a while, but cannot buy more guesses by reconnecting.

The pairing details state the lifetime, the wall-clock time the challenge
expires and the number of wrong codes allowed. While they are on screen a
line above them counts down, once a second, the time and the wrong codes
left, and says when pairing is locked and for how long:

```text
Waiting for a device: expires in 1:27, 4 wrong codes left.
Pairing is locked for 4:10 after too many wrong codes on this host: even the right code is refused until then. This code expires in 40 s.
```

When the challenge ends the line says how, and the QR code is taken down:
`Paired "Lars's iPhone".`, used up (five wrong codes), expired, replaced by a
newer challenge, or gone because the gateway stopped or restarted. In the
`/remote` panel this runs until the panel is closed or replaced;
`rc remote pair` in a terminal keeps running until the challenge ends
(Ctrl-C leaves earlier, the challenge stays valid). When output is not a
terminal, `rc remote pair` prints the details once and exits. If pairing
is already locked when the challenge is issued, the details say so first.
`rc remote status` shows the same numbers at any time.

A code that runs out is not always a wrong code. The gateway notes whether any
socket reached it while the latest code was showing (`pairing.last_challenge_reached`
in status, `pairing.lastChallengeReached` over ACP). When none did, the desktop
and `rc remote pair` say that no device connected, and that the phone must
be on the same network as the address shown (or reach it over NetBird or a VPN):
the failure is the route, so no refusal could be recorded for it. An expired or
used-up challenge is replaced by running `/remote pair` or
`rc remote pair` again.

A paired device receives a random token once. The host stores only its
SHA-256 digest in `remote/devices.json` under the configuration directory
(directory `0700`, file `0600`, replaced atomically). Device names are
labels chosen by the device, not identities. Pairing gives a device access to
every session this host shares, now and later, until it is revoked or the
pairing expires.

A device that asks for `token_rotation` in its `pair` frame has no fixed
expiry: the pairing lasts until it is revoked, or until it goes unused for
`[remote] idle_expiry_days` (90 by default, `0` for never), the same as a
device that signs in with its key. (The gateway takes the capability today;
the phone app lives in `apps/mobile`.) It holds a refresh
token, which every reconnect replaces, and a 15-minute access token that
reconnects without replacing anything. Only digests are stored, and the
access token's digest stays in memory, so a gateway restart asks for a
refresh. Presenting a refresh token the host has already replaced revokes the
whole pairing: the device's connections close as revoked with
`token_replayed`, the record is removed as if revoked, and the gateway logs
`remote.token_replayed` for the owner. The removal is written before anything
closes; if the device store cannot be written, the revocation is noted in
`remote/revocations.json`, retried, and the device is refused meanwhile. That
note is applied before the gateway serves anyone: if it cannot be read the
gateway refuses to start and names it, rather than let a revoked family back
in; repair it, or delete it after `rc remote revoke`. Pair again if that
was you.
Until the device acknowledges the new token, presenting the previous one again
is a retry that gets the same tokens back, so a lost acknowledgement never
locks it out and a copy of the previous token cannot rotate the device's token
away; after a gateway restart such a retry is a replay. A client acknowledges a
rotation once it has stored the new token; the phone app's client change
belongs to its repository. The host recognizes the 1024 tokens a family
retired most recently as replays; an older one is refused like a wrong token,
so no number of rotations ends a pairing.

A device that does not ask for rotation keeps the static token, and its
pairing lasts 30 days. Within them the device reconnects on its own, with no
code. After them its token is refused like an unknown one and the device
pairs again; a connection that is open at that moment stays open until it
drops. `rc remote devices` shows when each pairing expires, or `until
revoked` for a device that rotates its tokens. An expired device is forgotten
when the next one pairs and does not count against the device limit. Pairings
made before this limit existed are counted from the day they were made.

Pairing the same app install again replaces its device record instead of
adding one: the app sends a random install identifier that it keeps, and the
host drops the earlier record and its token. A connection still open with the
old token is closed as revoked. Apps that do not send an identifier, and
records paired before the host kept one, add a record each time; those
duplicates are not merged. They expire 30 days after they were paired, or can
be revoked earlier by identifier. `rc remote devices` and
`rc remote status` show when each device last paired or connected
(`unknown` for records stored before this was kept), which tells the stale
ones from the one in use.

## Connection requests

Instead of racing a two-minute QR code, a phone can ask. It finds the Mac on
the local network (Bonjour `_rustcode._tcp`, whose record lists
`caps=connect_requests`) and taps *Connect*; the gateway holds the request
and the desktop app shows *‹name› wants to connect* wherever the user is.

1. The phone opens a WebSocket and sends `connect_request` with its name,
   platform and install identifier. It carries no secret. A desktop app on
   another machine asks the same way with `device_kind: "desktop"` and its
   machine's identifier (the record lists `caps=connect_requests,desktops`),
   and is shown and listed as, for example, *Windows desktop*.
2. The Mac shows the request. *Deny* ends it, and that address cannot ask
   again for 30 seconds. Nobody answering ends it after two minutes.
3. *Accept* issues a pairing challenge bound to that request: it replaces any
   outstanding challenge (a QR code on screen, or another accepted request),
   and the Mac shows its eight-digit code.
4. The user types or pastes the code on the phone, which sends it on the same
   connection as an ordinary `pair` frame. Only that connection can redeem it,
   and it may try once: a wrong code ends the request, and the phone asks
   again. Wrong codes count toward the host-wide lockout like any other.
5. The phone is paired as with a QR code, including the install identifier
   that replaces an earlier record of the same app.

At most four requests are open on a host and one per network address, so a
peer cannot flood the owner with prompts; a phone that reconnects with the
same install identifier replaces its own open request. Pressing *Pair a
device* while a code is on screen for a request replaces that code too.
`rc remote status` lists open requests. The frames and their order are
in [the protocol](../remote-protocol/README.md#connection-requests).

## Refused connections

A device that does not get in is refused with one `error` frame and the
connection closes (see [the protocol](../remote-protocol/README.md#the-bare-error-frame)).
The phone shows what its app makes of that code, which leaves the host's owner
looking at a phone that only says it cannot connect. So the gateway also keeps
the refusals it can help with, newest first, for fifteen minutes after each
stopped trying: eight at most, with repeats of the same attempt from the same
address and app counted rather than listed again.

| Recorded as | What happened | What the owner can do |
| --- | --- | --- |
| `unsupported_version` | The app speaks a remote protocol version this host does not. | Update RustCode on the device or on this computer so both match. The answer to the device says the same, with `supported_versions`. |
| `pairing_failed` | The pairing code or QR credential was wrong, already used, or had expired. | Show a fresh code with *Pair a device*. |
| `rate_limited` | Too many wrong codes on this host, so even the right one is refused until the lockout ends. | Wait for the lockout, then show a fresh code. |
| `unauthorized` | A pairing this host does not accept: unknown, revoked or expired. | Pair the device again. |
| `token_replayed` | A retired refresh token was presented, so the whole pairing was removed. | Pair the device again. |
| `key_required` | A token was presented for a device that signs in with its key: an old copy of its token. | If it was your device, update the RustCode app on it; if not, revoke the device and pair it again. |
| `unexpected_origin` | The WebSocket upgrade carried an `Origin` no native app sends, so it was refused before a frame arrived. | That is a RustCode app from before it sent the native app origin, or a web page trying the port: update the app. Nothing was shared either way. |
| `secure_connection` | The device opened a TLS connection and the handshake failed: it does not trust this computer's certificate. It pinned the certificate of an earlier install here (a reinstall or a deleted `remote/tls.json` makes a new one), or it dialled `wss://` expecting a certificate from a public authority. | Pair the device again. A `wss://` address works only at the machine's public address, through its tunnel ([remote-security.md › The public address](../remote-security.md#the-public-address)). |
| `unrecognized_request` | The device reached the gateway and sent JSON text, but its first frame is not a `pair`, `authenticate` or `connect_request` this host reads: an app build whose handshake differs. | Update RustCode on the device and on this computer so both are the latest. |

Settings › Remote access lists them under *Refused connections*, with the
device's own label when its frame named one, its kind and platform, the
address it came from, how many tries and how long ago. `rc remote status`
prints the same lines, and `refusedConnections` carries them to any ACP client.
Nothing that is only a bug on the device (a binary frame, an oversized one, a
handshake that never arrives) is recorded, so it cannot crowd out the reasons a person can fix.
Secrets never reach the record: only the label, kind, platform, protocol
version and address a refused frame named are read from it.
