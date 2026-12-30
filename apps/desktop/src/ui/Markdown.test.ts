import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMAND_MARK, forgetReveal, linkTooltip, renderBlock, renderLive } from "./Markdown";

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
  test("plain streaming prose keeps its words when Markdown syntax arrives", () => {
    const key = "test-live-prose";
    const draw = (text: string) =>
      renderToStaticMarkup(createElement(Tooltip.Provider, null, renderLive(text, `${key}\u00000`)));
    try {
      const first = draw("First line ");
      expect(first).toContain("rc-reveal");
      expect(first.replace(/<[^>]+>/g, "")).toBe("First line");
      const next = draw("First line **bold**");
      expect(next).toContain("<strong>");
      expect(next.replace(/<[^>]+>/g, "")).toBe("First line bold");
      expect(drawn("First line ")).toBe("<p>First line</p>");
      expect(drawn("See www.example.com")).toContain("href=");
      expect(drawn("First line\n---")).toBe("<h2>First line</h2>");
    } finally {
      forgetReveal(key);
    }
  });

  test("a fenced block sits on the code surface, as diffs and diagrams do", () => {
    expect(drawn("```ts\nlet a = 1;\n```")).toContain("bg-code-bg");
  });

  test("a task item's box is its marker, with no bullet beside it", () => {
    const out = drawn("- [x] done\n- plain");
    const [task, plain] = items(out);
    expect(out).toContain('type="checkbox"');
    expect(task).toContain("task-list-item");
    expect(plain).toBeUndefined();
  });

  test("prose takes its look from markdown.css, not from classes of its own", () => {
    const out = drawn("# a\n\n> b\n\n- c\n\n1. d\n\n**e**\n\n| f |\n| - |\n| 1 |");
    for (const tag of ["<h1>", "<blockquote>", "<ul>", "<ol>", "<strong>", "<table>", "<td>"]) {
      expect(out).toContain(tag);
    }
  });

  test("a table copies as Markdown or CSV from one menu", () => {
    expect(drawn("| a |\n| - |\n| 1 |")).toContain('aria-label="Copy table"');
  });
});

describe("the inline pills in a reply", () => {
  test("code sits on a quiet fill and a file reference is a plain link with its icon", () => {
    expect(drawn("run `bun run check` now")).toContain("rounded-inline px-[0.35em] py-[0.16em]");
    const ref = drawn("see `src/lib/keys.ts:12`");
    expect(ref).toContain('data-icon="FileText"');
    expect(ref).not.toContain("bg-accent");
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
    expect(out).toContain('See <a href="rustcode://thread/42"');
    expect(out).toContain("#</span>Installers and CI/CD</a>, then continue.");
  });

  test("a hash beside a regular link still renders as text", () => {
    expect(drawn("See #[the docs](https://example.com).")).toContain("See #<a");
  });

  test("a named link is drawn in the accent", () => {
    const out = drawn("[the docs](https://example.com/page)");
    expect(out).toContain("rc-md-link");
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
      expect(out).toContain("rc-md-link");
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

  test.each(["studio/t1", "studio%2Ft1"])("keeps a paired thread clickable for %s", (id) => {
    const out = typed(`See #[Deploy](rustcode://thread/${id}) on [@Mac Studio](rustcode://machine/studio)`);
    expect(out).toContain('See <a href="rustcode://thread/studio/t1"');
    expect(out).toContain("#</span>Deploy</a>");
    expect(out).toContain(">@</span>Mac Studio</span>");
  });

  test("still draws a thread mention as its chip", () => {
    const out = typed("Ask #[Deploy](rustcode://thread/t1) about it");
    expect(out).toContain('href="rustcode://thread/t1"');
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
    expect(out).toContain(">@</span>Studio</span>");
  });
});

test("labelled links expose destination and optional title without a native tooltip", () => {
  expect(linkTooltip("docs/start.md")).toBe("docs/start.md");
  expect(linkTooltip("https://example.org", " Guide ")).toBe("https://example.org\nGuide");
  expect(drawn('[Guide](docs/start.md "Start here")')).not.toContain('title="Start here"');
});

describe("mermaid rendering", () => {
  test("suppresses error diagrams and cleans up leaked DOM containers on parse error", async () => {
    const { renderWithMermaid } = await import("./MarkdownMedia");
    const globals = globalThis as Record<string, unknown>;
    const saved = {
      document: globals.document,
      getComputedStyle: globals.getComputedStyle,
    };
    const nodes = new Map<string, { remove: () => void }>();
    const addNode = (id: string) => {
      nodes.set(id, { remove: () => nodes.delete(id) });
    };
    globals.document = {
      documentElement: { dataset: { theme: "dark" } },
      body: {},
      getElementById: (id: string) => nodes.get(id) ?? null,
    };
    globals.getComputedStyle = () => ({
      fontFamily: "Inter",
      getPropertyValue: () => "#111111",
    });

    let initConfig: Record<string, unknown> | undefined;
    const fakeMermaid = {
      initialize(config: Record<string, unknown>) {
        initConfig = config;
      },
      async render(id: string) {
        addNode(`d${id}`);
        addNode(id);
        throw new Error("Parse error on line 3");
      },
    };

    try {
      await expect(
        renderWithMermaid(fakeMermaid as never, "flowchart LR\n  A --> B{1", "test-theme/dark"),
      ).rejects.toThrow("Parse error on line 3");
      expect(initConfig?.suppressErrorRendering).toBe(true);
      expect(nodes.size).toBe(0);
    } finally {
      globals.document = saved.document;
      globals.getComputedStyle = saved.getComputedStyle;
    }
  });
});
