import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CircleCheck } from "./icons";
import { ProjectHeader } from "./ProjectHeader";
import { countOpenPulls } from "./projectPullCount";
import { matchesQuoteShortcut } from "./QuoteSelection";
import { ShelfHeader } from "./SidebarFolds";
import { ThreadTitle } from "./ThreadTitle";

test("project counts each linked open PR once", () => {
  expect(
    countOpenPulls([
      undefined,
      { number: 1, state: "open" },
      { number: 1, state: "open" },
      { number: 2, state: "merged" },
      { number: 3, state: "closed" },
      { number: 4, state: "open" },
    ]),
  ).toBe(2);
  expect(countOpenPulls([])).toBe(0);
});

test("folded projects retain the PR count and mixed titles choose direction", () => {
  const project = renderToStaticMarkup(
    <ProjectHeader label="مشروع Rust" count={4} pullCount={2} open={false} onToggle={() => {}} />,
  );
  expect(project).toContain("2 open pull requests");
  expect(project).toMatch(/<span dir="auto"[^>]*>مشروع Rust/);
  expect(renderToStaticMarkup(<ThreadTitle title="תיקון UI" />)).toContain('dir="auto"');
});

test("projects keep status pills and count remaining threads in either fold state", () => {
  const active = renderToStaticMarkup(
    <ProjectHeader
      label="mobile-app"
      count={4}
      open={false}
      hidden={{ needs: 1, working: 2, finished: 1 }}
      onToggle={() => {}}
    />,
  );
  expect(active).toContain("1 thread needs you");
  expect(active).toContain("2 threads are working");
  expect(active).toContain("1 thread finished");
  expect(active).toContain("rc-spin");

  expect(active).not.toContain(">0<");

  for (const open of [false, true]) {
    const mixed = renderToStaticMarkup(
      <ProjectHeader
        label="mobile-app"
        count={5}
        open={open}
        hidden={{ needs: 0, working: 2, finished: 2 }}
        onToggle={() => {}}
      />,
    );
    expect(mixed).toContain("2 threads are working");
    expect(mixed).toContain("2 threads finished");
    expect(mixed).toContain(">1<");
    expect(mixed).not.toContain(">5<");
  }

  const idle = renderToStaticMarkup(
    <ProjectHeader
      label="docs-site"
      count={3}
      open={false}
      hidden={{ needs: 0, working: 0, finished: 0 }}
      onToggle={() => {}}
    />,
  );
  expect(idle).toContain(">3<");
  expect(idle).not.toContain("working");
  expect(idle).not.toContain("finished");
});

test("folded shelves show status pills and drop duplicate total counts when every row is active", () => {
  const allWorking = renderToStaticMarkup(
    <ShelfHeader
      icon={CircleCheck}
      label="Working"
      count={2}
      open={false}
      hidden={{ needs: 0, working: 2, finished: 0 }}
      onToggle={() => {}}
    />,
  );
  expect(allWorking).toContain("2 threads are working");
  expect(allWorking).not.toContain("bg-fill px-1.5");

  const partialSettled = renderToStaticMarkup(
    <ShelfHeader
      icon={CircleCheck}
      label="Settled"
      count={12}
      open={false}
      hidden={{ needs: 0, working: 0, finished: 1 }}
      onToggle={() => {}}
    />,
  );
  expect(partialSettled).toContain("1 thread finished");
  expect(partialSettled).toContain(">12<");
  const noTotal = renderToStaticMarkup(
    <ShelfHeader icon={CircleCheck} label="Settled" open={true} onToggle={() => {}} />,
  );
  expect(noTotal).toContain("Settled");
  expect(noTotal).not.toContain("tabular");
});

test("quote only handles an unused shortcut once", () => {
  const event = { key: "L", metaKey: true, shiftKey: true } as KeyboardEvent;
  expect(matchesQuoteShortcut(event, {})).toBe(true);
  expect(matchesQuoteShortcut({ ...event, repeat: true }, {})).toBe(false);
  expect(matchesQuoteShortcut({ ...event, shiftKey: false }, {})).toBe(false);
  expect(matchesQuoteShortcut(event, { "new-thread": "mod+shift+l" })).toBe(false);
});
