# RustCode Mobile

Remote-control a Mac running RustCode from a phone. This app is a client of
RustCode's **remote gateway**: it lists every thread on the host, shared or
saved, attaches to one, reads its transcript and sends prompts, approvals and
answers. It is not a
second implementation of the agent — every turn runs on the Mac, in the thread's
own workspace, under the thread's own harness.

The design follows the RustCode desktop app; the connection layer follows an
upstream mobile client (see `THIRD_PARTY_NOTICES.md`).

Status: the protocol client, connection manager, pairing, saved hosts, the
shared UI primitives and the screens are in place — the pairing onboarding, the
thread list grouped by shared folder or, when absent, by project (a saved one is reopened
when tapped), the thread view with approvals, questions, a steer/queue composer,
and a changes sheet for a host that shares its workspaces' uncommitted changes.

## Run it

```sh
cd apps/mobile
bun install --frozen-lockfile
bun run ios      # or: bun run android, bun run web
```

`bun run start` starts the Expo dev server for an already-installed build.

### Start the gateway on the Mac

Remote access is off until it is switched on for the host. In a RustCode
terminal on the Mac:

```sh
/remote          # switch remote access on and share the session on screen
/remote pair     # show a fresh pairing challenge, to add another device
rustcode remote start
rustcode remote status   # address, port, paired devices, shared sessions
```

The gateway listens on port `17879` on the NetBird address when there is one,
otherwise on the LAN (see `bind` in the remote config; `docs/remote.md` in the
RustCode repository has the details).

## Pair with a Mac

1. On the Mac, run `/remote` in the terminal whose session you want to reach.
   `/remote pair` (`rustcode remote pair` in a shell) always shows a fresh
   challenge, to add another device. The panel shows a QR code, the address to
   dial and an eight-digit code.
2. On the phone, the app opens on **Connect to your Mac**; press **Scan QR
   code** (or **Enter code manually**).
3. Scan the QR code, or type the address and the eight-digit code.
4. The Mac answers once with a device token. It is stored in the iPhone
   Keychain (the web build has no Keychain and falls back to browser storage),
   never shown again, and the app connects at once and remembers this Mac as the
   last used host.

The Mac lists every address its gateway answers on in the QR code (its LAN,
NetBird, IPv6). The phone dials them in that order, a few seconds each, and
remembers the one that answered; the others stay as routes, tried before the app
shows the Mac as offline. Only an address whose socket never opened is skipped:
once one opens, the code has been offered and its answer is final.

After the handshake the Mac reports its current routes — LAN, a NetBird or
Tailscale address and its `.local` name — and the phone adds them to the host.
While connected it re-probes the routes ordered before the one in use every
minute and when the app returns to the foreground, and moves back to the first
that answers. So pairing once is enough to reach the Mac at home and away.

In a development or store build, **Connect to your Mac** also lists the Macs
announcing remote access on this network (Bonjour, `_rustcode._tcp`). Tapping a
paired one connects to it; tapping another fills in its address for the
eight-digit code. Expo Go has no Bonjour module and shows no list.

A challenge lasts two minutes and is single use; it tolerates five wrong codes
and then locks pairing for a while. The Mac cannot tell a wrong code from an
expired or used one, so the app always answers "wrong, expired, or already
used — ask for a new code". `rustcode remote pair` gives a fresh challenge.

A pairing lasts 30 days. When the Mac no longer accepts the token (revoked,
expired, devices reset), the Macs screen shows **Pair again** for that host and
connecting stops instead of retrying forever.

### Macs, auto-connect and forgetting

- The app connects to the last used host when it launches.
- **Macs** lists every paired host with its address, its routes (marking the
  one in use) and when it was last used;
  **Connect** switches to it (one connection at a time), **Pair again** takes
  its address to the pairing screen, and **Forget** removes the host and its
  token from this phone. Revoking the device on the Mac is a separate step
  (`rustcode remote revoke <device>`); forgetting here does not tell the Mac.
