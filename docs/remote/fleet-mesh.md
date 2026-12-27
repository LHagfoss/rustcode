# Reach a machine through another peer

A machine keeps its own identity, threads, files and approvals. If your laptop
can reach your desktop through either of two paired machines, losing one entry
leaves the other path available. If the desktop itself sleeps, it cannot run
a command. RustCode never elects a replacement executor or copies work to a
different machine. You can use an always-on server as one peer. No particular
server, VPN, new port or background service is required.

## Upgrade in any order

- Keep your existing machine registry, credentials, phone pairings, device IDs,
  TLS pins, permissions and settings. There is no import, rewrite or one-time
  migration to rerun. Restart upgraded gateways and reconnect clients.
  If a headless client can reach an address but cannot open its credential
  store, [verify the initiating service’s backend](machines.md#headless-mcp-reads-from-a-paired-computer)
  before changing routes or pairing again. No store switches automatically.
- The desktop and CLI discover routes to **saved destinations** on demand.
  They try the existing addresses, SSH and relay options as before. After a
  transport failure they ask eligible paired entries about that exact ID.
  The client, entry and destination must all support forwarding. Old peers
  can still use their existing routes. A refusal from the target stops the
  attempt. A route cannot repair a revoked device or a changed pin.
- Existing hub membership and matching grants in `remote/mobile.json` keep
  working with the original sealed phone protocol. A new phone can use
  several such entries. An older fleet client sees the same protocol from
  new entries but may list the same member under each entry separately.
  Older gateways ignore the extra files. Use the updated phone for automatic
  selection. Updating grants never changes another pairing.
- Existing hosted agent permissions, web access, mailbox, relay registration
  and hub roles stay on the machines that own them. Losing the machine
  hosting a web page or account interrupts that service. A phone or desktop
  using another path can still reach online machines. No credentials, queued
  calls, hosted sessions or admin roles migrate between peers.

## Desktop and CLI

Choose a saved peer with `rc machines hub prefer <machine>` on the client.
Use `rc machines hub prefer auto` to restore direct-first routing. This applies
on the next connection, including desktop reconnects. A missing preference
falls through to automatic routing. Inspect `rc machines hub status --json`.
A successful forwarded connection reports `via <peer> (<id>)`. The desktop
reconnects when the path drops. A CLI command in flight can fail. Check the
target's state before repeating an operation.

For A to use B to reach C, A needs signed, pinned pairings to B and C, full
machine access at B, and its own permission at C. B must have a signed,
pinned pairing and a usable gateway address for C. Reconnect directly once
to finish normal key registration for older pairs. Verify an unexpected
identity change with the owner before repairing the affected pairing.
Paused machines and disabled routes are skipped. The entry accepts a saved
machine ID, never a caller-selected address. It opens pinned TLS with the
mesh protocol and passes encrypted bytes. A verifies C's certificate and ID,
then signs C's fresh challenge. B receives no C credential. C authorizes
the original device as usual.

There is one forwarding hop. No peer publishes a transitive address book.
After any preferred attempt, up to six recently used entries are tried,
three at a time, within the normal route timeout (five seconds by default).
Each entry tries up to six direct addresses, three at a time within four
seconds. There are at most 16 concurrent pipes per process. A busy peer or
an old endpoint may leave a machine unreachable. A longer chain needs a
closer paired entry. A lost connection discards its path.

## Add a phone path only when needed

In **Machines**, keep each direct pairing. To add a missing entry, scan its
private `rc remote pair` QR with **Add Machine**. Each entry has its own
device-only Keychain item with its addresses, pin and signing key. Never send
a QR, token or private key to another peer. Pairing alone permits the normal
local phone operations on that entry.

For interactive access through an entry, first check for an existing
[hub grant](../../ios/SECURITY.md#fleet-enrollment). If it works, keep it.
For an additional path without any hub role, use two upgraded gateways.
**Only enroll an entry you trust to read messages and exercise the phone's
interactive permissions, including answers and approval decisions.** The
entry terminates the two encrypted connections and can assert this phone's
identity. A direct pairing avoids that trust. Normal tool approvals still
apply. This grant excludes hosted calls, arbitrary ACP and administration.

1. On the destination (member), check `rc machines list` for the entry.
   Reuse its active signed, pinned pairing or pair in that direction after
   verifying the entry. The member's gateway should already have its durable ID.
2. On each host check `rc remote status` for its gateway ID. On the entry,
   use `rc remote devices --json` to verify the exact member link device and
   signed phone device with their owner. Names alone are insufficient.
3. Run the same command on both endpoints with those four IDs in order.
   Repeating it keeps one grant. Repeat only for other approved paths.

```sh
rc machines hub mobile <entry-gateway-id> <member-gateway-id> <link-device-id-on-entry> <phone-device-id-on-entry>
```

The member maintains an independent outbound link to each enrolled entry.
Allow a link refresh and reopen the phone app to pick up a newly advertised
fleet. The roster refreshes every 15 seconds. A disconnect or three missed
updates invalidates that entry. A roster alone cannot substitute for a direct
pairing or take over another entry's thread. In **Machines**, verify the
entry ID and enable **Trust via** to combine overlapping paths. This consent
is stored with the entry in Keychain. Set **Preferred Entry** or leave
**Automatic** selected. A preference never grants access.

An online member appears once, with the current entry name when routed.
The app reconnects and subscribes again on an eligible path. It keeps the
selected destination, thread registration and in-memory drafts across path
changes. It never submits a pending mutation on another path. A lost response
may mean the operation succeeded. Check history or the project before
retrying. An offline row has no usable authorized path. Use **Retry** after
repairing connectivity. Quitting the app clears in-memory drafts.

## Withdraw access, repair or roll back

- Turn off **Trust via** to stop combining a path on this phone. To revoke the
  underlying grant, repeat the four-ID command with `--remove` on either end,
  then remove the other copy. Requests and periodic checks enforce removal.
  Legacy grants and new grants are independent. Remove any matching legacy
  entry in `remote/mobile.json` separately. Leaving or disabling a hub does
  not remove independent phone links.
- For a lost phone, run `rc remote revoke <phone-device-id>` on **each**
  paired entry and directly paired machine. **Forget** clears the local
  credential only. Pairing again gives a new device ID requiring new grants.
- New grants are private in `remote/mobile-peers.json`. If unreadable or
  malformed they are ignored for routing and edits report an error. Restore
  a known-good private file or repair the permissions before editing. Review
  `mobile_routes` in `rc machines hub status --json` on both hosts.
- To downgrade, remove unwanted grants first. Older binaries ignore the
  additional grants and `machines/preferred-peer.json`. Existing hub and
  direct routes remain available. Retained grants become active again on
  re-upgrade if both sides still authorize them. The phone's original
  `machines.json` index is unchanged. Its optional `machines.json.entry`
  stores only a local account ID. An older app rewriting a Keychain item
  can drop optional route consent. Verify overlapping routes again after
  re-upgrading. No restore from a credential export is needed.
