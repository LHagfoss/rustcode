import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { NoticeShell } from "./NoticeShell";
import { NoticeRow, SwitchRow } from "./Rows";
import { StatusGroupRow } from "./StatusGroupRow";

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<Tooltip.Provider>{node}</Tooltip.Provider>);
}

describe("transcript divider rows", () => {
  test("NoticeShell renders as a quiet left-aligned single-line meta row without whiskers or pill fill", () => {
    const html = render(<NoticeShell>Context compacted</NoticeShell>);
    expect(html).toContain("whitespace-nowrap");
    expect(html).not.toContain("mx-auto");
    expect(html).not.toContain("w-10");
    expect(html).not.toContain("bg-border");
    expect(html).not.toContain("bg-fill-subtle");
    expect(html).not.toContain("flex-wrap");
  });

  test("NoticeRow truncates long info notices onto one line", () => {
    const html = render(
      <NoticeRow
        item={{
          kind: "notice",
          id: "n1",
          tone: "info",
          text: "Compacted the conversation automatically because the context window filled up.",
          setting: "auto-compact",
        }}
      />,
    );
    expect(html).toContain("truncate");
    expect(html).not.toContain("[overflow-wrap:anywhere]");
    expect(html).toContain("Auto-compact");
  });

  test("NoticeRow summarizes PR notices and renders clickable PR and issue buttons", () => {
    const html = render(
      <NoticeRow
        item={{
          kind: "notice",
          id: "n2",
          tone: "info",
          text: "Pull request #12: Checks failed: desktop-linux-build, rust-clippy",
        }}
      />,
    );
    expect(html).toContain("<button");
    expect(html).toContain("PR #12");
    expect(html).toContain("Checks failed");
    expect(html).not.toContain("desktop-linux-build");
  });

  test("distinguishes GitHub recovery from passing checks", () => {
    const notice = (text: string) =>
      render(
        <NoticeRow item={{ kind: "notice", id: "n", tone: "info", text: `Pull request #12: ${text}` }} />,
      );
    const recovery = notice("GitHub reads work again after 1 failed check");
    expect(recovery).toContain("GitHub reads restored");
    expect(recovery).toContain('data-icon="Info"');
    const passed = notice("All checks passed");
    expect(passed).toContain('data-icon="CircleCheck"');
    expect(passed).toContain("text-success");
  });

  test("StatusGroupRow is a single control that reports whether it is open", () => {
    const closed = render(
      <StatusGroupRow group={{ count: 3, open: false, items: [] }} onToggle={() => {}} />,
    );
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("3 status updates");
    const opened = render(
      <StatusGroupRow
        group={{
          count: 3,
          open: true,
          items: [{ kind: "notice", id: "n", tone: "info", text: "Checks passed" }],
        }}
        onToggle={() => {}}
      />,
    );
    expect(opened).toContain('aria-expanded="true"');
    expect(opened).toContain("Checks passed");
  });

  test("SwitchRow stays on a single line", () => {
    const html = render(
      <SwitchRow
        item={{
          kind: "switch",
          id: "s1",
          change: { modelFrom: "gpt-6-luna", modelTo: "gemini-4-neon", effortFrom: "low", effortTo: "high" },
        }}
      />,
    );
    expect(html).toContain('role="separator"');
    expect(html).toContain("whitespace-nowrap");
    expect(html).toContain("truncate");
  });
});
