# Swift gateway security

The package restored in #5586 came from `75f660ffd9cb6695eec8a0b21d84626ead60c14a`
with wire updates. The direct secure client and tests are new Swift code.
This supersedes the legacy client warning in README.md for public LiveRemoteClient construction.

Use `LiveRemoteClient()` with `KeychainCredentialStore`. Scan a trusted gateway
QR, call `pair(.scanned(text), deviceName:)`, save the complete returned
credential and call `connect(using:)`. The store encodes the signing seed
with the pin and addresses in its device-only Keychain item. Never log or
export the QR, credential or frames. Clear the item when forgetting the host.

Only the Noise NK opener precedes authentication of the QR key. The encrypted
description must match the pinned identity before registration or signing.
Reconnect uses Ed25519 and a fresh socket challenge. The token field stays
empty. Legacy token records and manual codes require a fresh scan.
Direct alternatives are tried on socket connection failure only. A failed
handshake ends the attempt. Relay dialing and token rotation are unsupported.
Internal transport injection without protection is for scripted tests only.

Run `swift test --package-path ios/RustCodeRemote` on macOS 15+.
GatewaySecurityTests uses the cacophony vector from the Rust gateway and
a separate scripted transcript using X25519 private inputs of 32 repeated
bytes (static 1, initiator 2, responder 3) with the gateway prologue.
These tests do not exercise a live gateway or iPhone network policies.
