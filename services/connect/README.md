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
4. To revoke a device, revoke its pairing at the gateway. The host refreshes
   its grants every five seconds. To stop hosting, run `rc machines relay leave`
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
Missing or empty mappings refuse every connection. No workers.dev or preview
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
