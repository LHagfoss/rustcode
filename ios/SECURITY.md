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
Direct alternatives and an optional QR- or authenticated-gateway-provided blind relay
may be tried with bounded staggered concurrency on transport/reachability stalls only.
Any identity, pin, authorization, protocol, expiry, or rate-limit rejection immediately
aborts the attempt with no fallback and no plaintext downgrade. The Swift client uses
key authentication without token rotation. Internal transport injection without
protection is for scripted tests only.

Run `swift test --package-path ios/RustCodeRemote` on macOS 15+.
GatewaySecurityTests uses the cacophony vector from the Rust gateway and
a separate scripted transcript using X25519 private inputs of 32 repeated
bytes (static 1, initiator 2, responder 3) with the gateway prologue.
These tests do not exercise a live gateway or iPhone network policies.

## RustCode Connect

Only `rustcode-connect://connect.rustcode.download` selects the hosted relay.
The phone uses system-trusted WSS without redirects. During first pairing,
a short-lived QR invite authenticates the pipe. The phone pins the gateway
and completes the same sealed handshake as on LAN before sending the QR
credential. Reconnect uses the phone's registered Keychain key. Keep the
whole QR private. Neither the invite seed nor the credential goes to the
Worker. See the [wire format](../docs/remote-protocol/README.md#rustcode-connect-pilot).

## Fleet enrollment

For multiple entries, independent phone links and rollback, follow the
[peer route guide](../docs/remote/fleet-mesh.md). The same trust boundary
applies to each enrolled entry. The following instructions cover existing
hub deployments.

### Hub grants

Use this only with a server you trust to see and act on the routed thread
traffic. The phone pins and authenticates the hub. Each member dials the hub
over its own pinned TLS connection. The hub terminates both encrypted hops
and can assert the enrolled phone identity to the member. A compromised hub
could exercise that grant. Use a direct pairing for machines outside that
trust boundary. An ordinary blind relay cannot grant fleet access.

1. Use matching gateway and phone builds. On the server check `rc remote status`.
   Confirm the advertised private network address is reachable from the phone
   and members, typically on TCP 17879. Limit access to the authorized
   peers. Keep the daemon private. If setting up a new gateway, use
   `rc remote serve --bind <private-VPN-IP>` to select and save the listener
   and `rc remote start` for background operation. Review an existing listener
   before changing it. Enable the role with `rc machines hub on`.
2. Run `rc remote pair` there and scan the private QR under Machines on the
   phone. Choose the server for server-local work. No member grant is needed.
3. On a member, start its gateway first so it has its durable gateway ID.
   Check `rc machines list` for the server. Reuse an existing pinned pairing
   in that direction. If missing, use the normal machine pairing and verify
   the server identity before accepting. A pairing from server to laptop
   alone does not provide the outbound link. Check `rc machines hub status`
   before joining. For a new member, use
   `rc machines hub join <server-ID> --access threads --ask true` only after
   approving that scope. Do not silently widen read-only access. Confirm the
   member appears online on the server. A report from another peer is insufficient.
4. Read the gateway ID from `rc remote status` on each host. On the server,
   identify the exact device IDs for the member connection and the signed
   phone pairing with `rc remote devices --json`. Verify them with the owner.
   On **both** hosts add the same entry in `remote/mobile.json` under the
   active RustCode config directory. Keep the directory private, use a regular
   owner-only file (0600 on Unix) and preserve any existing entries.

```json
[
  {
    "hub": "<server gateway ID>",
    "member": "<member gateway ID>",
    "link": "<member device ID on server>",
    "phone": "<phone device ID on server>"
  }
]
```

This separately grants interactive thread access, including messages, file
content, image uploads, session commands, answers and approval decisions.
Normal session and tool approvals remain in force. The outside-agent ask
setting governs outside-agent calls. It does not add a second prompt for
interactive phone actions. The member requires at least threads access, a
pinned hub link and an exact grant. The stream excludes ACP, settings
administration and machine management. No phone secret is copied to members.

Remove the entry on either host to withdraw access. Requests recheck grants,
and idle links recheck periodically. For a lost phone, promptly revoke its
device ID with `rc remote revoke <phone-ID>` on the hub and on any separately
paired hosts. Forget in the app only removes the local credential. Pairing
again with a new device ID requires a new grant. Leave a hub with
`rc machines hub leave` only if all its services should stop on this member.
