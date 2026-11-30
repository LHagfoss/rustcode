import { describe, expect, test } from "bun:test";
import {
  forgetReveal,
  RENDERED_MAX,
  REVEAL_STATES_MAX,
  renderBlock,
  renderLive,
  revealStateCount,
} from "../ui/Markdown";
import { markdownBlocks } from "./markdownBlocks";

function forceGc(): void {
  if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
    Bun.gc(true);
  }
}

describe("memory bounds", () => {
  test("evicted Markdown renderBlock entries become collectable past RENDERED_MAX", async () => {
    const tag = `gc-probe-${Date.now()}`;
    const refs: WeakRef<object>[] = [];

    for (let i = 0; i < 40; i++) {
      const element = renderBlock(`Evictable block ${tag} #${i}`);
      refs.push(new WeakRef(element));
    }

    for (let i = 0; i < RENDERED_MAX + 50; i++) {
      renderBlock(`Filler block ${tag} #${i}`);
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      forceGc();
      await Bun.sleep(10);
    }

    const collected = refs.filter((ref) => ref.deref() === undefined).length;
    expect(collected).toBeGreaterThan(0);
  });

  test("renderLive bounds abandoned streaming reveal states at REVEAL_STATES_MAX", () => {
    const prefix = `stream-bound-${Date.now()}`;
    for (let i = 0; i < REVEAL_STATES_MAX + 40; i++) {
      renderLive(`Streaming chunk ${i} words`, `${prefix}-${i}\u00000`);
    }
    expect(revealStateCount()).toBeLessThanOrEqual(REVEAL_STATES_MAX);

    const keepKey = `${prefix}-keep`;
    renderLive("Active reply text", `${keepKey}\u00000`);
    const beforeForget = revealStateCount();
    forgetReveal(keepKey);
    expect(revealStateCount()).toBe(beforeForget - 1);
  });

  test("markdownBlocks keeps unclosed and nested streaming fences whole", () => {
    const openBacktick = "Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;";
    const backtickBlocks = markdownBlocks(openBacktick);
    expect(backtickBlocks).toEqual(["Intro paragraph.", "```ts\nconst a = 1;\n\nconst b = 2;"]);

    const openTilde = 'Lead.\n\n~~~rust\nfn main() {\n\n    println!("hi");\n}';
    expect(markdownBlocks(openTilde)).toEqual(["Lead.", '~~~rust\nfn main() {\n\n    println!("hi");\n}']);

    const nestedFence =
      "Before.\n\n````md\n```ts\nconst x = 1;\n```\n\nStill inside outer fence\n````\n\nAfter.";
    expect(markdownBlocks(nestedFence)).toEqual([
      "Before.",
      "````md\n```ts\nconst x = 1;\n```\n\nStill inside outer fence\n````",
      "After.",
    ]);
  });
});
