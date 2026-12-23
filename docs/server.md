# RustCode server

The RustCode server is one engine per user that several clients share: the
app, another app window, a terminal, later phones and other machines. Threads,
their turns and the harness processes run in the server, so a client that
closes stops nothing; the next one to open the thread sees it where it is.

In code the server is still the engine (`rustcode/engine/src/server/`,
`acp::AcpEngine`); "RustCode server" is the name users see.

## `server run` and `server connect`

```sh
rc server run       # the server, in the foreground until stopped
rc server connect   # ACP on stdin/stdout, relayed to the server
```

- `server run` serves ACP to every client of this user until Ctrl-C,
  `SIGTERM` or `SIGHUP`. If a server already runs for this user it says
  which one (pid, version, socket) and exits with status 0, doing nothing.
- `server connect` relays newline-delimited ACP JSON-RPC between its
  stdin/stdout and the server, the same protocol `rc --acp` speaks over
  stdio. If no server runs it starts `rc server run` in the background
  first (its own process group, output in `logs/server.log`) and waits up to
  30 seconds for it. When stdin closes it still relays what the server owes,
  then exits once the server closes the connection.
- `rc --acp` is unchanged: a standalone engine with exactly one client,
  which ends with it. While it runs it also publishes where another local
  process can open ACP on that same engine (`run/engine.json`), so the remote
  gateway relays a paired desktop to the threads the app shows without a
  server behind it (`docs/remote.md` › Desktop ACP channel).

## The app's engine

The desktop app runs `rc server connect --or-standalone` (hidden flag), so it
shares the server with every other client and a thread it started keeps
running after the app closes. Before relaying, that process decides:

| Running server | What the app gets |
| --- | --- |
| None | A server started from the app's `rc`, then relayed to |
| Same version | Relayed to it |
| Another version, no client, no running turn, not installed as a service | That server stopped, then one started from the app's `rc` |
| Older stable server from 1.71.9 with running turns, newer stable app on the same major version | Relayed to the live server until those turns finish and the server upgrades |
| Other version mismatch, in use or installed as a service | A standalone engine (`rc --acp`), as before |
| Cannot be reached | A standalone engine |

The live connection keeps using the older server’s features. A managed server
can restart when idle. An unmanaged server is replaced on the next launch
with no other clients or turns. The compatibility floor is the stable build
with the replay and approval behavior relied on by this update path.

A debug build always runs standalone: it carries the release's version
number but not its code. The choice and its reason are the first line the
process writes to stderr (Settings › Diagnostics). An installed server
updates itself (`### Staying up to date`), so a standalone engine after an
app update lasts only until the service catches up.

## Where it lives

