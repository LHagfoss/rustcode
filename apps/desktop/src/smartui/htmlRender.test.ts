import { describe, expect, test } from "bun:test";
import { parseSessionUpdate } from "../acp/types";
import { foldTurns, groupTools } from "../state/fold";
import type { TranscriptItem } from "../state/thread";
import { htmlRenderOf } from "./htmlRender";
import { buildPage, buildStreamPage, pageTheme } from "./page";

const render = (over: Partial<Extract<TranscriptItem, { kind: "tool" }>> = {}): TranscriptItem => ({
  kind: "tool",
  id: "page",
  title: "mcp__rustcode__html_render",
  status: "completed",
  input: { title: "Costs", html: "<p>hi</p>" },
  diffs: [],
  ...over,
});

describe("html_render", () => {
  test("every harness's name for the tool shows its page", () => {
    for (const title of [
      "mcp__rustcode__html_render",
      "rustcode.html_render",
      "rustcode_html_render",
      "Run mcp_rustcode_html_render",
      "html_render (rustcode MCP Server)",
      "html_render",
    ])
      expect(htmlRenderOf(render({ title }))).toBe("<title>Costs</title>\n<p>hi</p>");
  });

  test("another server's tool, an unfinished call and a refused one show none", () => {
    expect(htmlRenderOf(render({ title: "mcp__other__html_render" }))).toBeUndefined();
    expect(htmlRenderOf(render({ status: "in_progress" }))).toBeUndefined();
    expect(htmlRenderOf(render({ status: "failed" }))).toBeUndefined();
    expect(htmlRenderOf(render({ output: "error: invalid html_render call" }))).toBeUndefined();
    expect(htmlRenderOf(render({ input: { title: "Costs" } }))).toBeUndefined();
  });

  test("reports and streaming fragments share overridable native control defaults", () => {
    const custom = "<style>summary::before{content:none}select{appearance:auto}</style>";
    const controls =
      '<details><summary>Checks</summary>Passed</details><select multiple size="3"><option>All</option></select>';
    for (const mode of ["dark", "light"] as const) {
      const theme = pageTheme(mode, () => "");
      const full = buildPage(
        `<!doctype html><html><head>${custom}</head><body>${controls}</body></html>`,
        "t",
        theme,
      );
      const fragment = buildPage(custom + controls, "t", theme);
      for (const page of [full, fragment, buildStreamPage("t", theme)]) {
        expect(page).toContain(`color-scheme: ${mode}`);
        expect(page).toContain("@layer rc-controls");
        expect(page).toContain("details[open] > summary:not([data-rc-own-marker])::before");
        expect(page).toContain("summary[data-rc-own-marker]::before { content: none; }");
        expect(page).toContain("summary::-webkit-details-marker");
        expect(page).toContain('select:not([multiple]):is(:not([size]), [size="1"]):not([role="listbox"])');
        const arrowStyles = page.match(/select:not\(\[multiple\]\)[^{]*\{[^}]*appearance:\s*none/g);
        expect(arrowStyles).toEqual([expect.stringContaining("[data-rc-chevron]")]);
        expect(page).toContain(":root[data-keyboard-nav] :is(details > summary, select");
      }
      for (const page of [full, fragment]) {
        expect(page).toContain(controls);
        expect(page.indexOf(custom)).toBeGreaterThan(page.indexOf("@layer rc-controls"));
      }
    }
  });

  test("full reports inherit desktop type sizes and leave horizontal spacing to the author", () => {
    const theme = pageTheme("light", (name) => (name === "--text-body" ? "15px" : ""));
    const custom = "<style>html{padding:12px}body{margin:4px}h2{font-size:20px}</style>";
    const page = buildPage(`<html><head>${custom}</head><body><h2>Usage</h2></body></html>`, "t", theme);
    expect(page).toContain("--rc-text-size-body: 15px");
    expect(page).toContain("padding-block:8px");
    expect(page).toContain("body > h2{font-size:var(--rc-text-size-title)}");
    expect(page.indexOf(custom)).toBeGreaterThan(page.indexOf("@layer rc-report"));
  });

  test("sandboxed reports load only the app's embedded variable font", () => {
    const theme = pageTheme("dark", () => "");
    theme.face = { family: "Inter Variable", url: "data:font/woff2;base64,d09GMg==" };
    expect(buildPage("<p>Test</p>", "t", theme)).toContain('@font-face { font-family: "Inter Variable"');
    theme.face.url = "https://example.test/other.woff2";
    expect(buildStreamPage("t", theme)).not.toContain(theme.face.url);
  });

  test("plain folds reserve a shared gutter outside author summary padding", () => {
    const report =
      "<style>summary{padding:9px 0}</style><details><summary><b>Usage</b> · 2 runs<br>10m</summary>Done</details>";
    const theme = pageTheme("dark", () => "");
    for (const html of [report, `<html><body>${report}</body></html>`]) {
      const page = buildPage(html, "t", theme);
      expect(page).toContain(report);
      expect(page).toContain("details:not(.rc-details, .rc-sources, .rc-tree, .rc-tree *)");
      expect(page).toContain("padding-inline-start: var(--rc-fold-gutter)");
      expect(page).toContain("margin-inline-start: calc(2px - var(--rc-fold-gutter))");
    }
  });

  test("a full document keeps its doctype first and takes the call's title", () => {
    const page = (html: string) => htmlRenderOf(render({ input: { title: "A & B", html } }));
    expect(page("<!doctype html><html><head></head><body>x</body></html>")).toBe(
      "<!doctype html><html><head><title>A &amp; B</title></head><body>x</body></html>",
    );
    expect(page("<html><head><title>Own</title></head></html>")).toContain("<title>Own</title>");
  });

  test("a call reached through call_tool or replayed from history carries its page", () => {
    const update = parseSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "page",
        title: "rustcode.html_render",
        status: "completed",
        rawInput: { title: "Costs", html: "<p>hi</p>" },
      },
    });
    if (update.kind !== "toolCall") throw new Error(update.kind);
    expect(htmlRenderOf({ ...update, kind: "tool" })).toContain("<p>hi</p>");
  });

  test("the page stays in view when its turn folds, and joins no group of calls", () => {
    const call = (id: string): TranscriptItem => ({
      kind: "tool",
      id,
      title: "Read",
      status: "completed",
      diffs: [],
    });
    const items: TranscriptItem[] = [
      { kind: "user", id: "ask", text: "ask" },
      call("a"),
      call("b"),
      render(),
      { kind: "assistant", id: "answer", text: "Done." },
      { kind: "turnEnd", id: "end", elapsedMs: 80_000, outcome: "completed" },
    ];
    const keys = (running: boolean, showTools = true) =>
      groupTools(foldTurns(items, running, new Set(), { showTools }), new Set()).map((row) => row.key);
    for (const running of [true, false]) {
      for (const tools of [true, false]) {
        const order = keys(running, tools);
        expect(order.indexOf("answer")).toBeGreaterThan(-1);
        expect(order.indexOf("page")).toBe(order.indexOf("answer") + 1);
      }
    }
    expect(keys(false)).toEqual(["ask", "fold-end", "answer", "page", "end"]);
    expect(items.map((item) => item.id)).toEqual(["ask", "a", "b", "page", "answer", "end"]);
    expect(keys(false, false)).toContain("page");
    expect(keys(true)).toContain("page");
  });
});
