const assert = require("node:assert/strict");
const { generateKeyPairSync, sign, randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x, privateKey };
}

function fixture(t) {
  const owner = identity();
  const machine = randomBytes(16).toString("hex");
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: __dirname + "/worker.mjs",
    compatibilityDate: "2026-06-01",
    durableObjects: { RELAYS: { className: "MachineRelay", useSQLite: true } },
    bindings: { HOST_KEYS: { [machine]: owner.key } }
  }));
  t.after(() => runtime.dispose());
  async function dial(role, value, id = machine) {
    const header = role === "pipe" ? "X-RustCode-Pipe" : "X-RustCode-Key";
    return runtime.dispatchFetch("https://connect.example/v1/" + id + "/" + role, {
      headers: { Upgrade: "websocket", [header]: value }
    });
  }
  async function prove(role, user, signer = user) {
    const response = await dial(role, user.key);
    assert.equal(response.status, 101);
    const ws = response.webSocket;
    const first = receive(ws);
    ws.accept();
    const { challenge, relay_id } = JSON.parse(await first);
    const bytes = Buffer.from(["rustcode-relay-v1", role, relay_id, challenge, machine, ""].join("\0"));
    const signature = sign(null, bytes, signer.privateKey).toString("base64url");
    ws.send(JSON.stringify({ type: "prove", signature }));
    return ws;
  }
  return { dial, prove, owner };
}

async function receive(ws) {
  const [event] = await once(ws, "message");
  return event.data;
}

async function register(relay, keys) {
  const host = await relay.prove("member", relay.owner);
  assert.equal(JSON.parse(await receive(host)).type, "registered");
  const ready = receive(host);
  host.send(JSON.stringify({ type: "allowed_keys", keys }));
  assert.equal(JSON.parse(await ready).type, "registered");
  return host;
}

test("only registered machines and approved device keys can open a pipe", async t => {
  const relay = fixture(t);
  const user = identity();
  assert.equal((await relay.dial("member", user.key)).status, 403);
  assert.equal((await relay.dial("member", relay.owner.key, "0".repeat(32))).status, 403);
  assert.equal((await relay.dial("client", user.key)).status, 403);
  const host = await register(relay, [user.key]);
  assert.equal((await relay.dial("client", identity().key)).status, 403);
  const impostor = await relay.prove("client", user, identity());
  assert.equal((await once(impostor, "close"))[0].code, 1008);
  const open = receive(host);
  const client = await relay.prove("client", user);
  const { pipe } = JSON.parse(await open);
  const ready = receive(client);
  const { webSocket: upstream } = await relay.dial("pipe", pipe);
  upstream.accept();
  assert.equal(JSON.parse(await ready).type, "connected");
  assert.equal((await relay.dial("pipe", pipe)).status, 403);
  for (const [from, to] of [[client, upstream], [upstream, client]]) {
    const payload = randomBytes(65536);
    const received = receive(to);
    from.send(payload);
    assert.deepEqual(Buffer.from(await received), payload);
  }
  const ends = [once(client, "close"), once(upstream, "close")];
  host.send(JSON.stringify({ type: "allowed_keys", keys: [] }));
  await Promise.all(ends);
  assert.equal((await relay.dial("client", user.key)).status, 403);
});

test("a registered phone replaces its temporary invite on the same host", async t => {
  const relay = fixture(t);
  const invite = identity();
  const phone = identity();
  const host = await register(relay, [invite.key]);
  const pending = receive(host);
  const transient = await relay.prove("client", invite);
  assert.equal(JSON.parse(await pending).type, "open");
  const closed = once(transient, "close");
  const updated = receive(host);
  host.send(JSON.stringify({ type: "allowed_keys", keys: [phone.key] }));
  assert.equal(JSON.parse(await updated).type, "registered");
  await closed;
  assert.equal((await relay.dial("client", invite.key)).status, 403);
  const open = receive(host);
  const client = await relay.prove("client", phone);
  assert.equal(JSON.parse(await open).type, "open");
  client.close();
});

test("replacing a host cancels outstanding pipes and clears grants", async t => {
  const relay = fixture(t);
  const user = identity();
  const host = await register(relay, [user.key]);
  const open = receive(host);
  const client = await relay.prove("client", user);
  const { pipe } = JSON.parse(await open);
  const closed = once(client, "close");
  await register(relay, []);
  await closed;
  assert.equal((await relay.dial("pipe", pipe)).status, 403);
  assert.equal((await relay.dial("client", user.key)).status, 403);
});

test("unauthenticated requests fail closed and bad proofs cannot evict the host", async t => {
  const relay = fixture(t);
  const user = identity();
  const host = await register(relay, [user.key]);
  const impostor = await relay.prove("member", relay.owner, user);
  assert.equal((await once(impostor, "close"))[0].code, 1008);
  const pong = receive(host);
  host.send("ping");
  assert.equal(await pong, "pong");
  const open = receive(host);
  const client = await relay.prove("client", user);
  const { pipe } = JSON.parse(await open);
  const ready = receive(client);
  const { webSocket: upstream } = await relay.dial("pipe", pipe);
  upstream.accept();
  await ready;
  const data = receive(upstream);
  client.send(Buffer.from("frame"));
  await data;
  const response = receive(client);
  upstream.send(Buffer.from("reply"));
  await response;
  const closed = once(upstream, "close");
  client.send("forbidden plaintext control");
  await closed;
});

test("the inner TLS session verifies its gateway and carries application data", async t => {
  const { execFileSync } = require("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { Duplex } = require("node:stream");
  const tls = require("node:tls");
  const dir = mkdtempSync(tmpdir() + "/connect-tls-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=gateway.test", "-addext",
    "subjectAltName=DNS:gateway.test", "-keyout", "key.pem", "-out", "cert.pem"
  ], { cwd: dir, stdio: "ignore" });
  const cert = readFileSync(dir + "/cert.pem");
  const relay = fixture(t);
  const user = identity();
  const host = await register(relay, [user.key]);
  const open = receive(host);
  const client = await relay.prove("client", user);
  const { pipe } = JSON.parse(await open);
  const ready = receive(client);
  const { webSocket: upstream } = await relay.dial("pipe", pipe);
  upstream.accept();
  await ready;
  const payload = randomBytes(256);
  const wire = ws => {
    const stream = new Duplex({
      read() {},
      write(bytes, _, done) {
        assert.equal(bytes.includes(payload), false);
        ws.send(bytes);
        done();
      }
    });
    ws.addEventListener("message", event => stream.push(Buffer.from(event.data)));
    return stream;
  };
  const server = new tls.TLSSocket(wire(upstream), {
    isServer: true, secureContext: tls.createSecureContext({ cert, key: readFileSync(dir + "/key.pem") })
  });
  const connection = tls.connect({ socket: wire(client), ca: cert, servername: "gateway.test" });
  t.after(() => { server.destroy(); connection.destroy(); });
  await once(connection, "secureConnect");
  assert.equal(connection.authorized, true);
  const delivered = once(server, "data");
  connection.write(payload);
  assert.deepEqual((await delivered)[0], payload);
});
