# RustCode for iPhone and iPad

Open RustCode.xcodeproj in Xcode 26 and choose iOS 18 or newer.

## Connect a machine

On first launch, tap Add Machine. Scan the secure QR from a trusted RustCode
gateway, or tap Paste to submit its complete QR text. Keep this secret private.
The app reads pasted text only on request. Short codes are unsupported.
See [gateway security](SECURITY.md) for direct connection requirements.

Each direct pairing uses its own LiveRemoteClient and device-only Keychain item.
The fleet index lives in Application Support/RustCode/machines.json. Open
Machines and tap a computer to retry, manage trusted routes or forget it.
Forget clears the local pairing and drafts for that machine. Drafts stay in memory across reconnection, keyed by
gateway and thread registration. They do not survive app termination.

### Find computers with Connect

When Connect is configured on the service, open Machines and choose **Sign in
with GitHub**. Enter the displayed code on GitHub and return to RustCode.
Refresh Machines shows computers published under that account. Online status
comes from Connect and can differ from this device’s connection.

Tap **Connection** for a matching gateway ID to inspect its existing route
or retry when available. For a new computer, choose **Pair** and scan the
trusted computer’s QR code. Discovery grants no access to threads. Scanning
and pasting work without an account.

**Sign Out** removes the device-only Connect session and requests server
revocation. The app warns if revocation cannot be confirmed. Existing
pairings remain available. Use **Forget** to remove a pairing separately.

### Reach a server without your laptop

Pair the server itself, even if it already appears under **Shared through a
paired machine**. On a server enrolled in [RustCode Connect](../services/connect/README.md),
run `rc remote pair` and scan the private QR in **Machines → Add Machine**.
The server should appear under **Paired with this iPhone**. Leave **Preferred
Entry** on **Automatic**. The app tries direct routes before Connect and skips
phone-local loopback addresses when Connect is available. You can use cellular
with your laptop asleep while the server and its gateway stay online.

An existing signed pairing learns Connect on its next authenticated connection
when the gateway advertises it and no other relay is saved. Keep that pairing.
Both ends need builds with phone Connect support. If an older QR has no invite,
use a reachable direct address or generate a new QR on an updated gateway.

### Secure gateway URLs

A sealed QR can list `wss://gateway.example/ws` as its address or an alternate.
HTTPS spelling also opens WSS. Secure URLs accept root or `/ws`, default to port
443 and retain the path and TLS on reconnect. Use an explicit `/ws` for the public
gateway listener. User information, query strings and fragments are rejected.

URLSession checks the endpoint certificate with system trust and refuses
redirects. The phone still verifies the gateway Noise key and authenticates with
the paired device key inside the socket. Existing host and port records keep their
direct route. Scan a new QR to add a secure route to an older pairing.

## Use multiple entries

Keep your direct pairings and existing hub grants. Follow the
[peer enrollment and upgrade guide](../docs/remote/fleet-mesh.md) to add a
second trusted path. In Machines, check the entry ID before enabling
**Trust via** for a machine. **Preferred Entry** chooses a route when it is
available. **Automatic** favors direct connections.

Machines shows the active entry as **name via entry**. If an entry drops,
the app can reconnect through another authorized path. An offline machine
cannot accept a new thread. Check history before retrying an interrupted
action. Pull down to refresh threads or tap Retry in Machines.

## Threads and chat

Drag from the left edge of a conversation or tap the sidebar button to show
Threads. Tap the exposed chat or swipe left to return without leaving the
thread. Needs You stays above the collapsible projects. The filter menu
switches between Groups (default), Project folders, Projects and Recent. Filter by machine or
the current project, choose Compact rows, or put working threads at the top.
Manual honors saved folder positions. Activity prioritizes running threads.
Title and Last updated sort by name and newest activity respectively.
Loose threads appear below named folders. Idle threads move to Settled after
three days unless pinned, selected or awaiting review. Search includes delegated
threads. The phone does not read desktop-local visibility or idle preferences.
Live and saved threads appear together. The phone uses project names and
sidebar folders from the host when available. Tap Snoozed or Settled at the bottom
of Threads to expand or hide each list independently. Snoozed lists the next
thread due to wake first. Search shows matches even in collapsed lists. Counts reflect the pages loaded.
Collapsed folders and projects stay collapsed on this phone across launches.
Empty folders are hidden by default. Use Group and filter threads → Show empty folders to reveal them.
Tap the magnifying glass in Threads to search connected machines, including
settled threads. Scroll to the bottom for older results or pull down to refresh.

Chat follows new text and tool updates until you scroll up. Scroll back near
the bottom, tap Latest or send a message to resume following.

