import { describe, expect, test } from "bun:test";
import { MOCK_CHARTS, MOCK_DASH, MOCK_KIT, MOCK_PROPOSAL, MOCK_REVIEW, MOCK_VIEW } from "../acp/mock";
import {
  AutoRun,
  claimLive,
  clearHalt,
  HoverSize,
  haltOf,
  haltView,
  liveCount,
  releaseLive,
  rememberedHeight,
  rememberHeight,
  SendGate,
  StreamPump,
  Watchdog,
} from "./host";
import { kitHelpers } from "./kit";
import {
  BASE_CSS,
  buildPage,
  buildStreamPage,
  CHART_THEME_SCRIPT,
  PAGE_CSP,
  pageTheme,
  previewable,
  runtimeScript,
  usesChart,
  varsCss,
} from "./page";
import {
  blockProblem,
  blockTitle,
  clampHeight,
  closeOpenTags,
  MAX_LIVE,
  splitReply,
  stripEmptyTags,
  viewMessage,
} from "./parse";

/** Views as SmartUIView drives them: run whenever `ready` and not live, until nothing changes. */
function simulate(count: number) {
  const views = Array.from({ length: count }, (_, i) => ({
    id: `view${i}`,
    gate: new AutoRun(),
    live: false,
    starts: 0,
  }));
  const settle = () => {
    for (let round = 0; round < 1000; round++) {
      const next = views.find((v) => !v.live && v.gate.ready);
      if (!next) return round;
      next.starts++;
      next.live = true;
      claimLive(
        next.id,
        () => {
          next.gate.evicted();
          next.live = false;
        },
        () => next.gate.inView,
      );
    }
    throw new Error("views keep evicting each other");
  };
  const clear = () => {
    for (const v of views) releaseLive(v.id);
  };
  return { views, settle, clear };
}

describe("live views", () => {
  test("more views in sight than may run settles instead of looping", () => {
    const { views, settle, clear } = simulate(MAX_LIVE + 2);
    for (const v of views) v.gate.see(true);
    settle();
    expect(views.map((v) => v.starts)).toEqual(views.map(() => 1));
    expect(liveCount()).toBe(MAX_LIVE);
    // The two that started first gave way, and stay out while still in sight.
    expect(views.filter((v) => !v.live).map((v) => v.id)).toEqual(["view0", "view1"]);
    settle();
    expect(views.reduce((n, v) => n + v.starts, 0)).toBe(MAX_LIVE + 2);
    clear();
  });

  test("an evicted view runs again only after leaving and coming back", () => {
    const { views, settle, clear } = simulate(MAX_LIVE + 1);
    for (const v of views) v.gate.see(true);
    settle();
    const evicted = views[0]!;
    expect(evicted.live).toBe(false);
    expect(evicted.gate.ready).toBe(false);
    evicted.gate.see(false);
    expect(evicted.gate.ready).toBe(false);
    evicted.gate.see(true);
    expect(evicted.gate.ready).toBe(true);
    settle();
    expect(evicted.live).toBe(true);
    // It took the slot of the oldest in sight, which now waits the same way, so this ends too.
    expect(views[1]!.live).toBe(false);
    expect(views[1]!.gate.ready).toBe(false);
    clear();
  });

  test("a view out of sight is evicted first, and may run when it comes back", () => {
    const { views, settle, clear } = simulate(MAX_LIVE + 1);
    for (const v of views.slice(0, MAX_LIVE)) v.gate.see(true);
    settle();
    const hidden = views[2]!;
    hidden.gate.see(false);
    views[MAX_LIVE]!.gate.see(true);
    settle();
    expect(hidden.live).toBe(false);
    expect(views[0]!.live).toBe(true);
    // Evicted while out of sight: it has already left, so nothing holds it back.
    hidden.gate.see(true);
    expect(hidden.gate.ready).toBe(true);
    clear();
  });

  test("a claim replaces the same view's slot and never evicts it", () => {
    let stopped = 0;
    claimLive("same", () => stopped++);
    claimLive("same", () => stopped++);
    expect(liveCount()).toBe(1);
    expect(stopped).toBe(0);
    releaseLive("same");
    expect(liveCount()).toBe(0);
  });

  test("heights are kept per source and bounded", () => {
    rememberHeight("first", 300);
    expect(rememberedHeight("first")).toBe(300);
    rememberHeight("first", 320);
    expect(rememberedHeight("first")).toBe(320);
    for (let i = 0; i < 200; i++) rememberHeight(`other${i}`, i);
    expect(rememberedHeight("first")).toBeUndefined();
    expect(rememberedHeight("other199")).toBe(199);
  });

  test("a halt stays until it is cleared, for a later mount to read", () => {
    haltView("key", { kind: "stopped" });
    expect(haltOf("key")).toEqual({ kind: "stopped" });
    haltView("key", { kind: "failed", reason: "busy" });
    expect(haltOf("key")).toEqual({ kind: "failed", reason: "busy" });
    clearHalt("key");
    expect(haltOf("key")).toBeUndefined();
  });
});

describe("the view watchdog", () => {
  const tick = 500;
  const watch = (start = 0) => new Watchdog(start, 5000, 3000, tick);

  test("a page in sight that goes quiet for 3 seconds is stopped", () => {
    const dog = watch();
    dog.sign(0);
    let verdict = null;
    for (let now = tick; now <= 4000 && !verdict; now += tick) verdict = dog.check(now, true);
    expect(verdict).toBe("stopped-answering");
  });

  test("a page that never answers did not load", () => {
    const dog = watch();
    let verdict = null;
    for (let now = tick; now <= 6000 && !verdict; now += tick) verdict = dog.check(now, true);
    expect(verdict).toBe("did-not-load");
  });

  test("a page out of sight or in a hidden window is not called busy", () => {
    const dog = watch();
    dog.sign(0);
    for (let now = tick; now <= 20_000; now += tick) expect(dog.check(now, false)).toBeNull();
    expect(dog.check(20_000 + tick, true)).toBeNull();
  });

  test("a check that came late blames the app, not the page", () => {
    const dog = watch();
    dog.sign(0);
    expect(dog.check(tick, true)).toBeNull();
    expect(dog.check(6000, true)).toBeNull();
    dog.sign(6100);
    expect(dog.check(6000 + tick, true)).toBeNull();
  });
});

