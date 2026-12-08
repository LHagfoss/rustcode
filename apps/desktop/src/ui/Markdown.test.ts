import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMAND_MARK, renderBlock } from "./Markdown";

/** One block of a reply, drawn by the components the transcript uses (a chip needs the tooltip's provider). */
const drawn = (text: string) =>
  renderToStaticMarkup(createElement(Tooltip.Provider, null, renderBlock(text)));

/** The class list of every `<li>` in a drawn block, in order. */
const items = (markup: string) => [...markup.matchAll(/<li class="([^"]*)"/g)].map((m) => m[1] ?? "");

describe("markdown render cache", () => {
  test("the same block text gives the same element tree, so it is parsed once", () => {
    const a = renderBlock("Some **bold** text.");
    expect(renderBlock("Some **bold** text.")).toBe(a);
    expect(renderBlock("Other text.")).not.toBe(a);
  });
});

describe("blocks in a reply", () => {
  test("a fenced block sits on the code surface, as diffs and diagrams do", () => {
    expect(drawn("```ts\nlet a = 1;\n```")).toContain("bg-code-bg");
  });

  test("a task item's box is its marker, with no bullet beside it", () => {
    const out = drawn("- [x] done\n- plain");
    const [task, plain] = items(out);
    expect(out).toContain('type="checkbox"');
    expect(task).toContain("list-none");
    expect(plain).not.toContain("list-none");
  });

  test("a nested list steps its marker instead of only indenting", () => {
    const out = drawn("- a\n  - b\n\n1. x\n   1. y");
    for (const marker of ["list-[circle]", "list-[square]", "list-[lower-alpha]", "list-[lower-roman]"]) {
      expect(out).toContain(marker);
    }
  });

  test("rows inside a table are parted, the last one is not", () => {
    const out = drawn("| a |\n| - |\n| 1 |\n| 2 |");
    // The header and both body rows, each closing on a hairline except the last.
    expect(out.match(/border-b border-border\/60 last:border-0/g)).toHaveLength(3);
  });

  test("bold is the semibold titles use, not the browser's 700", () => {
    expect(drawn("**bold**")).toContain('<strong class="font-semibold text-fg">');
  });
});

describe("the inline pills in a reply", () => {
  test("code and file references share the inline-code shape", () => {
    // The inline-code radius and one padding scale (ui/Markdown.tsx `PILL`), in em of the text around them.
    for (const out of [drawn("run `bun run check` now"), drawn("see `src/lib/keys.ts:12`")]) {
      expect(out).toContain("rounded-inline px-[0.4em] py-[0.15em]");
    }
  });

  test("inline code says it copies, keeps its shape when it wraps, and is a pointer", () => {
    const out = drawn("run `bun run check` now");
    // "Click to copy" is a hover tooltip, not a native `title` (quietNative.ts would turn that into
    // the code's accessible name).
    expect(out).not.toContain("title=");
    expect(out).not.toContain('aria-label="Click to copy"');
    expect(out).toContain("cursor-pointer");
    // Every fragment of code that wraps onto another line gets its own pill ends.
    expect(out).toContain("[box-decoration-break:clone]");
  });

  test("the slash command that heads a sent message keeps its own shape", () => {
    const out = drawn(`\`${COMMAND_MARK}/review\` the diff`);
    expect(out).toContain("rounded-full bg-accent/12");
    expect(out).not.toContain("Click to copy");
  });
});

describe("links in a reply", () => {
  test("a sent thread mention keeps its hash inside the clickable chip", () => {
    const out = drawn("See #[Installers and CI/CD](rustcode://thread/42), then continue.");
    expect(out).toContain("See <button");
    expect(out).toContain("#Installers and CI/CD</span></button>, then continue.");
  });

  test("a hash beside a regular link still renders as text", () => {
    expect(drawn("See #[the docs](https://example.com).")).toContain("See #<a");
  });

  test("a named link stays underlined on hover", () => {
    const out = drawn("[the docs](https://example.com/page)");
    expect(out).toContain("cursor-pointer text-accent underline");
    expect(out).toContain("hover:decoration-current");
  });

  test("named GitHub PR and issue links render as chips", () => {
    const pull = drawn("[PR #12](https://github.com/acme/app/pull/12)");
    const issue = drawn("[Issue #7](https://github.com/acme/app/issues/7#issuecomment-42)");
    expect(pull).toContain('data-icon="GitPullRequest"');
    expect(issue).toContain('data-icon="CircleDot"');
    expect(issue).toContain('href="https://github.com/acme/app/issues/7#issuecomment-42"');
  });

  test("a bare URL is a chip that stays inside the text's line box", () => {
    const out = drawn("See https://example.com/page for it.");
    // `align-middle` seats the chip on the x-height without growing the line (ui/LinkChip.tsx).
    expect(out).toContain("align-middle");
    expect(out).toContain("h-[18px]");
  });

  test("a chip and a named link are not drag sources, so a drag selects the words", () => {
    for (const out of [drawn("https://example.com"), drawn("[the docs](https://example.com)")]) {
      expect(out).toContain('draggable="false"');
    }
  });
});

