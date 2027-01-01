import { DurableObject } from "cloudflare:workers";

const routes = ["login", "token", "machines", "publish", "unpublish", "logout"];
const handle = () => crypto.randomUUID() + crypto.randomUUID();
const validHandle = value => typeof value === "string" && /^[a-f0-9-]{72}$/.test(value);
const failure = (status, error) => ({ status, body: { error } });
const denied = () => failure(401, "Sign in again.");
const unavailable = () => failure(503, "Connect sign-in unavailable. Try again later.");
const invalid = () => failure(400, "Invalid Connect request.");
const limited = () => failure(429, "Too many requests. Try again later.");

export const enabled = env => env.ACCOUNTS_ENABLED === "true" &&
  typeof env.GITHUB_CLIENT_ID === "string" && /^[a-zA-Z0-9]{10,64}$/.test(env.GITHUB_CLIENT_ID);
export const directory = env => env.ACCOUNTS.getByName("github");

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
}

async function route(request, env, url) {
  const action = url.pathname.slice(4);
  if (!routes.includes(action) || !enabled(env)) return failure(404, "Connect accounts disabled.");
  if (request.method !== "POST" || url.search || url.protocol !== "https:" ||
      request.headers.has("Origin") || request.headers.has("Sec-Fetch-Site") ||
      !/^application\/json(?:\s*;.*)?$/i.test(request.headers.get("Content-Type") || "")) return invalid();
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  const bytes = new Uint8Array(2048);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) return invalid();
    bytes.set(value, length);
    length += value.length;
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
  } catch {
    return invalid();
  }
  const fields = { token: "device_code", publish: "gateway_id,name,public_key", unpublish: "gateway_id" };
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).sort().join() !== (fields[action] ?? "") || Object.hasOwn(body, "")) return invalid();
  const auth = request.headers.get("Authorization");
  const token = auth?.match(/^Bearer (.+)$/i)?.[1];
  if (action === "login" || action === "token") {
    if (auth || (action === "token" && !validHandle(body.device_code))) return invalid();
  } else if (!validHandle(token)) return denied();
  const ip = await digest(request.headers.get("CF-Connecting-IP") || "unknown");
  return directory(env).execute(action, body, token, ip);
}

export async function accountRequest(request, env, url) {
  const result = await route(request, env, url).catch(unavailable);
  return Response.json(result.body, { status: result.status ?? 200, headers: { "Cache-Control": "no-store" } });
}

