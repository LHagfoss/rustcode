import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// `public/sw.js` is what makes the installed app open with no network. It runs in a worker, so it is
// loaded here into a stand-in scope: the events it answers are the ones a phone's browser sends.

const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const SHELL = '<!doctype html><div id="root"></div>';

function keyOf(request: Request | string): string {
  return new URL(typeof request === "string" ? request : request.url, "https://hub.test").pathname;
}

interface Harness {
  dispatch: (event: Record<string, unknown>) => Promise<unknown>;
  files: Map<string, string>;
  network: { up: boolean };
}

function loadWorker(): Harness {
  const store = new Map<string, Response>();
  const files = new Map<string, string>([
    ["/", SHELL],
    ["/index.html", SHELL],
    ["/manifest.webmanifest", "{}"],
  ]);
  const network = { up: true };
  const listeners: Record<string, ((event: Record<string, unknown>) => void)[]> = {};

  const cache = {
    async addAll(urls: string[]) {
      for (const url of urls) {
        const body = files.get(url);
        if (body === undefined) throw new Error(`no ${url}`);
        store.set(url, new Response(body));
      }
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

  const fakeFetch = async (input: Request | string) => {
    if (!network.up) throw new TypeError("Failed to fetch");
    const path = keyOf(input);
    if (path === "/index.html" || path === "/") return new Response(SHELL);
    if (path.startsWith("/assets/")) return new Response("asset");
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

  return { dispatch, files, network };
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
});
