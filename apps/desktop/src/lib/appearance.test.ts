import { afterEach, describe, expect, test } from "bun:test";
import type { Transport } from "../acp/transport";
import { SETTINGS_DEFAULTS, useApp } from "../state/store";
import { paintAppearance } from "./appearance";
import { setShellTransport } from "./shell";
import { applyTheme, BUILTIN_THEMES } from "./themes";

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

function createMockRoot() {
  const styles = new Map<string, string>();
  const classes = new Set<string>();
  const dataset: Record<string, string | undefined> = { material: "mica" };
  let styleWrites = 0;
  return {
    root: {
      dataset,
      style: {
        setProperty(name: string, value: string) {
          styleWrites++;
          styles.set(name, value);
        },
        removeProperty(name: string) {
          styleWrites++;
          styles.delete(name);
          return "";
        },
        getPropertyValue(name: string) {
          return styles.get(name) ?? "";
        },
      },
      classList: {
        toggle(name: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
          return classes.has(name);
        },
      },
    } as unknown as HTMLElement,
    styles,
    dataset,
    get styleWrites() {
      return styleWrites;
    },
    resetWrites() {
      styleWrites = 0;
    },
  };
}

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalGetComputedStyle = globalThis.getComputedStyle;
const originalLocalStorage = globalThis.localStorage;
const initialState = useApp.getState();

afterEach(() => {
  setShellTransport(null);
  globalThis.document = originalDocument;
  globalThis.window = originalWindow;
  globalThis.getComputedStyle = originalGetComputedStyle;
  globalThis.localStorage = originalLocalStorage;
  useApp.setState(initialState, true);
});

describe("paintAppearance", () => {
  test("transparency updates skip theme re-application, computed style reads, and window_theme IPC", () => {
    const mock = createMockRoot();
    const shell = new RecordingShell();
    setShellTransport(shell);
    let computedStyleReads = 0;
    const storageWrites: string[] = [];
    const storage = new Map<string, string>();
    const meta = { name: "theme-color", content: "", setAttribute() {} };

    globalThis.document = {
      documentElement: mock.root,
      head: { appendChild() {} },
      querySelector: () => meta,
      createElement: () => meta,
    } as unknown as Document;
    globalThis.window = {
      matchMedia: () => ({ matches: true, addEventListener() {} }),
    } as unknown as Window & typeof globalThis;
    globalThis.getComputedStyle = (() => {
      computedStyleReads++;
      return { getPropertyValue: () => "#0a0a0a" };
    }) as unknown as typeof getComputedStyle;
    globalThis.localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageWrites.push(key);
        storage.set(key, value);
      },
      removeItem: (key: string) => storage.delete(key),
    } as unknown as Storage;

    useApp.setState({
      theme: "dark",
      themeActive: "rustcode",
      themes: null,
      font: SETTINGS_DEFAULTS.font,
      textSize: SETTINGS_DEFAULTS.textSize,
      chatWidth: SETTINGS_DEFAULTS.chatWidth,
      reduceTransparency: false,
      windowTransparency: 0,
    });

    paintAppearance();
    expect(computedStyleReads).toBe(1);
    expect(storageWrites).toEqual(["rustcode.themeTokens"]);
    expect(shell.calls).toEqual([{ method: "window_theme", args: { mode: "dark" } }]);

    mock.resetWrites();
    computedStyleReads = 0;
    storageWrites.length = 0;
    shell.calls.length = 0;

    for (let percent = 2; percent <= 100; percent += 2) {
      useApp.setState({ windowTransparency: percent });
      paintAppearance();
    }

    expect(computedStyleReads).toBe(0);
    expect(storageWrites).toEqual([]);
    expect(shell.calls).toEqual([]);
    expect(mock.styleWrites).toBe(50);
    expect(mock.styles.get("--rc-window-transparency")).toBe("100%");
  });

  test("restores the active theme after an external applyTheme preview", () => {
    const mock = createMockRoot();
    const meta = { name: "theme-color", content: "", setAttribute() {} };
    globalThis.document = {
      documentElement: mock.root,
      head: { appendChild() {} },
      querySelector: () => meta,
      createElement: () => meta,
    } as unknown as Document;
    globalThis.window = {
      matchMedia: () => ({ matches: true, addEventListener() {} }),
    } as unknown as Window & typeof globalThis;
    globalThis.getComputedStyle = (() => ({
      getPropertyValue: () => "#0a0a0a",
    })) as unknown as typeof getComputedStyle;

    useApp.setState({
      theme: "dark",
      themeActive: "rustcode",
      themes: null,
      reduceTransparency: false,
      windowTransparency: 0,
    });

    paintAppearance();
    const preview = { ...BUILTIN_THEMES[0]!, tokens: { ...BUILTIN_THEMES[0]!.tokens, bg: "#123456" } };
    applyTheme(preview, mock.root, false);
    expect(mock.styles.get("--rc-bg")).toBe("#123456");

    paintAppearance();
    expect(mock.styles.get("--rc-bg")).toBeUndefined();
  });
});