- The connection screen (the app's home until the thread list replaces it)
  shows the phase, the shared threads and the attachment cursors, and links to
  **Macs** in the header.

## Network

Plain LAN traffic is **not encrypted**: the gateway has no TLS, so anyone on the
network can read and alter it, including prompts and session output. On a
network you trust that is acceptable; away from home, put both devices on
**NetBird** (recommended) and dial the Mac's NetBird address. The pairing QR
code names that address.

## Pointing a build at a host (development)

Pairing is the normal way in. A build can still be pointed at a host with
`EXPO_PUBLIC_*` variables, which Expo inlines at build time. They are used only
when no host has been paired:

```sh
EXPO_PUBLIC_RUSTCODE_ADDRESS=100.92.13.44:17879 \
EXPO_PUBLIC_RUSTCODE_DEVICE_ID=0011223344556677 \
EXPO_PUBLIC_RUSTCODE_TOKEN=<device token> \
bun run ios
```

`rustcode remote status` on the Mac lists the address and the paired devices.
Do not commit real values.

## Checks

```sh
bun run typecheck   # tsc --noEmit, strict
bun run test        # vitest: the pure TypeScript layers, no simulator needed
bun run lint        # expo lint
```

`bun run test` decodes every frame in the bundled protocol fixture set, and covers the
reducer, request correlation and timeouts, reconnect, the socket's `Origin`, the
thread actions against their golden requests, pairing input and its hints, the
saved-host store, route ordering and failover, and the screens' view models
(thread rows and grouping, the
composer, the transcript, the changes sheet and the new-thread picker).

## How it is put together

| Path | What lives there |
| --- | --- |
| `src/remote/protocol.ts` | Types of the remote protocol v1, written in the **thread** names this client asks for. |
| `src/remote/wire.ts` | Encoders and tolerant decoders. Accepts both the thread names and the v1 session names; unknown enum values and event types decode to `unknown`. |
| `src/remote/transport.ts` | The socket, behind an interface the tests replace. |
| `src/remote/origin.ts` | `NATIVE_ORIGIN` (`rustcode-mobile://app`), sent as the socket's `Origin`, and the gateway URL builder. |
| `src/remote/client.ts` | One connection: handshake, request correlation with timeouts, and the book of mutations whose outcome is unknown. |
| `src/remote/reducer.ts` | Thread list and attached-thread reducers, including the sequence rules. |
| `src/connection/manager.ts` | The connection state machine, backoff reconnect, re-attach with a resume cursor, receipt lookup after a reconnect, and the actions on one thread. |
| `src/connection/store.ts` | The zustand store the screens read, including the host capabilities. |
| `src/connection/app-connection.ts` | The app's one manager and host store, the launch auto-connect, and the hooks the screens use. |
| `src/connection/config.ts` | The `EXPO_PUBLIC_*` host for development, when nothing is paired. |
| `src/pairing/` | QR and manual-entry validation, the per-install id, and the pairing orchestration. |
| `src/hosts/` | The saved-host store: index in AsyncStorage, tokens in `expo-secure-store`, behind an interface tests replace. The Expo stores are in `expo-storage.ts`. |
| `src/ui/` | The shared primitives: `Screen`, `Button`, `TextField`, `Card`/`Row`, `Badge`, `StatusPill`, `Steps`. |
| `src/theme/` | The desktop app's design tokens as a typed theme, light and dark, following the system. |
| `src/app/` | expo-router screens: `index` (the threads grouped by project, or a redirect to pairing), `pair` (onboarding, QR scan, manual code), `hosts`, `new-thread` (folder picker) and `thread/[id]`. |
| `test/` | Vitest suite and the golden-frame fixtures. |

### The one rule to keep

A mutation (`submit_prompt`, `cancel_turn`, `resolve_approval`, `answer_question`,
…) is **never sent twice**. If its response is lost — the socket closes, the
request times out, or the host answers `receipt: "unknown"` — the connection
manager keeps the request id and, after reconnecting, asks the host with
`get_request_status`. Only the user may decide to send a new request, under a
new id, after seeing what actually happened. The tests in
`test/reconnect.test.ts` hold this down.

## Wire contract

- `docs/remote-protocol/README.md` in the RustCode repository: the whole
  contract (handshake, operations, ordering, receipts, size limits).
- `docs/remote-protocol/v1/`: JSON Schemas and golden frames, generated from
  `rustcode/engine/src/remote/protocol.rs`.
- `docs/remote.md`: running the gateway, sharing a thread, pairing, network.

The client asks for `wire_names: "thread"` in its handshake, so a connection
speaks `thread_id`, `subscribe_threads`, `attach_thread`, `thread_closed` and
so on. Frames in the old v1 session names still decode.

### Appearance

The phone defaults to the desktop dark palette on every device, including
light-system devices. Navigation, native root and launch backgrounds, splash,
modals and sheets share that palette. Light tokens remain available for future
explicit theme selection. Native launch changes require a new app build.

### Transcript rendering

Assistant replies support GFM tables with inline formatting and horizontal
scrolling. Persisted delegate wakes carrying `<!-- rustcode:wake -->` appear as
left-aligned delegate notices, with the first line as their title/status.

Unmarked delegate deliveries cannot be distinguished from user prompts by the
current gateway contract. The engine's `RemoteMessage` carries role, bounded
content, tool and timing fields, but no message origin, sender thread ID or
link metadata. To classify `message_session` answers and other unmarked wakes
reliably, the engine must persist and transmit an optional origin (user,
delegate or system), plus sender thread ID and delegate title/status when
available, in both snapshots and transcript pages. Older hosts remain supported
through the wake marker; text such as “Delegate finished” alone is not evidence
of a delegate sender.
