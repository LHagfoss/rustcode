// The design system's guard rails (docs/design.md): no raw colours or
// palette classes outside the tokens, no retired class names, no arbitrary
// radii, no native selects, hand-timed hover, hand-made blur or menu items,
// no hand-styled labelled buttons, no spacing off the scale, no native `title`
// tips on controls, no shadow outside the theme, and index.css's built-in themes equal to BUILTIN_THEMES.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BUILTIN_THEMES, cssName, TOKENS } from "./lib/themes";

const SRC = import.meta.dir;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
  });
}

const RAW_COLOR = /#[0-9a-fA-F]{3,8}\b(?![-\w])|\b(?:rgba?|hsla?|oklch)\(/;
const PALETTE =
  /(?<![\w-])(?:bg|text|border|ring|from|to|via|fill|stroke|outline|divide|decoration|caret|accent|placeholder|shadow)-(?:white|black|zinc|neutral|stone|gray|slate|red|blue|green|amber|orange|yellow|emerald|sky|indigo|violet|purple|pink|rose|teal|cyan|lime)(?![\w-])|-\[(?:#|rgb|hsl)/;
const RETIRED =
  /(?<![\w-])(?:bg|text|border|ring|from|to|via|fill|stroke|outline|divide|accent|placeholder)-(?:fg-[234]|fill-[1-4]|hairline|brand|brand-fill|chat|field|attention|info)(?![\w-])|(?<![\w-])shadow-(?:float|panel)(?![\w-])|--rc-(?:fg|chat|hairline|brand|attention|red|green|orange|blue|field|fill-[1-4])(?![\w-])|(?<![\w-])text-(?:text(?:-muted|-faint)?|accent-text|xs|sm|base|lg|xl|2xl|3xl)(?![\w-])/;
const ARBITRARY_RADIUS = /(?<![\w-])rounded(?:-[trblse]{1,2})?-(?:\[|4xl)/;
const NATIVE_SELECT = /<select\b/;
const THEME_SHADOWS = new Set(
  [...readFileSync(join(SRC, "index.css"), "utf8").matchAll(/^\s*--shadow-([\w-]+):/gm)].map((m) => m[1]),
);
const SHADOW_CLASS = /(?<![\w-])shadow-([\w-]+)/g;
const HAND_TIMED_HOVER = /(?<![\w-])transition-colors(?![\w-])/;
const HAND_MADE_BLUR = /(?<![\w-])backdrop-blur/;
const HAND_MADE_MENU_ITEM = /data-\[highlighted\]:/;
const ROW_TITLE_TINT = /truncate text-body font-medium text-fg/;
const ROW_TINT_MODULE = "ui/sidebarRowStyle.ts";
// A labelled button is a `Pill` (docs/design.md › Component recipes): its own resting
// fill plus a `rounded-md`/`lg`/`full` shape is a hand-made one. Whether a tag also has
// text cannot be told here, so the two class families alone are the signal.
const FILLED = /(?<![\w:-])bg-fill(?:-subtle|-strong)?(?![\w-])/;
const SHAPED = /(?<![\w-])rounded-(?:md|lg|full)(?![\w-])/;

/**
 * Tags with a fill of their own that are not labelled actions: list rows, menu items,
 * choice rows, icon buttons, switches, toggles and popover triggers whose fill marks
 * state. Keyed by the file and a part of the tag that names it, with why; a stale entry
 * fails the test instead of quietly allowing the next hand-styled button.
 */
const PILL_ALLOWED: [file: string, part: string, why: string][] = [
  ["ui/AttentionCards.tsx", "send([o])", "the answers are choice rows"],
  ["ui/BrowserGrantChip.tsx", "group flex h-6", "a chip naming the open browser; its fill is the chip's"],
  ["ui/ComposerFooter.tsx", "aria-pressed={wt.on}", "the worktree toggle; its fill marks it on"],
  ["ui/ChatView.tsx", "px-2 font-medium", "the plan pill is a popover trigger"],
  ["ui/Review.tsx", "aria-current={selected === path", "a file row in the review pane"],
  ["ui/PullDiff.tsx", 'role="option"', "a completion row in a comment field's list"],
  ["ui/TurnChanges.tsx", "bg-fill-subtle", "the changes pill is a popover trigger"],
  ["ui/TurnTrace.tsx", "bg-fill-subtle", "the trace pill is a popover trigger"],
  [
    "ui/OutsideAgentsPage.tsx",
    "aria-pressed={item.id === chosen}",
    "a hosted agent's tile; its fill marks the one picked",
  ],
  ["ui/Settings.tsx", 'role="option"', "a settings result row"],
  [
    "ui/MachineProfile.tsx",
    "aria-pressed={chosen}",
    "a glyph in the machine icon picker; its fill marks the one chosen",
  ],
  ["ui/ShortcutSettings.tsx", "recording ?", "the keycap button; its fill marks recording"],
];

/**
 * Spacing off the scale (docs/design.md › Spacing): 10px (`2.5`) and 14px (`3.5`) sit between two
 * steps, so a row, a card and a popover that use them drift a few pixels apart. A line that truly
 * needs one names itself here with why; a stale entry fails the test instead of quietly allowing
 * the next one. The scale also names its insets as constants (`cardInset`, `rowInset`,
 * `menuInset` in ui/primitives.tsx), which a screen should reuse before picking a number.
 */
const SPACING_ALLOWED: [file: string, part: string, why: string][] = [];
const SPACING =
  /(?<![\w-])(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|space-x|space-y)-(?:2|3)\.5(?![\w])/;

/**
 * A native `title` on a control is no tip at all: lib/quietNative.ts strips every `title` and keeps
 * its text only as the `aria-label`, so the hint never shows and a keyboard never reaches it. The
 * tip is the `Tooltip` (docs/design.md › Tooltips and hover cards), on a span around a disabled
 * control. A file that truly needs one names itself here with its count; a stale count fails.
 */
const NATIVE_TITLE_ALLOWED: Record<string, number> = {};
/** A native control, or a `Pill` (which hands its props to a `<button>`). */
const CONTROL_TAG = /^<(?:button|a|input|textarea|summary|Pill)\b/;
const ROUND_STEP = /(?<![\w-])rounded-(?:xs|sm|md|lg|xl|2xl|3xl|chip|inline|row|block|bubble|panel)(?![\w-])/;
const BUTTON_FILL = /(?<![\w-])(?:bg-|hover:bg-)/;
const ROW_OR_TILE = /(?<![\w-])(?:w-full|flex-1|text-left|items-start|flex-col|absolute)(?![\w-])/;
const NOT_ROUND: [file: string, why: string][] = [
  ["ui/WindowControls.tsx", "the window's own buttons follow the platform's shape"],
];

/** Any other tag the pointer or the keyboard acts on. */
const CONTROL_ATTR =
  /\s(?:onClick|onPointerDown|onMouseDown|tabIndex)=|\srole="(?:button|link|tab|menuitem|option|checkbox|switch|separator)"/;

/**
 * Every opening tag of an element or a `Pill` in a file, with its `{…}` expressions, strings and
 * comments left out: what is left names the tag's own props, so `title=` there is the tag's title.
 */
function ownProps(text: string): string[] {
  const tags: string[] = [];
  const start = /<(?:[a-z]+|Pill)[\s>]/g;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    let depth = 0;
    let quote = "";
    let own = "";
    for (let end = m.index; end < text.length; end++) {
      const c = text[end];
      if (!quote && c === "/" && (text[end + 1] === "/" || text[end + 1] === "*")) {
        end = text[end + 1] === "/" ? text.indexOf("\n", end) : text.indexOf("*/", end) + 1;
        if (end <= 0) break;
        continue;
      }
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
      if (depth === 0 && c !== "}") own += c;
    }
    tags.push(own);
  }
  return tags;
}

/** Every `<button` opening tag in a file: tags span lines and hold `>` in expressions. */
function buttonTags(text: string): string[] {
  const tags: string[] = [];
  for (let at = text.indexOf("<button"); at >= 0; at = text.indexOf("<button", at + 7)) {
    let depth = 0;
    let quote = "";
    let end = at + 7;
    for (; end < text.length; end++) {
      const c = text[end];
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    tags.push(text.slice(at, end + 1));
  }
  return tags;
}

/** A tag's class names: the string, or whatever a `{…}` expression names. */
function classesOf(tag: string): string {
  const at = tag.indexOf("className=");
  if (at < 0) return "";
  const start = at + "className=".length;
  if (tag[start] === '"') return tag.slice(start + 1, tag.indexOf('"', start + 1));
  if (tag[start] !== "{") return "";
  let depth = 0;
  for (let i = start; i < tag.length; i++) {
    if (tag[i] === "{") depth++;
    else if (tag[i] === "}" && --depth === 0) return tag.slice(start + 1, i);
  }
  return "";
}

describe("design system", () => {
  const violations: string[] = [];
  for (const path of files(SRC)) {
    const text = readFileSync(path, "utf8");
    if (/^(?:\/\/|\/\*\*)\s*design-lint: allow-file/.test(text)) continue;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      // `design-lint: allow (why)` on the line, or on the line before it.
      if (line.includes("design-lint: allow") || lines[i - 1]?.includes("design-lint: allow")) return;
      const where = `${relative(SRC, path)}:${i + 1}`;
      if (RAW_COLOR.test(line)) violations.push(`${where} raw colour: ${line.trim()}`);
      if (PALETTE.test(line)) violations.push(`${where} palette class: ${line.trim()}`);
      if (RETIRED.test(line)) violations.push(`${where} retired token: ${line.trim()}`);
      if (ARBITRARY_RADIUS.test(line)) violations.push(`${where} arbitrary radius: ${line.trim()}`);
      for (const [, name] of line.matchAll(SHADOW_CLASS))
        if (name !== "none" && !THEME_SHADOWS.has(name))
          violations.push(`${where} shadow-${name} is not a theme shadow: ${line.trim()}`);
      if (NATIVE_SELECT.test(line)) violations.push(`${where} native select, use Select: ${line.trim()}`);
      if (HAND_TIMED_HOVER.test(line))
        violations.push(`${where} hover is timed in index.css: ${line.trim()}`);
      if (HAND_MADE_BLUR.test(line))
        violations.push(`${where} hand-made blur, use the glass: ${line.trim()}`);
      if (HAND_MADE_MENU_ITEM.test(line) && !path.endsWith("primitives.tsx"))
        violations.push(`${where} hand-made menu item, use menuItem: ${line.trim()}`);
      if (ROW_TITLE_TINT.test(line) && relative(SRC, path) !== ROW_TINT_MODULE)
        violations.push(`${where} hand-written row title tint, use rowTitleTint: ${line.trim()}`);
    });
  }

  test("components use tokens only", () => {
    expect(violations).toEqual([]);
  });

  test("labelled buttons are Pills, not hand-styled fills", () => {
    const found: string[] = [];
    const used = new Set(PILL_ALLOWED);
    for (const path of files(SRC)) {
      if (path.endsWith("primitives.tsx")) continue;
      const file = relative(SRC, path);
      for (const tag of buttonTags(readFileSync(path, "utf8"))) {
        const classes = classesOf(tag);
        if (!FILLED.test(classes) || !SHAPED.test(classes)) continue;
        const allowed = PILL_ALLOWED.find(([at, part]) => at === file && tag.includes(part));
        if (allowed) used.delete(allowed);
        else found.push(`${file}: a filled, rounded button: ${classes.replace(/\s+/g, " ").trim()}`);
      }
    }
    expect(found).toEqual([]);
    expect([...used].map(([, , why]) => `allowlist entry no longer matches a tag: ${why}`)).toEqual([]);
  });

  test("buttons are fully round; only rows and tiles take a radius step", () => {
    const found: string[] = [];
    const used = new Set(NOT_ROUND);
    for (const path of files(SRC)) {
      const file = relative(SRC, path);
      for (const tag of buttonTags(readFileSync(path, "utf8"))) {
        const classes = classesOf(tag);
        if (!ROUND_STEP.test(classes) || !BUTTON_FILL.test(classes)) continue;
        if (ROW_OR_TILE.test(classes) || /role="(?:option|tab)"/.test(tag)) continue;
        const allowed = NOT_ROUND.find(([at]) => at === file);
        if (allowed) used.delete(allowed);
        else found.push(`${file}: use rounded-full on a button: ${classes.replace(/\s+/g, " ").trim()}`);
      }
    }
    expect(found).toEqual([]);
    expect([...used].map(([, why]) => `allowlist entry no longer matches a tag: ${why}`)).toEqual([]);
  });

  test("controls carry no native title, the Tooltip is the tip", () => {
    const found: string[] = [];
    const counts: Record<string, number> = {};
    for (const path of files(join(SRC, "ui"))) {
      if (!path.endsWith(".tsx")) continue;
      const file = relative(SRC, path);
      for (const tag of ownProps(readFileSync(path, "utf8"))) {
        if (!/\stitle=/.test(tag) || !(CONTROL_TAG.test(tag) || CONTROL_ATTR.test(tag))) continue;
        counts[file] = (counts[file] ?? 0) + 1;
      }
    }
    for (const file of new Set([...Object.keys(counts), ...Object.keys(NATIVE_TITLE_ALLOWED)])) {
      const has = counts[file] ?? 0;
      const allowed = NATIVE_TITLE_ALLOWED[file] ?? 0;
      if (has > allowed)
        found.push(`${file}: ${has} native title on a control (allowed ${allowed}); use Tooltip`);
      else if (has < allowed)
        found.push(`${file}: ${has} native titles left, lower NATIVE_TITLE_ALLOWED from ${allowed}`);
    }
    expect(found).toEqual([]);
  });

  test("spacing comes from the scale, not half steps", () => {
    const found: string[] = [];
    const used = new Set(SPACING_ALLOWED);
    for (const path of files(SRC)) {
      const file = relative(SRC, path);
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!SPACING.test(line)) return;
          const allowed = SPACING_ALLOWED.find(([at, part]) => at === file && line.includes(part));
          if (allowed) used.delete(allowed);
          else found.push(`${file}:${i + 1} off-scale spacing: ${line.trim()}`);
        });
    }
    expect(found).toEqual([]);
    expect([...used].map(([, , why]) => `allowlist entry no longer matches a line: ${why}`)).toEqual([]);
  });

  test("icons take a size from the scale (docs/design.md › Icons)", () => {
    // 10 a glyph in a status dot or a caption's spinner, 12 chips and captions, 13 menus, 14
    // toolbars and composer buttons, 16 page headers and tool rows, 18 empty states, 24 a page's
    // own mark.
    const SCALE = new Set([10, 12, 13, 14, 16, 18, 24]);
    const found: string[] = [];
    for (const path of files(join(SRC, "ui"))) {
      const file = relative(SRC, path);
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, i) => {
          for (const match of line.matchAll(/\bsize=\{(\d+)\}/g)) {
            if (!SCALE.has(Number(match[1])))
              found.push(`${file}:${i + 1} icon size ${match[1]}: ${line.trim()}`);
          }
        });
    }
    expect(found).toEqual([]);
  });

  test("the engine's built-in themes carry the same opaque tokens", () => {
    // The app applies a theme's tokens inline, so an engine built-in that still
    // holds an old fill shadows index.css: the real app shows the theme file's
    // surface, not this one. Only the opaque tokens are compared: the engine
    // resolves every token to #rrggbb, so it flattens the app's translucent
    // borders, selection and scrollbar, which cannot match byte for byte.
    const OPAQUE = [
      "bg",
      "sidebar",
      "surface",
      "surface_2",
      "surface_3",
      "text",
      "text_muted",
      "text_faint",
      "accent",
      "accent_text",
      "danger",
      "success",
      "warning",
      "focus",
    ] as const;
    for (const theme of BUILTIN_THEMES) {
      const toml = readFileSync(
        join(SRC, `../../../rustcode/engine/src/themes/builtin/${theme.name}.toml`),
        "utf8",
      );
      const desktop = toml.slice(toml.indexOf("[desktop]"));
      for (const token of OPAQUE) {
        const value = new RegExp(`^${token} = "([^"]+)"`, "m").exec(desktop)?.[1];
        expect(value, `${theme.name}.toml desktop.${token}`).toBe(theme.tokens[token]);
      }
    }
  });

  test("blurred scrims have opaque platform and reduced-transparency fallbacks", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const block = (start: number) => {
      expect(start).toBeGreaterThanOrEqual(0);
      return start < 0 ? "" : css.slice(start, css.indexOf("}", start));
    };
    const reduced = block(css.indexOf(":root.reduce-transparency {"));
    expect(reduced).toContain("--rc-scrim-bg: var(--rc-bg);");
    expect(reduced).toContain("--rc-lightbox-scrim-bg: var(--rc-bg);");
    // The solid fallback takes the shared filter away with the translucency: a blur behind an
    // opaque fill is a compositing layer for nothing. The media query covers the first frame,
    // before lib/transparency.ts has run; the shared rule after it covers the class.
    const media = [...css.matchAll(/:root\s+:is\([^)]*\)[^{]*\{([^}]*)\}/g)];
    expect(media).toHaveLength(1);
    for (const rule of media) expect(rule[1]).toContain("backdrop-filter: none;");
    expect(block(css.indexOf(".rc-scrim {"))).toContain("background: var(--rc-scrim-bg);");
    expect(block(css.indexOf(".rc-lightbox-scrim {"))).toContain(
      "background-color: var(--rc-lightbox-scrim-bg);",
    );
    const reducedAt = css.indexOf("@media (prefers-reduced-transparency: reduce)");
    const reducedRoot = block(css.indexOf("  :root {", reducedAt));
    expect(reducedRoot).toContain("--rc-scrim-bg: var(--rc-bg);");
    expect(reducedRoot).toContain("--rc-lightbox-scrim-bg: var(--rc-bg);");
    // The media query is the fallback before lib/transparency.ts has run: the sidebar is solid too.
    expect(reducedRoot).toContain("--rc-sidebar-bg: var(--rc-sidebar);");
  });

  test("every translucent surface draws the shared filter, and nothing animates a blur", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const block = (start: number) => {
      expect(start).toBeGreaterThanOrEqual(0);
      return start < 0 ? "" : css.slice(start, css.indexOf("}", start));
    };
    // One filter for the lot, written in one place as a literal: a `var()` here is no blur on
    // WebKit, whose prefixed `backdrop-filter` ignores custom properties (WebKit bug 289800), and
    // the `-webkit-` twin is the one it paints with.
    const FILTER = "saturate(1.15) blur(9px)";
    const HEADER_FILTER = "saturate(1.15) blur(5px)";
    const filters = [...css.matchAll(/^\s*(?:-webkit-)?backdrop-filter:\s*([^;]+);/gm)].map((match) =>
      match[1]?.trim(),
    );
    expect(new Set(filters)).toEqual(new Set([FILTER, HEADER_FILTER, "none"]));
    const winPlatform = block(css.indexOf(':root[data-platform="windows"] {'));
    expect(winPlatform).toContain("--rc-separator: var(--rc-fill);");
    expect(css).toContain("--rc-composer-alpha: calc(var(--rc-glass-alpha) * 0.78);");
    expect(winPlatform).toContain("--rc-composer-alpha: max(52%, var(--rc-glass-alpha) * 0.78);");
    expect(css).toContain(
      "--rc-glass-alpha-strong: max(84%, var(--rc-glass-alpha) + var(--rc-window-tint) * 0.26);",
    );
    expect(css).toContain(
      "--rc-glass-pane: color-mix(in srgb, var(--rc-bg) max(52%, var(--rc-window-tint) * 0.62), transparent);",
    );
    // The composer keeps the sidebar's hue and takes the shared alpha and filter in every theme.
    expect(css).not.toContain("--rc-composer-filter");
    expect(css).not.toContain('[data-theme-name="nightly-black"]');
    for (const alpha of ["--rc-glass-bg", "--rc-glass-bg-strong", "--rc-glass-faint-bg"])
      expect(css).toContain(`${alpha}: color-mix(in srgb, var(--rc-surface-2) var(--rc-glass-alpha`);
    // Every surface that draws glass takes the one filter; none names a token of its own.
    for (const surface of [
      ".rc-glass {",
      ".rc-glass-faint {",
      ".rc-scrim {",
      ".rc-lightbox-scrim {",
      ".rc-glass-overlay {",
      "@utility elevated {",
    ])
      expect(block(css.indexOf(surface)), surface).toContain("@apply glass-filter;");
    expect(block(css.indexOf(".rc-header-glass::before {")), ".rc-header-glass::before {").toContain(
      "@apply header-glass-filter;",
    );
    expect(css).toContain(".rc-composer-card,\n.rc-composer {\n  border-radius: var(--rc-composer-radius);");
    const toastBlock = block(css.indexOf(".rc-toast {"));
    expect(toastBlock).toContain("background: var(--rc-surface-2);");
    expect(toastBlock).toContain("border: 1px solid");
    expect(toastBlock).not.toContain("glass-filter");
    // A `backdrop-filter` under an element that fades or slides samples an empty group, so the blur
    // drops for the length of the motion and snaps back at its end (#3299). Nothing that draws the
    // glass carries an animation, and the overview's keyframes animate only what a card can afford.
    const animated: string[] = [];
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1] ?? "";
      const body = match[2] ?? "";
      const glass = body.includes("backdrop-filter") || body.includes("@apply glass-filter");
      if (glass && body.includes("animation")) animated.push(selector.trim());
    }
    expect(animated).toEqual([]);
    // The motion may only be claimed by what is inside a card: the fade and rise by the body, the
    // fill fade by the card's own surface. An animation back on `.rc-overview-in`/`-out` themselves
    // would sit above the glass and bring the dropped blur straight back.
    const claims: string[] = [];
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const name = /animation:\s*(rc-overview-[\w-]+)/.exec(match[2] ?? "");
      if (name) claims.push(`${(match[1] ?? "").trim()} → ${name[1]}`);
    }
    expect(claims.sort()).toEqual([
      ".rc-overview-in .rc-overview-body → rc-overview-in",
      ".rc-overview-in .rc-overview-card → rc-overview-fill-in",
      ".rc-overview-out .rc-overview-body → rc-overview-out",
      ".rc-overview-out .rc-overview-card → rc-overview-fill-out",
    ]);
    // ...and each of them animates only what a still surface can afford.
    const allowed: Record<string, string[]> = {
      "rc-overview-in": ["opacity", "transform"],
      "rc-overview-out": ["opacity", "transform"],
      "rc-overview-fill-in": ["background-color"],
      "rc-overview-fill-out": ["background-color"],
    };
    for (const [name, properties] of Object.entries(allowed)) {
      const at = css.indexOf(`@keyframes ${name} {`);
      expect(at).toBeGreaterThanOrEqual(0);
      const block = css.slice(at, css.indexOf("\n}", at));
      const found = [...block.matchAll(/^\s+(\S+):/gm)].map((match) => match[1] ?? "");
      expect(found.length).toBeGreaterThan(0);
      for (const property of found) expect(properties).toContain(property);
    }
  });

  test("only the main card's fill lies between the main pane and the window material", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const app = readFileSync(join(SRC, "App.tsx"), "utf8");
    const sidebar = readFileSync(join(SRC, "ui/Sidebar.tsx"), "utf8");
    const start = css.indexOf(".rc-main-panel {");
    const panel = css.slice(start, css.indexOf("}", start));
    expect(panel).toContain("0 0 0 100vmax var(--rc-sidebar-bg)");
    const shell = app.match(/<div\s+data-tauri-drag-region\b[^>]*>/)?.[0];
    expect(shell).toBeDefined();
    expect(shell).not.toMatch(/\bbg-/);
    expect(shell).toContain('settings && "invisible"');
    const settings = readFileSync(join(SRC, "ui/Settings.tsx"), "utf8");
    expect(settings).toMatch(/rc-main-panel[^"]*\bbg-main\b/);
    expect(settings).not.toMatch(/\bbg-bg\b/);
    expect(sidebar).not.toContain("bg-sidebar-glass");
    for (const view of files(join(SRC, "ui")))
      expect(readFileSync(view, "utf8"), relative(SRC, view)).not.toMatch(/flex-1 flex-col bg-bg\b/);
  });

  test("Windows and Linux keep the glass, and only macOS and Windows have a window material", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    // The solid fallback is Reduce transparency's alone: Windows (WebView2) blurs like macOS, and
    // Linux turns it on through the class where WebKitGTK does not composite (lib/transparency.ts).
    const solid = ":root.reduce-transparency";
    expect(css).not.toMatch(/\[data-platform="(windows|linux)"\][^{]*\{[^}]*backdrop-filter: none/);
    const block = (selector: string) => {
      const start = css.indexOf(selector);
      expect(start).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf("}", start));
    };
    // Opaque fills: surface-2 for the glass and popovers, the composer hue for the composer, bg for scrims.
    const tokens = block(`${solid} {`);
    for (const token of [
      "--rc-sidebar-bg: var(--rc-sidebar);",
      "--rc-glass-bg: var(--rc-surface-2);",
      "--rc-glass-bg-strong: var(--rc-surface-2);",
      "--rc-glass-faint-bg: var(--rc-surface-2);",
      "--rc-scrim-bg: var(--rc-bg);",
      "--rc-lightbox-scrim-bg: var(--rc-bg);",
      "--rc-composer-bg: var(--rc-composer-hue);",
    ])
      expect(tokens, token).toContain(token);
    // Both filters are taken away, the header's pseudo-element included, on every surface that
    // would otherwise draw the glass.
    const surfaces = css.slice(css.indexOf(`${solid}\n  :is(`));
    const fallback = surfaces.slice(0, surfaces.indexOf("}"));
    expect(fallback).toContain("backdrop-filter: none;");
    expect(fallback).toContain("-webkit-backdrop-filter: none;");
    for (const surface of [
      ".rc-glass",
      ".rc-glass-faint",
      ".rc-glass-overlay",
      ".rc-composer",
      ".rc-composer-card",
      ".rc-composer-footer",
      ".rc-scrim",
      ".rc-lightbox-scrim",
      ".elevated",
      ".glass-filter",
    ])
      expect(fallback, surface).toContain(surface);
    expect(css).toContain(`${solid} .rc-header-glass::before {`);
    // The decorative blurs stay macOS's: the streaming reveal, and the banner's own (ui/NewThreadBanner.tsx).
    expect(block(':root:is([data-platform="windows"], [data-platform="linux"]) .rc-reveal')).toContain(
      "animation-name: rc-fade;",
    );
    // Only the window's material shows through, behind the sidebar alone, in its own
    // Transparency, and never under Reduce transparency (lib/material.ts sets the attribute).
    const material = ":root[data-material]:not(.reduce-transparency)";
    const tint = block(`${material} {`);
    expect(tint).toContain("--rc-window-tint: calc(100% - 0.92 * var(--rc-window-transparency))");
    expect(tint).toContain("var(--rc-sidebar) var(--rc-window-tint)");
    expect(tint).toContain("var(--rc-bg) var(--rc-window-tint)");
    expect(tint).toContain("--rc-glass-alpha: calc(var(--rc-window-tint) * 0.72)");
    expect(block(".rc-panel-card {")).toContain("var(--rc-main-bg, var(--rc-bg))");
    expect(css).toContain("--rc-pane-inset: 8px;");
    expect(block(".rc-main-panel {")).toContain(
      "margin: var(--rc-pane-inset) var(--rc-pane-inset) var(--rc-pane-inset) 0;",
    );
    expect(block(".rc-main-panel {")).toContain("border-radius: var(--rc-pane-corner);");
    expect(block(".rc-panel-card {")).toContain("border-radius: var(--rc-pane-corner);");
    expect(block(':root[data-platform="mac"] {')).toContain(
      "--rc-pane-corner: calc(16px - var(--rc-pane-inset));",
    );
    expect(block(':root[data-platform="windows"] {')).toContain(
      "--rc-pane-corner: max(4px, calc(8px - var(--rc-pane-inset)));",
    );
    expect(css).toContain("var(--rc-surface) var(--rc-window-tint)");
    expect(block(`${material} body {`)).toContain("background: transparent;");
    expect(css.match(/\[data-material\]/g)).toHaveLength(2);
    expect(css).toContain("--rc-glass-alpha: 72%;");
    const config = (name: string) =>
      JSON.parse(readFileSync(join(SRC, `../src-tauri/${name}`), "utf8")).app.windows[0];
    expect(config("tauri.windows.conf.json").transparent).toBe(true);
    expect(config("tauri.linux.conf.json").transparent).toBe(false);
    // Windows draws its own title bar (ui/WindowControls.tsx), so it has no native decorations
    // and no native title; Linux keeps both.
    expect(config("tauri.windows.conf.json").decorations).toBe(false);
    expect(config("tauri.windows.conf.json").titleBarStyle).toBeUndefined();
    expect(config("tauri.windows.conf.json").hiddenTitle).toBeUndefined();
    expect(config("tauri.linux.conf.json").decorations).toBe(true);
    // The page can drive the window it draws: drag its title row, and minimize, maximize and close.
    const capabilities = JSON.parse(readFileSync(join(SRC, "../src-tauri/capabilities/default.json"), "utf8"))
      .permissions as string[];
    for (const permission of [
      "core:window:allow-start-dragging",
      "core:window:allow-minimize",
      "core:window:allow-toggle-maximize",
      "core:window:allow-is-maximized",
      "core:window:allow-close",
    ])
      expect(capabilities).toContain(permission);
  });

  test("the main column is one stacking context under the sidebar's edge peek", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const panel = css.slice(css.indexOf(".rc-main-panel {"));
    expect(panel.slice(0, panel.indexOf("}"))).toContain("isolation: isolate;");
    const peek = /\.rc-edge-peek \{\s*z-index: (\d+);/.exec(css);
    expect(peek?.[1]).toBe("30");
    const composer = readFileSync(join(SRC, "ui/Composer.tsx"), "utf8");
    expect(composer).toContain("rc-composer relative z-10");
  });

  test("floating thread info stays visible at rest beside the chat", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const start = css.indexOf(".rc-floating-info {");
    expect(start).toBeGreaterThanOrEqual(0);
    const resting = css.slice(start, css.indexOf("}", start));
    expect(resting).not.toContain("visibility: hidden");
    expect(resting).not.toContain("opacity: 0");
    expect(resting).not.toContain("pointer-events: none");
    expect(css).not.toContain(".rc-floating-info-handle");
    expect(css).toContain(".rc-chat-column[data-info-beside]");
  });

  test("index.css's built-in themes match lib/themes.ts", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const block = (selector: string) => {
      const start = css.indexOf(selector);
      expect(start).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf("}", start));
    };
    const light = block(":root {\n  color-scheme: light;");
    const dark = block(':root[data-theme="dark"] {');
    const media = block(':root:not([data-theme="light"]) {');
    for (const [theme, blocks] of [
      [BUILTIN_THEMES.find((t) => t.mode === "light")!, [light]],
      [BUILTIN_THEMES.find((t) => t.mode === "dark")!, [dark, media]],
    ] as const) {
      for (const b of blocks)
        for (const t of TOKENS) expect(b).toContain(`${cssName(t)}: ${theme.tokens[t]};`);
    }
  });

  test("the composer bottom fade keeps a static height independent of composer height and spans full pane width", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    const start = css.indexOf(".rc-composer-fade {");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = css.slice(start, css.indexOf("}", start));
    expect(block).toMatch(/height:\s*\d+px;/);
    expect(block).not.toContain("--rc-stack-height");
    const chat = readFileSync(join(SRC, "ui/ChatView.tsx"), "utf8");
    expect(chat).not.toContain("rc-composer-fade");
    expect(chat).not.toContain("rc-chat-top-fade");
    const transcript = readFileSync(join(SRC, "ui/Transcript.tsx"), "utf8");
    expect(transcript).toContain('overscrollBehavior: "contain none"');
    expect(transcript).toContain(
      'className="rc-chat-top-fade pointer-events-none absolute inset-x-0 top-0 z-10"',
    );
    expect(transcript).toContain(
      'className="rc-composer-fade pointer-events-none absolute inset-x-0 bottom-0 z-10"',
    );
  });

  test("Windows header controls keep dedicated clearance across chat, side panel, and Settings", () => {
    const mainHeader = readFileSync(join(SRC, "ui/MainHeader.tsx"), "utf8");
    expect(mainHeader).toContain("isDockedPanel(s.panel, s.detailsDocked");
    expect(mainHeader).toContain("windowControlsCardInset(appPlatform())");
    const rightPanel = readFileSync(join(SRC, "ui/RightPanel.tsx"), "utf8");
    expect(rightPanel).toContain("windowControlsCardInset(appPlatform())");
    const panelTabs = readFileSync(join(SRC, "ui/PanelTabs.tsx"), "utf8");
    expect(panelTabs).toContain("overflow-x-auto");
    expect(panelTabs).toContain("overflow-hidden");
    const settings = readFileSync(join(SRC, "ui/Settings.tsx"), "utf8");
    expect(settings).toContain("windowControlsCardInset(platform)");
    expect(settings).toContain("py-0.5 pr-2 pl-4");
  });

  test("plain Enter in the rich composer never inserts a newline on repeat or fallback", () => {
    const rich = readFileSync(join(SRC, "ui/RichField.tsx"), "utf8");
    expect(rich).not.toContain('{ key: "Enter", run: insertNewline');
    expect(rich).toContain('{ key: "Enter", run: () => true, shift: insertNewline }');
    const composer = readFileSync(join(SRC, "ui/Composer.tsx"), "utf8");
    expect(composer).toMatch(
      /if \(e\.key === "Enter" && !e\.shiftKey && !e\.altKey\) \{\s*e\.preventDefault\(\);[\s\S]*?if \(e\.repeat\) return;/,
    );
  });
});