async function github(path, options) {
  const response = await fetch("https://" + path, {
    ...options, redirect: "manual", signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json", "User-Agent": "RustCode-Connect", ...options.headers }
  });
  if (!response.ok) throw new Error("Provider unavailable");
  return response.json();
}

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, client TEXT, uid INTEGER, login TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS devices(hash TEXT PRIMARY KEY, client TEXT, code TEXT, interval INTEGER, next INTEGER, expires INTEGER);
      CREATE TABLE IF NOT EXISTS limits(bucket TEXT PRIMARY KEY, hits INTEGER, expires INTEGER);
      CREATE TABLE IF NOT EXISTS machines(gateway_id TEXT PRIMARY KEY, uid INTEGER, public_key TEXT UNIQUE, name TEXT, removing INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS by_owner ON machines(uid);
      CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
      CREATE INDEX IF NOT EXISTS device_expiry ON devices(expires);
      CREATE INDEX IF NOT EXISTS limit_expiry ON limits(expires);
    `);
  }

  first(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  allow(bucket, max, now) {
    return this.first(`INSERT INTO limits VALUES (?,1,?) ON CONFLICT(bucket)
      DO UPDATE SET hits=hits+1 RETURNING hits`, bucket, now + 60000).hits <= max;
  }

  matches(id, key) {
    return enabled(this.env) && !!this.first("SELECT 1 FROM machines WHERE gateway_id=? AND public_key=? AND removing=0", id, key);
  }

  async execute(action, data, token, ip) {
    const client_id = this.env.GITHUB_CLIENT_ID;
    const secret = action === "login" ? handle() : token ?? data.device_code;
    const hash = await digest(secret);
    const now = Date.now();
    for (const table of ["limits", "devices", "sessions"]) {
      this.sql.exec("DELETE FROM " + table + " WHERE expires<=?", now);
    }
    if (!this.allow("global", 1200, now) || !this.allow(ip, 120, now)) return limited();
    if (action === "login") {
      if (!this.allow("login:" + ip, 5, now) || !this.allow("login", 30, now)) return limited();
      const result = await github("github.com/login/device/code", {
        method: "POST", body: new URLSearchParams({ client_id })
      });
      const { device_code, user_code, verification_uri, expires_in, interval } = result;
      if (verification_uri !== "https://github.com/login/device" ||
          typeof device_code !== "string" || !device_code || device_code.length > 256 ||
          typeof user_code !== "string" || !/^[A-Z0-9-]{6,20}$/.test(user_code) ||
          !Number.isInteger(expires_in) || expires_in < 1 || expires_in > 1800 ||
          !Number.isInteger(interval) || interval < 1 || interval > 60) return unavailable();
      this.sql.exec("INSERT INTO devices VALUES(?,?,?,?,?,?)", hash, client_id, device_code,
        interval, now + interval * 1000, now + expires_in * 1000);
      return { body: { device_code: secret, user_code, verification_uri, expires_in, interval } };
    }
    if (action === "token") {
      const device = this.first("SELECT * FROM devices WHERE hash=? AND client=?", hash, client_id);
      if (!device) return denied();
      const pending = interval => ({ body: { pending: true, interval } });
      if (device.next > now) return pending(device.interval);
      this.sql.exec("DELETE FROM devices WHERE hash=?", hash);
      const result = await github("github.com/login/oauth/access_token", {
        method: "POST", body: new URLSearchParams({
          client_id, device_code: device.code, grant_type: "urn:ietf:params:oauth:grant-type:device_code"
        })
      });
      if (["authorization_pending", "slow_down"].includes(result.error)) {
        const interval = device.interval + (result.error === "slow_down" ? 5 : 0);
        this.sql.exec("INSERT INTO devices VALUES(?,?,?,?,?,?)", hash, client_id, device.code,
          interval, Date.now() + interval * 1000, device.expires);
        return pending(interval);
      }
      if (result.error || result.scope || typeof result.access_token !== "string" || !result.access_token) return denied();
      const { id, login } = await github("api.github.com/user", {
        headers: { Authorization: "Bearer " + result.access_token }
      });
      if (!Number.isSafeInteger(id) || id <= 0 || typeof login !== "string" ||
          !/^[A-Za-z0-9-]{1,39}$/.test(login)) return unavailable();
      const session = handle();
      const sessionHash = await digest(session);
      if (Date.now() >= device.expires) return denied();
      this.sql.exec("INSERT INTO sessions VALUES(?,?,?,?,?)", sessionHash, client_id, id, login, now + 2592000000);
      return { body: { token: session, login } };
    }
    const session = this.first("SELECT * FROM sessions WHERE hash=? AND client=?", hash, client_id);
    if (!session) return denied();
    if (action === "logout") {
      this.sql.exec("DELETE FROM sessions WHERE hash=?", hash);
      return { body: { ok: true } };
    }
    const { uid, login } = session;
    const { gateway_id, public_key, name } = data;
    if (action !== "machines") {
      if (typeof gateway_id !== "string" || !/^[a-f0-9]{32}$/.test(gateway_id)) return invalid();
      const conflict = failure(409, "Machine unavailable.");
      if (Object.hasOwn(this.env.HOST_KEYS ?? {}, gateway_id)) return conflict;
      if (action === "publish") {
        if (typeof public_key !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(public_key) ||
            typeof name !== "string" || !name.trim() || name.length > 128 || /[\p{Cc}\p{Cf}]/u.test(name)) return invalid();
        if (this.first("SELECT count(*) AS n FROM machines WHERE uid=?", uid).n >= 16 &&
            !this.matches(gateway_id, public_key)) return conflict;
        if (!this.first(`INSERT OR IGNORE INTO machines(gateway_id,uid,public_key,name) VALUES(?,?,?,?) ON CONFLICT(gateway_id)
          DO UPDATE SET name=excluded.name WHERE removing=0 AND uid=excluded.uid AND public_key=excluded.public_key
          RETURNING gateway_id`, gateway_id, uid, public_key, name)) return conflict;
      } else {
        if (!this.first("UPDATE machines SET removing=1 WHERE gateway_id=? AND uid=? RETURNING gateway_id", gateway_id, uid)) return conflict;
        await this.env.RELAYS.getByName(gateway_id).disconnectAll();
        this.sql.exec("DELETE FROM machines WHERE gateway_id=? AND uid=? AND removing=1", gateway_id, uid);
      }
    }
    const machines = this.sql.exec("SELECT gateway_id,public_key,name FROM machines WHERE uid=? ORDER BY gateway_id", uid)
      .toArray().filter(row => !Object.hasOwn(this.env.HOST_KEYS ?? {}, row.gateway_id));
    await Promise.all(machines.map(async row => {
      row.online = await this.env.RELAYS.getByName(row.gateway_id).online();
    }));
    return { body: { login, machines } };
  }
}