The server's lock, description and socket are in `<config dir>/run/`
(`~/.config/rustcode/run/`; a different `RUSTCODE_CONFIG_DIR` gives a separate
server); its log is `<config dir>/logs/server.log` (see
[Logs](#logs)):

| File | What |
| --- | --- |
| `server.lock` | Held (advisory lock) for the server's life; one server per user and config directory. The OS releases it however the process ends. |
| `server.json` | `pid`, `version`, `endpoint`, `started_at` of the running server, removed when it stops. A crash can leave it behind; clients only trust a connection. |
| `server.sock` | The Unix socket (macOS, Linux). |
| `engine.json` | Same fields for an engine started by a client (`rc --acp`, the app's engine) that no server runs behind, with the `engine-<pid>.sock` it listens on. Removed when it stops; a crash can leave it behind, so the reader connects to decide. |

On Windows the endpoint is a named pipe, `\\.\pipe\rustcode-server-<random>`,
published only in `server.json`.

## Who can connect

Only the user the server runs as.

- macOS and Linux: `run/` is `0700` and must belong to the user, the socket
  is `0600`, and every connection's peer uid is checked against the server's.
- Windows: the pipe's DACL grants access to its owner and SYSTEM only, it
  refuses remote clients, and its random name is only in the user's profile.

## Clients and turns

- Each connection keeps its own capabilities from `initialize`
  (`acp/clients.rs`). A session's updates go to every connection that created
  or loaded it; thread status and list notifications go to all.
- A prompt shows on the session's other clients as a user message.
- A turn belongs to the server, not to the connection that sent the prompt:
  closing that connection mid-turn loses only the prompt's answer. Harness
  processes end with the server process, never with a client.
- `session/load` of a thread already open in the server, even mid-turn,
  sends the transcript from before the running turn, then what the turn sent
  so far (its prompt first), then the rest live, with nothing missed or sent
  twice in between.
- `session/close` closes the thread for every client, as before.

## Running in the background

`rc server run` in a terminal ends with the terminal. To have the server
start when you log in, and come back after a crash, install it as a service:

```sh
rc server install     # write the service, start it, wait for the socket
rc server status      # installed? running? clients, turns, problems
rc server restart     # now; --when-idle waits until no turn is running
rc server repair            # point a pre-1.45.0 `rustcode` service at rc
rc server link-path   # point the rustcode on PATH at this one
rc server update-cli  # update the rustcode in ~/.rustcode/bin, if older
rc server logs -f     # the server's log
rc server uninstall   # remove the service
```

On a machine another one should reach, `rc up` does the install, switches
remote access on and prints a connect code in one step; `rc machines
add-ssh <host>` runs it over SSH from the other computer (`docs/remote.md` ›
One command for a headless machine, › Connect over SSH).

A restart run from a thread (a shell tool inside the server) would end its own
caller when the server stops, so the command hands the stop and start to a
detached helper (`restart --detached`, hidden) and returns at once; the helper's
output is in `rc server logs`. The caller counts as inside when the server's
pid is one of its ancestors. From an outside shell nothing changes.

Every background start (the server a restart, an install or `server connect`
starts, and the remote gateway) leaves the caller's Windows job object when
the job allows it. Windows OpenSSH runs each session in a job that ends every
process in it when the session closes, so a server restarted over SSH used to
die a few seconds later, when the SSH command returned, without a line in any
log. A server the `Run` entry runs is started again with `--service`, as at
logon, so it keeps updating itself.

The server writes why it could not start (a lock, a socket, the engine) and
any panic to `server.log`, and what stopped it (a signal, or on Windows the
console closing, a logoff or a shutdown). A server that finds the description
of an earlier one still in `run/server.json` logs that the earlier one ended
without stopping cleanly (killed or crashed), with its pid, version and start
time, so a server that died silently still leaves evidence.

**The gateway keeps the server running.** A paired machine reaches threads
through the gateway, which relays to the server, and the gateway can outlive
it. When a device opens ACP and no engine answers, the gateway starts the
server (through the service manager when it is installed, otherwise as
`server connect` does) and relays to it once it listens. With the server
installed, it also looks every 30 seconds and starts a server found gone on
two looks in a row. A described server is gone when its process has ended or
its pid names a later process; one whose process still runs is left alone.
Failed starts wait 5, 10, 20 and 40 seconds, then 30 minutes after the fifth;
each start and its outcome is written to the gateway's log
(`<config dir>/remote/gateway.log`). A device still refused gets `internal`,
which RustCode shows as *server not running*.

| OS | Mechanism | Runs when |
| --- | --- | --- |
| macOS | LaunchAgent `~/Library/LaunchAgents/no.rustcode.server.plist`, `RunAtLoad` and `KeepAlive` (restart after a crash, not after a clean stop) | you are logged in |
| Linux | `systemd --user` unit `~/.config/systemd/user/rustcode-server.service`, `Restart=on-failure` | you are logged in; with lingering, from boot |
| Windows | Scheduled Task `RustCode\Server`, "At log on" of your user, limited, hidden, restart on failure; if tasks are not allowed, a `Run` key entry (no restart on failure) | you are logged in |

- The service runs `rc server run --service` from the `rustcode` that
  ran `install`: the app's bundled one, Homebrew's (the symlink, so formula
  upgrades are followed) or `cargo install`'s. `status` says which.
- **Development builds never install.** A binary inside a cargo `target/`
  directory (or `CARGO_TARGET_DIR`) is refused, because the next `cargo build`
  or `cargo clean` would replace or delete what the service runs. `--force-dev`
  overrides it.
- A different `RUSTCODE_CONFIG_DIR` gets a service of its own
  (`no.rustcode.server-<hash>`, `rustcode-server-<hash>.service`) that sets the
  variable, so a scratch directory never replaces your real server's service.
  Not on Windows, where a task cannot set it.
- If another server already runs (an app's, or `rc server run` in a
  terminal), it holds the server lock and the service's own would exit at
  once, so `install` stops it first and then starts the service. It does not
  end running turns without asking: it stops with a message, and `--yes`
  stops the server anyway. Nothing is stopped when the install would be
  refused (a development build, or a custom `RUSTCODE_CONFIG_DIR` on Windows).
- **The server hosts the remote gateway.** With remote access on
  (`docs/remote.md`), the gateway that lets other machines reach this one is
  started by the server and started again when it stops, so port 17879 keeps
  answering and this machine's threads stay reachable with the app closed.
  What it starts with comes from `<config dir>/remote/settings.json`, which
  every gateway writes as it starts (bind, port, advertised address and
  interface preference), falling back to `[remote]` in `config.toml` on a
  machine that enabled remote access before that file existed. One gateway
  runs at a time: the app and the server both use whichever is running and
  never bind a second one (the gateway's owner lock decides). A machine whose
  gateway was started by the app reports `started by the app` until the
  server restarts it.
- `install` is idempotent. If the service is already installed and the
  definition is unchanged it does nothing (but starts it if it is not
  running). If the definition changed while the server runs (a new binary
  path) the file is rewritten, the running server is left alone and `install`
  says so: `rc server restart --when-idle` applies it.
- **The app brings the server up to date at every start.** A service installed
  from the app's own engine keeps running the engine it started with, so after
  an app update the app reads `server status` once, and when the server it runs
  is on an *older* engine it acts on what the definition names (`binary`):
  - The unit runs this app's engine, or a copy `update-cli` manages (the
    install script's or the app's, replaced by this start or by an earlier one
    whose restart was cut short) that runs a newer version than the server: `rc server restart --when-idle` in the background (issue
    #3487). Running turns finish first, and a wait longer than ten minutes
    leaves the old server for the next start, where `status` reports
    `restart-pending`: a wait cut off by a long turn is not a failure, nothing
    is remembered, and the next start asks again. Only a refusal, or a server
    that came back on the old engine, is remembered.
  - The unit runs another `rustcode`, and it is still the one **the app
    installed the service with** (Settings › Machines › *Install server* writes
    that program to `<config dir>/service/installed-by-app`; the app moved, or
    an AppImage's copy did): `rc server install` rewrites the definition to
    this app's engine, then the same `--when-idle` restart. A definition a
    terminal installed — or reinstalled over the app's — is never rewritten.
  - The unit runs another `rustcode` the app does not install (Homebrew's,
    `cargo install`'s): nothing is restarted, since a restart would bring the
    same copy back. The page says `server-other-rustcode` — *Server runs an
    older rustcode at `<path>`* — in place of `version-mismatch`, once per
    version pair: the pair, the engine and the unit's binary are remembered in
    `<config dir>/service/catch-up.json`, and any of them changing is a fresh
    decision.

  A server on a *newer* engine (a Homebrew one, a beta) is never restarted by
  an older app, and a development build does none of this: it is not the engine
  a released service runs.
- `uninstall` stops the server the service runs and removes the service.
  Threads, settings, pairings and logs stay. It asks first when turns are
  running (`--yes` skips the question).
- **The app installs it** when the remote access switch in Settings › Remote access
  is turned on and the server is not installed, after one confirmation that says
  what it is for: it stays up when the app closes and starts when you log
  in, so the threads that live in it keep running. Threads the app starts itself are still its own
  engine's and end with it, until the app is switched to the server (a later
  step: the app runs its own `rc --acp`, not a client of this one). The
  app runs the same `rc server install` with the `rustcode` the app
  itself runs, so a development build is refused there with the reason shown,
  and a server another process runs is never stopped while a turn is running —
  `--yes` stays a decision for a terminal. Settings › Machines shows the
  result on *This computer* as *Server: Installed · Running*, with **Install
  server** while it is not installed, and the `Gateway` line beneath it;
  Settings › Remote access shows the same and its version. Installed, the
  server also hosts the remote gateway, so a paired machine still reaches this
  one with the app closed — but the app's own threads still end with the app,
  because they run in the app's engine, not in the server.
- **From an AppImage**, the bundled `rustcode` lives in a mount that goes away
  with the app, so the app copies it to `$XDG_DATA_HOME/rustcode/bin/rustcode`
  (`~/.local/share/rustcode/bin/rustcode`) and installs the service from that
  copy, refreshing it when the AppImage is updated. A copy that cannot be made
  is refused with the reason; a `.deb` install needs no copy and is installed
  where it is.

### Linux: keep it running after logout

A user service stops when the user's last session ends unless lingering is
on. Enabling it needs root, so `install` and `status` print the command and
never run it:

```sh
sudo loginctl enable-linger "$(id -un)"
```

Until then `status` reports `linger-disabled`. Over SSH or in a container with
no user session, `systemctl --user` has nothing to talk to; log in on the
machine, or enable lingering and sign in again.

### `status`

`rc server status` asks the running server over its socket
(`_rustcode/server/status`, which needs no `initialize` and is not counted as a
client) and reads the service manager. `--json` prints:

```json
{
  "installed": true,
  "running": true,
  "socket_denied": false,
  "version": "1.23.0",
  "cli_version": "1.23.0",
  "pid": 4242,
  "uptime_secs": 3600,
  "socket": "/Users/ada/.config/rustcode/run/server.sock",
  "binary": "/Applications/RustCode.app/Contents/MacOS/rustcode",
  "service": { "kind": "launchd", "path": "/Users/ada/Library/LaunchAgents/no.rustcode.server.plist" },
  "clients": 2,
  "running_turns": 1,
  "gateway": {
    "remote_enabled": true,
    "running": true,
    "address": "100.90.28.23:17879",
    "advertised": "100.90.28.23:17879",
    "owner": "server",
    "version": "1.23.0",
    "pid": 97702,
    "paired_devices": 2,
    "port": 17879
  },
  "path_rustcode": { "path": "/opt/homebrew/bin/rustcode", "version": "1.23.0" },
  "log": "/Users/ada/.config/rustcode/logs/server.log",
  "problems": []
}
```

A shell that the operating system keeps from the server's socket (a sandboxed
agent shell) cannot tell whether the server runs. `status` then prints
`Running     unknown (socket not reachable: permission denied)`, sets
`socket_denied` to `true` and reports a `socket-denied` problem instead of
`stopped`. Run it from an unsandboxed shell for the real answer.

The `Gateway` line says whether other machines can reach this one, where, and
which process owns the gateway:

```
Gateway     running on 100.90.28.23:17879 (started by the RustCode server, version 1.23.0), 2 paired devices
Gateway     stopped (remote access is on; the RustCode server starts it on port 17879)
Gateway     stopped (remote access is on; nothing starts it until `rc remote start` (no server is installed))
Gateway     stopped (remote access is off: `rc remote start`, or Settings › Remote access)
```

`owner` is `server`, `app` or `terminal`: a gateway started by the app or a
terminal lives only as long as whatever started it; one the server started is
started again after it stops, and again at login.

`PathRustcode` is the `rustcode` a shell finds first, with the version it
reports. On macOS and Linux the search uses the login shell's `PATH` first and
this process's second, so an app launched from the Dock reports the copy the
user's terminal runs rather than the one a `launchctl` job sees; Windows keeps
its own `PATH`.

When that copy is another version than an engine, `problems` says so, each
engine compared with its own path and its own version: `path-version-mismatch`
against the `rustcode` that answered (`cli_version`, whose binary is this one),
and `path-version-mismatch-server` against the running server (`version` and
`binary`) when it is a different build. Each message has both paths, both
versions and the command that fixes it — `brew upgrade lhagfoss/tap/rustcode`
for Homebrew's copy (Intel's `/usr/local/bin` symlink included), or deleting
the install script's copy under `~/.rustcode/bin` (Windows:
`%USERPROFILE%\.rustcode\bin\rustcode.exe`), which the app's own updater never
touches.

`version`, `pid`, `uptime_secs`, `socket`, `clients` and `running_turns` are
`null` when no server answers. Each problem is `{ "code", "message" }`:

| Code | Meaning |
| --- | --- |
| `not-installed` | No service; threads stop with the app. |
| `stopped` | Installed, but nothing answers on the socket. |
| `linger-disabled` | Linux: the server stops at logout (see above). |
| `restart-pending` | A `restart --when-idle` is waiting for running turns to finish. |
| `version-mismatch` | The running server's version is not this `rustcode`'s. |
| `path-version-mismatch` | The `rustcode` a shell runs is another version than this engine; the message names both and the fix. |
| `path-version-mismatch-server` | The same copy is another version than the running server, which is a different build; the message names the server's binary and version. |
| `unmanaged` | The server that answers was not started by the service (an app started it); `restart` hands it over. |

The desktop app adds one code of its own to this list: `server-other-rustcode`,
when the service definition runs a `rustcode` that is older than the app's and
that the app does not install (Homebrew's, `cargo install`'s). A restart would
bring the same copy back, so the app says *Server runs an older rustcode at
`<path>`* instead of the `version-mismatch` advice, and leaves the restart to
whoever updates that copy (see *Running in the background*).

### `link-path`

`rc server link-path` is the one action behind that warning (Settings ›
Machines › "Use this app's version in a terminal"). It points the `rustcode` a
shell finds at the engine that runs it: on macOS and Linux the copy becomes a
symlink to this engine, so the next app update reaches it too; Windows has no
unprivileged symlink and gets a copy (a running `rustcode.exe` is renamed
aside first). It replaces the file in place and never touches `PATH`. It does
nothing when a shell already finds this version, leaves Homebrew's copy to
`brew upgrade lhagfoss/tap/rustcode`, and refuses a development build. Run by
the app, it is the app's engine, so it is the app's version that a terminal
runs afterwards.

### `update-cli`

`rc server update-cli` brings the `rustcode` a shell runs up to this
engine's version after an app update (issue #3487). It looks at the copy a shell
finds first on the login shell's `PATH` *and* at every file an install writes,
so a foreign or `/usr/local/bin` copy first on `PATH` does not leave the
`~/.rustcode/bin` one a service runs stale. The files an install writes, in this
order: `~/.rustcode/bin/rustcode`, `~/.local/bin` and
`/usr/local/bin` (`install.sh` writes to the last two; Windows has the one copy
the script and the app write, `%USERPROFILE%\.rustcode\bin\rustcode.exe`).

- A copy it may replace (the install script's or the app's) is replaced in
  place, as a copy rather than a link: it still runs if the app is moved or
  removed, and the next app update replaces it again. Only a copy read as
  *older* is replaced — or a link whose target is gone, which cannot be read at
  all. A link that already is this engine needs nothing.
- Homebrew's copy (`/opt/homebrew`, or a `/usr/local/bin` link into
  `/usr/local/Cellar`) and `cargo install`'s (`~/.cargo/bin`, `$CARGO_HOME/bin`)
  are named as *managed by Homebrew* / *managed by cargo* and left to
  `brew upgrade lhagfoss/tap/rustcode` or `cargo install --path rustcode/cli`.
  A development build is never replaced either.
- Any other copy is *foreign* and left exactly as it is. Only the files the
  install script and the app write are the app's to replace
  (`~/.rustcode/bin`, `~/.local/bin`, `/usr/local/bin`, or
  `%USERPROFILE%\.rustcode\bin` on Windows, and the app's own engine), so
  your own build in `~/bin`, a `cargo install --root` elsewhere or a tarball
  under `/opt` is named, never overwritten, whatever its version; update it
  yourself, or remove it so a shell finds this app's version. The command
  exits with a non-zero status and the message says which copy it left.
- On macOS and Linux the replacement is one atomic rename, so the name is never
  missing and a `rustcode.old` you keep beside it is never touched; Windows
  renames the running file aside to `.rustcode-old-<pid>` and clears what is left
  of it on the next run.
- `--json` prints `{ "outcome", "path", "was", "now", "version", "message",
  "copies" }`: the first copy as the top-level fields, and `copies` with one
  such entry per copy looked at. `outcome` is one of `missing`, `current`,
  `updated`, `homebrew`, `cargo`, `development`, `foreign`, `failed`; `now` is
  the version the copy runs afterwards. One copy failing does not stop the
  others. The app runs it at every start: that is what makes an app update reach
  the copies an earlier install left behind.

It is not `link-path`: `link-path` is a person's one action on the copy a shell
runs, `update-cli` is the app's own catch-up, and it never edits `PATH`.

### `restart`

`restart` stops the server and starts it from the installed definition, then
waits for it to answer. A server the service did not start is asked to stop
first, so the service's new one does not find it and exit. It ends running
turns, so with turns running it asks, or refuses without a terminal unless
`--yes` is given.

Restarting only the desktop client reconnects to the existing background
server. After swapping a same-version local build onto disk (or when an engine
change must take effect immediately without waiting for a version mismatch),
run `rc server restart` (or `rc server restart --when-idle`) so new and
resumed threads run on the updated server.

`restart --when-idle` waits instead. It polls the running turn count every two
seconds and restarts once it has read zero twice in a row (a queued prompt can
start right after a turn ends). While it waits `status` reports
`restart-pending`. It never gives up on its own; Ctrl-C leaves the server as it
is. On Windows stopping a server is a hard kill (no signal reaches a process
without a window), so harness processes it started can outlive it until they
end themselves.

### `repair`: services from before the `rc` rename

Before 1.45.0 the server CLI was `rustcode`, and `server install` wrote a
service that runs `rc server run --service`. Since 1.45.0 `rustcode` is
the standalone harness, which has no `server` command. Once the harness, or
nothing, is at that path (an installer, Homebrew, or a 1.44 server updating
itself to the `rustcode-*` asset, which is now the harness), the service fails
at its next start with `unrecognized subcommand 'server'`. Until then the old
server keeps running from the deleted file, and a newer app sees it as
outdated ("no longer offers key sign-in").

`rc` repairs this itself. A definition (systemd unit, LaunchAgent, logon task
or Run entry) whose program is named `rustcode`, or no longer exists, is
pointed at the running `rc`:

- at every `rc` start (on Windows only for `rc server` commands, where reading
  the task asks Task Scheduler). The restart onto `rc` goes to a helper that
  waits until no turn is running, so the command is not held up;
- by `rc server install` and `rc up`, which restart at once when no turn runs;
- by `rc server repair`, which says what it did (`--yes` restarts even with
  turns running);
- by `scripts/install.sh` (systemd units, in the script itself; LaunchAgents
  through `rc server repair`) and `scripts/install.ps1` after they install
  `rc`. With `--with-harness`, the installers refuse to write the harness over
  a `rustcode` that a service still runs as its server CLI.

A development build never rewrites a service, and a service that runs another
`rc` that still exists is left alone: several copies are normal, and
`rc server install` is how a person chooses between them.

### Staying up to date

A server a service manager runs keeps itself up to date, so a machine nobody
sits at (a PC running `rc server` and `rc remote serve` in the
background) does not stay on the version it was installed with. About every
30 minutes (spread by up to 10% so paired machines do not all ask at the same
second) it looks for a newer **stable** release. When it finds one it:

1. waits until no turn is running (a turn that asks the user something is a
   running turn, so nothing waits on a person either),
2. installs it as `rc --update` does: the release archive is checked
   against the release's `SHA256SUMS`, and a Homebrew install goes through
   `brew`,
3. restarts onto it with `rc server restart --when-idle`, started as a
   detached helper so the restart is safe from inside the server.

The remote gateway comes back on the new version too: the restarted server
replaces a gateway older than itself, the same way `remote start` does.

Every step is written to the server log (`rc server logs`) with the
prefix `auto-update`: found, waiting for no turn to run, installing, installed,
restarting. A failure (no network, a bad checksum, a replace that is refused) is
logged and retried after a pause that doubles with each failure, up to six
hours; a release that is already installed is not downloaded again, only the
restart is retried. The server never installs a prerelease, and a development
build or a prerelease build never updates itself. A server started by the app or
by a terminal is not updated by this; the app has its own setting for that
(Settings › About).

It is off by default: an install restarts the server, so turning it on is a
decision. To turn it on, set in the machine's `config.toml` (user
configuration only; a project file cannot change it):

```toml
[server]
auto_update = true
```

The server reads it at each look, so no restart is needed. The app does not show
this setting for a paired machine yet: it is not part of what a machine reports
to the app today.

#### Updating from another machine

Settings › Machines shows **Update** on a connected machine that runs an older
RustCode than this app, and **Update all** when there are several. Update asks
that machine's engine (`_rustcode/machine/update`, `acp/machine_update.rs`),
whatever `auto_update` says there, since a person asked for it:

- A server running its own `rc` (the install script's, Homebrew's) installs the
  newest stable release as `rc --update` does and restarts onto it with
  `rc server restart --when-idle`. The row says where it stands: looking,
  installing, *Installed 1.47.0. Restarts when its 2 running turns finish*, then
  *Updated to 1.47.0* once the machine reconnects on it.
- An engine inside the RustCode app (a macOS `.app`, a `.deb`, an AppImage) is
  never replaced in place, which would break the app's signature or package. The
  request is left in `<config dir>/update-request.json`; the app there takes it
  within half a minute and installs its own update once no thread works, as
  *Update When Idle* does. A request older than a day is ignored.
- A machine whose engine predates the method (1.46 and older) is not a Mac:
  the row runs `rc --update` there over `_rustcode/machine/exec`, and the server
  follows its replaced binary (below). An older Mac is updated there once.

A development or prerelease build refuses with the reason, shown on the row.

Whatever `auto_update` says, a server a service manager runs also follows its
own binary. When something else replaces it with a newer version
(`rc --update`, `brew upgrade`, the install script, the app), the server
notices within about a minute. It then restarts onto that copy with
`rc server restart --when-idle`, so a running turn is not cut off. It
logs `was replaced by <version>` and then `restarting onto <version>`. Without
this, a server kept running the binary it started from until someone restarted
it, and paired apps talked to the old engine. An older copy put in its place
does not restart it, and a development build does not watch its binary.

### Logs

The server writes its log to `<config dir>/logs/server.log` (everything the
engine logs, also in `debug.log`), keeping the file and the previous one
(`server.log.1`) under 20 MiB each. launchd and systemd also send the process's
standard output and error there, which catches a crash's trace but cannot be
rotated by the server. A Windows task's output cannot be redirected, so there
only the server's own log exists.

`rc server logs` prints the last 100 lines (`--lines N`); `-f` follows
the file, across a rotation.
