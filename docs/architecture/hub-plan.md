# Public access and the hub

How RustCode becomes reachable from the internet (hosted agents such as
ChatGPT and Claude.ai, phones away from home, a browser) without a main
machine, and in which order it is built.

## Decisions

- **Machine stays the word.** A RustCode install on a computer is a
  *machine* (`docs/terminology.md`). The always-on role is a **hub**, not a
  "main" machine: `machines.json` ignores an old `main` field on purpose.
- **Every machine is a peer.** A machine owns its threads, projects,
  harness accounts and settings; nothing replicates thread history. The hub
  is a role an ordinary machine takes on (a VPS, a desktop that stays on), and
  the fleet keeps working directly when it is down.
- **Built into the engine, not a separate service.** Grants, access levels,
  per-call approval and the audit log already live in the engine
  (`orchestration/outside*.rs`). A separate front service would either
  duplicate them or hold an all-powerful credential to the engine. A tunnel
  (`cloudflared`, run as a system service or in Docker) is the only extra
  process.
- **Self-hosted tunnel, no relay service** (superseded for machine-to-machine
  routes by [ADR 0013](../adr/0013-machine-relay-and-nat-traversal.md): a blind,
  self-hostable relay). T3 Code's T3 Connect is a
  multi-tenant relay (a Cloudflare Worker that provisions a tunnel per
  environment under its own zone, with Clerk accounts). One owner with their
  own domain needs only a named Cloudflare Tunnel per public machine.
- **TLS ends at the tunnel's edge.** The tunnel provider can read the traffic.
  This is stated wherever the public address is set up
  (`docs/mcp-outside-agents.md`, `docs/remote-security.md`).
- **Separate audiences.** An outside-agent (MCP) login only works on `/mcp`;
  device, machine and web-app sessions never work there, and an MCP login
  never works on their routes. Learned from T3 Code's environment auth, where
  the RPC surface would otherwise let an agent act above its ceiling.

## How T3 Code does it (for reference)

- Each environment's server has `/mcp` with a small OAuth server: stateless
  dynamic client registration (a signed client id), public clients with
  PKCE, loopback callbacks on any port and any `https` callback for hosted
  agents, approved with a one-time code or a signed-in browser session. The
  grant is read-only or a runtime-mode ceiling, not a list of scopes. 30 days.
- Reachability: LAN pairing, Tailscale Serve, desktop-managed SSH, and T3
  Connect (above). Clients keep an ordered list of routes per environment and
  connect over the first that answers.
- No main environment: peer links let one environment's agents sign in to
  another's `/mcp` as an outside client.

## Phases

| Phase | What | Issue |
| --- | --- | --- |
| 1 | Public MCP on one machine: `[outside] public_url`, Host validation for it, client registration, `https` callbacks, refresh tokens (30-day sign-in), sign-in page approved with `rc outside code` | this PR |
| 2 | Approve sign-ins with the owner's passkey | #3954 (built) |
| 3 | One listener for the gateway (`/ws`) and `/mcp`, so one tunnel serves both; `wss://` routes | #3955 (built) |
| 4 | Machines and devices authenticate with key pairs instead of bearer tokens | #3956 |
| 5 | The hub role: outbound connections from other machines, `machine` for outside agents, a mailbox for offline machines | #3957 (built) |
| 6 | The app served from a hub, with passkey login | #3958 (built) |

Phase 1 alone makes `https://rustcode.example.com/mcp` work for hosted agents
against the machine that runs the tunnel. Phases 3–5 extend that to the rest
of the fleet; 2 and 6 replace the terminal code with a login.

## Phase 2 in practice

`rc outside owner add-passkey` (or Settings › Outside agents) writes a
one-time enrollment ticket to `<config>/owner-passkey-enrollments.json` and
prints `<public_url>/owner/passkey?ticket=…`; the page there runs WebAuthn
`create` and posts the result back. The consent page offers *Approve with
passkey* when the owner has one for that host, with a single-use challenge and
one inline script allowed by a nonce. Both ceremonies are verified in
`orchestration/outside_passkey.rs` with `aws-lc-rs` and a small bounded CBOR
reader; attestation is `none`, since the ticket is what proves the key is the
owner's.

## Phase 6 in practice

