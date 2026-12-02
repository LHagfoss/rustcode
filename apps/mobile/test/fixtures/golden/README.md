# Remote protocol golden frames

These are copies of the RustCode remote protocol's golden frames, which the
RustCode repository generates from its Rust types and verifies on every test
run.

- Source: `/Users/lagos/code/rustcode/docs/remote-protocol/v1/golden/`
- Source revision: `2fbd974e609d11d9f02b12a1026daf1b2b5c0b2b`
- Contract: `/Users/lagos/code/rustcode/docs/remote-protocol/README.md`

`frames/` and `handshake/responses/` are host → client frames, and
`handshake/requests/` are the first frames a client sends. `requests/` are
later client → host frames. The frame files use the protocol's v1 **session**
names; this client's decoders accept both those and the **thread** names it asks
for in its handshake, which is what the tests check.

The usage, host-settings and pin/settle frames (`response_usage`,
`response_settings`, `response_thread_pinned`, `response_thread_settled`, and
their request files) were added from revision `9dba6a9baeb95525c9e92bb44a808779f7de1fb6`
(RustCode PR #3366). `handshake/pairing_qr.json` and its copy `pairing_qr.json`
(with `alternates` and `sealed_key`) are from revision
`7d66dd02d6c109981ab54923628c6099e3f82ef5` (RustCode PR #4604). The device-key
frames (`handshake/requests/describe.json`, `authenticate_register_key.json`,
`authenticate_signed.json`, and `handshake/responses/described.json`,
`authenticated_key_registered.json`, `error_key_required.json`) are from
revision `151161325` (RustCode PR #4609). The rest of the copy is from the
revision above.

Refresh them after an intended protocol change:

```sh
rm -rf test/fixtures/golden
mkdir -p test/fixtures/golden
cp -R /Users/lagos/code/rustcode/docs/remote-protocol/v1/golden/. test/fixtures/golden/
```

Nothing in the app imports these files; only the tests read them.