describe("smart ui", () => {
  test("only `rustcode-ui` fences run; others stay Markdown", () => {
    const reply =
      "Intro\n\n```rustcode-ui v1\n<b>hi</b>\n```\n\n```html\n<b>no</b>\n```\n```rustcode-ui v9\n<b>no</b>\n```\nEnd";
    const parts = splitReply(reply);
    expect(parts.map((p) => p.kind)).toEqual(["markdown", "ui", "markdown"]);
    expect(parts[1]).toEqual({ kind: "ui", source: "<b>hi</b>", complete: true, index: 0 });
    expect(parts[2]?.kind === "markdown" && parts[2].text).toContain("```html");
  });

  test("a fence that leaves the version off still draws", () => {
    expect(splitReply("```rustcode-ui\n:: list Issues\n- #285 | Edits refused\n```\n\nNext?")).toEqual([
      { kind: "ui", source: ":: list Issues\n- #285 | Edits refused", complete: true, index: 0 },
      { kind: "markdown", text: "\nNext?" },
    ]);
  });

  test("an unfinished block is marked so", () => {
    const parts = splitReply("```rustcode-ui v1\n<div>");
    expect(parts).toEqual([{ kind: "ui", source: "<div>", complete: false, index: 0 }]);
  });

  test("a closing fence with the next message glued on still closes the view", () => {
    const parts = splitReply("Shipped.\n\n```rustcode-ui v1\n:: stats\n- 8 | PRs\n```Noted — all merged.");
    expect(parts).toEqual([
      { kind: "markdown", text: "Shipped.\n" },
      { kind: "ui", source: ":: stats\n- 8 | PRs", complete: true, index: 0 },
      { kind: "markdown", text: "Noted — all merged." },
    ]);
  });

  test("shorthand after a closed fence joins that view", () => {
    const reply =
      "Done.\n\n```rustcode-ui v1\n<div>hero</div>\n```\n\n:: bars Time\n- Build | 962\n\n:: callout info\nNo retries.\n\nThanks.";
    const parts = splitReply(reply);
    expect(parts.map((p) => p.kind)).toEqual(["markdown", "ui", "markdown"]);
    expect(parts[1]).toEqual({
      kind: "ui",
      source: "<div>hero</div>\n\n:: bars Time\n- Build | 962\n\n:: callout info\nNo retries.",
      complete: true,
      index: 0,
    });
  });

  test("shorthand with no fence is a view; unknown names stay text", () => {
    expect(splitReply("Intro\n:: stats\n- 3 | Runs").map((p) => p.kind)).toEqual(["markdown", "ui"]);
    expect(splitReply(":: gauge x\n- a").map((p) => p.kind)).toEqual(["markdown"]);
    expect(splitReply(":: stats\n- 3 | Runs", false)).toEqual([
      { kind: "ui", source: ":: stats\n- 3 | Runs", complete: false, index: 0 },
    ]);
  });

  test("a fence inside another fence is not a block", () => {
    const parts = splitReply("````md\n```rustcode-ui v1\nx\n```\n````");
    expect(parts.map((p) => p.kind)).toEqual(["markdown"]);
  });

  const TITLES = [
    ":: kv",
    "- First render | [video](/Users/me/render/debug/look4/4126920175/youtube-video/v.mp4)",
    "- Second render | [video](/Users/me/render/debug/look4/4539246830/youtube-video/v.mp4)",
    "",
    ":: callout info Suggested titles",
    "First: **one miss. ONE. 😭**",
    "Second: **zero thoughts, only circles 🎹**",
    "",
    ":: actions",
    "- Upload with these titles | Go: upload all 11 with the suggested titles, YouTube as private",
    "- Less dark first | Set the dim to about 74% and render the first Short again",
  ].join("\n");

  test("a block indented under a list item draws, as Markdown reads it", () => {
    const indented = TITLES.split("\n")
      .map((line) => (line ? `    ${line}` : line))
      .join("\n");
    const reply = `Here they are:\n\n- Suggested titles\n\n    \`\`\`rustcode-ui\n${indented}\n    \`\`\`\n\nUpload?`;
    const parts = splitReply(reply);
    expect(parts.map((p) => p.kind)).toEqual(["markdown", "ui", "markdown"]);
    expect(parts[1]).toEqual({ kind: "ui", source: TITLES, complete: true, index: 0 });
  });

  test("a block written inside a blockquote draws, with its quote markers off", () => {
    const quoted = TITLES.split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
    expect(splitReply(`> \`\`\`rustcode-ui v1\n${quoted}\n> \`\`\``)).toEqual([
      { kind: "ui", source: TITLES, complete: true, index: 0 },
    ]);
  });

  test("words after the version still draw the block; another version stays Markdown", () => {
    expect(splitReply("```rustcode-ui v1 title=Suggested titles\n:: stats\n- 3 | Runs\n```")).toEqual([
      { kind: "ui", source: ":: stats\n- 3 | Runs", complete: true, index: 0 },
    ]);
    expect(splitReply("```rustcode-ui html\n:: stats\n- 3 | Runs\n```").map((p) => p.kind)).toEqual(["ui"]);
    expect(splitReply("```rustcode-ui v2\n:: stats\n- 3 | Runs\n```").map((p) => p.kind)).toEqual([
      "markdown",
    ]);
  });

  test("a reply with Windows line endings draws the same", () => {
    const crlf = `Intro\r\n\r\n\`\`\`rustcode-ui v1\r\n${TITLES.replace(/\n/g, "\r\n")}\r\n\`\`\`\r\n`;
    expect(splitReply(crlf)).toEqual([
      { kind: "markdown", text: "Intro\n" },
      { kind: "ui", source: TITLES, complete: true, index: 0 },
    ]);
  });

  test("a partly arrived fragment renders: its open tags are closed", () => {
    expect(closeOpenTags('<div class="a"><p>hi')).toBe('<div class="a"><p>hi</p></div>');
    expect(closeOpenTags("<table><tr><td>1")).toBe("<table><tr><td>1</td></tr></table>");
    // A tag still being written is dropped, not shown as text.
    expect(closeOpenTags("<p>ok</p><div cla")).toBe("<p>ok</p>");
    expect(closeOpenTags("<p>ok</p><div")).toBe("<p>ok</p>");
    expect(closeOpenTags('<div class="a">x</div')).toBe('<div class="a">x</div>');
    // Nothing that needs closing.
    expect(closeOpenTags("<p>done</p>")).toBe("<p>done</p>");
    expect(closeOpenTags('<br><img src="data:,"><input value="1">')).toBe(
      '<br><img src="data:,"><input value="1">',
    );
    expect(closeOpenTags('<svg><path d="M0 0"/></svg>')).toBe('<svg><path d="M0 0"/></svg>');
    // Raw text runs to its own closing tag, or to the end of what has arrived.
    expect(closeOpenTags("<style>p { color: red")).toBe("<style>p { color: red</style>");
    expect(closeOpenTags("<style>p { color: red</style><p>x")).toBe("<style>p { color: red</style><p>x</p>");
    // A comment or doctype that has not finished yet is dropped with its open tags.
    expect(closeOpenTags("<div><!-- note")).toBe("<div></div>");
    expect(closeOpenTags("<!doctype html><p>x")).toBe("<!doctype html><p>x</p>");
    // A `<` in the text is text, and a stray close tag closes nothing.
    expect(closeOpenTags("<p>a < b")).toBe("<p>a < b</p>");
    expect(closeOpenTags("</div><p>x")).toBe("</div><p>x</p>");
    // The end of a streamed table is a whole block again.
    expect(closeOpenTags("<table><tr><td>1</td></tr></table>")).toBe("<table><tr><td>1</td></tr></table>");
  });

  test("an empty style or script tag is dropped from the page", () => {
    expect(stripEmptyTags("<style></style><p>x</p>")).toBe("<p>x</p>");
    expect(stripEmptyTags("<script>\n </script><p>x</p>")).toBe("<p>x</p>");
    expect(stripEmptyTags("<style>p{margin:0}</style>")).toBe("<style>p{margin:0}</style>");
    expect(stripEmptyTags("<script>let a=1;</script>")).toBe("<script>let a=1;</script>");
    const page = buildPage(
      "<style></style><script></script><p>x</p>",
      "tok",
      pageTheme("light", () => "#000"),
    );
    expect(page).not.toContain("<style></style>");
    expect(page).not.toContain("<script></script>");
  });

  test("limits", () => {
    expect(blockProblem("  ")).toMatch(/empty/);
    expect(blockProblem("x".repeat(512 * 1024 + 1))).toMatch(/512 KB/);
    expect(blockProblem("<p>ok</p>")).toBeNull();
    expect(clampHeight(100.01)).toBe(101);
    expect(clampHeight(100)).toBe(100);
    expect(clampHeight(10)).toBe(48);
    expect(clampHeight(5000)).toBe(5000);
    expect(blockTitle("<title>Runs</title><p>")).toBe("Runs");
    expect(viewMessage("  hi ")).toBe("hi");
    expect(viewMessage("x".repeat(2001))).toBeNull();
    expect(viewMessage(42)).toBeNull();
  });

  test("full HTML documents inject T3 theme tokens and minimal base CSS without #rc-root", async () => {
    const { graphicColorOn } = await import("./theme");
    const { HTML_BASE_CSS, isFullHtmlDocument } = await import("./bootstrap");
    const theme = pageTheme("dark", (name) => {
      if (name === "--rc-bg") return "#0d1117";
      if (name === "--rc-accent") return "#1f2328";
      if (name === "--rc-text") return "#f0f6fc";
      return "#30363d";
    });
    expect(theme.vars["--background"]).toBe("#0d1117");
    expect(theme.vars["--foreground"]).toBe("#f0f6fc");
    expect(theme.vars["--chart-1"]).toBe(graphicColorOn("#1f2328", "#0d1117"));
    expect(theme.vars["--chart-1"]).not.toBe("#1f2328");
    expect(theme.vars["--chart-6"]).toBeDefined();

    const doc =
      "<!doctype html><html><head><title>Custom</title><style>.box{padding:16px}</style></head><body><div class='box'>Hello</div></body></html>";
    expect(isFullHtmlDocument(doc)).toBe(true);
    expect(previewable(doc)).toBe(false);
    const built = buildPage(doc, "tok", theme);
    expect(built).toContain(`content="${PAGE_CSP}"`);
    expect(built).toContain(HTML_BASE_CSS);
    expect(built).toContain("--background: #0d1117;");
    expect(built).toContain(".box{padding:16px}");
    expect(built).not.toContain('<div id="rc-root">');
    expect(built).toContain("Element.prototype.scrollIntoView=");
    expect(built).toContain('type:"open-image"');
    expect(built).toContain('type:"escape"');
  });

  test("a view that names the library is not previewed, and a plain one is", () => {
    const chart =
      '<title>C</title><div class="rc-chart"><canvas></canvas></div>\n<script src="rustcode-lib:chart.js"></script>';
    expect(previewable(chart)).toBe(false);
    expect(previewable('<title>T</title><table class="rc-table">…</table>')).toBe(true);
    // A tag that is not the bundled name is not the library, and does not stop a preview.
    expect(previewable('<script src="rustcode-lib:other.js"></script>')).toBe(true);
    expect(previewable("```js\nnew Chart(c)\n```")).toBe(true);
  });

  test("the page carries the policy, the variables, the runtime and Chart.js once", () => {
    const theme = pageTheme("dark", (name) => (name === "--rc-text" ? "rgb(255 255 255 / 0.88)" : "#123456"));
    const source =
      '<script src="rustcode-lib:chart.js"></script><script src="rustcode-lib:chart.js"></script><p>x</p>';
    expect(usesChart(source)).toBe(true);
    const page = buildPage(source, "tok", theme, "var Chart={}; // </script> inside");
    expect(page).toContain(`content="${PAGE_CSP}"`);
    expect(page).toContain("--rc-text: rgb(255 255 255 / 0.88);");
    expect(page).toContain("--rc-series-8: #ff375f;");
    expect(page).toContain("color-scheme: dark");
    expect(page.match(/var Chart=\{\}/g)).toHaveLength(1);
    expect(page).not.toContain("// </script> inside");
    expect(page).toContain('"tok"');
    for (const name of [
      ".rc-row",
      ".rc-col",
      ".rc-grid",
      ".rc-gap-4",
      ".rc-muted",
      ".rc-mono",
      ".rc-num",
      ".rc-card",
      ".rc-scroll",
    ]) {
      expect(page).toContain(name);
    }
  });

  test("the page follows the app's radius, fonts and series, on every platform", () => {
    const tokens: Record<string, string> = {
      "--rc-accent": "#ff8800",
      "--rc-radius-md": "4px",
      "--rc-radius-sm": "3px",
      "--radius-full": "9999px",
      "--text-callout": "14px",
      "--text-sub": "12px",
      "--text-caption": "11px",
      "--text-title3": "17px",
      "--text-title": "26px",
    };
    const theme = pageTheme("dark", (name) => tokens[name] ?? "#000", {
      sans: "Inter, sans-serif",
      mono: "JetBrains Mono, monospace",
    });
    expect(theme.vars["--rc-radius"]).toBe("4px");
    expect(theme.vars["--rc-radius-sm"]).toBe("3px");
    expect(theme.vars["--rc-radius-pill"]).toBe("9999px");
    expect(theme.vars["--rc-text-size"]).toBe("14px");
    expect(theme.vars["--rc-text-size-value"]).toBe("26px");
    expect(theme.vars["--rc-font"]).toBe("Inter, sans-serif");
    expect(theme.vars["--rc-mono"]).toBe("JetBrains Mono, monospace");
    // The accent leads the series, so charts follow a custom theme too.
    expect(theme.vars["--rc-series-1"]).toBe("#ff8800");
    expect(theme.vars["--rc-series-2"]).toBe("#ff9f0a");
    // A theme change posts the same variables the page started with.
    const css = varsCss(theme);
    expect(css).toContain("--rc-radius: 4px;");
    expect(css).toContain("--rc-font: Inter, sans-serif;");
    expect(css).toContain("--rc-series-1: #ff8800;");
  });

  test("a hover never changes the size the app reserved", () => {
    const theme = pageTheme("light", () => "#000");
    const script = runtimeScript("tok", theme);
    // Measured from the in-flow root, so an absolutely placed tip or bar label is not counted.
    expect(script).toContain('getElementById("rc-root")');
    expect(script).not.toContain("body.scrollHeight");
    // The page says when the pointer is in it, and the app holds a height that moves then.
    expect(script).toContain('type: "hover"');
    expect(script).toContain('addEventListener("pointerout"');
    const page = buildPage("<p>x</p>", "tok", theme);
    expect(page).toContain('<div id="rc-root"><p>x</p></div>');
    // A reveal, not a layout change: no scrollbar and no display swap under the pointer.
    expect(BASE_CSS).toContain("html { overflow: hidden; }");
    // The gap is between drawn blocks: a leading <title> must not hand the first block a margin
    // that collapses out of the root and leaves the measured height 12px short.
    expect(BASE_CSS).toContain("#rc-root, #rc-stream { display: flow-root; }");
    expect(BASE_CSS).toContain(
      "#rc-root > :not(title, style, script, link, meta, template) ~ :not(title, style, script, link, meta, template)",
    );
    expect(BASE_CSS).not.toContain("#rc-root > * + *");
    expect(BASE_CSS).toContain(
      ".rc-tip:hover > span, .rc-tip:focus > span { visibility: visible; opacity: 1; }",
    );
    expect(BASE_CSS).toContain(".rc-bar[data-rc-tip]:hover::after { visibility: visible; opacity: 1; }");
    expect(BASE_CSS).not.toContain(".rc-tip > span { display: none");
  });

  test("a height measured under the pointer waits for it to leave", () => {
    const gate = new HoverSize(300);
    expect(gate.measure(300)).toBe(300);
    gate.hover(true);
    // A tip near the bottom opens: not drawn until the pointer is gone.
    expect(gate.measure(360)).toBeNull();
    expect(gate.measure(340)).toBeNull();
    expect(gate.value).toBe(300);
    // Moving to another tip still does not move the chat below.
    expect(gate.hover(true)).toBeNull();
    expect(gate.hover(false)).toBeNull();
    expect(gate.value).toBe(300);
    expect(gate.measure(300)).toBe(300);
    // A click may legitimately open a panel under the pointer.
    gate.hover(true);
    expect(gate.measure(420, true)).toBe(420);
    expect(gate.value).toBe(420);
  });

  test("one type scale and one chart height", () => {
    // A view grows to its content: the page has no body cap, so only `.rc-scroll` or the
    // view's own CSS bounds anything.
    expect(BASE_CSS).not.toContain("max-height: 720px");
    expect(BASE_CSS).toContain("html { overflow: hidden; }");
    expect(BASE_CSS).toContain(".rc-scroll { max-height: 320px; overflow: auto; }");
    expect(BASE_CSS).toContain("var(--rc-text-size-value)");
    expect(BASE_CSS).toContain("var(--rc-text-size-xs)");
    expect(BASE_CSS).toContain(".rc-chart { position: relative; height: 240px; }");
    expect(BASE_CSS).toContain(".rc-chart[data-size=sm]");
    expect(BASE_CSS).toContain(".rc-chart[data-size=lg]");
  });

  test("the mock's views are kit only, on the theme and the rhythm", () => {
    for (const lines of [MOCK_VIEW, MOCK_KIT, MOCK_CHARTS, MOCK_DASH, MOCK_PROPOSAL, MOCK_REVIEW]) {
      const source = splitReply(lines.join(""))
        .filter((p) => p.kind === "ui")
        .map((p) => p.source)
        .join("");
      expect(source).not.toMatch(/style="[^"]*(color|font-size|font-family|height)/i);
      expect(source).not.toMatch(/#[0-9a-f]{3,6}\b/i);
    }
  });

  test("list items wrap descriptions and keep badges intact", () => {
    expect(BASE_CSS).toContain(".rc-item:has(> div, > p) { justify-content: flex-start; }");
    expect(BASE_CSS).toContain(".rc-item > div, .rc-item > p { flex: 0 0 100%; margin: 0; }");
    expect(BASE_CSS).toContain(".rc-item > .rc-badge, .rc-item > .rc-chip { flex: none; }");
    expect(BASE_CSS).toContain(".rc-item > * { min-width: 0; overflow-wrap: anywhere; }");
  });

  test("an item written as a sentence reads as one paragraph", () => {
    // A bold lead, words and code in one item were flex items each, spread across the row.
    expect(BASE_CSS).toContain(".rc-item.rc-prose { display: block; }");
    expect(
      buildPage(
        "<title>t</title>",
        "tok",
        pageTheme("dark", () => "#000"),
      ),
    ).toContain('item.classList.add("rc-prose")');
  });

  test("no tag or kit class zeroes a margin the panel rhythm sets", () => {
    // `p { margin: 0 }`, `h3 { margin: 0 }`, `.rc-steps { margin: 0 }` outranked the
    // zero-specificity rhythm, so a tab panel's lead, plan and next heading touched.
    expect(BASE_CSS).toContain(
      ":where(h1, h2, h3, h4, p, ol, ul, pre, hr, blockquote, figure) { margin: 0; }",
    );
    for (const rule of BASE_CSS.match(
      /^(h1, h2, h3, h4|p|pre|hr|\.rc-title|\.rc-lead|\.rc-list|\.rc-steps) \{[^}]*\}/gm,
    ) ?? [])
      expect(rule).not.toContain("margin");
    // A heading opens a new part, a little further from the block before it.
    expect(BASE_CSS).toContain("~ :where(h1, h2, h3, h4) { margin-top: 24px; }");
  });

  test("a table's long code and links wrap cleanly so it fits the reply", () => {
    // Inline code wraps at path/identifier boundaries (<wbr> + break-word) before splitting mid-word,
    // keys and raw URLs break anywhere, and headings wrap at spaces.
    expect(BASE_CSS).toContain(".rc-table code { overflow-wrap: break-word; }");
    expect(BASE_CSS).toContain(
      ".rc-table .rc-badge { max-width: 100%; padding: 2px 8px; line-height: 16px; border-radius: min(var(--rc-radius-pill), 9px); white-space: normal; overflow-wrap: break-word; }",
    );
    expect(BASE_CSS).toContain(".rc-table :is(kbd, a) { overflow-wrap: anywhere; }");
    expect(BASE_CSS).toContain(".rc-table { overflow-wrap: normal;");
    expect(BASE_CSS).toContain(".rc-table-box { overflow-x: auto;");
    expect(BASE_CSS).toContain("box-decoration-break: clone;");
    expect(BASE_CSS).not.toMatch(/\.rc-table th \{[^}]*white-space: nowrap/);
    const { rcCodeParts } = kitHelpers();
    expect(rcCodeParts("apps/desktop/src/ui/JobRunBar.tsx:3")).toEqual([
      "apps/",
      "desktop/",
      "src/",
      "ui/",
      "JobRunBar.",
      "tsx:",
      "3",
    ]);
    expect(rcCodeParts("https://github.com/a/b")).toEqual(["https://", "github.", "com/", "a/", "b"]);
    expect(rcCodeParts(":: cards")).toEqual([":: cards"]);
    expect(rcCodeParts("plain")).toEqual(["plain"]);
  });

  test("blocks inside a panel, section, column, card or details keep the page's rhythm", () => {
    // A tab panel's lead, bars, subheading, table and stats once butted against each other.
    const nested = BASE_CSS.match(
      /:where\(section, \[data-rc-panel\], details, \.rc-card[^{]*\{ margin-top: 16px; \}/,
    );
    expect(nested?.[0]).toContain("~ :where(:not(title, style, script, summary))");
    // Layouts that space their own children are left alone.
    expect(nested?.[0]).toContain(":where(:not(.rc-row, .rc-grid, .rc-stats, .rc-hero, .rc-head, .rc-bars");
    expect(nested?.[0]).toContain('.rc-col:not([class*="rc-gap-"])');
    // A label or heading sits close to the block it names, at the top level and in a dashboard too.
    expect(BASE_CSS).toContain(
      "> :where(.rc-label, h1, h2, h3, h4) + :where(:not(title, style, script)) { margin-top: 6px; }",
    );
    expect(BASE_CSS).toContain(
      ":is(#rc-root, #rc-stream, #rc-root .rc-dash, #rc-stream .rc-dash) > :is(.rc-label, h1, h2, h3, h4) + :not(title, style, script) { margin-top: 6px; }",
    );
    // The dashboard keeps its wider rhythm.
    expect(BASE_CSS).toContain(
      "#rc-stream .rc-dash > :not(title, style, script) ~ :not(title, style, script) { margin-top: 28px; }",
    );
  });

  test("bar rows are thick rounded bars with room between them", () => {
    expect(BASE_CSS).toContain("max-content; gap: 10px 12px;");
    expect(BASE_CSS).toMatch(/\.rc-bar::before \{[^}]*height: 22px; border-radius: 6px/);
    expect(BASE_CSS).toMatch(/\.rc-bar > i \{[^}]*height: 22px; border-radius: 6px/);
    expect(BASE_CSS).toMatch(/\.rc-badge \{[^}]*white-space: nowrap/);
  });

  test("the kit is in the page's stylesheet, in variables only", () => {
    for (const name of [
      ".rc-title",
      ".rc-lead",
      ".rc-label",
      ".rc-stats",
      ".rc-stat-value",
      ".rc-stat-label",
      ".rc-stat-note",
      ".rc-head",
      ".rc-hero",
      ".rc-hero-value",
      ".rc-hero-delta",
      ".rc-flat",
      ".rc-dash",
      ".rc-chart[data-size=xl]",
      ".rc-badge",
      ".rc-ok",
      ".rc-warn",
      ".rc-bad",
      ".rc-info",
      ".rc-progress",
      ".rc-bars",
      ".rc-bar",
      ".rc-table",
      ".rc-list",
      ".rc-item",
      ".rc-steps",
      ".rc-step",
      ".rc-done",
      ".rc-active",
      ".rc-failed",
      ".rc-todo",
      ".rc-findings",
      ".rc-finding",
      ".rc-finding-note",
      ".rc-details",
      ".rc-tree",
      ".rc-term",
      ".rc-callout",
      ".rc-chip",
      ".rc-tabs",
      ".rc-tip",
      ".rc-chart",
      ".rc-donut-total",
      ".rc-spark",
      ".rc-spark-line",
      "data-rc-sort",
      "data-rc-tip",
      "aria-sort",
    ]) {
      expect(BASE_CSS).toContain(name);
    }
    const kit = BASE_CSS.slice(BASE_CSS.indexOf(".rc-title"));
    expect(kit).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(kit).toContain("prefers-reduced-motion");
  });

  test("the runtime measures the content and carries the kit's behaviour", () => {
    const script = runtimeScript(
      "tok",
      pageTheme("light", () => "#000"),
    );
    expect(script).not.toContain("root.scrollHeight");
    expect(script).toContain("observer.observe(document.body)");
    expect(script).toContain('data.type === "focus-modality"');
    expect(script).toContain('event.key !== "Tab"');
    // The app's Tab setting reaches the frame with the modality, and a bare Tab is cancelled
    // on the page background while it is off.
    expect(script).toContain("tabFocus = data.tabFocus !== false");
    expect(script).toContain("if (!tabFocus && bare && pageFocused)");
    expect(script).toContain('addEventListener("pointerdown"');
    expect(script).not.toContain('window.addEventListener("blur"');
    expect(BASE_CSS).toContain(":root[data-keyboard-nav] :focus-visible");
    expect(BASE_CSS).toContain(":root[data-keyboard-nav] :is(input, select, textarea):focus-visible");
    for (const part of [
      'addEventListener("click"',
      'addEventListener("keydown"',
      'addEventListener("DOMContentLoaded"',
      "[data-rc-send]",
      "[data-rc-copy]",
      "[data-rc-tab]",
      "[data-rc-panel]",
      '"Copied"',
      "sortTable",
      "data-rc-sort",
      "rcSparkValues",
      "rcSparkPoints",
      ".rc-spark[data-values]",
      "aria-sort",
    ]) {
      expect(script).toContain(part);
    }
    // The delegated send goes through `rustcode.send`, which checks the user's gesture.
    expect(script).toContain("rustcode.send(text)");
    expect(script.match(/post\(\{ type: "send"/g)).toHaveLength(1);
    // A generated script that does not parse would break every view; check it here.
    expect(() => new Function(script)).not.toThrow();
  });

  test("a form's fields ride along and a context is a JSON fence", () => {
    const script = runtimeScript(
      "tok",
      pageTheme("light", () => "#000"),
    );
    // Both go the one way out, through `rustcode.send`.
    expect(script).toContain("new FormData(form)");
    expect(script).toContain('lines.join("\\n")');
    // A form marked data-rc-send sends on submit, never on a click into it.
    expect(script).toContain('form.hasAttribute("data-rc-send")');
    expect(script).toContain('send.tagName !== "FORM"');
    expect(script).toContain("JSON.stringify(context, null, 2)");
    expect(script).toContain("send(text, context)");
    // A submit never navigates the frame.
    expect(script).toContain('addEventListener("submit"');
    expect(script).toContain("event.preventDefault()");
  });

  test("the page's fields are left to the block, not to the system's text helpers", () => {
    const theme = pageTheme("light", () => "#000");
    // The frame is its own document: the app's sweep (lib/quietNative.ts) never sees it, so the
    // page itself turns the helpers off, where every field the block draws inherits them.
    for (const page of [buildPage("<p>x</p>", "tok", theme), buildStreamPage("tok", theme)]) {
      expect(page).toContain('spellcheck="false"');
      expect(page).toContain('autocorrect="off"');
      expect(page).toContain('autocapitalize="off"');
      expect(page).toContain('writingsuggestions="false"');
      expect(page).toMatch(/<body [^>]*spellcheck="false"/);
    }
  });

  test("a streaming fragment is closed, and its script stays inert", () => {
    const theme = pageTheme("light", () => "#000");
    const page = buildStreamPage("tok", theme);
    expect(page).toContain(`content="${PAGE_CSP}"`);
    expect(page).toContain('<div id="rc-stream"></div>');
    // A streamed fragment runs no script, so a canvas there can never draw.
    expect(page).toContain("#rc-stream .rc-chart > canvas");
    expect(page).toContain('"stream"');
    expect(page).toContain("innerHTML = html");
    expect(page).toContain('type: "stream-ready"');
    // The shell is the same policy, stylesheet and runtime as a finished page.
    const full = buildPage("<p>x</p>", "tok", theme);
    for (const part of [PAGE_CSP, BASE_CSS.slice(0, 200), runtimeScript("tok", theme)]) {
      expect(full).toContain(part);
      expect(page).toContain(part);
    }
    // Every inline script in either page parses.
    for (const source of [
      page,
      buildPage('<script src="rustcode-lib:chart.js"></script>', "tok", theme, "var Chart={};"),
    ]) {
      const scripts = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      expect(scripts.length).toBeGreaterThan(0);
      for (const code of scripts) expect(() => new Function(code)).not.toThrow();
    }
  });

  test("the mock's kit view fits a block", () => {
    const [part] = splitReply(MOCK_KIT.join("")).filter((p) => p.kind === "ui");
    expect(part?.complete).toBe(true);
    expect(blockProblem(part?.source ?? "")).toBeNull();
    expect(new TextEncoder().encode(part?.source).length).toBeLessThan(64 * 1024);
  });

  test("the mock's dashboard is the headline layout, in kit classes and one chart script", () => {
    const [part] = splitReply(MOCK_DASH.join("")).filter((p) => p.kind === "ui");
    expect(part?.complete).toBe(true);
    expect(blockProblem(part?.source ?? "")).toBeNull();
    for (const name of [
      "rc-dash",
      "rc-head",
      "rc-hero-value",
      "rc-hero-delta",
      "rc-stats rc-flat",
      "rc-stat-note",
      "rcMarks",
      'data-size="xl"',
    ]) {
      expect(part?.source).toContain(name);
    }
    expect(usesChart(part?.source ?? "")).toBe(true);
    expect(new TextEncoder().encode(part?.source).length).toBeLessThan(64 * 1024);
    const scripts = [...(part?.source ?? "").matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    for (const code of scripts) expect(() => new Function(code)).not.toThrow();
  });

  test("the chart marks shade a band, draw a labelled line and mark the last point", () => {
    const { marks, defaults } = runChartTheme({ vars: (name) => (name === "--rc-text" ? "#ffffff" : "") });
    expect(defaults.elements.line.borderWidth).toBe(2.5);
    expect(marks).toBeDefined();
    const calls: string[] = [];
    const ctx = {
      save: () => calls.push("save"),
      restore: () => calls.push("restore"),
      beginPath: () => undefined,
      moveTo: () => undefined,
      lineTo: () => undefined,
      stroke: () => calls.push("stroke"),
      fill: () => calls.push("fill"),
      arc: () => calls.push("arc"),
      fillRect: (_x: number, y: number, _w: number, h: number) => calls.push(`band ${y} ${h}`),
      fillText: (text: string) => calls.push(`text ${text}`),
    };
    const chart = {
      ctx,
      chartArea: { left: 0, right: 200, top: 0, bottom: 100 },
      scales: { y: { getPixelForValue: (value: number) => 100 - value / 5 } },
      getDatasetMeta: () => ({
        data: [
          { x: 10, y: 50 },
          { x: 190, y: 4 },
        ],
      }),
      data: { datasets: [{ data: [100, 480], borderColor: "#ff9f0a" }] },
    };
    marks.beforeDatasetsDraw(chart, {}, { band: [50, 250] });
    // y 50 is pixel 90 and y 250 pixel 50: the band is 40 px tall from 50.
    expect(calls).toContain("band 50 40");
    marks.afterDatasetsDraw(chart, {}, { line: 150, lineLabel: "normal", end: true });
    expect(calls).toContain("text normal");
    expect(calls).toContain("arc");
    expect(calls).toContain("text 480");
    // Without options a chart draws nothing extra.
    calls.length = 0;
    marks.beforeDatasetsDraw(chart, {}, undefined);
    marks.afterDatasetsDraw(chart, {}, {});
    expect(calls.filter((c) => c !== "save" && c !== "restore")).toEqual([]);
  });

  test("the mock's chart and hover view fits a block", () => {
    const [part] = splitReply(MOCK_CHARTS.join("")).filter((p) => p.kind === "ui");
    expect(part?.complete).toBe(true);
    expect(blockProblem(part?.source ?? "")).toBeNull();
    // It uses the pieces this change adds, and nothing the page has not got.
    for (const name of ["rc-chart", "rc-donut-total", "rc-spark", "data-rc-sort", "data-rc-tip"]) {
      expect(part?.source).toContain(name);
    }
    expect(new TextEncoder().encode(part?.source).length).toBeLessThan(64 * 1024);
  });

  test("a page that names the library gets it inlined, before the view's script", async () => {
    const theme = pageTheme("dark", () => "#000");
    const library = "window.Chart = function Chart() {}; // the bundled library";
    const view = 'new Chart(c, { type: "line" });';
    const source = `<title>C</title><div class="rc-chart"><canvas></canvas></div>\n<script src="rustcode-lib:chart.js"></script>\n<script>${view}</script>`;
    const page = buildPage(source, "tok", theme, library);
    // The tag is replaced by the library itself, once, and never left to be fetched.
    expect(page).not.toContain("rustcode-lib:chart.js");
    expect(page.split(library)).toHaveLength(2);
    // Library, then the theme, then the block's own script: the order Chart needs.
    expect(page.indexOf(library)).toBeLessThan(page.indexOf("rcSeries"));
    expect(page.indexOf("rcSeries")).toBeLessThan(page.indexOf(view));
    // Without the library the tag is dropped rather than left as a request the CSP blocks.
    const bare = buildPage(source, "tok", theme);
    expect(bare).not.toContain("rustcode-lib:chart.js");
    expect(bare).not.toContain(library);
    expect(() => new Function(CHART_THEME_SCRIPT)).not.toThrow();
  });

  /** `CHART_THEME_SCRIPT` against a stub Chart, with a canvas that rejects bad colours. */
  function runChartTheme(options: { vars?: (name: string) => string; reduced?: boolean } = {}) {
    interface StubDataset {
      label?: string;
      data: number[];
      borderColor?: string;
      fill?: boolean;
      backgroundColor?: unknown;
    }
    interface StubChart {
      config: { type: string; options: Record<string, unknown> };
      data: { labels: string[]; datasets: StubDataset[] };
      chartArea: { top: number; bottom: number };
      ctx: { createLinearGradient: () => typeof gradient };
      width: number;
      height: number;
      options: Record<string, unknown>;
    }
    interface StubPlugin {
      id: string;
      beforeUpdate: (chart: StubChart) => void;
      afterRender: (chart: { width: number; height: number; resize: () => void }) => void;
      beforeDatasetsDraw: (chart: unknown, args: unknown, opts: unknown) => void;
      afterDatasetsDraw: (chart: unknown, args: unknown, opts: unknown) => void;
    }
    const stops: string[] = [];
    const defaults = {
      color: "",
      borderColor: "#ffffff0f",
      font: { family: "", size: 0 },
      responsive: false,
      maintainAspectRatio: true,
      resizeDelay: 100,
      animation: { duration: 1000, easing: "easeOutQuart" } as false | { duration: number; easing: string },
      plugins: {
        colors: { enabled: true },
        tooltip: {} as Record<string, unknown>,
        legend: { labels: {} as Record<string, unknown>, onHover: null as unknown, onLeave: null as unknown },
      },
      scale: { grid: { color: "" } },
      elements: {
        line: {} as Record<string, unknown>,
        point: {} as Record<string, unknown>,
        bar: {} as Record<string, unknown>,
      },
    };
    const registered: StubPlugin[] = [];
    const Chart = {
      defaults,
      instances: {} as Record<string, unknown>,
      register: (...plugins: StubPlugin[]) => registered.push(...plugins),
    };
    const gradient = {
      addColorStop: (_at: number, colour: string) => {
        // A canvas throws on a colour it cannot parse, which aborts the whole draw.
        expect(colour).toMatch(/^(rgba?\(|transparent$)/);
        stops.push(colour);
      },
    };
    const vars = options.vars ?? (() => "");
    // The page has Chart as a global; so does this.
    new Function(
      "window",
      "document",
      "getComputedStyle",
      "matchMedia",
      "requestAnimationFrame",
      "Chart",
      CHART_THEME_SCRIPT,
    )(
      { Chart },
      { documentElement: {} },
      () => ({ colorScheme: "dark", getPropertyValue: vars }),
      () => ({ matches: options.reduced ?? false }),
      undefined,
      Chart,
    );
    const chart = (type: string, labels: string[], datasets: StubDataset[]): StubChart => ({
      config: { type, options: {} },
      data: { labels, datasets },
      chartArea: { top: 0, bottom: 100 },
      ctx: { createLinearGradient: () => gradient },
      width: 100,
      height: 100,
      options: {},
    });
    return {
      defaults,
      stops,
      gradient,
      chart,
      plugin: registered.find((p) => p.id === "rcSeries")!,
      marks: registered.find((p) => p.id === "rcMarks")!,
    };
  }

  test("the chart theme runs against Chart, and fills a line and a donut", () => {
    const { defaults, stops, gradient, chart, plugin } = runChartTheme({
      vars: (name) => (name === "--rc-series-1" ? "#0a84ff" : name === "--rc-series-2" ? "#ff9f0a" : ""),
    });
    // Themed defaults, not the library's own.
    expect(defaults.responsive).toBe(true);
    expect(defaults.maintainAspectRatio).toBe(false);
    expect(defaults.resizeDelay).toBe(0);
    // No tweening: a hover or a revealed chart answers at once.
    expect(defaults.animation).toBe(false);
    expect(defaults.plugins.tooltip.usePointStyle).toBe(true);
    expect(defaults.plugins.legend.labels.usePointStyle).toBe(true);
    expect(defaults.elements.point.hitRadius).toBe(10);
    expect(typeof defaults.plugins.legend.onHover).toBe("function");

    expect(plugin).toBeDefined();
    expect(typeof plugin.beforeUpdate).toBe("function");
    // A chart created while its box is still 0 x 0 is measured again on a later frame.
    expect(typeof plugin.afterRender).toBe("function");
    expect(() => plugin.afterRender({ width: 0, height: 0, resize: () => undefined })).not.toThrow();

    // A line is filled with a gradient of its own colour, from colour to nothing.
    const line = chart("line", ["Mon", "Tue"], [{ label: "Runs", data: [1, 2] }]);
    plugin.beforeUpdate(line);
    const lineSet = line.data.datasets[0]!;
    expect(lineSet.borderColor).toBe("#0a84ff");
    expect(lineSet.fill).toBe(true);
    expect(typeof lineSet.backgroundColor).toBe("function");
    const lineBg = lineSet.backgroundColor as (ctx: {
      chart: typeof line;
      dataset: typeof lineSet;
    }) => unknown;
    expect(lineBg({ chart: line, dataset: lineSet })).toBe(gradient);
    expect(stops).toEqual(["rgba(10, 132, 255, 0.3)", "rgba(10, 132, 255, 0)"]);
    // The view's own interaction wins; otherwise ours answers along the axis.
    expect(line.config.options.interaction).toEqual({ mode: "index", intersect: false });

    // A donut gets one series colour per slice, and answers to the pointer.
    const donut = chart("doughnut", ["a", "b"], [{ data: [1, 2] }]);
    plugin.beforeUpdate(donut);
    expect(donut.data.datasets[0]!.backgroundColor).toEqual(["#0a84ff", "#ff9f0a"]);
    expect(donut.config.options.interaction).toEqual({ mode: "nearest", intersect: true });

    // A dataset the view coloured itself is left exactly as it is.
    const own = chart("bar", ["a"], [{ data: [1], backgroundColor: "red", borderColor: "blue" }]);
    plugin.beforeUpdate(own);
    expect(own.data.datasets[0]!.backgroundColor).toBe("red");
    expect(own.data.datasets[0]!.borderColor).toBe("blue");
  });

  test("a missing series variable never hands a canvas an unparseable colour", () => {
    const { stops, chart, plugin } = runChartTheme();
    const line = chart("line", ["a"], [{ data: [1] }]);
    expect(() => plugin.beforeUpdate(line)).not.toThrow();
    const dataset = line.data.datasets[0]!;
    // Falls back to the themed border, so the line is still there rather than invisible.
    expect(dataset.borderColor).toBe("#8e8e93");
    const datasetBg = dataset.backgroundColor as (ctx: {
      chart: typeof line;
      dataset: typeof dataset;
    }) => unknown;
    expect(() => datasetBg({ chart: line, dataset })).not.toThrow();
    // Still a real colour, so the chart is drawn rather than aborting the frame.
    expect(stops).toEqual(["rgba(142, 142, 147, 0.3)", "rgba(142, 142, 147, 0)"]);
  });

  test("reduce motion keeps the chart's animation off", () => {
    const { defaults } = runChartTheme({ reduced: true });
    expect(defaults.animation).toBe(false);
  });

  test("the presets draw with the real Chart.js", async () => {
    interface LiveChart {
      attached: boolean;
      canvas: unknown;
      chartArea?: { width: number };
      scales: {
        x: { options: { grid: { display: boolean } } };
        y: { options: { border: { display: boolean } } };
      };
      resize: (w: number, h: number) => void;
      update: () => void;
      destroy: () => void;
    }
    interface LiveChartCtor {
      new (canvas: unknown, config: unknown): LiveChart;
      instances: Record<string, LiveChart>;
    }
    // The page's own globals, borrowed for one test: the library is the bundled
    // build, a canvas is a stub, and the animation frames are pumped by hand.
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = new Map<string, unknown>();
    for (const key of [
      "window",
      "document",
      "getComputedStyle",
      "matchMedia",
      "navigator",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "devicePixelRatio",
      "MutationObserver",
      "ResizeObserver",
      "Chart",
    ])
      saved.set(key, g[key]);
    const realNow = Date.now;
    let clock = realNow();

    const frames: ((at: number) => void)[] = [];
    const stops: string[] = [];
    const texts: string[] = [];
    const vars: Record<string, string> = {
      "--rc-text": "#ededed",
      "--rc-separator": "#ffffff0f",
      "--rc-muted": "#a1a1a1",
      "--rc-font": "sans-serif",
      ...Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 7, 8].map((i) => [
          `--rc-series-${i}`,
          ["#0a84ff", "#ff9f0a", "#30d158", "#ff453a", "#bf5af2", "#40c8e0", "#ffd60a", "#ff375f"][i - 1]!,
        ]),
      ),
    };
    const makeCanvas = () => {
      const ctx: Record<string, unknown> = {
        canvas: null,
        createLinearGradient: () => ({
          addColorStop: (_at: number, colour: string) => {
            // A canvas rejects a colour it cannot parse, so the preset must not hint one.
            expect(colour).toMatch(/^(rgba?\()/);
            stops.push(colour);
          },
        }),
        measureText: (text: string) => ({ width: String(text).length * 6 }),
        lineWidth: 1,
      };
      for (const method of [
        "save",
        "restore",
        "beginPath",
        "closePath",
        "moveTo",
        "lineTo",
        "bezierCurveTo",
        "quadraticCurveTo",
        "arc",
        "rect",
        "roundRect",
        "clip",
        "fill",
        "stroke",
        "fillRect",
        "strokeRect",
        "clearRect",
        "translate",
        "rotate",
        "scale",
        "setTransform",
        "resetTransform",
        "setLineDash",
        "fillText",
        "strokeText",
        "drawImage",
        "putImageData",
      ])
        ctx[method] = () => undefined;
      ctx.fillText = (text: string) => texts.push(String(text));
      ctx.isPointInPath = () => false;
      ctx.isPointInStroke = () => false;
      ctx.getImageData = () => ({ data: [] });
      ctx.createPattern = () => null;
      const parent = {
        style: {},
        ownerDocument: { defaultView: g },
        getBoundingClientRect: () => ({ width: 720, height: 180, top: 0, left: 0, right: 720, bottom: 180 }),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      const canvas: Record<string, unknown> = {
        width: 300,
        height: 150,
        style: {},
        clientWidth: 720,
        clientHeight: 180,
        getAttribute: () => null,
        setAttribute: () => undefined,
        removeAttribute: () => undefined,
        hasAttribute: () => false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        getContext: () => ctx,
        parentNode: parent,
        ownerDocument: { defaultView: g },
      };
      ctx.canvas = canvas;
      return canvas;
    };
    const canvases = [makeCanvas(), makeCanvas(), makeCanvas(), makeCanvas()];
    const empty = () => ({
      style: {},
      appendChild: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setAttribute: () => undefined,
    });

    try {
      g.window = g;
      g.document = {
        documentElement: {},
        createElement: (name: string) => (name === "canvas" ? makeCanvas() : empty()),
        createElementNS: empty,
        getElementById: (id: string) => (id === "hours" ? canvases[2] : id === "days" ? canvases[3] : null),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      g.navigator = { userAgent: "bun" };
      g.getComputedStyle = () => ({
        colorScheme: "dark",
        display: "block",
        boxSizing: "border-box",
        position: "relative",
        maxWidth: "none",
        maxHeight: "none",
        getPropertyValue: (name: string) => vars[name] ?? (name.includes("max") ? "none" : "0px"),
      });
      g.matchMedia = () => ({ matches: false, addEventListener: () => undefined });
      g.requestAnimationFrame = (fn: (at: number) => void) => frames.push(fn);
      g.cancelAnimationFrame = () => undefined;
      g.devicePixelRatio = 1;
      g.MutationObserver = class {
        observe() {}
        disconnect() {}
      };
      g.ResizeObserver = class {
        observe() {}
        disconnect() {}
        unobserve() {}
      };
      // The animator reads the clock, so a pumped frame has to move it on.
      Date.now = () => clock;

      const library = await Bun.file(
        new URL("../../node_modules/chart.js/dist/chart.umd.js", import.meta.url),
      ).text();
      new Function(library)();
      const Chart = g.Chart as LiveChartCtor;
      expect(typeof Chart).toBe("function");

      new Function(
        "window",
        "document",
        "getComputedStyle",
        "matchMedia",
        "requestAnimationFrame",
        "Chart",
        CHART_THEME_SCRIPT,
      )(g, g.document, g.getComputedStyle, g.matchMedia, g.requestAnimationFrame, Chart);

      const line = new Chart(canvases[0], {
        type: "line",
        data: { labels: ["Mon", "Tue", "Wed"], datasets: [{ label: "Runs", data: [1, 2, 3] }] },
      });
      const donut = new Chart(canvases[1], {
        type: "doughnut",
        data: { labels: ["a", "b"], datasets: [{ data: [1, 2] }] },
      });

      // A stub canvas is not in a document, so tell Chart.js it has a size and is
      // attached; from here the pipeline is the page's own.
      for (const chart of [line, donut]) {
        chart.attached = true;
        chart.resize(720, 180);
        chart.update();
      }

      // Pump the first frames: a colour tween with no interpolator throws right here.
      for (let at = 0; at < 40 && frames.length; at++) {
        clock += 20;
        frames.shift()?.(clock);
      }

      // Both charts laid out and animated rather than stopping on their first frame.
      expect(line.chartArea?.width ?? 0).toBeGreaterThan(100);
      expect(donut.chartArea?.width ?? 0).toBeGreaterThan(100);
      // The line was filled with a gradient of its own colour.
      expect(stops.length).toBeGreaterThan(0);
      expect(stops[0]).toBe("rgba(10, 132, 255, 0.3)");
      line.destroy();
      donut.destroy();

      // The mock dashboard's own script, with its real options: the quiet axes, the
      // banded line and the histogram must build and draw, marks included.
      const [part] = splitReply(MOCK_DASH.join("")).filter((p) => p.kind === "ui");
      const scripts = [...(part?.source ?? "").matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      expect(scripts.length).toBe(1);
      for (const code of scripts) new Function("Chart", "document", code)(Chart, g.document);
      const dash = Object.values(Chart.instances).filter((c) =>
        (canvases.slice(2, 4) as unknown[]).includes(c.canvas),
      );
      expect(dash.length).toBe(2);
      for (const chart of dash) {
        chart.attached = true;
        chart.resize(720, 340);
        chart.update();
      }
      for (let at = 0; at < 40 && frames.length; at++) {
        clock += 20;
        frames.shift()?.(clock);
      }
      for (const chart of dash) expect(chart.chartArea?.width ?? 0).toBeGreaterThan(100);
      // The reference line's label and the last point's value were drawn.
      expect(texts).toContain("normal");
      expect(texts.some((t) => /^\d{3}$/.test(t))).toBe(true);
      // Quiet axes: no vertical rules on the category axis, no axis line.
      const hours = dash.find((c) => c.canvas === canvases[2])!;
      expect(hours.scales.x.options.grid.display).toBe(false);
      expect(hours.scales.y.options.border.display).toBe(false);
      for (const chart of dash) chart.destroy();
    } finally {
      Date.now = realNow;
      for (const [key, value] of saved) {
        if (value === undefined) delete g[key];
        else g[key] = value;
      }
    }
  });

  test("the chart theme follows the variables, in both themes", () => {
    expect(CHART_THEME_SCRIPT).toContain("--rc-series-");
    expect(CHART_THEME_SCRIPT).toContain("usePointStyle");
    expect(CHART_THEME_SCRIPT).toContain("hoverBackgroundColor");
    expect(CHART_THEME_SCRIPT).toContain("createLinearGradient");
    expect(CHART_THEME_SCRIPT).toContain("__rcThemeCharts");
    // No raw colour but the tooltip's ink over --rc-text and the neutral a chart
    // falls back to when a variable is missing: everything else is a variable.
    expect(CHART_THEME_SCRIPT.replace(/"#000"|"#fff"|"#8e8e93"/g, "")).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(() => new Function(CHART_THEME_SCRIPT)).not.toThrow();
  });

  test("a cell is a measurement only when it is one", () => {
    const { rcMeasure } = kitHelpers();
    expect(rcMeasure("1,234")).toEqual({ value: 1234, unit: "" });
    expect(rcMeasure("41 s")).toEqual({ value: 41, unit: "s" });
    expect(rcMeasure("12.5%")).toEqual({ value: 12.5, unit: "%" });
    expect(rcMeasure("\u22123")).toEqual({ value: -3, unit: "" });
    for (const not of ["n/a", "", "2026-11-02", "beta", "1 m 4 s"]) expect(rcMeasure(not)).toBeNull();
  });

  test("a sortable column compares numbers, then text, and falls back by column", () => {
    const { rcCompare } = kitHelpers();
    expect(rcCompare("9 s", "10 s", "number")).toBeLessThan(0);
    expect(rcCompare("1,234", "999", "number")).toBeGreaterThan(0);
    // A column with a non-measurement in it still sorts, by the locale's order.
    expect(rcCompare("v1.9", "v1.10", "number")).toBeLessThan(0);
    expect(rcCompare("Beta", "alpha", "text")).toBeGreaterThan(0);
    expect(rcCompare("7 s", "alpha", "number")).toBeLessThan(0);
    expect(rcCompare("same", "same", "number")).toBe(0);
  });

  test("a source shows the site it is on", () => {
    const { rcHost } = kitHelpers();
    expect(rcHost("https://www.streamscharts.com/news/q3")).toBe("streamscharts.com");
    expect(rcHost("http://user@Example.org:8080/a?b")).toBe("example.org");
    for (const not of [null, "", "/relative", "mailto:a@b.c", "javascript:alert(1)"])
      expect(rcHost(not)).toBe("");
  });

  test("a link opens in the browser, never in the frame, and a press marks the next size", () => {
    const script = runtimeScript(
      "tok",
      pageTheme("light", () => ""),
    );
    expect(script).toContain('post({ type: "open", url: href.slice(0, 2048) })');
    expect(script).toContain("event.preventDefault();");
    expect(script).toContain('document.addEventListener("auxclick", openLink);');
    expect(script).toContain("interacted: performance.now() - gestureAt < 1000");
    expect(script).toContain('document.addEventListener("toggle"');
    expect(() => new Function(script)).not.toThrow();
  });

  test("cards, stats, bars and pressable blocks stay calm monochrome with title status dots", () => {
    // Cards and stats share the same neutral surface; status tints sit on the title/label dot
    // rather than washing or outlining the whole tile.
    expect(BASE_CSS).toContain(
      ".rc-card > :is(b, strong):first-child { font-weight: 600; flex: 1 1 min(100%, 11ch); overflow-wrap: break-word; }",
    );
    expect(BASE_CSS).toContain(
      ".rc-card > .rc-badge { max-width: 100%; white-space: normal; overflow-wrap: break-word; }",
    );
    expect(BASE_CSS).toContain(
      ".rc-kv .rc-badge { max-width: 100%; white-space: normal; overflow-wrap: break-word; }",
    );
    expect(BASE_CSS).toContain(
      ":is(.rc-card, .rc-item):is(.rc-ok, .rc-warn, .rc-bad, .rc-info) > :is(b, strong):first-child::before,",
    );
    expect(BASE_CSS).toContain(".rc-stat:is(.rc-ok, .rc-warn, .rc-bad, .rc-info) > .rc-stat-label::before");
    expect(BASE_CSS).not.toContain(".rc-card:is(.rc-ok, .rc-warn, .rc-bad, .rc-info) {");
    // Thick bars and taller charts.
    expect(BASE_CSS).toContain("height: 22px; border-radius: 6px;");
    expect(CHART_THEME_SCRIPT).toContain("d.datasets.bar.categoryPercentage = 0.86;");
    // Anything that sends answers the pointer, Tab and Enter like a button.
    expect(BASE_CSS).toContain(
      ":is(.rc-card, .rc-stat, .rc-item, .rc-callout):is([data-rc-send], [data-rc-copy]):active",
    );
    const script = runtimeScript(
      "t",
      pageTheme("dark", () => ""),
    );
    expect(script).toContain('el.setAttribute("role", "button")');
    expect(script).toContain("focused.matches(RC_PRESSABLE)");
    expect(script).toContain("rcCodeParts(");
  });

  test("a tinted one-line item leads with a dot like every other tint, never a coloured bar", () => {
    expect(BASE_CSS).not.toMatch(/box-shadow: inset 2px 0[^;]*--rc-tint/);
    expect(BASE_CSS).toMatch(
      /\.rc-item\.rc-prose:is\(\.rc-ok, \.rc-warn, \.rc-bad, \.rc-info\)::before \{[^}]*border-radius: 50%/,
    );
  });

  test("sources open as numbered tiles whose whole surface is the link", () => {
    expect(BASE_CSS).toMatch(/\.rc-sources > summary \{[^}]*border-radius: var\(--rc-radius-pill\)/);
    expect(BASE_CSS).toMatch(
      /\.rc-sources :is\(ol, ul\) \{[^}]*grid-template-columns:[^}]*counter-reset: rc-source;/,
    );
    expect(BASE_CSS).toMatch(/\.rc-sources li \{ position: relative;[^}]*border-radius: var\(--rc-radius\)/);
    expect(BASE_CSS).toContain('.rc-sources a::after { content: ""; position: absolute; inset: 0;');
    expect(BASE_CSS).toMatch(
      /\.rc-sources li::before \{ content: counter\(rc-source\);[^}]*border-radius: 50%/,
    );
  });

  test("sources fold quietly and charts answer the pointer at once", () => {
    expect(BASE_CSS).toContain(".rc-sources { border-bottom: 0;");
    expect(BASE_CSS).toContain(".rc-sources-host {");
    // The prompt's form is a bare `details.rc-sources`: it needs the kit's summary without `.rc-details`.
    expect(BASE_CSS).toMatch(/\ndetails > summary \{[^}]*cursor: pointer;/);
    expect(BASE_CSS).toContain("details > summary::-webkit-details-marker { display: none; }");
    expect(BASE_CSS).toContain(".rc-sources > summary > .rc-sources-count {");
    expect(BASE_CSS).toContain("details:not([open]) > :not(summary) { display: none; }");
    const script = runtimeScript(
      "t",
      pageTheme("dark", () => ""),
    );
    expect(script).toContain("const isSourceFold =");
    expect(script).toContain("const unwrapSourceItems =");
    expect(script).toContain('next.matches("ol.rc-sources, ul.rc-sources")');
    expect(script).toContain('list.classList.remove("rc-sources")');
    expect(() => new Function(script)).not.toThrow();
    expect(CHART_THEME_SCRIPT).toContain("d.animation = false;");
    expect(CHART_THEME_SCRIPT).not.toContain("duration: 180");
  });

  test("a sparkline reads its numbers from the attribute, commas or spaces", () => {
    const { rcSparkValues } = kitHelpers();
    expect(rcSparkValues("1,4,2,8")).toEqual([1, 4, 2, 8]);
    expect(rcSparkValues("1 4 2")).toEqual([1, 4, 2]);
    expect(rcSparkValues("3, n/a, 5")).toEqual([3, 5]);
    expect(rcSparkValues("")).toEqual([]);
  });

  test("a sparkline spans its box, flat when every value matches", () => {
    const { rcSparkPoints } = kitHelpers();
    const points = rcSparkPoints([0, 5, 10], 100, 30);
    const [first, middle, last] = points.split(" ").map((p) => p.split(",").map(Number));
    expect(first?.[0]).toBe(2);
    expect(last?.[0]).toBe(98);
    // The lowest value is at the bottom, the highest at the top, y grows down.
    expect(first?.[1]).toBe(28);
    expect(last?.[1]).toBe(2);
    expect(middle?.[1]).toBe(15);
    expect(rcSparkPoints([3, 3], 100, 30)).toBe("2,15 98,15");
  });

  test("a view sends at most one message every 2 seconds", () => {
    const gate = new SendGate();
    expect(gate.allow(10_000)).toBe(true);
    expect(gate.allow(11_000)).toBe(false);
    expect(gate.allow(12_001)).toBe(true);
  });

  test("a streaming update goes out once per frame and per 100 ms, the last one winning", () => {
    const sent: string[] = [];
    const scheduled: { run: () => void; ms: number }[] = [];
    let now = 0;
    const pump = new StreamPump(
      (html) => sent.push(html),
      100,
      () => now,
      (run, ms) => scheduled.push({ run, ms }),
    );
    pump.push("a");
    pump.push("ab");
    pump.push("abc");
    expect(scheduled.map((s) => s.ms)).toEqual([0]);
    scheduled.shift()!.run();
    expect(sent).toEqual(["abc"]);
    // Within the gap it waits out the rest of it, then sends what has arrived by then.
    now = 50;
    pump.push("abcd");
    expect(scheduled.map((s) => s.ms)).toEqual([50]);
    scheduled.shift()!.run();
    expect(sent).toEqual(["abc", "abcd"]);
    now = 100;
    pump.push("abcde");
    // Half of the gap has passed since the last one, so it waits the other half.
    expect(scheduled.map((s) => s.ms)).toEqual([50]);
    scheduled.shift()!.run();
    expect(sent).toEqual(["abc", "abcd", "abcde"]);
  });
});

test("the app and the shell serve pages under the same policy", async () => {
  const rust = await Bun.file(new URL("../../src-tauri/src/smartui.rs", import.meta.url)).text();
  expect(rust).toContain(`pub const PAGE_CSP: &str = "${PAGE_CSP}";`);
});

describe("saving a view", () => {
  test("the file is named after its title", async () => {
    const { viewFileName } = await import("./page");
    expect(viewFileName("Latency by region (p95)")).toBe("latency-by-region-p95.html");
    expect(viewFileName("  ")).toBe("view.html");
    expect(viewFileName("x".repeat(80))).toBe(`${"x".repeat(60)}.html`);
  });
});