The engine's HTTP listener serves the production web build (`bun run
build:hub`, `VITE_TRANSPORT=hub`) on the public address to a browser signed in
with the owner's passkey (`orchestration/outside_web.rs`). `POST /login` checks
the passkey's answer as the consent page does and sets a `__Host-` cookie
(`HttpOnly`, `Secure`, `SameSite=Strict`, 30 days), stored as a hash in
`<config>/owner-web-sessions.json`. The page's `HubTransport` trades the
cookie for a single-use ticket at `/app/ticket` and opens `/app/acp`, which
the engine answers itself and relays to the local server through
`remote_gateway/acp_relay.rs` with a paired desktop's method list; the socket
closes once the session is signed out. Bearer tokens are refused on these
routes, and the cookie on `/mcp`. Sessions are listed and signed out in
Settings › Outside agents and with `rc outside owner sessions` /
`sign-out`.

Each release publishes the web build as `rustcode-web.tar.gz`; `install.sh`,
the Homebrew formula and `rustcode update` install it as `share/rustcode/web`
beside the CLI.

A signed-in browser also reaches the fleet's members: `GET /app/machines`
lists them, and `POST /app/ticket` with `?machine=<host_id>` opens
`/app/acp`, a second socket the hub's gateway answers as `hub_acp`
(`remote_gateway/hub_acp.rs`): it relays to the member's own `open_acp` over
the hub link and back. Nothing inside a page restarts a member socket that
drops, unlike the shell's supervisor on a desktop, so the app keeps trying on
its own backoff (`apps/desktop/src/state/hubLinkRetry.ts`); a thread open when
it went away is read again once the socket is back.

Not yet: the desktop app's own engine has no copy (a desktop hub uses
`<config>/web`), and per-session access levels (a session can do what a
paired desktop can).

The page a phone installs and what it can and cannot do is
[ADR 0014](../adr/0014-phone-surface-is-a-web-app-on-the-hub.md) and
[mobile.md](../mobile.md); the member routes above are the whole remote
protocol it uses.

## Phase 5 in practice

`rc machines hub on` writes `"hub": true` to `<config>/hub.json`;
`rc machines hub join <machine> --access <level>` writes the membership
there on the member. The member's gateway process (`rc remote serve`)
runs the link (`tui/src/hub_member.rs`): it connects to the hub with the
saved machine's routes and credentials and sends `hub_join` on the
authenticated socket. The hub's gateway (`remote_gateway/hub_link.rs`) admits
only a paired desktop or command line with a `host_id`, keeps the link, the
member list and the mailbox. An outside agent's call that names a member goes
from the hub's engine to its gateway over the control socket (`hub_call`,
allowed 5 minutes), down the link, and through the member's gate
(`orchestration/outside_hub.rs`) at the membership's ceiling. The member side
of the gate is the same `answer_granted` the hub's own grants pass through.

Settings › Machines › *Hub* sets the role in the app, through the same CLI
commands (`apps/desktop/src-tauri/src/hub.rs`).

A Loop saved on the hub may name a member: the hub keeps its schedule and
sends each run there as `start_session`, held in the mailbox while the member
is offline (`daemon/hub_run.rs`, `docs/daemon.md` › On another machine, from
the hub).

## Phase 3 in practice

The engine's HTTP listener (the `/mcp` one, `43871`) relays a WebSocket
upgrade at `/ws` to the remote gateway, which may run in another process
(`rc remote`, the server). The gateway binds a loopback-only *ingress*
listener on an ephemeral port, records it as `ingress_address` in its
registration, and serves every socket from it as a `tunnel` connection
(encrypted to the tunnel's edge). The relay checks `Host` exactly as `/mcp`
does and leaves the `Origin` rule to the gateway. The gateway's own port
(`17879`) is unchanged, so LAN and VPN routes keep working as before.

Clients dial `wss://host` with TLS verified by the operating system's trust
store (`rustls-platform-verifier`), port `443` and path `/ws` by default, and
may send credentials over it. The phone app (`rustcode-mobile`) still needs
the same change.

## Phase 1 in practice

On a VPS: `rc server run` as a systemd user service (`docs/server.md`),
`[outside] public_url` in the user `config.toml`, and `cloudflared` forwarding
the hostname to `127.0.0.1:43871`. The steps are in
[mcp-outside-agents.md › Hosted agents](../mcp-outside-agents.md#hosted-agents-chatgpt-claude-and-other-cloud-clients).

Still to verify with live clients: ChatGPT's custom connector and Claude.ai's
custom connector against the stateless JSON Streamable HTTP transport, their
registration metadata, and whether either needs Client ID Metadata Documents
instead of dynamic registration.
