# Remote sessions

Share the RustCode app's threads with a paired device, watch them live and
continue them from there. A device can also start a new session, or reopen any
saved one, while the app is closed (see
[Sessions started from a device](remote/sessions-and-architecture.md#sessions-started-from-a-device)). macOS,
Linux and Windows; see [Windows](remote/sessions-and-architecture.md#windows) for what differs there.

Three pieces are involved:

- the **owner** of each session, which applies every command: the RustCode
  app, or `rc` for a session started while the app is closed. The standalone
  `rustcode` terminal harness is a separate product and shares nothing;
- the **remote gateway**, a small host process that pairs devices, keeps the
  list of shared sessions and routes each device command to the
  session's owner. It never runs agent turns;
- the **device** (the Expo phone app in the `rustcode-mobile` repository), which speaks the
  [remote protocol](remote-protocol/README.md) to the gateway over WebSocket.

The plan this implements is
[Live terminal sessions from an iOS client](architecture/mobile-remote-plan.md).
The older `rustcode serve` transport in [mobile.md](mobile.md) is separate and
unchanged.

> **Plain LAN traffic is not encrypted.** The gateway port answers its own TLS
> with a pinned certificate, and other computers (the desktop app and `rc
> machines`) use it on every route. The phone app does not yet: it speaks plain
> WebSocket, so on an ordinary LAN anyone on that network can read and alter
> its traffic, including your prompts and the session output. **NetBird is the
> recommended path for a phone**: its tunnel encrypts the traffic between
> phone and Mac. Use a plain LAN address only on a network you trust. Never
> forward the port to the internet. The threat model, what each route protects
> and how the certificate is pinned are in [remote-security.md](remote-security.md).

## Contents

- [RustCode Connect](remote/connect.md) — optional GitHub sign-in, discovery and publishing a computer

- [Quick start](#quick-start) — turning it on, QR pairing
- [Pairing, addresses, and access](remote/pairing-and-access.md) — [Automatic address selection](remote/pairing-and-access.md#automatic-address-selection), [In the desktop app](remote/pairing-and-access.md#in-the-desktop-app), [What a device can do](remote/pairing-and-access.md#what-a-device-can-do), [Approvals and trusted mode](remote/pairing-and-access.md#approvals-and-trusted-mode), [Gateway commands](remote/pairing-and-access.md#gateway-commands), [Addresses](remote/pairing-and-access.md#addresses), [Pairing](remote/pairing-and-access.md#pairing), [Connection requests](remote/pairing-and-access.md#connection-requests) and [Refused connections](remote/pairing-and-access.md#refused-connections)
- [Paired machines, SSH routes, and fleet](remote/machines.md) — [Machines](remote/machines.md#machines), [Images in remote threads](remote/machines.md#images-in-remote-threads), [Machine names and the fleet](remote/machines.md#machine-names-and-the-fleet), [Connect codes](remote/machines.md#connect-codes), [One command for a headless machine](remote/machines.md#one-command-for-a-headless-machine), [Connect over SSH](remote/machines.md#connect-over-ssh), [SSH routes](remote/machines.md#ssh-routes), [Mutual access](remote/machines.md#mutual-access) and [Revoking and stopping](remote/machines.md#revoking-and-stopping)
- [Device-started sessions, architecture, and limits](remote/sessions-and-architecture.md) — [Sessions started from a device](remote/sessions-and-architecture.md#sessions-started-from-a-device), [Reachable with the app closed](remote/sessions-and-architecture.md#reachable-with-the-app-closed), [Choosing the address a device dials](remote/sessions-and-architecture.md#choosing-the-address-a-device-dials), [Security posture](remote/sessions-and-architecture.md#security-posture), [How it holds together](remote/sessions-and-architecture.md#how-it-holds-together), [Limits](remote/sessions-and-architecture.md#limits) and [Windows](remote/sessions-and-architecture.md#windows)
- [The hub, the relay, and remaining gaps](remote/hub-and-relay.md) — [The hub](remote/hub-and-relay.md#the-hub), [The relay](remote/hub-and-relay.md#the-relay), [The hub's relay](remote/hub-and-relay.md#the-hubs-relay), [Not covered yet](remote/hub-and-relay.md#not-covered-yet) and [Desktop ACP channel](remote/hub-and-relay.md#desktop-acp-channel)

## Quick start

Connect the phone and Mac to the same trusted Wi-Fi or LAN. In the RustCode
app, open Settings › **Remote access** and press **Pair phone**. On a machine
without the app window, run `rc remote start` and `rc remote pair`.

The gateway starts automatically and chooses this machine's Wi-Fi or Ethernet
address, and shows it with a QR code. Open the phone app, tap **Scan QR**, and
scan it. Every thread on this machine appears in its list, and so does every
thread opened later. No IP address needs to be typed. Address and code are available
as a fallback when the camera cannot scan.

The QR uses the Mac's address, not the router's address or its public internet
IP. A public IP alone cannot route through your router to the Mac. For access
away from home, connect both devices to NetBird and set this machine's NetBird
address once in the user `config.toml`:

```toml
[remote]
bind = "100.92.13.44"      # this machine's NetBird address
# port = 17879             # optional
# advertise = "mac.netbird.cloud"   # optional: the name devices should dial
```

Alternatively, run `rc remote serve --bind 100.92.13.44` first. Obtain
the address with `netbird status`. Ordinary same-LAN pairing needs no config.

The gateway runs in the background when started from the app or by
`rc remote start`; output goes to `remote/gateway.log` in the configuration
directory. `rc remote stop` stops it.
