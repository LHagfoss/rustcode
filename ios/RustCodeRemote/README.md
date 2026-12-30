# Direct route changes, fast reconnect, and remote access

## Bounded staggered route racing

Reconnect and cold QR pairing order up to five saved direct addresses plus an optional relay by the current network path (`prefersLAN` from `NWPathMonitor`) and the last authenticated direct address:

- On Wi-Fi/Ethernet (`prefersLAN == true`), LAN addresses start first, followed by overlay/remote addresses (`250 ms` stagger) and the optional relay (`400 ms` stagger).
- On cellular (`prefersLAN == false`), overlay/remote direct addresses start first; when only LAN addresses are saved, the relay launches after a `150 ms` stagger so unreachable RFC 1918 LAN addresses do not stall cellular reconnects while an RFC 1918 VPN tunnel still wins directly if reachable.
- At most two routes run concurrently (keeping unauthenticated fanout well within the gateway's default per-IP limit of `4` and relay challenge limit of `8`). If all active routes fail early, the next route starts immediately without waiting for the stagger timer.
- Each non-final route keeps a `3 s` socket-open cap; the overall attempt is bounded by `requestTimeout` (`20 s` by default).
- The first route that completes Noise NK sealing, pinned identity verification, and signed authentication wins and cancels/closes all losing sockets. During QR pairing, only the read-only Noise + `describe` phase is raced; the single-use pairing credential is sent once on the winning route.
- **Fail-closed security:** Any identity, pin, authorization, protocol, expiry, or rate-limit rejection immediately aborts the race with no fallback and no plaintext downgrade.
- Direct authenticated sessions merge updated LAN, overlay, and valid `rustcode-relay://` routes reported by the pinned gateway into the saved credential so newly configured overlays or relays work away from home without re-scanning a QR code.

## Foreground liveness, path changes, and iOS suspension

On the main actor:

- Call `RemoteFleet.networkPathChanged(prefersLAN:)` when a satisfied `NWPath` changes (`true` on Wi-Fi/Ethernet, `false` on cellular). The app owns path monitoring.
- Call `RemoteFleet.verifyConnections()` when returning to `.active`.
- Call `RemoteFleet.suspend()` when entering `.background` and `RemoteFleet.resume()` when leaving `.background`. **No iOS background execution is promised**: entering `.background` closes sockets cleanly to avoid battery churn and OS suspension kills.

While connected in the foreground:

- `URLSessionWebSocketTransport` completes `connect()` immediately on WebSocket upgrade (`didOpenWithProtocol`) without an extra connect Ping/Pong round trip.
- Periodic keepalive pings run every `15 s` with a `5 s` pong timeout; active liveness probes on foreground return and path changes use a `2.5–3 s` timeout. A silent half-open socket is closed on ping timeout so reconnect starts immediately instead of waiting for OS or gateway idle timeouts (`90 s`).
- Live route promotion probes all preferred saved direct addresses (never the relay) with a `10 s` cooldown after starting and `30 s` after promotion. The current thread list and selected thread stay live until the same gateway instance authenticates and accepts subscriptions on the promoted route. The thread resumes from its replay cursor or takes a replacement snapshot, drafts stay in memory, and outstanding mutations are reconciled by receipt ID without resending writes.
- Automatic reconnect uses jittered exponential backoff (`1 s` to `30 s`, `±20%`, capped at `8` attempts) to prevent reconnect storms and battery drain.

## Internet access away from home Wi-Fi

Reaching a host off the same Wi-Fi network requires at least one internet-reachable path configured by the owner:

1. **Private overlay (recommended):** Join both the iPhone and host to the same NetBird, Tailscale, or ZeroTier network. Traffic stays inside the overlay tunnel and inside the gateway's Noise NK seal.
2. **Self-hosted blind relay (`rustcode-relay://host:port`):** Pair directly once using a sealed QR code (or authenticate once directly after enabling the relay so the phone learns the relay route). The relay receives an HTTP `/v1/challenge` request (`5 s` request / `8 s` resource limit) and a signed `/v1/dial` WebSocket upgrade, then splices bytes blindly while Noise NK + Ed25519 run end to end. The relay operator sees gateway ID, device public key, timing, and byte counts, never prompts or transcripts. The v1 relay entry uses plain HTTP/WS; iOS App Transport Security (ATS) blocks arbitrary cleartext public hosts unless the endpoint is permitted by a narrowly scoped app policy or private/overlay network. This package adds no blanket ATS exceptions, no relay discovery, and no initial pairing over a relay.
3. **Authorized fleet hub or peer entry:** Pair the phone with a reachable entry host and add matching explicit grants on both the entry and target member (`docs/remote/fleet-mesh.md`). The entry terminates both encrypted hops and is inside the trust boundary; `mobile_fleet` roster updates push immediately on member join/leave with a `15 s` heartbeat.

## Upgrades and observability

- **Upgrades:** Older gateways and older iPhone builds remain wire-compatible. Gateways without `routes` in `authenticated` simply keep the QR-saved routes; older clients ignore immediate `mobile_fleet` pushes between `15 s` heartbeats.
- **Observability without secrets:** Diagnostics (`SessionDiagnostics`, `Logger`, `rc remote status`, `rc machines hub status`) record connection states, route kinds, attempt counts, and elapsed durations. Never log or export QR payloads, signing keys, tokens, challenges, or frame bodies.
