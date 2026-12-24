import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_THEMES, parseThemes, resolveTheme, type Theme, TOKENS, type Token } from "./themes";

const HEX_COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

type Rgba = [r: number, g: number, b: number, a: number];
type Rgb = [r: number, g: number, b: number];

/** Parses a 6- or 8-digit hex colour string into sRGB channels and alpha in [0, 1]. */
function parseHexRgba(hex: string): Rgba {
  const digits = hex.slice(1);
  const r = Number.parseInt(digits.slice(0, 2), 16);
  const g = Number.parseInt(digits.slice(2, 4), 16);
  const b = Number.parseInt(digits.slice(4, 6), 16);
  const a = digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1;
  return [r, g, b, a];
}

/** Alpha-composites a foreground colour over an opaque background colour. */
function compositeOver(fgHex: string, bgHex: string): Rgb {
  const [fr, fg, fb, fa] = parseHexRgba(fgHex);
  const [br, bg, bb] = parseHexRgba(bgHex);
  return [fr * fa + br * (1 - fa), fg * fa + bg * (1 - fa), fb * fa + bb * (1 - fa)];
}

/** Computes WCAG 2.1 relative luminance for an sRGB triple. */
function relativeLuminance([r, g, b]: Rgb): number {
  const linear = [r / 255, g / 255, b / 255].map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** Computes the WCAG 2.1 contrast ratio between two sRGB colours, alpha-compositing over backdrop if needed. */
function contrastRatio(fgHex: string, bgHex: string, backdropHex = bgHex): number {
  const bg = compositeOver(bgHex, backdropHex);
  const fg = compositeOver(fgHex, bgHex);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

interface ParsedTheme {
  label: string;
  name: string;
  mode: "dark" | "light";
  tokens: Record<Token, string>;
}

/** Loads the `[desktop]` token table from every shipped engine built-in theme file. */
function loadEngineBuiltinThemes(): ParsedTheme[] {
  const dir = join(import.meta.dir, "../../../../rustcode/engine/src/themes/builtin");
  return readdirSync(dir)
    .filter((file) => file.endsWith(".toml"))
    .sort()
    .map((file) => {
      const content = readFileSync(join(dir, file), "utf8");
      const desktopIndex = content.indexOf("[desktop]");
      expect(desktopIndex, `${file} must declare a [desktop] section`).toBeGreaterThanOrEqual(0);
      const desktop = content.slice(desktopIndex);
      const readField = (key: string) => new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m").exec(desktop)?.[1];
      const name = /^name\s*=\s*"([^"]+)"/m.exec(content)?.[1] ?? file.replace(/\.toml$/, "");
      const mode = readField("mode") === "light" ? "light" : "dark";
      const tokens = {} as Record<Token, string>;
      for (const token of TOKENS) {
        const value = readField(token);
        expect(value, `${file} desktop.${token} missing`).toBeDefined();
        tokens[token] = value!;
      }
      return { label: `engine:${file}`, name, mode, tokens };
    });
}

function allShippedThemes(): ParsedTheme[] {
  const desktopBuiltins: ParsedTheme[] = BUILTIN_THEMES.map((theme: Theme) => ({
    label: `desktop:${theme.name}`,
    name: theme.name,
    mode: theme.mode,
    tokens: theme.tokens,
  }));
  return [...desktopBuiltins, ...loadEngineBuiltinThemes()];
}

