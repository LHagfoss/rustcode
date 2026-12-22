# RustCode for iPhone and iPad

Open RustCode.xcodeproj in Xcode 26, choose an iOS 18 or newer simulator
and enable `-demo` in the RustCode scheme’s Run arguments. Without this flag
the app explains why pairing is unavailable. There is no live transport,
production pairing or release configuration in the app.

The demo starts with Studio and MacBook. Search across machines or filter
by name. Open “Page the session store” to answer a question, “Add reconnect
backoff” to review a simulated command, or “Draft release notes” to reply.
Both machines deliberately share thread IDs. Actions use the gateway and
session registration together. Backgrounding pauses the fleet.

Open Machines to retry a failed connection, remove a machine or add Lab.
The simulator uses the Add buttons. The optional camera scanner accepts
only QR text `Studio`, `MacBook` or `Lab`. Each machine has a separate
DemoRemoteClient and in-memory credentials. A temporary fleet index contains
only demo IDs and UUIDs. Relaunching starts fresh.

**Never enter production credentials, pairing codes or QR payloads.**
The package’s legacy WebSocket client lacks sealed transport and can expose
secrets. This app does not instantiate it.

## Verification

Run the RustCode scheme’s tests to check approval isolation. The macOS
simulator CI job exports the inbox screenshot in the `ios-demo` artifact.
From the repository root on macOS 15 or newer with Swift 6, run
`swift test --package-path ios/RustCodeRemote`. CI runs the same command.
The contract tests read [v1 schemas and fixtures](../docs/remote-protocol/v1)
in place. Historical gateway integration tests require an explicit
`RUSTCODE_GATEWAY_BIN` and are outside the default suite. Passing package tests
does not establish interoperability with a live gateway.
