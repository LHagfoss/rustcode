# Direct route changes

On the main actor, call `RemoteFleet.networkPathChanged(prefersLAN:)` when a satisfied network path changes. Pass true on a local network and false for cellular. The app owns path monitoring. The package probes one saved direct address per eligible change, with a ten-second cooldown after starting and thirty seconds after promotion. Changes during cooldown can cancel a pending probe but do not schedule another.

The current list and selected thread stay live until the same gateway instance authenticates and accepts subscriptions on the alternate. The thread resumes from its replay cursor or takes a replacement snapshot. Outstanding writes are checked by receipt ID. A dropped connection uses the existing reconnect policy.

## Optional relay reconnect

Pair directly once using a sealed QR code. A valid optional `rustcode-relay://host:port` is saved with the signed credential. Older pairings stay direct-only until paired again. Reconnect tries the primary and up to four alternates sequentially. The client tries its last authenticated direct address first if it is still listed for this gateway. When a fallback exists, socket opening gets at most three seconds. The final route and each full attempt keep the client request timeout (20 seconds by default). Only socket opening failures permit fallback. Once a socket opens, a stalled handshake or failed identity check stops that attempt.

The relay gets an HTTP challenge request (eight-second limit) and a WebSocket upgrade signed with the paired device key. The operator can see the gateway ID, public key, timing and traffic volume. The gateway still has to complete the pinned seal and signed authentication. A path change can promote a direct connection using the same subscription and receipt checks above. Probes never dial the relay or resend writes.

The v1 entry uses plain HTTP and WS. App Transport Security (ATS) may block it even though gateway frames are sealed. This package supplies no exceptions. Use a permitted endpoint or a narrowly scoped host policy in the embedding app. There is no relay discovery, initial pairing through a relay or periodic probing.
