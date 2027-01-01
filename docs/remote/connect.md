# RustCode Connect

Connect is optional and requires the hosted service to enable account sign-in.
You can still [pair directly](pairing-and-access.md) or use a
[self-hosted relay](hub-and-relay.md) without an account. Publishing refuses
to replace a self-hosted relay.

## From the desktop

1. On the host, open **Machines → Share this computer** and choose
   **Sign in with GitHub**. Enter the displayed code at GitHub. Give this
   computer a recognizable name and confirm **Enable Connect**. The host
   must be awake with remote access running. Refresh to check that it is online.
2. On the other desktop, open **Machines → Add machine → Connect** and
   sign in with the same account. The roster lists the other computers you
   published. Being listed does not grant access to threads.
3. For first access, choose **Invite computer → Create code → Copy link**
   on the host. Send the link privately. Select **Pair** on the receiving
   computer and paste the full link. The app checks the selected gateway
   before redeeming the invitation. Existing paired computers can learn
   Connect over a working connection without pairing again.
4. To use a phone, choose **Pair phone** on the host. In the native iPhone
   app, open **Machines** and scan the private QR code. You can also sign in
   there to see which computers are published. Use a fresh QR if the first
   one was created before the host registered with Connect.

**Remove** in the account section ends that computer’s Connect publication.
**Sign out** ends this client’s account session. To revoke a device’s actual
access, use **Remote access → Paired devices** on the host.

## From a terminal or headless machine

Run these commands as the user who runs RustCode on the machine you want to share.

1. Run `rc connect login`. Open the GitHub device page on any trusted browser,
   enter the displayed code and approve the sign-in. Only approve a code you
   just requested. The terminal waits until approval or expiry.
2. Run `rc connect status` to check the account and list its machines.
   Signing in alone neither starts remote access nor publishes this machine.
3. For an always-on headless host, run `rc up` and follow its prompts to
   start the server and gateway. Keep any pairing code private.
4. Run `rc connect publish --name "Office PC"` only if you want to enable
   remote access. This starts the gateway if necessary and sends the machine
   name, stable gateway ID and relay public key to Connect. The service can
   see the account, online state and traffic metadata. A running gateway
   looks for the registration every five seconds and needs no restart, so
   `rc connect status` can show the machine offline for a few seconds.
5. [Pair each device](pairing-and-access.md) before accessing threads.
   Discovery alone grants no access. The relay forwards encrypted traffic.

## Remove access

Use `rc connect unpublish --gateway-id ID` with the ID from status to remove
a listing. For this machine it also disconnects the Connect relay, even if
the server request fails. Retry after reconnecting to confirm removal.
Removing another machine cannot edit its local settings.

Unpublish before `rc connect logout` if you want the listing removed.
Logout clears local sign-in and pending approval, preserves existing relay registrations
and attempts server revocation. A revocation
error means the server session may still be valid. Sign in again to check
the roster. Neither action revokes existing pairings or stops the gateway.
Use `rc remote stop` to stop remote access, including after a failed publish.

## Desktop integration

All commands accept `--json`. Use `rc connect login --start --json` to get
`verification_uri`, `user_code`, `expires_in` and `interval` (times in seconds).
After the interval, run `rc connect login --poll --user-code CODE --json`
with that displayed code. Repeat only while `pending` is true, respecting
the returned interval. Success returns `login`. A new start replaces the
previous challenge. Errors exit nonzero with a diagnostic on stderr.

Status, publish and unpublish return `login`, `machines` and a nullable
`local_gateway_id`. Signed-out status has a null login and empty roster.
The CLI keeps the device secret and opaque RustCode session in private files
under `connect-v2` in the configuration directory. It stores no GitHub credentials.