describe("a message the user typed", () => {
  const typed = (text: string) =>
    renderToStaticMarkup(createElement(Tooltip.Provider, null, renderBlock(text, "plain")));

  test("keeps each link as the words the user wrote, never a chip", () => {
    const pull = "https://github.com/acme/app/pull/12";
    for (const url of [pull, "https://example.com/page"]) {
      const out = typed(`Look at ${url} please`);
      expect(out).toContain(`href="${url}"`);
      expect(out).toContain("text-accent underline");
      expect(out).not.toContain("group/link");
    }
  });

  test("is not what a reply with the same text draws, even after a cache hit", () => {
    const text = "See https://example.com/page";
    const first = renderBlock(text, "plain");
    expect(renderBlock(text, "plain")).toBe(first);
    expect(renderBlock(text)).not.toBe(first);
    const reply = renderBlock(text);
    expect(renderBlock(text, "plain")).toBe(first);
    expect(renderBlock(text)).toBe(reply);
  });

  test("still draws a thread mention as its chip", () => {
    const out = typed("Ask #[Deploy](rustcode://thread/t1) about it");
    expect(out).toContain("<button");
    expect(out).toContain("rounded-chip");
  });
});

describe("pictures in replies", () => {
  test("file paths go to the shell; web and data pictures do not; other schemes are refused", async () => {
    const { picturePath } = await import("./MarkdownMedia");
    const { urlTransform } = await import("./Markdown");
    expect(picturePath("docs/shot.png")).toBe("docs/shot.png");
    expect(picturePath("/Users/me/repo/a%20b.png")).toBe("/Users/me/repo/a b.png");
    expect(picturePath("file:///Users/me/repo/a.png")).toBe("/Users/me/repo/a.png");
    expect(picturePath("C:\\Temp\\shot.png")).toBe("C:\\Temp\\shot.png");
    expect(picturePath("file:///C:/Temp/shot.png")).toBe("C:/Temp/shot.png");
    expect(picturePath("shot%broken.png")).toBe("shot%broken.png");
    expect(picturePath("https://example.com/a.png")).toBeNull();
    expect(picturePath("data:image/png;base64,AAAA")).toBeNull();
    expect(picturePath("javascript:alert(1)")).toBeNull();
    expect(urlTransform("file:///a.png", "src")).toBe("file:///a.png");
    expect(urlTransform("C:/Temp/a.png", "src")).toBe("C:/Temp/a.png");
    expect(urlTransform("C:/Temp/a.png", "href")).toBe("");
    expect(urlTransform("file:///a.png", "href")).toBe("");
    expect(urlTransform("javascript:alert(1)", "src")).toBe("");
  });
});

test("a blocked image shows its path, reason and file actions", async () => {
  const { BlockedImage } = await import("./MarkdownMedia");
  for (const reason of [
    "No such picture.",
    "Pictures must be 20 MB or smaller.",
    "Outside the allowed folders.",
  ]) {
    const out = renderToStaticMarkup(
      createElement(BlockedImage, { path: "/Users/me/Private/shot.png", reason }),
    );
    expect(out).toContain("/Users/me/Private/shot.png");
    expect(out).toContain(reason);
    expect(out).toContain(">Open</button>");
    expect(out).toContain(">Reveal in Finder</button>");
  }
  // A picture on a paired machine has nothing to open here.
  const remote = renderToStaticMarkup(
    createElement(BlockedImage, { path: "/tmp/shot.png", reason: "No such picture.", remote: true }),
  );
  expect(remote).toContain("/tmp/shot.png");
  expect(remote).not.toContain(">Open</button>");
});

describe("mention chips", () => {
  test("a model and a machine mention read as chips, not as their spelled-out arguments", () => {
    const out = drawn("[@codex](rustcode://delegate?harness=codex) on [@Studio](rustcode://machine/abc)");
    expect(out).not.toContain("href=");
    expect(out).toContain(">codex</span>");
    expect(out).toContain(">Studio</span>");
  });
});
