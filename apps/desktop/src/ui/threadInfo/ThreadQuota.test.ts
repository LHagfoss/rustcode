import { expect, test } from "bun:test";
import { useApp } from "../../state/store";
import { quotaReading, threadQuotaPlan } from "./ThreadQuota";

const now = 1000000;
const short = { minutes: 300, usedPercent: 82, resetsAt: now + 42 * 60000 };
const weekly = { minutes: 10080, usedPercent: 90, resetsAt: now + 86400000 };
const plan = { source: "codex", fetchedAt: now, windows: [weekly, short] };

test("only the thread or its exact local account supplies a fresh reading", () => {
  const state = {
    ...useApp.getState(),
    sessions: ["local", "host/remote"].map((id) => ({ id, cwd: "/tmp", harness: "codex", account: "work" })),
    planCache: { codex: plan },
    planUsage: {},
  };
  expect(threadQuotaPlan(state, "local", now)).toBeUndefined();
  expect(threadQuotaPlan(state, "unknown", now)).toBeUndefined();
  const matched = { ...state, planCache: { "codex#work": plan } };
  expect(threadQuotaPlan(matched, "local", now)).toBe(plan);
  expect(threadQuotaPlan(matched, "local", now + 180000)).toBeUndefined();
  expect(threadQuotaPlan(matched, "host/remote", now)).toBeUndefined();
  const remote = (stale: boolean) => ({ ...matched, planUsage: { "host/remote": { ...plan, stale } } });
  expect(threadQuotaPlan(remote(false), "host/remote", now)?.windows).toEqual(plan.windows);
  expect(threadQuotaPlan(remote(true), "host/remote", now)).toBeUndefined();
});

test("show the shortest window unless another is exhausted, never infer a reset", () => {
  const reading = quotaReading(plan, now);
  expect(reading).toMatchObject({ left: "18% left", reset: "42m" });
  expect(reading?.label).toContain("5-hour");
  expect(quotaReading({ ...plan, windows: [short, { ...weekly, usedPercent: 100 }] }, now)?.label).toContain(
    "Weekly · 0% left",
  );
  const expired = { ...weekly, usedPercent: 100, resetsAt: now - 60000 };
  expect(quotaReading({ ...plan, windows: [expired, short] }, now)).toEqual(reading);
  expect(quotaReading(plan, short.resetsAt)).toBeUndefined();
  expect(quotaReading({ ...plan, windows: [{ usedPercent: 20 }] }, now)).toBeUndefined();
});
