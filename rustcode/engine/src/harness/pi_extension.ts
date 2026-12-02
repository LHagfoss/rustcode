// Written next to the engine's run files and loaded with `pi --extension`: Pi takes no ACP
// `mcpServers`, so this gives it the `rustcode` thread tools and the user's own MCP servers by
// starting them itself and registering what each lists as `mcp__<server>__<tool>`.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const PROTOCOL = "2025-06-18";
const START_TIMEOUT_MS = 30_000;

const take = (name: string) => {
  const value = process.env[name];
  // Not for the shell commands the agent runs.
  delete process.env[name];
  return value;
};

type Request = (method: string, params: unknown, signal?: AbortSignal) => Promise<any>;
type Client = { request: Request; notify: (method: string) => void };

type ServerSpec = {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
};

function stdioClient(command: string, args: string[], env: Record<string, string | undefined>): Client {
  const startServer = () => spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env });
  let server: ReturnType<typeof startServer>;
  try {
    server = startServer();
  } catch {
    const reason = `the ${command || "configured"} tool server could not start`;
    return {
      request: () => Promise.reject(new Error(reason)),
      notify: () => {},
    };
  }
  const waiting = new Map<number, (message: any) => void>();
  let lastId = 0;
  let closedReason: string | null = null;
  const fail = (error: string) => {
    if (!closedReason) closedReason = error;
    for (const answer of waiting.values()) answer({ error: { message: closedReason } });
    waiting.clear();
  };
  createInterface({ input: server.stdout }).on("line", (line) => {
    try {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    } catch {
      // Not a JSON-RPC line.
    }
  });
  server.stdin.on("error", () => fail(`the ${command} tool server stopped`));
  server.stdout.on("error", () => fail(`the ${command} tool server stopped`));
  server.on("exit", () => fail(`the ${command} tool server stopped`));
  server.on("error", () => fail(`the ${command} tool server could not start`));
  process.on("exit", () => server.kill());
  const send = (message: unknown): boolean => {
    if (closedReason || server.stdin.destroyed || !server.stdin.writable) return false;
    try {
      server.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) fail(`the ${command} tool server stopped`);
      });
      return true;
    } catch {
      fail(`the ${command} tool server stopped`);
      return false;
    }
  };
  const request: Request = (method, params, signal) =>
    new Promise<any>((resolve, reject) => {
      if (closedReason) {
        reject(new Error(closedReason));
        return;
      }
      if (signal?.aborted) {
        reject(new Error("cancelled"));
        return;
      }
      const id = ++lastId;
      const onAbort = () => {
        waiting.delete(id);
        send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        reject(new Error("cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.set(id, (message) => {
        signal?.removeEventListener("abort", onAbort);
        if (message.error) reject(new Error(message.error.message ?? "MCP request failed"));
        else resolve(message.result);
      });
      if (!send({ jsonrpc: "2.0", id, method, params })) {
        waiting.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(closedReason ?? `the ${command} tool server stopped`));
      }
    });
  return {
    request,
    notify: (method) => {
      send({ jsonrpc: "2.0", method });
    },
  };
}

async function eventStreamAnswer(body: ReadableStream<Uint8Array>, id: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the MCP server closed the stream without an answer");
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        else if (line === "" && data.length > 0) {
          const message = JSON.parse(data.join("\n"));
          data = [];
          if (message.id === id) return message;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function httpClient(url: string, headers: Record<string, string>): Client {
  let session: string | undefined;
  let lastId = 0;
  const post = async (message: any, signal?: AbortSignal) => {
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(message),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
    if (message.id === undefined || !response.body) return undefined;
    const type = response.headers.get("content-type") ?? "";
    return type.includes("text/event-stream") ? eventStreamAnswer(response.body, message.id) : response.json();
  };
  const request: Request = async (method, params, signal) => {
    const answer = await post({ jsonrpc: "2.0", id: ++lastId, method, params }, signal);
    if (answer?.error) throw new Error(answer.error.message);
    return answer?.result;
  };
  return { request, notify: (method) => void post({ jsonrpc: "2.0", method }).catch(() => {}) };
}

const toolName = (server: string, tool: string) =>
  `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

/**
 * A workspace server's tools are declared only once `tool_search` finds them: declaring every tool
 * up front put 530 tools (260k tokens) in front of a one-line task. The `rustcode` thread tools
 * stay declared, since the thread's own rules call them first.
 */
const deferredNames = new Set<string>();
const deferredServers = new Set<string>();

async function register(pi: any, server: string, client: Client, deferred: boolean) {
  await client.request("initialize", {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: "pi", version: "1" },
  });
  client.notify("notifications/initialized");
  const { tools } = await client.request("tools/list", {});
  for (const tool of tools ?? []) {
    const name = toolName(server, tool.name);
    if (deferred) {
      deferredNames.add(name);
      deferredServers.add(server);
    }
    pi.registerTool({
      name,
      label: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
      namespace: { name: `mcp__${server}` },
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      ...(deferred ? { exposure: "deferred", defaultActive: false } : {}),
      async execute(_id: string, params: unknown, signal?: AbortSignal) {
        const result = await client.request("tools/call", { name: tool.name, arguments: params ?? {} }, signal);
        return { content: result?.content ?? [], details: {}, isError: result?.isError === true };
      },
    });
  }
}

const SEARCH_TOOL = "tool_search";

const SERVERS_MESSAGE = "rustcode-mcp-servers";

const toldServers = (ctx: any) =>
  (ctx?.sessionManager?.getBranch?.() ?? []).some((entry: any) => entry?.customType === SERVERS_MESSAGE);

/**
 * Before each run: keep `tool_search` declared while there are deferred tools, and once per session
 * name their servers, so the model knows what it can search for. A Pi without `tool_search` declares
 * them all instead.
 */
function loadDeferredTools(pi: any, ctx: any) {
  if (deferredNames.size === 0) return undefined;
  try {
    const active: string[] = pi.getActiveTools();
    const searchable = pi.getAllTools().some((tool: any) => tool.name === SEARCH_TOOL);
    const wanted = searchable ? [SEARCH_TOOL] : [...deferredNames];
    const missing = wanted.filter((name) => !active.includes(name));
    if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
    if (!searchable || toldServers(ctx)) return undefined;
    const servers = [...deferredServers].sort().join(", ");
    return {
      message: {
        customType: SERVERS_MESSAGE,
        content: `The tools of these MCP servers are not declared until you load them: call \`${SEARCH_TOOL}\` with what you need (for example "sentry issues"), then call the tools it loads. Servers: ${servers}.`,
        display: false,
      },
    };
  } catch {
    return undefined;
  }
}

