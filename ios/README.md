# Swift remote package

RustCodeRemote is a development baseline for a future SwiftUI iPhone client.
It restores the Swift package from `75f660ffd9cb6695eec8a0b21d84626ead60c14a`
with updated v1 wire models and contract tests. There is no app target,
signing configuration or release workflow here.

**Never use production credentials, pairing codes or QR payloads with the
legacy unprotected WebSocket connection.** It can send pairing secrets and
bearer tokens in cleartext. Use demo data and scripted transports for development.

The store and live client assume one host and one active connection. The codec
can read new handshake fields, but the client does not implement sealed
transport, key authentication, token rotation or relay selection. It cannot
use a rotating pairing grant. New saved-thread notifications and connection
approval messages are decoded but ignored by the live client. Secure transport,
multi-machine routing and SwiftUI are separate follow-ups.

From the repository root on macOS 15 or newer with Swift 6, run
`swift test --package-path ios/RustCodeRemote`. CI runs the same command.
The contract tests read [v1 schemas and fixtures](../docs/remote-protocol/v1)
in place. Historical gateway integration tests require an explicit
`RUSTCODE_GATEWAY_BIN` and are outside the default suite. Passing package tests
does not establish interoperability with a live gateway.
