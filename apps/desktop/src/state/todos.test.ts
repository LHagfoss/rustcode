import { describe, expect, test } from "bun:test";
import type { PlanEntry } from "../acp/types";
import { todosText, toggled } from "./todos";

const entries: PlanEntry[] = [
  { content: "a", status: "completed" },
  { content: "b", status: "blocked", blockedReason: "No key" },
  { content: "c", status: "pending" },
];

describe("a thread's to-dos", () => {
  test("copy as a checklist", () => {
    expect(todosText(entries)).toBe("- [x] a\n- [!] b\n- [ ] c");
  });

  test("ticking one finishes it, and ticking it again puts it back", () => {
    const done = toggled(entries, 1);
    expect(done.map((e) => e.status)).toEqual(["completed", "completed", "pending"]);
    expect(done[1]?.blockedReason).toBeUndefined();
    expect(toggled(entries, 0)[0]?.status).toBe("pending");
  });
});