const GUARD_TIMEOUT_MS = 5_000;

function askGuard(guard: string, thread: string | undefined, call: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const env = { ...process.env, RUSTCODE_GUARD_HARNESS: "pi", ...(thread ? { RUSTCODE_THREAD_ID: thread } : {}) };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(guard, ["guard-command"], { stdio: ["pipe", "pipe", "ignore"], env });
    } catch {
      return resolve(null);
    }
    let out = "";
    const timer = setTimeout(() => child.kill(), GUARD_TIMEOUT_MS);
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(out.trim() ? JSON.parse(out).hookSpecificOutput ?? null : null);
      } catch {
        resolve(null);
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(call));
  });
}

const resultText = (content: any) =>
  Array.isArray(content) ? content.flatMap((part: any) => (part?.type === "text" ? [part.text] : [])).join("\n") : "";

function guardBash(pi: any, guard: string, thread: string | undefined) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const command = event.toolName === "bash" ? event.input?.command : undefined;
    if (typeof command !== "string") return undefined;
    const call = { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ctx?.cwd ?? process.cwd(), tool_input: { command } };
    const answer = await askGuard(guard, thread, call);
    if (answer?.permissionDecision === "deny") return { block: true, reason: answer.permissionDecisionReason };
    if (typeof answer?.updatedInput?.command === "string") event.input.command = answer.updatedInput.command;
    return undefined;
  });
  pi.on("tool_result", async (event: any, ctx: any) => {
    const command = event.toolName === "bash" ? event.input?.command : undefined;
    if (typeof command !== "string") return undefined;
    const text = resultText(event.content);
    const call = {
      hook_event_name: event.isError ? "PostToolUseFailure" : "PostToolUse",
      tool_name: "Bash",
      cwd: ctx?.cwd ?? process.cwd(),
      tool_input: { command },
      tool_response: text,
    };
    const hint = (await askGuard(guard, thread, call))?.additionalContext;
    if (typeof hint !== "string" || !hint) return undefined;
    return { content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: hint }] };
  });
}

const withTimeout = (work: Promise<void>) =>
  Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, START_TIMEOUT_MS).unref())]);

const SERVER_SETTINGS = ["RUSTCODE_SMART_UI", "RUSTCODE_ASK_USER", "RUSTCODE_DEFER_TOOLS", "RUSTCODE_ORCHESTRATION_VERSION"];

export default async function (pi: any) {
  const command = take("RUSTCODE_PI_MCP_COMMAND");
  const args: string[] = JSON.parse(take("RUSTCODE_PI_MCP_ARGS") ?? "[]");
  const token = take("RUSTCODE_ORCHESTRATOR_TOKEN");
  const servers: ServerSpec[] = JSON.parse(take("RUSTCODE_PI_MCP_SERVERS") ?? "[]");
  const skillPaths: string[] = JSON.parse(take("RUSTCODE_PI_SKILLS") ?? "[]");
  const guard = take("RUSTCODE_PI_GUARD_COMMAND");
  const guardThread = take("RUSTCODE_PI_GUARD_THREAD");
  if (guard) guardBash(pi, guard, guardThread);
  pi.on("resources_discover", async () => ({ skillPaths }));
  const settings = Object.fromEntries(SERVER_SETTINGS.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));

  const starts: Promise<void>[] = [];
  if (command && token) {
    const env = { ...process.env, ...settings, RUSTCODE_ORCHESTRATOR_TOKEN: token };
    starts.push(register(pi, "rustcode", stdioClient(command, args, env), false));
  }
  for (const server of servers) {
    const client = server.url
      ? httpClient(server.url, server.headers ?? {})
      : stdioClient(server.command ?? "", server.args ?? [], { ...process.env, ...server.env });
    starts.push(register(pi, server.name, client, true));
  }
  pi.on("before_agent_start", async (_event: any, ctx: any) => loadDeferredTools(pi, ctx));
  await Promise.allSettled(starts.map(withTimeout));
}
