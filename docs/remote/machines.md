# Paired machines, SSH routes, and fleet

Part of [docs/remote.md](../remote.md).

## Machines

A computer can also be the *client*: `rc machines` pairs this one with
another computer's gateway and keeps it, so the same machine is one entry with
every address it answers on. This is the command-line side of the desktop app's
multi-machine client (`rustcode/client`, the `rustcode-client` crate); the app
fills in the same saved machines.

| Command | Behavior |
| --- | --- |
| `rc machines code [--link] [--json] [--cancel]` | Create a [connect code](#connect-codes) on **this** computer for another one to pair with: the short code, the address it carries, the long link and what to run on the other computer. `--link` prints only the link, for a script; `--cancel` withdraws the open code. Switches remote access on when it is off, as `rc remote pair` does. |
| `rc machines connect <code> [--address <host:port>] [--name <name>]` | Pair with a connect code created on another computer, with no accept step there: stores the token and saves the machine. `--address` is where to reach it when the short code carries no address, or instead of the one it carries. `rc machines add <code>` does the same. Over SSH in one line: `rc machines connect "$(ssh box rc machines code --link)"`. |
| `rc machines add <address> [--name <name>] [--code <digits>]` | Ask the machine to let this one in; the code is exactly the eight digits it shows (spaces and dashes are ignored). It shows *‹name› wants to connect* on that machine; accept it there, then type the eight-digit code it shows (or pass `--code`). Prints `Waiting for … to accept…` while the request is open. Pairs, stores the token and saves the machine. |
| `rc machines add --discover` | The same, choosing the machine from Bonjour when exactly one answers. |
| `rc machines list [--threads] [--json]` | Name, platform, the route in use, the network it runs over with whether that is encrypted (`LAN (not encrypted)`, `NetBird (encrypted by the tunnel)`; `—` while the machine is not connected) and whether the machine answers now. Under a machine that is reachable one way and not another, it prints the hint: e.g. `Not reachable over NetBird (100.90.16.237:17879). On that machine, check that NetBird allows inbound connections and that an access policy allows TCP 17879 between the two machines.` The platform comes from the gateway (`macos`, `windows` or `linux`) and is refreshed whenever the machine is reached; a gateway older than that reports none, and the row keeps `unknown`. With `--threads`, each connected machine's thread titles over ACP (`session/list`), printed under the machine's row and after its hint. `--json` for scripts, with the same hint under `hint` and the network under `network` (`path`, `provider`, `encrypted`, `label`). |
| `rc machines remove <name-or-id> [--local]` | Forget a machine and delete its token, after asking the machine to end this computer's pairing there (`unpair`, within ten seconds), and revoke the machine's own pairings with this computer (its device records here, matched by host id), so access ends both ways. When the machine cannot be reached or runs a RustCode without `unpair`, it is forgotten here anyway and the command says the machine still lists this computer, to revoke there. `--local` does not ask the machine. |
| `rc machines revoke-everywhere <name-or-id>` | For a lost or stolen computer: revoke its device records on this computer and on every saved machine that answers (`_rustcode/remote/revoke_machine`, matched by the computer's host id), print one line per machine (*revoked*, *was not paired there*, or why not), then forget it here. A machine that does not answer keeps the pairing: revoke it there. |
| `rc machines discover [--secs <n>] [--json]` | Machines on this network whose record lists `caps=desktops`: name, address and machine id. |
| `rc machines route list <machine> [--json]` | That machine's routes: the address (`ssh://<host>` for an SSH one), the kind and whether it is on, off, or added here by hand. `--json` prints the saved `Route` records. |
| `rc machines route add <machine> (--ssh <host> [--port <n>] [--identity <key>] [--gateway-port <n>] \| --address <address>) [--json]` | Add a way to reach it: an SSH route through this computer's own `ssh` (`user@host` or a `~/.ssh/config` alias, and RustCode's port there, 17879 by default), or a network address. A plain public address is refused: RustCode never sends a sign-in over one unencrypted. The app tests the new route; `rc machines list` tests routes from the terminal. |
| `rc machines route off <machine> <route>`, `route on <machine> <route>` | Stop using a route, or use it again. The last route on stays on: a machine needs a way in. |
| `rc machines route remove <machine> <route>` | Remove a route. One the machine reports itself comes back on its next connection, so turn that one off instead. |
| `rc machines hosts [--json]` | The concrete `Host` aliases this computer's `~/.ssh/config` and its `Include`s define (wildcards and `Match` blocks skipped): the alias, where it signs in (`user@address:port`, the port left out when it is 22) and whether a saved machine already reaches it by that name. With `--json` for a script. |

In Settings › Machines, the desktop app updates the list and map as paired
connections open or drop. It also refreshes the saved registry periodically
and when the window regains focus. In Add machine, overlay peers can appear
immediately and Bonjour peers appear as their records resolve.

The desktop app writes every connect and drop of a paired machine to
`connections.log` in its config folder (next to `updates.log`), one line each:
`machine.connected <name> via <route kind> <address>`, and
`machine.disconnected <name> after <n> s (<cause>): <reason>` with the reason
the row showed, such as *the machine did not answer a ping within 10 s*. The
newest 400 lines are kept. Read it when a machine dropped and the row has
moved on.

A steer sent to a thread on another machine shows in the transcript at once as
*Steering…*. When the turn takes it, the label turns to *Steered*. When the
machine cannot be reached (no connection, or the request fails or times out
after 10 s), the row goes away and the message waits in the queue with *The
machine is reconnecting: this goes with the next turn*. A steer the turn
refuses waits there too.

An address is `host`, `host:port`, `[v6]:port` or `ws://host:port`; the port
defaults to `17879`. `wss://host` is the machine's public address, a tunnel
to its engine's HTTP listener ([The public address](../remote-security.md#the-public-address)):
the port defaults to `443` and the path to `/ws`, and the certificate must
verify against this computer's trust store.

**Machine connections use the machine's own TLS.** The first `describe` on a
socket names the gateway's certificate fingerprint; the client dials again
over TLS pinned to it before the request, the code or a token goes on the
wire, and saves the pin with the machine (`tls_fingerprint` in
`machines.json`). A long connect code carries the fingerprint itself, so the
code vouches for the certificate. From then on every route but a `wss://`
public address is dialled with TLS pinned to that certificate and never plain
`ws://`: an address that answers in the clear or with another certificate is
refused, nothing is sent, and `rc machines list` says the LAN is
`encrypted by RustCode`. A machine whose certificate changed (RustCode
reinstalled there) must be paired again. A machine older than this answers no
fingerprint and is still dialled plain, its token readable on the LAN like the
phone app's. Because a
*public* address has no trusted network around it, this client refuses to pair
over a plain `ws://` one, or to send a saved machine's token to one, and says
so instead. A `wss://` public address is allowed: TLS protects it as far as
the tunnel's edge, and the tunnel provider can read it. The desktop and CLI
try enabled secure public tunnels in the last group, after LAN, overlay
and SSH or relay routes start. A connect code that pins the gateway
certificate works over a direct address or through RustCode Connect.
A public tunnel presents a different certificate and cannot use that pin.

- The command line pairs as a **desktop** client, because that is the pairing
  the machine's owner grants ACP access to when accepting the request. A
  `cli`-kind device reaching the same code is allowed the session protocol
  until the owner runs `rc remote devices allow <device>` there.
- Saved machines live in `machines.json` in the configuration directory
  (`0600` on Unix). Each is keyed by the machine's stable `host_id` — its
  gateway identifier — with an ordered list of routes (`lan`, `vpn`,
  `tailscale`, `public`), the device record, the platform and the RustCode
  version it last reported, and when it was added and last connected. The
  platform and the version are optional fields of the `paired` and
  `authenticated` frames (`docs/remote-protocol`); an older gateway sends
  neither, so the row keeps `unknown` for the platform and says nothing about
  a version rather than guessing one. A route keeps the product
  an overlay address is on (`netbird`,
  `zerotier`; a Tailscale address is its own kind and provider). Every machine is a peer; a `main` field in a file written
  by an older release is read and ignored. A change takes
  `machines.lock` next to the file and re-reads it first, so two
  `rc machines` runs cannot drop each other's machine.
- Tokens are kept in the operating system credential store (Keychain,
  Credential Manager, Secret Service) under `rustcode-machines`, one entry per
  machine *and profile*: the account names this configuration directory's
  install id and the machine's `host_id`, so two `RUSTCODE_CONFIG_DIR`
  profiles never overwrite each other's token. On macOS the service is
  `rustcode-machine-tokens`, and Apple's `/usr/bin/security` writes and reads
  the entries: a keychain item trusts the program that created it, pinned to
  that build's hash when the signer has no Developer ID team, so items RustCode
  created itself asked for the login keychain password after every update, in
  every development build, and once each for the app and the CLI. An item
  `security` created trusts `security`, which stays the same across RustCode
  updates and binaries. An entry an earlier release wrote under
  `rustcode-machines` is read once in-process (the last prompt; "Allow" is
  enough), written again through `security`, and the old item deleted. They are never written to
  `credentials.json` or `provider-accounts.json`. On a machine without a credential store, set
  `RUSTCODE_MACHINE_TOKEN_STORE=file` to keep them in
  `machines/tokens.json` (`0600` in a `0700` directory) instead; without it,
  the command says so rather than writing a credential to disk silently.
  For a headless server that needs the file store, set this variable in the
  server service's environment and restart the service before pairing. Set it
  for interactive `rc` commands on that computer as well, so they use the same
  store. Keep the configuration directory private: the file contains the
  machine tokens.
- The store is opened *before* a request is sent, off the runtime and with a
  deadline (`rustcode_client::tokens::bounded`, ten seconds). It is reached
  over the operating system's own IPC, where a keychain unlock or a Secret
  Service prompt can block for as long as nobody answers; a store that does not
  answer stops the pairing at this end, with the message naming the file
  fallback, instead of doing so after the other machine has accepted the
  request and enrolled this computer (#3325). The token write after the code is
  bounded the same way.
- Routes are raced, not walked in order. Every LAN route starts at once; after
  one second the overlay routes start too; the first connection that
  authenticates *as the machine we saved* — same `host_id`, and the device
  record the token belongs to — wins, and the rest are cancelled. The whole
  race ends after five seconds. An address that now belongs to another
  computer is refused rather than trusted.
- **Identity before credentials.** Every socket asks who answers before a
  token goes on it: the first frame is `describe`, the gateway answers
  `described` with its `gateway_id`, name, version and capabilities, and the
  same socket then takes `authenticate`. A route whose gateway names another
  machine is dropped with the token unsent. Once a machine has answered
  `describe` the client remembers it (`describes` in `machines.json`) and from
  then on drops any address that cannot answer it — an older RustCode on a
  saved address that now belongs to someone else gets nothing. A machine
  whose RustCode predates `describe` keeps the old handshake until it
  updates. A refusal (`unauthorized`, `revoked`) counts as *Needs pairing*
  only when it came from a socket that proved to be the machine, so a
  stranger on a stale LAN address can no longer stop the retries; the app
  reads that from the client's typed errors (`PairingLost`, `Unreachable`),
  never from the message text. Because a connection that drops is
  re-raced, the client moves to a route that works again (a LAN after
  returning home, an overlay after leaving it) on the next attempt.
- The addresses a machine reports after authentication are learned and
  saved: a new LAN address goes before the overlay routes, a new overlay
  address after them, and an address already saved only updates its kind and
  product. Pairing once is therefore enough to reach a machine on a network it
  was not paired on.
- The app's Add sheet lists more than Bonjour: a saved machine's overlay
  address, learned from its handshake, is listed too, so a machine away from
  home is one click rather than a typed IP. The two sources are merged by host
  id, one row per machine, and an address found that way never needs typing.
  `rc machines discover` itself stays Bonjour only, since it is a
  one-shot browse with no saved machines behind it.
- A hint is shown when one *kind* of route answers and another does not, in
  `machines list` and in the app's machine status: an overlay address that
  fails while the LAN works names the product and what to check there (and a
  LAN that fails while the overlay works is expected away from home). The
  overlay probe is a plain TCP connect after the LAN wins — it never carries a
  token — so the diagnosis costs nothing when there is no overlay route.
- An overlay route earns no hint when this computer is not on that overlay,
  and none when another overlay route to the same machine answers (#3421). A
  machine that runs Radmin VPN as well as NetBird reports both; on a computer
  with only NetBird there is no interface in Radmin's address space, so its
  route can never answer, and telling the owner to check Radmin's firewall
  would send them to a network they are not on. Those routes are still kept
  and dialled, but only after every route that can answer.

### Images in remote threads

A thread's pictures are kept as files on the computer that runs it: an image
attached to a message is saved under `attachments/` in the configuration
directory, on every harness, and the message records a
`![image](file://…)` marker naming it. Threads on an external harness from
before this recorded only `[image]`; the app shows those as **Image
unavailable**, as it does a marker whose file is gone.

A paired computer's connection takes frames of at most 1 MiB, so an image
never travels whole over it:

- **Showing:** the app reads each marker's file back from the thread's own
  computer with `_rustcode/attachments/read` (`path`, `offset`), about
  512 KiB per answer, and draws the thumbnail. Only image files under
  `attachments/` or a thread's `remote-images/` are served.
- **Pictures in a reply:** an agent's `![alt](/tmp/shot.png)` names a file on
  the thread's computer, not the app's. For a remote thread the app reads it
  with the same method plus the thread's `sessionId`; the engine then also
  serves an image file (checked by its first bytes) inside that thread's
  working directory, added directories, thread folder or the OS temporary
  folders, as the desktop shell does for a local thread. A computer on an
  older RustCode refuses, and the app asks to update it. **Show image** reads
  a single reply image from outside those folders after a click. For paired
  computers that read uses `outside: true`, which requires Full access.
- **Sending:** for a thread on another computer the app first uploads each
  image with `_rustcode/attachments/upload` (`uploadId`, `mimeType`, `offset`,
  `data`, `done`) and the prompt then carries an `image` block with empty
  `data` and the kept file's `uri`. The engine reads the bytes back for the
  harness (`controller::materialize_images`). A computer on an older RustCode
  takes the image inline only when the prompt fits a frame.
- **Switching harness or account** on a remote thread (a model of another
  harness in the picker) is `_rustcode/session/harness`, relayed like the
  thread's other operations.

All three methods are on the gateway's desktop relay allowlist
(`engine/src/remote_gateway/acp_relay.rs`).

### Machine names and the fleet

Pairing is trust between two computers. On top of it, paired computers share
*metadata* about themselves and about each other, so a name chosen on one
computer shows on all of them and every computer can see the whole fleet, not
only the computers it paired with directly. Nothing here grants access: a
computer that is only *known* through a peer has no address, token or route
saved, and is paired on its own (**Pair** in Settings › Machines).

- **What travels:** a computer's id (its gateway id), its name and the time that
  name was chosen, its platform, its RustCode version and when some computer
  last had word from it. Nothing else.
- **How:** `_rustcode/environment/sync`, an ACP request over the connection a
  pairing already opened (`engine/src/acp/machine_sync.rs`; it is on the gateway's
  relay allowlist). The method keeps its older name so computers on earlier
  versions still answer it. The caller sends itself and everything it knows; the other
  computer merges that and answers with itself and everything *it* knows. The
  desktop app runs it against its own engine and every connected machine
  when a connection comes up, when a name changes and every minute
  (`apps/desktop/src/state/fleet.ts`).
- **Merge:** last writer wins per computer (`engine/src/fleet.rs`). A name is a
  pair of *name* and *chosen at*; the later time wins, and on a tie the greater
  name does, so every computer ends on the same one. A name nobody chose (the
  operating system's) has no time and loses to any rename. Platform, version
  and last-seen come from the more recent report. An entry about a computer
  that was never reported on for 90 days is forgotten. A rename time more than five minutes ahead of the
  receiving computer's clock is taken as five minutes ahead, on the engine and
  in the app, so a computer whose clock is ahead cannot pin a name; a rename
  made here is always stamped after the one it replaces.
- **Storage:** a computer's own name is `machine.json` in the configuration
  directory (earlier versions wrote `environment.json`, which is still read
  until the next rename writes `machine.json`; without either the gateway
  announces the operating system's name; a gateway reads it when it starts, so
  a new pairing sees the new name).
  What it learned of the others is `fleet.json`. A paired machine's name is its
  `display_name` with `name_updated_at` in `machines.json`.
- **Rename:** renaming a machine stamps the name with the time. The next
  sync sends it to that computer, which adopts it as its own name when it is
  newer than the one it has, and from there it spreads to every computer that
  syncs with either. A computer that was offline keeps its old name until it
  syncs; the first sync after it reconnects brings the newest one. Renaming
  this computer announces it the same way, to every connected machine.
- **Capacity:** each computer's own entry carries `capacity`
  (`engine/src/fleet/capacity.rs`): `cores`, `load1Hundredths` (the
  one-minute load average times 100), `memoryFreeMb`, `onBattery` (Linux
  power supplies; absent where it cannot tell), `runningTurns` and `at`.
  Whole numbers only, clamped on receipt; the newer `at` wins in a merge, and
  an older computer ignores the field. `list_machines` shows it as `capacity`
  (`load1`, `memory_free_mb`, `on_battery`, `running_turns`, `age_secs`,
  `stale` past three minutes), measured now for this computer, so an agent
  placing work can prefer an idle machine on mains power.
- **Known through another:** a computer this one is not paired with is listed
  read-only, with who told us and when it was last seen. The list is only as
  fresh as that last report, so its row says *last seen*, never *online*.
- **Older RustCode:** a computer that does not know the request answers with an
  error, which the app ignores; it simply does not take part until it is updated.

### Connect codes

A connect code pairs two computers by carrying one string from one to the
other: no request to accept, and no address to look up when the code carries
it.

1. On the computer to be reached: Settings › Machines › **Add machine** › **Invite computer** › **Create code**
   (or `rc machines code`). It shows `K7MQ-29XH-TP4W-NRD6` with **Copy**
   and **Copy link**, the address the code carries, and a countdown with
   *Waiting for a computer…*, which becomes *Paired ‹name›*.
2. On the other computer: Settings › Machines › **Add machine** › **Code or link**, paste the code or the link, **Connect** (or
   `rc machines connect <code>`). It is paired, its token stored, and
   the first computer's threads appear.

| | Short code | Link |
| --- | --- | --- |
| Looks like | `K7MQ-29XH-TP4W-NRD6` | `rustcode://connect/<base64url JSON>` |
| Carries | one IPv4 address on port 17879 (an overlay address first, else the LAN), or none, and a 44-bit secret | the gateway's id and name, every route it answers on, a 256-bit credential |
| Use | read aloud, typed by hand | pasted, over SSH, in a script |

- A code works **once, for ten minutes**, and five wrong tries destroy it; the
  host-wide pairing lockout (ten failures in five minutes) applies as well.
  Creating a new code replaces the open one; **Cancel code** (or
  `rc machines code --cancel`) withdraws it. `rc remote status`
  lists an open code.
- It lives in a slot of its own next to the phone challenge: showing a QR
  code, accepting a computer's connection request and creating a connect code
  never replace each other's code.
- **Anyone who has the code can see and run all threads on that computer**: it
  pairs a `desktop` device with ACP access, because creating the code is the
  owner's consent. The device it creates is listed under Settings › Remote
  access › Devices and `rc remote devices`, and removed there like any
  other.
- The short code has the alphabet `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (no `0`,
  `1`, `I`, `O`); case, spaces and dashes do not matter. When the gateway
  listens on another port or has no IPv4 address, the short code carries none
  and the address it shows goes next to it (`--address`).
- When the host is registered with RustCode Connect, **Copy link** (or
  `rc machines code --link`) also includes temporary relay access. Paste
  the whole link on the other computer without an address override to pair
  away from the LAN. The short code still needs a direct route. The client
  checks the gateway certificate and identity before sending the credential
  and registers its own device key for later connections. Using either form,
  cancelling, replacing or expiring the code ends the temporary grant.
  Keep the link private. The phone QR has its own independent grant.
- The redeeming side races the code's routes with `describe`, sends the
  secret once on the first that answers as a gateway that takes connect codes
  (and, for the link, as the gateway the link names), and saves the machine.
  A machine with an older RustCode answers *update RustCode there*.
- On the wire it is `pair` with `method: "machine"`; a gateway lists
  `machine_codes` in its `described` capabilities
  (`docs/remote-protocol/v1`).
- Like every pairing, the code crosses a LAN in clear text; an overlay
  (NetBird, Tailscale) encrypts it.

### Headless MCP reads from a paired computer

For a direct paired read, the RustCode engine serving MCP opens **its own**
credential store. For example, when a Debian connector lists a Mac's threads
or projects, configure the Debian service. A saved machine and a successful
TCP probe establish neither authentication nor read permission. A hub link,
when available, takes a separate path.

If the pairing used file storage, run these commands as the account running
the standard Linux user service. A shell export or a wrapper used by the
pairing command does not configure an independently started service.
Confirm the original account, profile and backend first. If you have verified
that the pairing uses file storage, check authentication and the selected
route in one process before changing the service. Do not copy credentials
or select a backend based only on the presence of a file.

```sh
RUSTCODE_MACHINE_TOKEN_STORE=file rc machines stats <machine>
RUSTCODE_MACHINE_TOKEN_STORE=file rc machines list
```

If those succeed, set the same backend for the service.

```sh
systemctl --user edit rustcode-server.service
```

Save this drop-in above the editor's cutoff line.

```ini
[Service]
Environment="RUSTCODE_MACHINE_TOKEN_STORE=file"
```

```sh
systemctl --user daemon-reload
```

This stages the selection for the next start. When it is safe to disconnect
clients, use `rc server restart --when-idle`. Verify with the original MCP
read. To undo the change remove only the added drop-in setting, reload and
restart when idle.

A server upgrade preserves a standalone `Environment=` assignment to
`RUSTCODE_MACHINE_TOKEN_STORE` in the managed unit for either `file` or
`keychain`. Complex overrides can block a rewrite. Move them to a drop-in
before reinstalling. Drop-ins survive a downgrade to releases that regenerate
the main unit. An unset choice still defaults to the OS store.

For a custom MCP unit, use the unit that runs the initiating engine instead.
Use the same account, configuration directory (including any
`RUSTCODE_CONFIG_DIR` override) and store for interactive commands. Keep
`machines/` at `0700` and `machines/tokens.json` at `0600`. Never put a
token in the unit. Retry both lists and check the returned machine and rows.
A successful empty list means the query ran. An error says nothing about
the number of threads or projects.

- **Store unavailable** means the engine could not open the selected backend.
  Restore access to the original store. File storage is an explicit choice
  for hosts without Secret Service. Changing backends does not migrate secrets.
- **Credential missing** means the selected store lacks the pairing token or
  signing key. Reusing the original profile and store with a valid credential
  needs no new pairing. Check those before requesting another handshake.
- **Credential rejected** means the peer answered. A revoked pairing or an
  irrecoverably lost credential requires a new pairing. For a read permission
  denial, check the device's access on the peer.
- **No route** means no usable connection was established. Check the saved
  addresses, network and gateway before changing credentials.

### One command for a headless machine

`rc up` makes the computer it runs on one another can pair with:

1. installs (or repairs) the RustCode server as a background service from
   login, as `rc server install` does, and restarts a server of an older
   version when no turn is running (`--yes` restarts it anyway). On Linux it
   tries `loginctl enable-linger` without sudo first; where that needs root,
   the result says the `sudo` command to run. Where no service can be
   installed (a container with no systemd user session), or with
   `--no-service`, the server runs in the background until the computer
   restarts, and the result says so;
2. switches remote access on and waits for the gateway. With a server
   running, the server starts the gateway itself (`remote/start-requested`,
   which `rc remote stop` overrides): on Windows a command run over SSH
   is in the SSH logon session, and a gateway started there would be out of
   reach of the desktop and leave files only an administrator can open;
3. creates a connect code and prints it, with the command to type on the
   other computer.

`--json` prints `{version, host_name, os, server, gateway, routes,
connect_code, problems}` and keeps progress on standard error, for a script
or `machines add-ssh`. Running it again is safe: an installed service is left
as it is, a running gateway is reused, and a new code replaces the open one.

### Connect over SSH

For a computer this one already reaches with `ssh` (a Linux box, a VPS, a Mac,
a Windows PC with OpenSSH), one step makes it a paired machine: Settings ›
Machines › **Add machine** › **SSH**, type `lars@box` or an alias from
`~/.ssh/config`, **Connect**; or

```bash
rc machines add-ssh [lars@box] [--port 2222] [--identity ~/.ssh/key] [--yes | --no-install] [--mutual | --one-way] [--json]
```

With no target in a terminal, `add-ssh` offers the aliases of `~/.ssh/config`
that no saved machine reaches yet and pairs with the one picked; without a
terminal it says so, and `rc machines hosts` lists them for a script.

The pane lists the concrete `Host` aliases of this computer's `~/.ssh/config`
and the files it `Include`s (wildcards and `Match` blocks are skipped), each
with the user, address and non-default port it sets, and **Connect** on the
row pairs with it in one press. Aliases this app already paired are left out,
and what is typed in the field narrows the list, with prefix matches first.

**Connect through** chooses how the machine is reached afterwards:
**Automatic** (the default) pairs over its network address when one answers
(the same LAN, NetBird or Tailscale) and saves an [SSH route](#ssh-routes) as
the fallback; when none answers, or the server there listens on its own
loopback only, it pairs and stays on SSH. **SSH only** pairs through SSH and
saves the network addresses the machine reports turned off.

By default this pairs **one way**: this computer can see and run threads on
`box`, and `box` cannot reach this computer. Choose **both ways** to let `box`
reach this one too ([Mutual access](#mutual-access)).

| Step | What runs | Fails with |
| --- | --- | --- |
| Signing in | `ssh … exit 0` | *SSH could not sign in to box without asking for a password or passphrase…* (`ssh-add`), an unknown or changed host key (*connect once in a terminal*), or *box did not answer over SSH* |
| Checking RustCode | a POSIX login shell (`sh -l -s`) reports `uname` and every `rustcode` with its version (`~/.rustcode/bin` too); with no POSIX shell, Windows PowerShell does | *RustCode has no build for Linux on riscv64*, or no usable shell |
| Installing RustCode X.Y.Z | only when it is missing or older than this computer's: this release's `install.sh --no-app --version X.Y.Z --bin-dir ~/.rustcode/bin` (or `install.ps1 -NoApp -Version X.Y.Z`) sent over SSH's standard input, checked against the release `SHA256SUMS` as always. The app's checkbox, `--yes` or the terminal prompt allow it; `--no-install` and a run with no terminal refuse | the installer's last line |
| Starting its server | `rc up --yes --json` there | what `up` said |
| Pairing | the connect code from that JSON, redeemed here over the routes it lists, else through SSH (`ssh -W`) | *box is reachable over SSH, but pairing through it failed: …*, with what its network address answered. The open code is withdrawn there |

- Every command uses this computer's own `ssh`, its config and agent, with
  `BatchMode=yes`, `ConnectTimeout=10`, `ServerAliveInterval=15`,
  `ServerAliveCountMax=3` and `ControlMaster=no`, so nothing waits for a
  prompt; each step has its own time limit (ten minutes for the install).
  Host key checking stays as configured.
- The host is checked (no leading `-`, no whitespace or shell characters) and
  passed after `--`. Scripts go on standard input or as an encoded PowerShell
  command; the only words put in a remote command line are the version and the
  path the remote reported, quoted for its shell.
- **The pairing secret travels inside SSH only**, whichever route pairs.
- Nothing is stopped or removed. To take the service off that computer:
  `ssh box rc server uninstall`.
- On Windows the server runs as the logon task in the user's desktop session,
  so it starts once that user is signed in on the PC; `up` over SSH asks that
  server to start the gateway rather than starting one in the SSH session.
- `--json` prints one line per step change (`{"progress": {...}}`), then
  `{"connected": {...}}` or `{"error": {"step", "kind", "message"}}`.
  In the mock, a host containing `denied` or `novpn` shows the two common
  failures.

#### SSH routes

An SSH route reaches a machine's gateway through this computer's own `ssh`, so
a VPS with only a public address, or a server whose gateway listens on its own
loopback (`remote.bind = "127.0.0.1"`), works with nothing else installed.
For each connection the client listens on a free port of its own loopback and
runs `ssh -W 127.0.0.1:<gateway port> <host>` with the options above plus
`ExitOnForwardFailure=yes` (`rustcode/client/src/tunnel.rs`); the WebSocket
dials that port as it dials a LAN address. Each connection owns its `ssh`
process, which ends with it, so no tunnel is left running.

- The race tries SSH last: LAN first, overlays after a second, SSH a second
  after them, with a 30-second deadline instead of 5 when an SSH route is in
  it. A failure names what `ssh` said (sign-in refused, host key, nothing on
  RustCode's port there).
- The route is saved as `ssh://<host>` with the host, SSH port, key and
  gateway port. The gateway sees a loopback connection; the app labels it
  **SSH · Encrypted**.
- Settings › Machines › *machine* › **Routes** › **Add route** adds an SSH
  route (`user@host` or a `~/.ssh/config` alias, and RustCode's port there) or
  an address, and tests it; `rc machines route add <machine> --ssh <host>` does
  the same from a terminal, and `rc machines route list|off|on|remove` manages
  what is saved there. Each route has a switch (an off route is never
  dialled, and stays off when the machine reports it again; the last route on
  stays on) and Remove (a route the machine reports comes back on its next
  connection). The shell's `machines_route_add`, `machines_route_remove` and
  `machines_route_set_off`.
- A machine reports its own addresses on every connection, so after NetBird
  or Tailscale is up on both computers its address appears under Routes and is
  raced before SSH, with no pairing again.
- A forwarded port on this computer's loopback (a user-run `ssh -L`) is
  checked when no route answered: a port that refuses is a tunnel that is not
  running, one that takes the socket and says nothing is an `ssh -L` whose
  link died while this computer slept. The machine row then says what to run
  and offers **Let RustCode manage this tunnel**, with the host filled in from
  the running `ssh -L` (`ps`; `rustcode/client/src/forward.rs`). It tests an
  SSH route to that host and, once it answers, saves it and turns the
  forwarded port off (`machines_forward_take_over`). Each connection then opens
  its own `ssh -W`, so after a wake the next attempt starts a fresh tunnel.
  Turning the forwarded port back on undoes it. When the running `ssh -L`
  was found, the app does this on its own the first time the tunnel is found
  dead, without the button; the row keeps the advice and button only when that
  SSH route does not answer.

#### Mutual access

Pairing grants access in one direction: the computer that redeems a connect
code can reach the computer that created it. Connect over SSH can grant the
other direction as well, in the same step, so nobody repeats an opaque pairing
by hand: Add machine › SSH › **Both ways**, or `--mutual`.

New desktop pairings default to *One way*. Existing grants stay in place.
After connecting by code, nearby discovery or address, choose **New thread on
‹name›** to start a draft there. Only if you choose **Allow ‹name›** does
the app create a code here and have the new
machine redeem it over the connection it just made (`rc machines connect` run
through `_rustcode/machine/exec`), so no SSH is needed
(`apps/desktop/src/state/machineAccess.ts`). Machines › ‹machine› › Access
has **Allow** for a machine that cannot reach this computer yet, which does the
same.

| Choice | This computer reaches `box` | `box` reaches this computer |
| --- | --- | --- |
| **Both ways** | yes | yes |
| **One way** (default in the app) | yes | no |

- **Consent.** Choosing *Both ways* here is this computer's consent: it creates
  a fresh connect code, which pairs `box` as a `desktop` device with ACP
  access, as any code does ([Connect codes](#connect-codes)). The SSH sign-in
  that `box` already accepted is `box`'s consent: its own user's
  `rc machines connect` redeems the code there and stores the token in
  its own credential store. In a terminal with neither flag, `add-ssh` asks
  *Let box reach this computer too?*; with `--json` or no terminal the answer
  is one way.
- **How.** After the one-way pairing is saved, a sixth step, *Letting box reach
  this computer* (`pair_back`), creates the code here and runs
  `rc machines connect <link>` over SSH on `box`. The code lives ten
  minutes and works once; it is withdrawn when the step fails.
- **Two pairings.** Each direction is its own pairing with its own token:
  `box` is a saved machine here, and `box` is a paired device on this
  computer (under Settings › Remote access › Paired devices and
  `rc remote devices`). *Remove* on the machine (or `rc machines remove`)
  ends both: this computer's access to `box` (on `box` too when it can be
  reached) and `box`'s device records here. *Revoke* on the device (or
  `rc remote revoke`) ends only `box`'s access to this computer.
  Settings › Machines › ‹box› › **Access** shows both directions; a device
  counts as `box` when its `hostId` is the machine's id.
- **When it cannot.** The one-way pairing is already saved and stays; the page
  and `--json` (`mutual_error`, `access: "one_way"`) say why and what to do:
  - `box` is offline or SSH no longer signs in: the SSH sentence of that step
    (*SSH could not sign in…*, *box did not answer over SSH*).
  - `box` runs a RustCode too old to know `machines connect`: *RustCode X on
    box is too old to connect back. Update it there, then try again.*
  - `box` cannot reach this computer's gateway: *box could not reach this
    computer on RustCode's port…*, naming the addresses; or remote access here
    listens on this computer only (`remote.bind`).
  - `box` refused or could not store the pairing (a locked credential store):
    what `rc machines connect` printed there.
  - `box` cannot find `rc`: commands from the paired engine use its
    noninteractive `PATH`. Current engines also search `~/.rustcode/bin` and
    `~/.local/bin` after that path. Update RustCode on `box`, or add the
    installed `rc` directory to its server service's `PATH` and restart it.
  Check that this computer's remote gateway is running (`rc remote status`),
  that its bind address is reachable from `box`, and that the network and
  firewall allow its RustCode port. Pairing requires an authenticated route;
  an open TCP port alone does not grant access.
  To retry only this direction, create a code here (`rc machines code
  --link`) and redeem it there (`ssh box rc machines connect <link>`).

### In the desktop app

Settings › **Machines** is the same pairing without a terminal: *This Mac* (or
*This PC*) first — the app's own RustCode server — then one row per saved
machine, each with a live
status (*Online*, *Connecting*, *Offline*), its address and route, the RustCode version it runs
and its actions (*Connect* / *Reconnect* / *Pair again*, *Rename*, *Settings*, *Remove*). **Add machine**
opens one dialog with the ways in: *Nearby*, *Code or link*, *SSH* and *Address*, each with its steps and, when
one fails, a plain message with **Try again**. `?machines=paired|connect|offline|revoked`
in the mock shows the page without a second computer; `connect` starts with one
saved machine on an older RustCode reached over NetBird and the background
server not installed, so the add sheet, the version skew line and the install
are all visible at once.

| In the app | What it does |
| --- | --- |
| **Add machine › SSH** | A host field and *Install or update RustCode there when needed* (on by default), *Thread access* (*Both ways*: the host also sees and runs all threads on this computer; *One way* (default): this computer reaches the host and not the other way round), then the steps of [Connect over SSH](#connect-over-ssh) ticking off, each with its detail, and the failed step's sentence. A second direction that fails leaves the connection one way and says why under the steps. |
| **Machines › ‹machine› › Access** | *Both ways*, *One way* or *No access* in the title, then one row per direction: whether this computer reaches the machine (*Allowed* or *Ended*, removed with Forget) and whether the machine reaches this computer (*Allowed* with **Revoke**, or *Not allowed* with **Allow**, which pairs it back over the connection this computer has). |
| **Add machine › Invite computer** | *Create code* shows a code for another computer to pair with this one ([Connect codes](#connect-codes)). |
| **Add machine › Code or link** | Takes a code or link created there, with an optional address for a short code that carries none. |
| **Add machine › Nearby › Found on this network** | The machines the Add sheet lists without an address typed, filled in when the page opens (*Look again* to repeat): Bonjour, the same browse as `machines discover`, for every machine whose record lists `caps=desktops`; and the *saved* machines whose handshake reported a NetBird, Tailscale or ZeroTier address, which no browse on the LAN can hear. One machine found both ways is one row, merged by its host id. Each row names the machine, its platform, the RustCode version it runs, the network its address is on (`LAN`, `NetBird`, `Tailscale`, `VPN`, `Public`) and the address. A machine not yet paired has *Ask to connect*; one already saved is *Saved*. When the local browse itself fails (a container or a network without multicast), the rows from the saved machines are still listed and the sheet says *Could not look for machines on this network* with the reason. |
| **Add machine › Address › Enter an address** | The `host:port` a machine is reached on when it is not announced (an overlay, or another subnet). The fallback, never the first step. |
| **Waiting for ‹host› to accept on that machine…** | The request is on that machine's screen; *Cancel* drops it. Once its owner accepts, the eight digits it shows are typed here, one box per digit. |
| **Checking the code** | The code is being checked with that machine, which answers within ten seconds. After half a minute the page stops waiting and says so — *‹host› did not answer* — with **Ask again** and **Cancel**: a machine that accepted the code but could not store the token still lists this computer as a device, so it is removed there and the pairing started again. No stage of the flow is a spinner without a way out. |
| A machine row | Its name and platform, the state chip at the row's top right — *Connected*, *Connecting*, *Reconnecting…* (a machine that is away while the app retries it on its own), *Offline*, what a machine that answered and would not serve said — *Server not running*, *Version mismatch*, *Not allowed*, *Busy*, *Refused* — and *Needs pairing* — the route **in use** (else the one it answered on last) under the name as `LAN · Unencrypted` or `NetBird`/`Tailscale`/`VPN · Encrypted`, then when it was last reached and how many threads it has. **Remove** sits in a row of its own below. Under the route, the hint for one kind of route that answers while another does not (see [Machines](#machines)), and a version skew line when that machine runs another RustCode: *RustCode 0.96.0 on that machine — update it there: Settings › About › Check for updates, or `brew upgrade rustcode`* (the platform's own way, from [install](../install.md#updating); a development build never shows the line), or *update RustCode here* when that machine is newer. |
| **This computer · RustCode server** | Whether the RustCode server is installed as a background service: *Server: Installed · Running*, or *Not installed* with **Install server**. Installed, that engine stays up when the app closes and starts when you log in; the threads this app starts still run in its own engine and end with it. What `rc server status` reports, including a running version that differs from the app's, is on the same line. |
| **Remove** | Ends the access both ways: asks the machine to end this computer's pairing there, revokes the machine's own pairings with this computer, then forgets it here: token, routes and its threads' rows go. The notice says *Removed Studio and ended this computer's access there. Studio can no longer reach this computer.*, or that the machine still lists this computer when it could not be reached or runs an older RustCode. |
| **Revoke everywhere** | For a lost or stolen computer. Revokes it on this computer and on every connected machine, then removes it here; the notice names where it took, which offline machines it waits for and where it failed (an older RustCode answers nothing). An offline machine is asked at the next fleet sync after it connects, and its own page lists the revocations it still owes. |
| **Pair again** | On a machine whose pairing it ended (*Needs pairing*): asks it again, so a new code can be typed. |

The app keeps one connection per machine, retried with jittered backoff from a
second up to a minute (reset after half a minute connected, counted by the
wall clock so time this computer slept counts), so a machine that is asleep or
away comes back on its own. While the app's window has focus the wait is never
longer than 5 seconds for the first twelve failures in a row (about two
minutes): someone looking at the window is waiting on the machine. After that
it is at most 30 seconds, so a computer that is off is not dialled every ten
seconds for hours; the full minute applies only in the background.
`connections.log` writes a machine that keeps failing the same way once, and
the next line says how many attempts it left out. Each attempt tries every known route —
the LAN, the `.local` name Bonjour gave it, every overlay address — starting
with the route the machine answered on last time, so a dropped connection comes
back the way it came. A change to this computer's own network (a VPN coming up
or going away, another Wi-Fi), a wake from sleep, the app coming to the front
or the network coming back, a route test that finds a route answering, and
`list_machines` with `probe: true` each end the wait at once instead of after
the backoff, and while it waits the row's chip says *Reconnecting…* next to
when the machine was last reached, rather than *Offline*, which reads as
something the user has to fix. A machine whose route answered but that would
not serve this computer is not *Offline*: the chip says what it said (its
RustCode server is not running behind the gateway, another protocol version,
this device not allowed), the row shows the route that answered, and the app
keeps trying, since most of these end on that machine's side. While connected,
the app listens for the machine: after 10 seconds without a frame, a wake
from sleep or a network change it pings the machine and reconnects if no
answer comes within 3 seconds on the LAN or 10 on an overlay, so a link that
died without a close is noticed in about 20 seconds; nothing at all for 75
seconds is a dead link in any case. After a sleep longer than the 90 seconds
the machine keeps a quiet connection, the machine has already closed it, so the
app reconnects at once instead of pinging it first. The machine closing a link
for idling (`idle_timeout`) counts as a dropped connection, not a refusal. A
route that does not answer at all says so (*could not connect*, a timeout);
only one that answered without the saved certificate is reported as a
certificate problem with the advice to pair again. The first read of the machine list at app start is tried
again on a doubling wait too (`state/machines.ts` `startMachines`, 1 s to
30 s), so a shell that was still starting up does not leave every machine
without a connection until a page is opened. A pairing that was refused is not retried:
nothing changes until it is paired again, and the row says so.
A turn on a machine does not need this computer. When the connection drops (this
computer slept, the network went), the open thread says it is disconnected, not
that the turn failed. On reconnecting the app reads the thread again and takes
up a turn still running there (`state/thread.ts` `rejoinTurn`): its clock, Stop
and the queue work as before. The copy on screen stays drawn, where it was
scrolled, until the machine's replay is in, instead of a loading skeleton. Only
the threads open in the chat or beside it, with messages queued, or running or
waiting on the user there are read at once; every other thread of that machine
is read when it is opened, since each read restarts the thread's harness on the
machine. A message queued in this app waits for the app to
be back, and so does an approval. Time this computer slept does not count
against the two minutes a delegate's machine has to come back.

The connection and the token live in the app's Rust shell
(`apps/desktop/src-tauri/src/machines.rs`); the page only shows what it is
told, and the thread count comes from the machine's own `session/list` over
ACP. Showing and driving those threads in the sidebar is the next step
(#3202).

## Revoking and stopping

- Settings › Remote access › *Revoke* on a paired device does the same as
  `rc remote revoke` below.

- Switching Remote access off (or `rc remote stop`) ends access to every
  session for every device until it is switched on again.
- `rc remote revoke <device>` forgets the device and, when the gateway
  is running, closes all of its connections and subscriptions in the same
  step; the device receives a `revoked` error and must be paired again. With
  the gateway stopped, the device is removed from the store directly. If a
  running gateway does not answer, nothing is revoked and the command says so.
- `rc remote stop` stops the gateway. Shared sessions keep running in
  their terminals and look for a gateway again for two minutes; after that
  they report that sharing stopped.
