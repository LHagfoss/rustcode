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

## Threads and chat

Drag from the left edge of a conversation or tap the sidebar button to show
Threads. Tap the exposed chat or swipe left to return without leaving the
thread. Needs You stays above the collapsible projects. The filter menu
switches between Projects and Recent and limits the list to a machine.
Use Machines at the bottom to check individual connections and pair devices.

The chat header shows the thread and machine. Expand tools to see their
details and use the copy button in a code block to copy the whole snippet.
A temporary disconnect keeps the current conversation visible with a
connection status in place of the composer until the machine reconnects.

## Direct connections

The foreground app monitors path changes. Wi-Fi and wired Ethernet prefer
LAN addresses. Cellular prefers a saved overlay route. A satisfied path
also retries disconnected machines eligible for retry. A change of network
does not pair a new host. See [route handoff](RustCodeRemote/README.md).

The gateway uses sealed messages over a WebSocket. Following [Apple’s ATS
guidance](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking),
Info.plist declares local networking for local names and limits IP exceptions
to private LAN, link-local and shared overlay ranges. There is no global ATS
bypass. Use a direct address in these ranges if a qualified peer hostname
is blocked. Allow Local Network access when prompted.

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

The RustCode scheme tests approval isolation and adding and forgetting a
demo machine. The macOS simulator job exports inbox and thread screenshots
in `ios-demo`. Build, boot and test steps have separate time limits. On
failure, `ios-diagnostics` includes available logs, test results and a
best-effort simulator screenshot. The demo never starts a path monitor.
From the repository root on macOS 15 or newer with Swift 6, run
`swift test --package-path ios/RustCodeRemote`. CI runs the same command.
The contract tests read [v1 schemas and fixtures](../docs/remote-protocol/v1)
in place. Historical gateway integration tests require an explicit
`RUSTCODE_GATEWAY_BIN` and are outside the default suite. Passing package tests
does not establish interoperability with a live gateway.
