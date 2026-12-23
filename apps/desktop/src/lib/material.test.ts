import { afterEach, describe, expect, test } from "bun:test";
import type { Transport } from "../acp/transport";
import { matchWindowTheme, materialFor, materialFrom } from "./material";
import { setShellTransport } from "./shell";

class RecordingShell implements Transport {
  readonly name = "websocket";
  readonly calls: { method: string; args?: Record<string, unknown> }[] = [];
  async start(): Promise<void> {}
  send(): void {}
  async restart(): Promise<void> {}
  async stop(): Promise<void> {}
  async call(method: string, args?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, args });
    return undefined;
  }
}

const originalDocument = globalThis.document;

afterEach(() => {
  setShellTransport(null);
  globalThis.document = originalDocument;
});

describe("materialFor", () => {
  test("only the macOS app window has a material before the shell answers", () => {
    expect(materialFor("mac", true)).toBe("vibrancy");
    // The mock and dev:web are `mac` too, with no window behind the page.
    expect(materialFor("mac", false)).toBe("none");
    expect(materialFor("windows", true)).toBe("none");
    expect(materialFor("linux", true)).toBe("none");
  });
});

describe("materialFrom", () => {
  test("only an answer of mica lets the Windows material through", () => {
    expect(materialFrom("mica")).toBe("mica");
    expect(materialFrom("none")).toBe("none");
    expect(materialFrom(undefined)).toBe("none");
    expect(materialFrom(true)).toBe("none");
  });
});

describe("matchWindowTheme", () => {
  test("deduplicates repeated window_theme IPC calls for the active material", () => {
    const shell = new RecordingShell();
    setShellTransport(shell);
    globalThis.document = {
      documentElement: { dataset: { material: "mica" } },
    } as unknown as Document;

    matchWindowTheme("dark");
    matchWindowTheme("dark");
    matchWindowTheme("light");
    matchWindowTheme("light");
    matchWindowTheme(null);
    matchWindowTheme(null);

    expect(shell.calls).toEqual([
      { method: "window_theme", args: { mode: "dark" } },
      { method: "window_theme", args: { mode: "light" } },
      { method: "window_theme", args: { mode: null } },
    ]);
  });
});