describe("theme contrast and token invariants", () => {
  const themes = allShippedThemes();

  test("diff gutters and light syntax strings meet AA over line washes", () => {
    const css = readFileSync(join(import.meta.dir, "../index.css"), "utf8");
    for (const [kind, token] of [
      ["add", "success"],
      ["del", "danger"],
    ] as const) {
      const wash = css.split(`--rc-diff-${kind}:`)[1]!.split(";")[0]!;
      const alpha = Number(wash.match(/(\d+)%/)![1]) / 100;
      for (const { tokens, label, mode } of themes) {
        for (const surface of ["bg", "code_bg"] as const) {
          const tint =
            tokens[token].slice(0, 7) +
            Math.round(alpha * 255)
              .toString(16)
              .padStart(2, "0");
          const background =
            "#" +
            compositeOver(tint, tokens[surface])
              .map((v) => Math.round(v).toString(16).padStart(2, "0"))
              .join("");
          for (const color of [
            tokens.text_muted,
            ...(label.startsWith("desktop:") ? [tokens.text_faint] : []),
            ...(mode === "light" ? ["#c41a16"] : []),
          ]) {
            expect(
              contrastRatio(color, background),
              `${label} ${kind} ${surface} ${color}`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  test("discovers desktop fallback themes and all engine built-in themes", () => {
    expect(themes.length).toBeGreaterThanOrEqual(BUILTIN_THEMES.length + 10);
  });

  test("every token is a valid 6- or 8-digit hex colour and mode matches background luminance", () => {
    for (const theme of themes) {
      for (const token of TOKENS) {
        expect(theme.tokens[token], `${theme.label} ${token}`).toMatch(HEX_COLOR);
      }
      const bgLum = relativeLuminance(compositeOver(theme.tokens.bg, theme.tokens.bg));
      const textLum = relativeLuminance(compositeOver(theme.tokens.text, theme.tokens.bg));
      if (theme.mode === "dark") {
        expect(bgLum, `${theme.label} dark bg luminance`).toBeLessThan(0.2);
        expect(textLum, `${theme.label} dark text brighter than bg`).toBeGreaterThan(bgLum);
      } else {
        expect(bgLum, `${theme.label} light bg luminance`).toBeGreaterThan(0.7);
        expect(textLum, `${theme.label} light text darker than bg`).toBeLessThan(bgLum);
      }
    }
  });

  test("primary text meets WCAG AAA (7:1) across every surface and selection highlight", () => {
    const surfaces: Token[] = ["bg", "sidebar", "surface", "surface_2", "surface_3", "code_bg", "selection"];
    for (const theme of themes) {
      for (const surface of surfaces) {
        const surfaceRgb = compositeOver(theme.tokens[surface], theme.tokens.bg);
        const textRgb = compositeOver(theme.tokens.text, theme.tokens.bg);
        const l1 = relativeLuminance(textRgb);
        const l2 = relativeLuminance(surfaceRgb);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        expect(ratio, `${theme.label} text on ${surface} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(
          7.0,
        );
      }
    }
  });

  test("muted text meets WCAG AA (4.5:1) on primary reading surfaces", () => {
    const surfaces: Token[] = ["bg", "sidebar", "surface", "surface_2"];
    for (const theme of themes) {
      for (const surface of surfaces) {
        const ratio = contrastRatio(theme.tokens.text_muted, theme.tokens[surface], theme.tokens.bg);
        expect(
          ratio,
          `${theme.label} text_muted on ${surface} (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("accent controls and focus rings meet WCAG AA (4.5:1)", () => {
    for (const theme of themes) {
      const onAccent = contrastRatio(theme.tokens.accent_text, theme.tokens.accent, theme.tokens.bg);
      expect(
        onAccent,
        `${theme.label} accent_text on accent (${onAccent.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);
      const accentOnBg = contrastRatio(theme.tokens.accent, theme.tokens.bg);
      expect(accentOnBg, `${theme.label} accent on bg (${accentOnBg.toFixed(2)}:1)`).toBeGreaterThanOrEqual(
        4.5,
      );
      const focusOnBg = contrastRatio(theme.tokens.focus, theme.tokens.bg);
      expect(focusOnBg, `${theme.label} focus on bg (${focusOnBg.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("semantic status colours clear WCAG AA UI floor (3:1) and dark themes clear 4.5:1", () => {
    const statuses: Token[] = ["danger", "success", "warning"];
    for (const theme of themes) {
      for (const status of statuses) {
        const ratio = contrastRatio(theme.tokens[status], theme.tokens.bg);
        const isNordCanonicalRed = theme.name === "nord" && status === "danger";
        const floor = theme.mode === "dark" && !isNordCanonicalRed ? 4.5 : 3.0;
        expect(ratio, `${theme.label} ${status} on bg (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(floor);
      }
    }
  });

  test("inline code, the theme's warning mixed 72% with its text as index.css derives it, reads at 4.5:1", () => {
    const mix = (a: string, b: string, weight: number) => {
      const [ar, ag, ab] = parseHexRgba(a);
      const [br, bg, bb] = parseHexRgba(b);
      const channel = (x: number, y: number) =>
        Math.round(x * weight + y * (1 - weight))
          .toString(16)
          .padStart(2, "0");
      return `#${channel(ar, br)}${channel(ag, bg)}${channel(ab, bb)}`;
    };
    for (const theme of themes) {
      const codeInline = mix(theme.tokens.warning, theme.tokens.text, 0.72);
      const tint = `${codeInline}24`;
      const pane = `#${compositeOver(tint, theme.tokens.bg)
        .map((c) => Math.round(c).toString(16).padStart(2, "0"))
        .join("")}`;
      const ratio = contrastRatio(codeInline, pane);
      expect(ratio, `${theme.label} inline code on its tint (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  test("faint text meets WCAG AA on primary reading surfaces", () => {
    for (const theme of themes) {
      for (const surface of ["bg", "sidebar", "surface", "surface_2"] as const) {
        const ratio = contrastRatio(theme.tokens.text_faint, theme.tokens[surface], theme.tokens.bg);
        expect(
          ratio,
          `${theme.label} text_faint on ${surface} (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("dark theme surface elevation climbs monotonically from bg to surface_3", () => {
    for (const theme of themes) {
      if (theme.mode !== "dark") continue;
      const bg = relativeLuminance(compositeOver(theme.tokens.bg, theme.tokens.bg));
      const s1 = relativeLuminance(compositeOver(theme.tokens.surface, theme.tokens.bg));
      const s2 = relativeLuminance(compositeOver(theme.tokens.surface_2, theme.tokens.bg));
      const s3 = relativeLuminance(compositeOver(theme.tokens.surface_3, theme.tokens.bg));
      expect(s1, `${theme.label} surface > bg`).toBeGreaterThan(bg);
      expect(s2, `${theme.label} surface_2 >= surface`).toBeGreaterThanOrEqual(s1);
      expect(s3, `${theme.label} surface_3 >= surface_2`).toBeGreaterThanOrEqual(s2);
    }
  });

  test("parseThemes falls back to accessible built-in tokens when values are malformed", () => {
    const parsed = parseThemes({
      active: "custom",
      themes: [
        {
          name: "custom",
          mode: "dark",
          source: "user",
          tokens: { bg: "not-a-color", text: "javascript:alert(1)" },
        },
      ],
    });
    const resolved = resolveTheme(parsed, "custom", "dark");
    expect(resolved.tokens.bg).toMatch(HEX_COLOR);
    expect(resolved.tokens.text).toMatch(HEX_COLOR);
    expect(contrastRatio(resolved.tokens.text, resolved.tokens.bg)).toBeGreaterThanOrEqual(7.0);
  });
});
