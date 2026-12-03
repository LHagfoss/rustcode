# Remote sessions

Share a running terminal session with a paired device, watch it live and
continue it from there. A shared terminal session keeps running in its
terminal, which must stay open; the device is a remote control. A device can
also start a new session, or reopen any saved one, without a terminal (see
[Sessions started from a device](remote/sessions-and-architecture.md#sessions-started-from-a-device)). macOS,
Linux and Windows; see [Windows](remote/sessions-and-architecture.md#windows) for what differs there.

Three pieces are involved:

- each **terminal session**, which owns its session and applies every
  command;
- the **remote gateway**, a small host process that pairs devices, keeps the
  list of shared sessions and routes each device command to the terminal that
  owns the session. It never runs agent turns;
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

- [Quick start](#quick-start) — `/remote`, gateway startup, QR pairing
- [Pairing, addresses, and access](remote/pairing-and-access.md) — [Automatic address selection](remote/pairing-and-access.md#automatic-address-selection), [In the desktop app](remote/pairing-and-access.md#in-the-desktop-app), [In the terminal](remote/pairing-and-access.md#in-the-terminal), [Approvals and trusted mode](remote/pairing-and-access.md#approvals-and-trusted-mode), [Gateway commands](remote/pairing-and-access.md#gateway-commands), [Addresses](remote/pairing-and-access.md#addresses), [Pairing](remote/pairing-and-access.md#pairing), [Connection requests](remote/pairing-and-access.md#connection-requests) and [Refused connections](remote/pairing-and-access.md#refused-connections)
- [Paired machines, SSH routes, and fleet](remote/machines.md) — [Machines](remote/machines.md#machines), [Images in remote threads](remote/machines.md#images-in-remote-threads), [Machine names and the fleet](remote/machines.md#machine-names-and-the-fleet), [Connect codes](remote/machines.md#connect-codes), [One command for a headless machine](remote/machines.md#one-command-for-a-headless-machine), [Connect over SSH](remote/machines.md#connect-over-ssh), [SSH routes](remote/machines.md#ssh-routes), [Mutual access](remote/machines.md#mutual-access) and [Revoking and stopping](remote/machines.md#revoking-and-stopping)
- [Device-started sessions, architecture, and limits](remote/sessions-and-architecture.md) — [Sessions started from a device](remote/sessions-and-architecture.md#sessions-started-from-a-device), [Reachable with the app closed](remote/sessions-and-architecture.md#reachable-with-the-app-closed), [Choosing the address a device dials](remote/sessions-and-architecture.md#choosing-the-address-a-device-dials), [Security posture](remote/sessions-and-architecture.md#security-posture), [How it holds together](remote/sessions-and-architecture.md#how-it-holds-together), [Limits](remote/sessions-and-architecture.md#limits) and [Windows](remote/sessions-and-architecture.md#windows)
- [The hub, the relay, and remaining gaps](remote/hub-and-relay.md) — [The hub](remote/hub-and-relay.md#the-hub), [The relay](remote/hub-and-relay.md#the-relay), [The hub's relay](remote/hub-and-relay.md#the-hubs-relay), [Not covered yet](remote/hub-and-relay.md#not-covered-yet) and [Desktop ACP channel](remote/hub-and-relay.md#desktop-acp-channel)

## Quick start

Connect the phone and Mac to the same trusted Wi-Fi or LAN. In any terminal
session, run:

```text
/remote
```

The gateway starts automatically and chooses this machine's Wi-Fi or Ethernet
address. `/remote` shows its address and a QR code in a full-height panel. Open
the app, tap **Scan QR**, and scan it. Every session open in a terminal on
this machine appears in the app's session list, and so does every session
opened later: `/remote` switches remote access on for the machine, not for one
session. No IP address needs to be typed. Address and code are available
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

The gateway runs in the background when started by `/remote`; output goes to
`remote/gateway.log` in the configuration directory. It keeps running when the
terminal exits; `rc remote stop` stops it.
