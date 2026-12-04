# 0014: The phone's surface is the web app a hub serves

Status: accepted, 2026-12-04. Code: `apps/desktop/src/mobile/` (the touch-first
surface), `apps/desktop/src/lib/pwa.ts` and `public/{sw.js,manifest.webmanifest}`
(surface choice, install, offline shell), `apps/desktop/src/acp/transport.ts`
(`HubTransport`, `fetchHubMachines`, `/app/ticket`, `/app/acp`),
`rustcode/engine/src/remote_gateway/{hub_link,hub_acp,control,gateway}.rs` (the
member relay), `orchestration/{outside_web,outside_http}.rs` (passkey sign-in,
the web routes). Docs: [mobile.md](../mobile.md),
[hub-plan.md](../architecture/hub-plan.md), [remote.md](../remote.md),
[0013](0013-machine-relay-and-nat-traversal.md).

## Why

RustCode had three ways to reach a computer: the desktop app, `rc` over SSH, and
the remote gateway (`/remote`) that a paired phone drives over a LAN address or
an overlay. None of them let a person pick up a phone anywhere, on cellular, and
read or steer the threads on every machine in their fleet. The gateway is a
feature allowlist for one terminal-sharing session, not a thread client, and the
Expo app in `apps/mobile` speaks that protocol only.

The requirement: open one URL, sign in once, see the threads of every machine
the fleet lists, and drive them, on a phone with no installed app store build
and no VPN.

## What the peers do

Read from the checkouts beside this repository (`~/code`), December 2026.

| | Phone client | How the phone reaches the machine | Identity |
| --- | --- | --- | --- |
| **RustCode** (this) | Web app (PWA) served by the hub's engine | Hub link: the member dials out, the hub relays ACP over its WebSocket | Owner passkey on the hub, then a single-use socket ticket; gateway TLS pin and device keys per machine |
| **MonoCode** | Expo app with a Rust native module (`modules/monocode-link`) | Direct QUIC to the desktop, mTLS, NAT-PMP/UPnP mapping for the router, manual port forward when the carrier blocks it | One-time pairing code pins the desktop's key; keys in the OS keyring and SecureStore |
| **Sable** | Its own web client (`/web`), plus a phone service | LAN address, sealed link after a one-time pairing link (`sable://pair/2?…&s=…&f=<fingerprint>`), or Tailscale Serve for off-LAN | Pairing fingerprint; the tailnet's ACLs are the boundary in Tailscale mode |
| **Cloudroom (`bb`)** | Hosted web page `cloudroom.dev/m` | Hosted relay "Cloudroom Connect" (the server holds the tunnel out and reconnects), or Tailscale Serve | Cloudroom account for the hosted route; tailnet ACLs for the private one |
| **Paseo** | Expo app (iOS/Android) | Daemon-to-daemon links, one per saved host, with tunnel plugins in the box (`tailscale-funnel`, `cloudflared-tunnel`) | Producer/managed registrations per daemon link, with scoped grants |

The pattern: every one of them needs an outbound-only route (a tunnel, a relay,
or a NAT mapping) and a one-time pairing act. None of them asks the phone to
hold a server certificate or the desktop to open an inbound port. RustCode's hub
already had exactly the two pieces the others build separately — an outbound
member link and a passkey-protected web app — so the phone surface was made out
of those instead of adding a fourth transport.

## Options

| | What it needs | Off-LAN with no VPN | Install | Reaches the whole fleet | Cost |
| --- | --- | --- | --- | --- | --- |
| **1. Web app served by the hub** (chosen) | A hub (`rc machines hub on`) the members already join | Yes: the member never needs an inbound port | Browser, then Add to Home Screen | Yes: one socket per member over the same link | Nothing new to deploy; the hub's engine serves the bundle |
| **2. Native Expo app on the gateway protocol** (`apps/mobile` extended) | App Store / Play builds, a native transport | No: the gateway listens on a LAN or overlay address | Store or sideload | No: the gateway shares one session's features | Two clients to keep in step with ACP |
| **3. Direct QUIC with mTLS** (MonoCode's shape) | A Rust native module in the phone app, NAT mapping | Sometimes: routers and carrier NAT still need a forward or a VPN | Store build | Per-machine pairing, one at a time | New transport, new cryptography to review |
| **4. Tunnel plugins** (Paseo's shape: tailscaled, cloudflared) | The person installs and runs a tunnel | Yes | Nothing for RustCode | Yes | Keeps working when RustCode is not running the tunnel; but the tunnel's edge can read traffic unless it is a private tailnet |
| **5. MCP only** ("t3 connect" style: an agent asks the hub's MCP server) | A hub with `outside` turned on | Yes | None | Yes, for an agent | No transcript UI; a person cannot read a thread or answer an approval |

## Decision

1. **The phone's surface is the web app the hub's engine already serves.** One
   build (`bun run build:hub`, `VITE_TRANSPORT=hub`), a touch-first surface at
   narrow widths (`?view=mobile`, `/m`, or a phone-width viewport), and a
   preference to switch, kept per browser.
2. **Every machine in the fleet is a socket of its own.** After the hub's
   passkey sign-in sets a `__Host-` cookie, `GET /app/machines` lists the
   members, `POST /app/ticket?machine=…` mints a single-use ticket, and
   `WS /app/acp` relays newline-delimited JSON-RPC to the member's own
   `open_acp` over the hub link. The browser speaks the same ACP it speaks to a
   local engine, so a thread, an approval or a model change is one code path.
3. **The page keeps its own link alive.** A dropped member socket is reopened by
   the app on a backoff (`state/hubLinkRetry.ts`); an open thread is read again
   once it is back. There is no supervisor in a page, so this is the page's job.
4. **Install and offline are the browser's, not a store's.** A manifest, maskable
   icons, a theme colour painted from the active theme, and a service worker that
   answers navigations network-first and falls back to a cached app shell. Thread
   lists and transcripts already came from local storage, so an installed copy
   opens with no network and shows what it last read.
5. **The native Expo app stays, and stays the gateway's client.** It is the right
   place for what a web page cannot do (background work, share extensions,
   haptics), not a second copy of the thread UI.

## Consequences

- **Nothing to deploy.** A fleet with a hub needs no tunnel, no relay on a VPS and
  no certificate on the phone; the hub serves its own bundle and the members
  dial out.
- **The hub is the trust boundary.** Whoever signs in with the passkey can drive
  every member the hub links, to the ceiling that member allows (`read`,
  `threads`, `full`). A per-session level on the web routes is not built yet
  (`hub-plan.md` lists it as "not yet").
- **A page cannot wake the phone.** `public/sw.js` can show a notification, but
  nothing on the hub sends a push, so a phone that is in another app learns about
  an approval when it comes back. This is the first thing a native shell would
  buy.
- **Deep links, files and voice are web-limited.** Attachments go through the
  composer's file input; a share sheet, a document picker and a microphone are
  not available to the page on iOS the way they are to an app.

## When to revisit

Build the native shell (option 2, reusing this ACP-over-WebSocket protocol
through the same hub socket) when one of these becomes the blocking complaint:
push notifications for approvals, background reconnects, or share-sheet and
document-picker attachments. Until then the web surface is the cheaper client to
keep in step with every ACP change, because it is the desktop's own code.
