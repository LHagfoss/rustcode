import { strict as assert } from "node:assert"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const binary = Bun.which("rc")
assert(binary, "Put the gateway build under test on PATH")
const home = await mkdtemp(join(tmpdir(), "rc-phone-"))
const gateway = spawn(binary, ["remote", "serve", "--bind", "127.0.0.1", "--port", "0"], {
  cwd: home,
  env: { HOME: home, RUSTCODE_CONFIG_DIR: home, XDG_CONFIG_HOME: home, PATH: "/usr/bin:/bin", TOKIO_WORKER_THREADS: "2" },
  stdio: ["ignore", "pipe", "ignore"],
})
const exit = once(gateway, "exit")
const deadline = setTimeout(() => gateway.kill("SIGKILL"), 12000)
const sockets: WebSocket[] = []

async function connect(address: string) {
  const ws = new WebSocket("ws://" + address, { headers: { Origin: "rustcode-mobile://app" } })
  sockets.push(ws)
  await Promise.race([once(ws, "open"), once(ws, "close").then(() => Promise.reject(Error("Upgrade refused")))])
  return async (frame: object) => {
    const next = new Promise<MessageEvent>((resolve, reject) => {
      ws.onmessage = resolve
      ws.onclose = () => reject(Error("Connection closed"))
    })
    ws.send(JSON.stringify({ protocol_version: 1, ...frame }))
    return JSON.parse((await next).data)
  }
}

try {
  let address = ""
  for await (const line of createInterface({ input: gateway.stdout })) {
    const match = /^listening on\s+(127\.0\.0\.1:\d+)$/.exec(line)
    if (match) {
      address = match[1]
      break
    }
  }
  assert(address, "Isolated loopback gateway failed to start")
  const unauthenticated = await connect(address)
  const denied = await unauthenticated({ type: "authenticate", device_id: "0000000000000000", token: "invalid" })
  assert.equal(denied.type, "error")
  const control = createConnection(join(home, "remote/control.sock"))
  const offer = once(control, "data")
  control.write('{"type":"pair"}\n')
  const { offer: { credential } } = JSON.parse((await offer)[0].toString())
  control.destroy()
  const send = await connect(address)
  const paired = await send({ type: "pair", method: "credential", secret: credential, device_name: "Smoke" })
  assert.equal(paired.type, "paired")
  const again = await connect(address)
  assert.equal((await again({ type: "authenticate", device_id: paired.device_id, token: paired.token })).type, "authenticated")
  for (const [type, expected] of [["list_sessions", "sessions"], ["list_projects", "projects"], ["list_saved_sessions", "saved_sessions"]]) {
    const frame = await again({ request_id: type, operation: { type, limit: 10 } })
    assert.equal(frame.request_id, type)
    assert.equal(frame.result?.type, expected)
  }
  const rejected = await again({ request_id: "missing", operation: { type: "create_session", path: join(home, "missing") } })
  assert.equal(rejected.receipt, "rejected")
  console.log("Loopback gateway passed auth, pairing, reconnect, threads, projects, saved threads and refused creation.")
} finally {
  for (const ws of sockets) ws.close()
  gateway.kill()
  await exit
  clearTimeout(deadline)
  await rm(home, { recursive: true, force: true })
}