Tap the status under Threads to open Machines. It shows direct pairings and computers shared through a hub, including
offline members the hub reports. Desktop pairings alone don’t grant phone
access. A shared computer depends on its paired entry staying online.
After the first grant, open Missing a machine? and reconnect the paired entry
if offered. A subscribed entry refreshes its roster every 15 seconds.
For independent access, pair directly over a reachable route. Tap Add Machine
to scan or paste a pairing code. If you have no machines, the connection
screen opens directly.

Search the model picker by name, ID or harness. Recent shows up to five
available models from the selected machine’s loaded live and saved threads.
The desktop picker keeps its own local selection history.

The app opens on New Thread. To start another draft, tap New Thread in
the sidebar, or hold a project and
choose New Thread Here. Above the composer, select the machine, then
the project. Changing machines clears the folder and launch options.
The Project menu includes recent folders, All Projects grouped by computer,
Browse Folders and Enter Path. While offline, you can enter a path and write
a draft. Reconnect before creating the thread. Swipe down to dismiss the
keyboard. On machines with launch options, the first recent model is selected until you choose one. The phone remembers that choice separately for each machine.
Browse Folders shows the selected machine’s allowed
directories, including existing worktrees. A desktop hosting threads can accept
a harness and model ID. The picker groups models by harness, with recent
choices first. Updated gateways include their cached model lists. Older hosts supply choices through recent threads. The host
validates the selection. A headless gateway uses its default owner. Tap the arrow to create a
thread and send the prompt. Blank messages cannot start threads.
New Thread uses the connected machine’s effort levels and preferred effort
for each model. The desktop validates the selection during creation. Older
gateways without the catalog choose the effort themselves. Existing threads
show the current model and let the machine validate changes while idle.
When the gateway offers saved thread updates the sidebar merges changes
by ID on each connection, preserving loaded pages and their cursor.
Tap the combined model and effort label to show the slider over the composer.
The draft stays visible underneath the controls. Opening the keyboard follows
the latest message if you’re at the bottom and keeps your place in older messages.
Release to apply the nearest level. Tap outside to dismiss, or tap the title
above the slider for the model sheet. When the machine lists fewer than two
levels, the slider offers common levels to try. The first stop is Off when the machine
offers it, otherwise Low when available. A rejected change keeps the last confirmed settings.
Swipe a notice up or tap its close button to dismiss it.

Scheduled runs stay searchable and are hidden from the normal list unless selected or awaiting input. Updated desktops and gateways supply the machine icon and saved project artwork.
The RustCode logo or tinted initials appear when no artwork is available.

Hold an idle thread to pin, settle or reopen it when the gateway supports the
action. Rename on This Device sets a temporary sidebar label. Drag a project
onto another to place it before that project, or use Move to Top and Reset
Project Order. Order is local to this installation. The v1 client cannot move
threads between repositories, rename on the server or create a git worktree.

Tap plus for floating Photos, Recents and Files controls. Tap outside to close. Hold plus for the twelve latest accessible
photos. Close the full-width tray with the X. Recents requests Photos access and respects limited access. Browse works
without granting library access. Attach up to four images on supporting threads.
Only images in a submitted message are uploaded. During a turn,
Stop replaces Send in an empty composer. Type a follow-up to queue it or
switch to Steer for mid-turn input where offered. Scroll up to load earlier
messages automatically. Tap Latest or send a message to return to the bottom.
If delivery is uncertain, check the receipt before sending again.

Tap the ellipsis in the chat header to see the machine, project, branch,
model and activity details available for this thread. Tap a collapsed activity
row to reveal consecutive tools and thoughts. Expand individual calls to see their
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
Add `-empty` alongside it to start with no demo machines. Use
`-demo-offline` with `-demo` to simulate a connection timeout. No demo mode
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

## Low-resource verification

On Linux with Bun and a prebuilt rc on PATH, run `timeout 18 bun ios/check-gateway.ts`
from the repository root. This uses a temporary configuration, an ephemeral
loopback port, two Tokio workers and a 12-second child deadline. It exercises
ordinary v1 auth, reconnect, list operations and a rejected start. No agent
turn or production configuration is required. It checks the binary on PATH.

SwiftPM currently imports Apple CryptoKit and Security. The existing
[macOS CI jobs](../.github/workflows/ios-ci.yml) run the package tests, build
the iOS target and exercise the offline demo, including first-message
delivery. Run `swift test --package-path ios/RustCodeRemote --jobs 2` on macOS
and use the workflow’s Xcode commands for simulator reproduction. Check the
exported demo attachments, keyboard, VoiceOver, project drops, photo picker and
background recovery on iPhone before distribution. Signing and a two-machine
private-network check with a physical phone remain separate from simulator CI.

Harness marks reuse the desktop artwork and attribution in `apps/desktop/src/ui/HarnessIcon.tsx`. They identify their respective integrations.
