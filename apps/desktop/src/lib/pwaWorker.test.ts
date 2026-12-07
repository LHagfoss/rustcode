import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const SHELL = '<!doctype html><div id="root"></div>';

function keyOf(request: Request | string): string {
  return new URL(typeof request === "string" ? request : request.url, "https://hub.test").pathname;
}

interface Page {
  body: string;
  contentType: string;
}

interface Harness {
  dispatch: (event: Record<string, unknown>) => Promise<unknown>;
  network: {
    up: boolean;
    redirects: Set<string>;
    pages: Map<string, Page>;
  };
}

const HTML: Page = { body: SHELL, contentType: "text/html; charset=utf-8" };

function loadWorker(): Harness {
  const store = new Map<string, Response>();
  const network = { up: true, redirects: new Set<string>(), pages: new Map<string, Page>() };
  const listeners: Record<string, ((event: Record<string, unknown>) => void)[]> = {};

  const cache = {
    async addAll(urls: string[]) {
      for (const url of urls) store.set(url, await fakeFetch(url));
    },
    async match(request: Request | string) {
      return store.get(keyOf(request))?.clone();
    },
    async put(request: Request | string, response: Response) {
      store.set(keyOf(request), response);
    },
  };

  const scope = {
    location: new URL("https://hub.test/sw.js"),
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      listeners[type] = [...(listeners[type] ?? []), listener];
    },
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined, matchAll: async () => [] },
    registration: { showNotification: async () => undefined },
  };

  const fakeCaches = {
    open: async () => cache,
    keys: async () => ["rustcode-pwa-v2"],
    delete: async () => true,
  };

  const fakeFetch = async (input: Request | string, init?: RequestInit) => {
    if (!network.up) throw new TypeError("Failed to fetch");
    const path = keyOf(input);
    if (network.redirects.has(path)) {
      if (init?.redirect === "error") throw new TypeError("Failed to fetch");
      return { type: "opaqueredirect", status: 0, ok: false } as unknown as Response;
    }
    const page = network.pages.get(path);
    if (page) {
      return new Response(page.body, { headers: { "content-type": page.contentType } });
    }
    if (path === "/index.html" || path === "/") {
      return new Response(SHELL, { headers: { "content-type": HTML.contentType } });
    }
    if (path === "/manifest.webmanifest") {
      return new Response("{}", { headers: { "content-type": "application/manifest+json" } });
    }
    if (path.startsWith("/assets/")) {
      return new Response("asset", { headers: { "content-type": "text/javascript" } });
    }
    return new Response("not found", { status: 404 });
  };

  const run = new Function("self", "caches", "fetch", SOURCE) as (
    self: unknown,
    caches: unknown,
    fetch: unknown,
  ) => void;
  run(scope, fakeCaches, fakeFetch);

  const dispatch = async (event: Record<string, unknown>): Promise<unknown> => {
    let answered: unknown;
    const withWait = {
      ...event,
      waitUntil: (promise: Promise<unknown>) => {
        answered = promise;
      },
      respondWith: (promise: Promise<unknown>) => {
        answered = promise;
      },
    };
    for (const listener of listeners[String(event.type)] ?? []) listener(withWait);
    return answered instanceof Promise ? await answered : answered;
  };

  return { dispatch, network };
}

describe("the PWA service worker", () => {
  test("caches the app shell when it installs", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    const shell = await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/", { mode: "navigate" }),
      mode: "navigate",
    });
    expect(await (shell as Response).text()).toBe(SHELL);
  });

  test("opens the app with no network at all", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    worker.network.up = false;
    const shell = await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/m", { mode: "navigate" }),
    });
    expect(await (shell as Response).text()).toBe(SHELL);
  });

  test("leaves the hub's own requests to the network instead of serving them stale", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    const answer = await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/app/machines"),
    });
    expect(answer).toBeUndefined();
  });

  test("leaves the server's sign-in pages and endpoints to the server", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    for (const path of [
      "/login",
      "/logout",
      "/authorize",
      "/authorize/wait",
      "/owner/passkey",
      "/app/machines",
      "/app/acp",
      "/mcp",
      "/hooks/loop-1/secret",
      "/ws",
      "/.well-known/oauth-authorization-server",
    ]) {
      const answer = await worker.dispatch({
        type: "fetch",
        request: new Request(`https://hub.test${path}`, { mode: "navigate" }),
      });
      expect({ path, answer }).toEqual({ path, answer: undefined });
    }
  });

  test("hands a signed-out redirect back instead of the cached app", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    worker.network.redirects.add("/");
    const answer = (await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/", { mode: "navigate" }),
    })) as Response;
    expect(answer.type).toBe("opaqueredirect");
  });

  test("keeps the real app shell when the server answers with something else", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    worker.network.pages.set("/m", { body: "{}", contentType: "application/json" });
    const answer = (await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/m", { mode: "navigate" }),
    })) as Response;
    expect(await answer.text()).toBe("{}");
    worker.network.up = false;
    const offline = (await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/m", { mode: "navigate" }),
    })) as Response;
    expect(await offline.text()).toBe(SHELL);
  });

  test("never caches the sign-in page as the offline app", async () => {
    const worker = loadWorker();
    await worker.dispatch({ type: "install" });
    worker.network.pages.set("/login", {
      body: '<!doctype html><form method="post"></form>',
      contentType: HTML.contentType,
    });
    await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/login", { mode: "navigate" }),
    });
    worker.network.up = false;
    const offline = (await worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/m", { mode: "navigate" }),
    })) as Response;
    expect(await offline.text()).toBe(SHELL);
  });

  test("installs no shell at all rather than the sign-in page", async () => {
    const worker = loadWorker();
    worker.network.redirects.add("/");
    worker.network.redirects.add("/index.html");
    await worker.dispatch({ type: "install" });
    worker.network.up = false;
    const offline = worker.dispatch({
      type: "fetch",
      request: new Request("https://hub.test/m", { mode: "navigate" }),
    });
    await expect(offline).rejects.toThrow();
  });
});
