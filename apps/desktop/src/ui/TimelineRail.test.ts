import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cardBox,
  nearestTickSlot,
  plainPreview,
  railHeight,
  railHitWidth,
  railIndexAt,
  railLabel,
  railScale,
  rewindOffer,
  sampleTicks,
  TimelineRail,
  timelineTurns,
  turnTitle,
} from "./TimelineRail";

describe("the timeline minimap", () => {
  test("the strip is the single turn selector in the tab order, even with both chevrons enabled", () => {
    const html = renderToStaticMarkup(
      createElement(TimelineRail, {
        turns: ["First", "Middle", "Last"].map((title, row) => ({ title, row, id: title })),
        current: 1,
        last: 1,
        width: 1000,
        visible: 600,
        onJump: () => {},
        detailsOf: () => ({ prompt: "", reply: undefined, at: undefined, outcome: undefined }),
      }),
    );
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(3);
    const stops = buttons.filter((button) => !button.includes('tabindex="-1"'));
    expect(stops).toEqual([expect.stringContaining('aria-label="Jump to message: Middle"')]);
  });

  test("refreshes replayed messages at the same positions and reuses streamed titles", () => {
    const rows = (id: string, text: string) => [{ item: { kind: "user" as const, id, text } }, {}];
    const original = timelineTurns(rows("old", "first"), []);
    const replay = timelineTurns(rows("new", "first"), original);
    expect(replay[0]?.id).toBe("new");
    const renamed = timelineTurns(rows("new", "second"), replay);
    expect(renamed).toEqual([{ row: 0, id: "new", title: "second" }]);
    expect(timelineTurns(rows("new", "second"), renamed)).toBe(renamed);
    expect(timelineTurns([], renamed)).toEqual([]);
  });

  test("only shortens automatic notices", () => {
    const item = { kind: "user" as const, id: "a", text: "Continue\nmetadata\n<!-- rustcode:continued -->" };
    const turns = timelineTurns(
      [
        { item },
        { item: { ...item, id: "b", continued: true } },
        {
          item: {
            ...item,
            id: "c",
            wake: true,
            text: "Pull request #12: checks failed\nlog\n<!-- rustcode:wake -->",
          },
        },
      ],
      [],
    );
    expect(turns.map((t) => t.title)).toEqual([
      "Continue metadata <!-- rustcode:continued -->",
      "Continue",
      "PR #12 · Checks failed",
    ]);
  });

  test("keeps a metadata-only wake out of the rail", () => {
    const item = { kind: "user" as const, id: "wake", wake: true, text: "- link_id parent/1 · done" };
    expect(timelineTurns([{ item }], [])[0]?.title).toBe("Delegate update");
  });

  test("grouped wakes keep the jump target without sharing its single title", () => {
    const delegate = (id: string) => ({
      kind: "user" as const,
      id,
      wake: true,
      text: `Delegate finished: ${id}\n- link_id parent/1 · done · “${id}” · Pi · session s-1\n<!-- rustcode:wake -->`,
    });
    const item = delegate("Last");
    const rows = [{}, { item, statusGroup: { count: 2, open: false, items: [delegate("First"), item] } }];
    const single = timelineTurns([{}, { item }], []);
    expect(single[0]?.title).toBe("Delegate finished: Last");
    const grouped = timelineTurns(rows, single);
    expect(grouped).toEqual([{ row: 1, id: "Last", title: "2 delegates finished" }]);
    expect(timelineTurns(rows, grouped)).toBe(grouped);
    expect(timelineTurns([{}, { item }], grouped)).toEqual(single);
  });

  test("spaces strips naturally, then squeezes them into the view", () => {
    expect(railHeight(5, 800)).toBe(32);
    const height = railHeight(65, 650);
    expect(height).toBe(512);
    expect(sampleTicks(65, height)).toHaveLength(65);
    expect(railHeight(500, 800)).toBe(720);
  });

  test("keeps a strip per turn down to 5px between centers, then groups adjacent turns", () => {
    const height = railHeight(120, 680);
    expect(height).toBe(600);
    expect(sampleTicks(120, height)).toHaveLength(120);
    expect(sampleTicks(121, height)).toHaveLength(121);
    expect(sampleTicks(122, height)).toHaveLength(121);
    expect(sampleTicks(121, height - 1)).toHaveLength(120);
    expect(sampleTicks(3, 4)).toMatchObject([{ start: 0, end: 2, position: 50 }]);
  });

  test("maps a pointer to the nearest turn, clamped to the strip", () => {
    expect(railIndexAt(0, 80, 11)).toBe(0);
    expect(railIndexAt(43, 80, 11)).toBe(5);
    expect(railIndexAt(-20, 80, 11)).toBe(0);
    expect(railIndexAt(200, 80, 11)).toBe(10);
  });

  test("widens strips by distance from the hovered one", () => {
    expect(railScale(0)).toBe(1);
    expect(railScale(1)).toBeGreaterThan(railScale(2));
    expect(railScale(null)).toBe(railScale(7));
  });

  test("has no hit area without a gutter", () => {
    expect(railHitWidth(768)).toBe(0);
    expect(railHitWidth(800)).toBe(4);
    expect(railHitWidth(1400)).toBe(40);
  });

  test("names a turn's checkpoint in the rail's own label", () => {
    expect(railLabel("Fix the rail", undefined, false)).toBe("Jump to message: Fix the rail");
    expect(railLabel("Fix the rail", 3, false)).toBe("Jump to message: Fix the rail, checkpoint turn 3");
    expect(railLabel("Fix the rail", 4, true)).toBe(
      "Jump to message: Fix the rail, checkpoint turn 4, current",
    );
  });

  test("previews read as words", () => {
    expect(plainPreview("## Title\n\n- **bold** `code` [link](http://x)\n```ts\nlet a;\n```\nend")).toBe(
      "Title bold code link end",
    );
    expect(turnTitle("   ")).toBe("Message");
    expect(turnTitle("a b c")).toBe("a b c");
  });

  test("keeps the card out of the strip's hit area", () => {
    for (const width of [800, 900, 1200, 1400]) {
      const hit = railHitWidth(width);
      const box = cardBox(hit);
      // The strip owns [0, hit); the card starts at or after its right edge, so pointing at the card
      // never picks a turn and the card cannot chase the pointer it is under.
      expect(box.left).toBeGreaterThanOrEqual(hit);
      // ... and past the 24px a strip draws, so a narrow gutter does not put the card over it.
      expect(box.left).toBeGreaterThanOrEqual(24);
      expect(box.width).toBe(320);
    }
    expect(cardBox(40).left).toBeGreaterThan(40);
  });

  test("offers the rewind only where the thread can go back", () => {
    const checkpoint = { turn: 3 } as Parameters<typeof rewindOffer>[0];
    expect(rewindOffer(checkpoint, false, { busy: false, keep: true })).toBeUndefined();
    expect(rewindOffer(undefined, true, { busy: false, keep: true })).toBeUndefined();
    const offer = rewindOffer(checkpoint, true, { busy: false, keep: true });
    expect(offer?.turn).toBe(3);
    expect(offer?.disabled).toBe(false);
    // It says what the click does, because a checkpointed engine goes back without a confirm.
    expect(offer?.note).toContain("earlier attempt");
    expect(rewindOffer(checkpoint, true, { busy: false, keep: false })?.note).toContain("no way back");
  });

  test("waits for the turn to stop before a rewind", () => {
    const checkpoint = { turn: 4 } as Parameters<typeof rewindOffer>[0];
    const offer = rewindOffer(checkpoint, true, { busy: true, keep: true });
    expect(offer?.disabled).toBe(true);
    expect(offer?.note).toBe("Stop the turn first");
  });

  test("covers every turn with contiguous ranges when the rail fills up", () => {
    expect(sampleTicks(0, 0)).toEqual([]);
    expect(sampleTicks(1, 1)).toEqual([{ index: 0, start: 0, end: 0, position: 0 }]);

    const short = sampleTicks(10, 72);
    expect(short).toHaveLength(10);
    expect(short[0]!.index).toBe(0);
    expect(short.at(-1)!.index).toBe(9);

    const long = sampleTicks(120, 115);
    expect(long).toHaveLength(24);
    expect(long[0]!.index).toBe(0);
    expect(long[0]!.start).toBe(0);
    expect(long[0]!.position).toBe(0);
    expect(long.at(-1)!.index).toBe(119);
    expect(long.at(-1)!.end).toBe(119);
    expect(long.at(-1)!.position).toBe(100);

    for (let i = 1; i < long.length; i++) {
      expect(long[i]!.index).toBeGreaterThan(long[i - 1]!.index);
      expect(long[i]!.start).toBe(long[i - 1]!.end + 1);
      expect(long[i]!.position).toBeGreaterThan(long[i - 1]!.position);
    }

    expect(nearestTickSlot(long, 0)).toBe(0);
    expect(nearestTickSlot(long, 119)).toBe(24 - 1);
    const mid = nearestTickSlot(long, 60);
    expect(long[mid]!.start).toBeLessThanOrEqual(60);
    expect(long[mid]!.end).toBeGreaterThanOrEqual(60);
  });
});
