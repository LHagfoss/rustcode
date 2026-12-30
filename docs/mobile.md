# Mobile (remote only)

The [native iPhone app](../ios/README.md) connects to a sealed gateway
and can switch between [authorized fleet routes](remote/fleet-mesh.md). Its simulator and package checks run in iOS CI.

There are also two web and cross-platform clients. The web app a **hub** serves needs
nothing installed and reaches every machine in the fleet
([below](#the-hubs-web-app)); the Expo app in
[apps/mobile](../apps/mobile/README.md) talks to the **remote gateway**, which
shares the threads one computer has open. [0014](adr/0014-phone-surface-is-a-web-app-on-the-hub.md)
records why, and what the peers (MonoCode, Sable, Cloudroom, Paseo) do instead.

## The hub's web app

A hub (`rc machines hub on`) already keeps an outbound link to every member and
already serves a passkey-protected web page. The same page is the phone's
client: sign in once, pick a machine, and its threads open like local ones.

- `bun run build:hub` builds it (`VITE_TRANSPORT=hub`); the engine serves that
  directory at its public address (`docs/architecture/hub-plan.md`, phase 6).
- The touch-first surface is `apps/desktop/src/mobile/` (`MobileApp`, the thread
  list, the thread view, the composer and its sheets). A narrow viewport, `/m`
  or `?view=mobile` selects it. Explicit URLs take precedence when opened.
  **Switch to Desktop view** in the phone's Settings and **Return to mobile**
  above the desktop workspace update the address and the browser preference
  together. The selected thread stays open when you switch or refresh the tab.
  Desktop Settings › Appearance can restore automatic layout.
- Open **Changes** in a thread and tap **Review** for a full-screen unified
  diff. Choose a file, use **Add note** to draft feedback, or tap **Back to
  Changes** to return to the file list. The thread list names approval, input
  and retry states. Its request count opens the inbox.
- Permissions, plans, secret requests and questions stay above the composer
  as you scroll. Review a command or diff by tapping it. Answer the first
  request to advance the queue, or send a different instruction to deny
  the current approval and redirect the agent. Tap a child thread’s name
  to open it. A blocking question takes the composer’s place and keeps
  your draft. While the turn is running, **Stop turn** moves to the
  thread header. An asynchronous question leaves the composer available.
  Answers and tool results appear in chat. Secret values stay out of chat.
- `GET /app/machines` lists the fleet, `POST /app/ticket` mints a single-use
  socket ticket from the `__Host-` session cookie, and `WS /app/acp?ticket=…&machine=…`
  relays ACP to that member through the hub link
  (`rustcode/engine/src/remote_gateway/hub_acp.rs`). Each member has 15 seconds to get a
  ticket and receive its first ACP frame. The page retries failed or dropped
  connections independently on a backoff. Returning to the page or coming
  online can end the wait early (`apps/desktop/src/state/hubLinkRetry.ts`).
- `public/manifest.webmanifest`, the icons and `public/sw.js` make it installable:
  the worker answers navigations network-first and falls back to a cached app
  shell, so an installed copy opens with no network and shows the thread lists
  and transcripts it last read. The server's own paths (`/login`, `/logout`,
  `/authorize`, `/owner/`, `/app/`, `/mcp`, `/hooks/`, `/ws`, `/.well-known/`)
  are left to the server, so its redirects reach the browser instead of ending
  at the cached shell. Settings › App offers Add to Home Screen, or the
  Share menu hint on iOS (`apps/desktop/src/lib/installApp.ts`).
- A page cannot wake the phone: nothing sends a push yet, so an approval in a
  thread is seen when the app comes back.

## The gateway and the Expo app

Sharing threads with a paired device is implemented by the remote gateway: the
app shares its threads from Settings › Remote access. **[remote.md](remote.md)
is the guide**: how to start the gateway, configure a NetBird or LAN address,
pair, check status, stop sharing and revoke a device. The wire contract an iOS
client is built against is [remote-protocol/README.md](remote-protocol/README.md),
and the design behind both is
[`Live terminal sessions from an iOS client`](architecture/mobile-remote-plan.md).

The phone app is an Expo (React Native) app in [apps/mobile](../apps/mobile/README.md).
It uses the remote gateway and the wire contract in this repository. The
older SwiftUI client that lived in `ios/` has been removed from this
repository.

Plain LAN traffic to the gateway is authenticated but not encrypted; NetBird is
the recommended way to reach it from a phone.

Decision: the phone never links Rust and never embeds the agent loop. Mobile
is a remote control for a PC or Mac that already runs RustCode. There is no
on-device core and no shared renderer strategy; the Expo app above is a thin
client of the remote gateway, which owns nothing but routing to the terminal
that shares a session. The hub's web app is the same thin client: it renders
threads with the desktop's own code and sends ACP, and every turn still runs on
the machine.

The rest of this page describes the older experimental `rustcode serve`
transport, which is separate from the gateway and unchanged.

## Host features for the paired phone

The remote gateway exposes a small, allowlisted set of desktop features to a
paired device. Each one has a **host capability flag** in the `capabilities`
list of a `sessions` result, so the phone offers a control only when the Mac
it is talking to lists that flag. An older Mac lists none and answers the
operation with `unsupported_operation`.

| Feature | Operation | Capability flag | Success `result.type` |
| --- | --- | --- | --- |
| Usage summary, last 30 days | `get_usage` | `usage_summary` | `usage` |
| Read host defaults | `get_settings` | `settings_get` | `settings` |
| Write host defaults | `set_settings` | `settings_set` | `settings` |
| Pin a thread | `pin_thread` | `thread_pin` | `thread_pinned` |
| Unpin a thread | `unpin_thread` | `thread_unpin` | `thread_pinned` |
| Settle a thread | `settle_thread` | `thread_settle` | `thread_settled` |
| Unsettle a thread | `unsettle_thread` | `thread_unsettle` | `thread_settled` |

### Usage

`get_usage` reads the store behind `rc usage` for the last 30 days,
today included. Token fields are what each harness reported; `cost_usd` is
only the USD a harness reported. A value no turn reported is absent, not zero.

```json
{"protocol_version": 1, "request_id": "req-usage", "operation": {"type": "get_usage"}}
```

```json
{
  "kind": "response", "protocol_version": 1, "request_id": "req-usage",
  "result": {
    "type": "usage", "since": "2026-06-15", "until": "2026-07-14",
    "totals": {"input_tokens": 120000, "output_tokens": 9000, "cached_tokens": 40000, "cache_write_tokens": 8000, "cost_usd": 1.42, "turns": 12},
    "by_day": [{"day": "2026-07-14", "usage": {"input_tokens": 20000, "output_tokens": 1500, "cached_tokens": 6000, "cache_write_tokens": 1000, "cost_usd": 0.24, "turns": 2}}],
    "by_harness": [{"harness": "codex", "usage": {"input_tokens": 90000, "output_tokens": 7000, "cached_tokens": 30000, "cache_write_tokens": 6000, "cost_usd": 1.1, "turns": 8}}],
    "by_model": [{"harness": "codex", "model": "gpt-5.5", "usage": {"input_tokens": 90000, "output_tokens": 7000, "cached_tokens": 30000, "cache_write_tokens": 6000, "cost_usd": 1.1, "turns": 8}}]
  }
}
```

### Host settings

Only the default harness, model and effort are visible or writable. A key
outside that allowlist is rejected with `invalid_request`; nothing is written.
An absent field keeps its current value. Both operations answer with the
complete `settings` result after the read or write.

```json
{"protocol_version": 1, "request_id": "req-settings", "operation": {"type": "get_settings"}}
{"protocol_version": 1, "request_id": "req-set-settings", "operation": {"type": "set_settings", "settings": {"harness": "codex", "model": "gpt-5.5", "effort": "high"}}}
```

```json
{"kind": "response", "protocol_version": 1, "request_id": "req-settings", "result": {"type": "settings", "harness": "codex", "model": "gpt-5.5", "effort": "high"}}
{"kind": "response", "protocol_version": 1, "request_id": "req-set-settings", "receipt": "applied", "result": {"type": "settings", "harness": "codex", "model": "gpt-5.5", "effort": "high"}}
```

### Pin and settle

These use the engine's own thread paths, so the state shown on the phone is
the same as in the desktop app. They work for a saved thread as well as a
shared one; the thread is named in the operation, so no shared-session
envelope is required. Settling stores `done`; unsettling returns the thread
to `idle`.

```json
{"protocol_version": 1, "request_id": "req-pin", "operation": {"type": "pin_thread", "session_id": "20260714-091502-3fa2c1"}}
{"protocol_version": 1, "request_id": "req-unpin", "operation": {"type": "unpin_thread", "session_id": "20260714-091502-3fa2c1"}}
{"protocol_version": 1, "request_id": "req-settle", "operation": {"type": "settle_thread", "session_id": "20260714-091502-3fa2c1"}}
{"protocol_version": 1, "request_id": "req-unsettle", "operation": {"type": "unsettle_thread", "session_id": "20260714-091502-3fa2c1"}}
```

```json
{"kind": "response", "protocol_version": 1, "request_id": "req-pin", "receipt": "applied", "result": {"type": "thread_pinned", "session_id": "20260714-091502-3fa2c1", "pinned": true}}
{"kind": "response", "protocol_version": 1, "request_id": "req-settle", "receipt": "applied", "result": {"type": "thread_settled", "session_id": "20260714-091502-3fa2c1", "settled": true}}
```

Snooze is deliberately not offered: it lives in the desktop app's own local
storage, not in the engine or the host's session store, so the phone cannot
set it and no capability advertises it.

The committed schema and golden frames under
[`remote-protocol/v1/`](remote-protocol/README.md) are the source of truth for
every shape; the shapes above are the ones the phone uses.

## Transport (`rustcode serve`, experimental MVP)

`rustcode serve --port 17878` (see README) drives one controller session
worker — the same seam the desktop uses. Loopback bind by default; `--bind`
a LAN address only with `--allow-remote`. No TLS, no multi-session routing:
loopback or trusted LAN only.

Frames are newline-delimited JSON, at most `MAX_FRAME_BYTES` (1 MiB), in the
style of `engine/src/daemon/protocol.rs`. The first frame on every
connection must authenticate; anything else closes the connection.

### Client → server (`ServeRequest`, `#[serde(tag = "type")]`)

```json
{"type": "auth", "token": "…"}
{"type": "list_sessions"}
{"type": "submit", "prompt": "…"}
{"type": "answer_question", "answer": "…"}
{"type": "approve", "batch_id": "controller:1:2", "choice": "approve"}
{"type": "cancel"}
```

`choice` is `approve` or `deny`. `batch_id` comes from the
`approval_batch_requested` update below; unknown ids are rejected with an
error frame (idempotent stop semantics do not apply to approvals).

### Server → client (`ServeResponse`, `#[serde(tag = "type")]`)

```json
{"type": "ready", "version": 1}
{"type": "event", "generation": 7, "update": {"type": "snapshot", …}}
{"type": "error", "code": "session", "message": "…"}
```

After `ready`, the server replays the latest snapshot, then streams worker
events. The live subscription starts before snapshot replay. A replay can
therefore be followed by a duplicate snapshot or update; clients should treat
snapshots as authoritative and ignore events from older `generation` values.
A client that falls more than 64 queued updates behind is disconnected and
must reconnect for a fresh snapshot. There is no per-update sequence number
or exact resume position in protocol v1. `update` is a flat tagged map —
never a nested envelope:

- `{"type": "snapshot", …}` — full `ControllerSnapshot` (transcript,
  pending prompts/approvals/questions, models, sessions, background tasks
  with `elapsed_secs`, turn flags).
- `{"type": "prompt_restored", …}` — restored pending prompt echo.
- Turn updates carry their own tag inline: `prompt_started`, `text_delta`,
  `tool_started`, `tool_finished`, `approval_requested`,
  `approval_batch_requested`, `question_requested`, `turn_finished`,
  `cancelled`, each with its fields beside the tag.

Worker errors are returned as top-level `{"type": "error", "code", "message"}`
frames, never as an `update`, so a client needs one error path. Codes are
stable snake_case: `no_active_session`, `invalid_workspace`, `session`,
`model`, `provider`, `channel_closed`, plus `unauthorized` for a failed
handshake. Field order within a frame is not significant.

MVP limits: every snapshot contains the full transcript. Once its serialized
frame exceeds 1 MiB, that client connection closes; transcript paging or
bounded snapshots are follow-up work. Authentication compares all token bytes
without an early exit, but there is no connection cap or auth rate limit.
Use loopback or a trusted LAN only; the transport has no TLS.

A typical round-trip: `auth` → `ready` + snapshot → `list_sessions` →
snapshot → `submit` → snapshot/turn stream → (`approve` with the batch id
from `approval_batch_requested`, or `cancel`) → snapshots confirm.

Any thin client can build against this without touching the Rust workspace.
The iOS app does not use this transport; it uses the remote gateway.
