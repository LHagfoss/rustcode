import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { type HandoffItem, HandoffRow, handoffTooltip } from "./HandoffRow";

const HARNESS_NAMES: Record<string, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
};

const nameOf = (id: string) => HARNESS_NAMES[id] ?? id;

function render(item: HandoffItem): string {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <HandoffRow item={item} />
    </Tooltip.Provider>,
  );
}

function visibleText(html: string): string {
  return html
    .replace(/<svg[\s\S]*?<\/svg>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("HandoffRow", () => {
  test("keeps cross-harness switches compact without account clutter or boilerplate", () => {
    const item: HandoffItem = {
      id: "h1",
      kind: "handoff",
      from: "codex",
      to: "antigravity",
      fromAccount: "codex-personal-1",
      model: "gemini-4-neon",
    };
    const html = render(item);
    expect(html).toContain('role="separator"');
    expect(html).toContain("whitespace-nowrap");
    expect(html).not.toContain("flex-wrap");
    const text = visibleText(html);
    expect(text).toContain("codex");
    expect(text).toContain("antigravity");
    expect(text).toContain("Gemini 4 Neon");
    expect(text).not.toContain("codex-personal-1");
    expect(text).not.toContain("Default account");
    expect(text).not.toContain("context handed over");

    expect(handoffTooltip(item, nameOf)).toBe(
      "Codex (codex-personal-1) → Antigravity · Context carries over with your next message",
    );
  });

  test("shows harness once on same-harness account switches", () => {
    const item: HandoffItem = {
      id: "h2",
      kind: "handoff",
      from: "claude-code",
      to: "claude-code",
      fromAccount: "Personal 1",
      toAccount: "Paral 2",
      model: "opus-5.5",
    };
    const text = visibleText(render(item));
    expect(text.match(/claude-code/g)?.length).toBe(1);
    expect(text).toContain("Personal 1");
    expect(text).toContain("Paral 2");
    expect(text).toContain("Opus 5.5");
    expect(handoffTooltip(item, nameOf)).toBe(
      "Claude Code (Personal 1 → Paral 2) · Context carries over with your next message",
    );
  });

  test("uses Default when switching to or from an unnamed account on the same harness", () => {
    const item: HandoffItem = {
      id: "h3",
      kind: "handoff",
      from: "codex",
      to: "codex",
      toAccount: "Work",
    };
    const text = visibleText(render(item));
    expect(text).toContain("Default");
    expect(text).toContain("Work");
    expect(text).not.toContain("Default account");
  });

  test("shows a model and effort change as same-kind transitions", () => {
    const item: HandoffItem = {
      id: "h5",
      kind: "handoff",
      from: "codex",
      to: "pi",
      fromModel: "gpt-5",
      model: "deepseek/deepseek-flash",
      fromEffort: "high",
      effort: "low",
    };
    const text = visibleText(render(item));
    expect(text).toContain("codex");
    expect(text).toContain("pi");
    expect(text).toContain("GPT 5");
    expect(text).toContain("DeepSeek Flash");
    expect(text).toContain("High");
    expect(text).toContain("Low");
    expect(text).not.toContain("codex → deepseek");
  });

  test("hides a model that stayed the same across the switch", () => {
    const item: HandoffItem = {
      id: "h6",
      kind: "handoff",
      from: "codex",
      to: "pi",
      fromModel: "gpt-5",
      model: "gpt-5",
    };
    const text = visibleText(render(item));
    expect(text).not.toContain("GPT 5");
  });

  test("shows short resumed tag only when native session was resumed", () => {
    const item: HandoffItem = {
      id: "h4",
      kind: "handoff",
      from: "codex",
      to: "codex",
      fromMachine: "MacBook",
      toMachine: "VPS",
      resumedNative: true,
    };
    const text = visibleText(render(item));
    expect(text).toContain("MacBook");
    expect(text).toContain("VPS");
    expect(text).toContain("resumed");
    expect(text).not.toContain("resumed session");
    expect(handoffTooltip(item, nameOf)).toBe("Resumed the native session on this machine");
  });
});
