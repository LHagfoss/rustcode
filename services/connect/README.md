# RustCode Connect private pilot

This Worker connects devices without hosting an Internet
listener on the gateway or running a VPS. A Cloudflare Durable Object per
gateway matches outbound WebSockets. The service sees machine IDs, public
keys, network metadata, timing and volume. The desktop and CLI still verify
the gateway's pinned TLS certificate inside the pipe. The Swift app verifies the pinned
gateway and seals its messages inside the pipe. Cloudflare cannot authenticate as a paired device
using a captured proof.

## Enable and revoke

1. On the host, start remote access and run `rc machines relay connect`.
   This opts in to contacting connect.rustcode.download. An existing relay
   is left alone. Check `rc machines relay status --json` for the gateway ID
   and public relay key. Configured does not guarantee registration.
2. The operator verifies the requester and adds the single gateway ID and
   relay public key to the pilot allowlist. No private key, connect code or
   token should be sent to the operator.
3. For an iPhone, run `rc remote pair` on the registered gateway and scan
   the private QR in **Machines → Add Machine**. A current phone and gateway
   can pair through Connect even with a loopback-only gateway. The temporary
   invite occupies one of the 64 device slots until the QR is consumed,
   replaced or expires. The device list refresh can take five seconds.
   For a computer, pair directly once, or reconnect an existing paired computer over a
   working route. The host advertises Connect after registration. Confirm
   `rc machines route list <machine>` includes the Connect route before
   leaving the network. The remote gateway has to remain online. A previous
   client that cannot use this route still needs its previous route.
4. To revoke a device, revoke its pairing at the gateway, which refuses it
   at once. The host withdraws its grant here one second later. To stop hosting, run `rc machines relay leave`
   and remove the allowlist entry. Leaving deletes the registration key.
   On a client, turn the route off in Settings → Machines → Routes.

## Operations

Use Node 22 and Wrangler 4. Run `node --test relay.test.cjs` with
`miniflare@5.20261019.2-beta` available and OpenSSL on PATH. The tests use
temporary identities and an isolated local Cloudflare runtime. Run
`wrangler deploy --dry-run` before deployment.

Deploy the checked-in config only to the account that owns rustcode.download.
Set the Worker variable `HOST_KEYS` as a JSON object mapping 32-character
lowercase hex gateway IDs to base64url Ed25519 public keys. Keep the mapping
out of git and preserve it on later deployments with `wrangler deploy --keep-vars`.
Without account enrollment, missing or empty mappings refuse every connection. No workers.dev or preview
URL is needed. To roll back, remove this Worker's custom domain and disable
the Worker. Direct routes and self-hosted relays work independently.

Each host has at most 64 device grants, 32 client pipes and eight pending
handshakes. Handshakes expire after ten seconds. Registration replacement
closes old pipes. Data frames are binary, up to 64 KiB. No transcript or
device credential is stored. Hibernation keeps socket roles and pending
challenges in attachments. Control heartbeats use automatic replies.

Cloudflare free quotas are account-wide and can be exhausted. A public
rollout requires enrollment, abuse controls and a capacity review. See
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Optional account enrollment

Keep the v2 SQLite migration and both Durable Object bindings even for
pilot-only deployments. Accounts are off by default. To opt in, register a
dedicated GitHub OAuth App with Device Flow enabled. Set Worker variables
`GITHUB_CLIENT_ID` to its public client ID and `ACCOUNTS_ENABLED` to the
string `true`. Preserve existing `HOST_KEYS`. Pilot IDs take precedence.
Use separate IDs for account enrollment. Never configure a client secret.
Check the migration and bindings with the dry run above before rollout.

Native clients send HTTPS JSON POSTs under `/v2/` without query strings or
browser origin headers. Start with `login` and an empty object, then poll
`token` with the returned opaque device_code at the advertised interval.
Enter only a code from your own client at https://github.com/login/device.
Never approve a code sent by another person. The Worker requests no scopes
and uses the GitHub access token only to read the numeric account ID and
login. Pending provider codes expire within 30 minutes. Expired records
are purged on subsequent requests. Keep request bodies, authorization
headers and provider responses out of logs.

Use the returned RustCode bearer token for `machines`, `publish`,
`unpublish` and `logout`. Sessions expire after 30 days and are stored
as hashes. Logout revokes just that session. GitHub account changes do
not revoke existing sessions. Enrollment persists independently, keyed
by numeric GitHub ID. The directory stores gateway IDs, public keys and
names. Online means a host proved its key. Discovery grants no access.
Pair devices explicitly as before. Unpublish before leaving or rotating
a host key. Retry unpublish after a service error to finish closing sockets.
Removing a listing does not revoke direct pairings.

The single directory is for limited rollout. Each account can list 16
machines. Per minute it accepts 120 requests per IP and 1,200 total,
including up to five login starts per IP and 30 total. Apply edge rate
limits before wider exposure. Set ACCOUNTS_ENABLED to false to stop new
account requests and dynamic registrations. Existing sockets may remain
open, so unpublish hosts before planned shutdown. Disabling preserves
stored records and unexpired sessions.
