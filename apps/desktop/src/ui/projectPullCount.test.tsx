import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectHeader } from "./ProjectHeader";
import { countOpenPulls } from "./projectPullCount";
import { matchesQuoteShortcut } from "./QuoteSelection";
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

test("quote only handles an unused shortcut once", () => {
  const event = { key: "L", metaKey: true, shiftKey: true } as KeyboardEvent;
  expect(matchesQuoteShortcut(event, {})).toBe(true);
  expect(matchesQuoteShortcut({ ...event, repeat: true }, {})).toBe(false);
  expect(matchesQuoteShortcut({ ...event, shiftKey: false }, {})).toBe(false);
  expect(matchesQuoteShortcut(event, { "new-thread": "mod+shift+l" })).toBe(false);
});
