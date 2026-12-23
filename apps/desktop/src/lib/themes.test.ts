import { describe, expect, test } from "bun:test";
import { applyTheme, BUILTIN_THEMES, cssName, parseThemes, resolveTheme } from "./themes";

describe("themes", () => {
  test("parses the engine snapshot, keeping only valid colours", () => {
    const snap = parseThemes({
      active: "x",
      themes: [
        { name: "x", mode: "light", radius: "round", source: "user", tokens: { bg: "#123456", text: "red" } },
      ],
    });
    const x = snap.themes[0]!;
    expect(x.tokens.bg).toBe("#123456");
    // An invalid value falls back to the built-in theme of that mode.
    expect(x.tokens.text).toBe(BUILTIN_THEMES.find((t) => t.name === "light")!.tokens.text);
    expect(x.radius).toBe("round");
    expect(cssName("surface_2")).toBe("--rc-surface-2");
  });

  test("paints the active theme only in its own mode", () => {
    const snap = parseThemes({ active: "night", themes: [{ name: "night", mode: "dark", tokens: {} }] });
    expect(resolveTheme(snap, "night", "dark").name).toBe("night");
    expect(resolveTheme(snap, "night", "light").name).toBe("light");
    expect(resolveTheme(null, "missing", "dark").name).toBe("rustcode");
  });

  test("keeps the cached theme at start-up until the engine lists its themes", () => {
    const night = parseThemes({ active: "night", themes: [{ name: "night", mode: "dark", tokens: {} }] })
      .themes[0]!;
    expect(resolveTheme(null, "night", "dark", night).name).toBe("night");
    expect(resolveTheme(null, "night", "light", night).name).toBe("light");
    expect(resolveTheme(null, "other", "dark", night).name).toBe("rustcode");
    const listed = parseThemes({ active: "rustcode", themes: BUILTIN_THEMES as never });
    expect(resolveTheme(listed, "night", "dark", night).name).toBe("rustcode");
  });
});

test("switching away from Nightly Black restores CSS component defaults", () => {
  const values = new Map<string, string>();
  const root = {
    dataset: {},
    style: {
      setProperty: (key: string, value: string) => values.set(key, value),
      removeProperty: (key: string) => values.delete(key),
    },
  } as unknown as HTMLElement;
  const snapshot = parseThemes({ active: "nightly-black", themes: BUILTIN_THEMES as never });
  applyTheme(resolveTheme(snapshot, "nightly-black", "dark"), root);
  expect(values.get("--rc-bg")).toBe("#000000");
  expect(values.get("--rc-sidebar")).toBe("#000000");
  expect(values.get("--rc-message")).toBe("#1e1e1e");
  expect(values.get("--rc-composer-hue")).toBe("#070707");
  expect(values.get("--rc-composer-border")).toBe("#191919");
  applyTheme(resolveTheme(snapshot, "rustcode", "dark"), root);
  expect(values.size).toBe(0);
});
