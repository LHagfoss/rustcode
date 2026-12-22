# RustCode for iPhone and iPad

Open RustCode.xcodeproj in Xcode 26 and choose iOS 18 or newer.

## Connect a machine

On first launch, tap Add Machine. Scan the secure QR from a trusted RustCode
gateway, or tap Paste to submit its complete QR text. Keep this secret private.
The app reads pasted text only on request. Short codes are unsupported.
See [gateway security](SECURITY.md) for direct connection requirements.

Each machine uses its own LiveRemoteClient and device-only Keychain item.
The fleet index lives in Application Support/RustCode/machines.json. Open
Machines to retry or confirm Forget. Forget clears the local pairing and
drafts for that machine. Drafts stay in memory across reconnection, keyed by
gateway and thread registration. They do not survive app termination.

## Offline demo

Enable `-demo` in the scheme’s Run arguments for an isolated simulator demo.
Add `-empty` alongside it to start with no demo machines. Neither demo mode
opens the production index, uses Keychain credentials or contacts a gateway.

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

## Verification

Run the RustCode scheme’s tests to check approval isolation and adding and forgetting a demo machine. The macOS
simulator CI job exports inbox and thread screenshots in the `ios-demo` artifact.
From the repository root on macOS 15 or newer with Swift 6, run
`swift test --package-path ios/RustCodeRemote`. CI runs the same command.
The contract tests read [v1 schemas and fixtures](../docs/remote-protocol/v1)
in place. Historical gateway integration tests require an explicit
`RUSTCODE_GATEWAY_BIN` and are outside the default suite. Passing package tests
does not establish interoperability with a live gateway.
