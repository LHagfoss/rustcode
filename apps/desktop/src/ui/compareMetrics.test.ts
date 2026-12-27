import { expect, test } from "bun:test";
import type { Link } from "../state/orchestration";
import { compareMetrics, testPath } from "./compareMetrics";

test("compare recovers recorded cost without a loaded transcript and excludes approval waits", () => {
  const link: Link = {
    id: "a",
    target: "t",
    orchestrator: "o",
    targetTitle: "t",
    orchestratorTitle: "o",
    message: "task",
    state: "done",
    createdAt: 1,
    workedMs: 5000,
    waitedMs: 1000,
  };
  expect(
    compareMetrics(
      link,
      [],
      [
        { startedAt: 1, cost: 0.12, inputTokens: 1000, cachedTokens: 700 },
        { startedAt: 2, cost: 0.13, outputTokens: 100 },
      ],
    ),
  ).toMatchObject({ duration: 4000, tokens: 1100, usd: 0.25, estimated: false });
  expect(compareMetrics(link, [], []).usd).toBeUndefined();
  expect(compareMetrics(link, [], [{ startedAt: 1, cost: 0 }]).usd).toBe(0);
  expect(
    ["tests/a.rs", "src/a.test.tsx", "a_test.go", "test_x.py", "src/latest.ts"].filter(testPath),
  ).toHaveLength(4);
});
