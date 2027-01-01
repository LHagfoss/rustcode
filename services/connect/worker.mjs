import { DurableObject } from "cloudflare:workers";

import { accountRequest, directory, enabled } from "./accounts.mjs";
export { Accounts } from "./accounts.mjs";

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const deadline = 10000;
const reject = (status = 403) => new Response(null, { status });
const frame = (type, fields = {}) => JSON.stringify({ type, ...fields });

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

async function validProof(state, signature) {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", decode(state.key), "Ed25519", false, ["verify"]);
  const bytes = new TextEncoder().encode([
    "rustcode-relay-v1", state.role, state.relay, state.challenge, state.machine, ""
  ].join("\0"));
  return crypto.subtle.verify("Ed25519", key, decode(signature), bytes);
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v2/")) return accountRequest(request, env, url);
    const match = /^\/v1\/([a-f0-9]{32})\/(member|client|pipe)$/.exec(url.pathname);
    if (!match || url.search || request.method !== "GET") return reject(404);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return reject(426);
    if (request.headers.has("Origin") || url.protocol !== "https:") return reject();
    const [, machine, role] = match;
    const owner = env.HOST_KEYS?.[machine];
    if (owner === undefined ? !enabled(env) : typeof owner !== "string" || !keyPattern.test(owner)) return reject();
    const key = request.headers.get("X-RustCode-Key");
    if (role === "member" && owner !== undefined && key !== owner) return reject();
    if (role !== "pipe" && (!key || !keyPattern.test(key))) return reject();
    return env.RELAYS.getByName(machine).fetch(request);
  }
};

export class MachineRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  online() {
    return !!this.find("host");
  }

  disconnectAll() {
    for (const ws of this.sockets()) ws.close(1008, "Access ended");
  }

  sockets() {
    return this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN);
  }

  find(phase, pipe) {
    return this.sockets().find(ws => {
      const state = ws.deserializeAttachment();
      return state.phase === phase && state.pipe === pipe;
    });
  }

  allowed(key) {
    return this.find("host")?.deserializeAttachment().keys.includes(key);
  }

  async fetch(request) {
    const [, version, machine, role] = new URL(request.url).pathname.split("/");
    if (version !== "v1" || !["member", "client", "pipe"].includes(role)) return reject();
    const key = request.headers.get("X-RustCode-Key");
    if (role === "member" && !this.env.HOST_KEYS?.[machine] &&
        !await directory(this.env).matches(machine, key)) return reject();
    const { 0: client, 1: server } = new WebSocketPair();
    if (role === "pipe") {
      const pipe = request.headers.get("X-RustCode-Pipe");
      if (!pipe || pipe.length !== 36) return reject();
      const waiting = this.find("waiting", pipe);
      const state = waiting?.deserializeAttachment();
      if (!state || state.until <= Date.now() || !this.allowed(state.key)) return reject();
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ phase: "upstream", pipe });
      waiting.serializeAttachment({ phase: "downstream", pipe, key: state.key });
      waiting.send(frame("connected"));
    } else {
      if (role === "client" && !this.allowed(key)) return reject();
      const sockets = this.sockets();
      const states = sockets.map(ws => ws.deserializeAttachment());
      const devices = states.filter(s => s.phase === "downstream" || (s.until && s.role !== "member"));
      if ((role === "client" && devices.length >= 32) || states.filter(s => s.until).length >= 8) {
        return reject(429);
      }
      const relay = this.ctx.id.toString();
      const challenge = crypto.randomUUID();
      const until = Date.now() + deadline;
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ phase: "prove", machine, key, role, challenge, relay, until });
      server.send(frame("challenge", { challenge, relay_id: relay }));
      await this.schedule();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async schedule() {
    const expiries = this.sockets().map(ws => ws.deserializeAttachment().until).filter(Boolean);
    if (expiries.length) await this.ctx.storage.setAlarm(Math.min(...expiries));
  }

  async alarm() {
    for (const ws of this.sockets()) {
      if (ws.deserializeAttachment().until <= Date.now()) ws.close(1008, "Expired");
    }
    await this.schedule();
  }

  async webSocketMessage(ws, message) {
    try {
      const state = ws.deserializeAttachment();
      if (state.pipe && state.phase !== "waiting") {
        if (!(message instanceof ArrayBuffer) || !message.byteLength || message.byteLength > 65536) {
          throw new Error();
        }
        const target = state.phase === "upstream" ? "downstream" : "upstream";
        this.find(target, state.pipe).send(message);
        return;
      }
      if (typeof message !== "string" || message.length > 4096) throw new Error();
      const data = JSON.parse(message);
      if (state.phase === "host" && data.type === "allowed_keys") {
        if (!Array.isArray(data.keys) || data.keys.length > 64 ||
            !data.keys.every(key => typeof key === "string" && keyPattern.test(key))) throw new Error();
        ws.serializeAttachment({ phase: "host", keys: data.keys });
        this.revoke(data.keys);
        ws.send(frame("registered", { relay_id: this.ctx.id.toString() }));
        return;
      }
      if (state.phase !== "prove" || data.type !== "prove") throw new Error();
      ws.serializeAttachment({ phase: "checking", until: state.until });
      if (!await validProof(state, data.signature) || state.until <= Date.now() ||
          ws.readyState !== WebSocket.OPEN) throw new Error();
      if (state.role === "member") {
        if (!this.env.HOST_KEYS?.[state.machine] &&
            (!await directory(this.env).matches(state.machine, state.key) ||
             ws.readyState !== WebSocket.OPEN || state.until <= Date.now())) throw new Error();
        this.find("host")?.close(1000, "Reconnected");
        this.revoke([]);
        ws.serializeAttachment({ phase: "host", keys: [] });
        ws.send(frame("registered", { relay_id: state.relay }));
      } else {
        if (!this.allowed(state.key)) throw new Error();
        const pipe = crypto.randomUUID();
        ws.serializeAttachment({ phase: "waiting", pipe, key: state.key, until: state.until });
        this.find("host").send(frame("open", { pipe }));
      }
    } catch {
      this.disconnect(ws);
      ws.close(1008, "Rejected");
    }
  }

  revoke(keys) {
    for (const ws of this.sockets()) {
      const state = ws.deserializeAttachment();
      if (state.pipe && state.key && !keys.includes(state.key)) {
        ws.close(1008, "Access ended");
        this.find("upstream", state.pipe)?.close(1008, "Access ended");
      }
    }
  }

  disconnect(ws) {
    const { phase, pipe } = ws.deserializeAttachment();
    if (phase === "host" && !this.find("host")) this.revoke([]);
    if (pipe) {
      this.find(phase === "upstream" ? "downstream" : "upstream", pipe)?.close(1000, "Disconnected");
    }
  }

  webSocketClose(ws) {
    this.disconnect(ws);
  }

  webSocketError(ws) {
    this.disconnect(ws);
  }
}
