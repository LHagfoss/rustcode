import { expect, test } from "bun:test";
import { delegateTree, delegateViews } from "./delegates";
import { emptyBook, type Link, mergeBooks, nextId } from "./orchestration";
import type { TranscriptItem } from "./thread";
import type { ToolItem } from "./threadFormat";
import { deliveredDone, startedLinks, threadActions } from "./transcriptDelegates";

const link = (target: string): Link => ({
  id: "p/1",
  orchestrator: "p",
  orchestratorTitle: "Parent",
  target,
  targetTitle: target,
  started: true,
  state: "failed",
  message: "Review",
  createdAt: 1,
  settledAt: 2,
});

const start = (target: string): ToolItem => ({
  id: target,
  kind: "tool",
  title: "start_thread",
  input: { prompt: "Review", title: target },
  output: JSON.stringify({ thread_id: target, link_id: "p/1" }),
  status: "completed",
  diffs: [],
});

test("independent desktop writers using the same snapshot do not share an id with each other or the engine", () => {
  const snapshot = emptyBook();
  const a = nextId(snapshot, "p");
  const b = nextId(snapshot, "p");
  expect(new Set([a.id, b.id, "p/1"]).size).toBe(3);
  expect(a.book.counters.p).toBe(1);
});

test("legacy collisions never merge the other child's result or delivery marks", () => {
  const shared = { ...emptyBook(), links: [link("a")] };
  const mine = { ...emptyBook(), links: [{ ...link("b"), notifiedAt: 3, answer: "other", settledAt: 4 }] };
  const merged = mergeBooks(shared, mine);
  expect(merged.links).toHaveLength(2);
  expect(merged.links[0]).toEqual(shared.links[0]);
  expect(merged.links[1]).toMatchObject({ legacyId: "p/1", target: "b", notifiedAt: 3, answer: "other" });
  expect(merged.links[1]?.id).not.toBe("p/1");
  expect(mergeBooks(merged, mine).links).toEqual(merged.links);
  expect(mergeBooks(shared, merged).links).toEqual(merged.links);
  expect(mergeBooks({ ...shared, links: [...shared.links, ...mine.links] }, emptyBook()).links).toEqual(
    merged.links,
  );
  expect(startedLinks([start("a"), start("b")], merged.links).get("b")).toBe(merged.links[1]);
});

test("a returned child and link take precedence over a repeated prompt or a follow-up", () => {
  const calls = [start("a"), start("b")];
  const a = link("a");
  const b = link("b");
  const follow = { ...a, id: "p/2", started: false };
  expect([...startedLinks(calls, [b, a])]).toEqual([
    ["a", a],
    ["b", b],
  ]);
  expect([...startedLinks(calls, [b, follow])]).toEqual([["b", b]]);
  const message = { ...start("a"), title: "message_thread" };
  expect(startedLinks([message], [b]).size).toBe(0);
});

const wake = (body: string): TranscriptItem => ({
  kind: "user",
  id: "wake",
  wake: true,
  at: 3,
  text: `Delegates finished: 2\n${body}`,
});

test("a delivered result identifies its own start even when a sibling shared its id and the book lost one", () => {
  const a = link("a");
  const items = [
    start("a"),
    start("b"),
    wake(
      "- link_id p/1 · done · “B” · session b\n- link_id p/1 · done · “A” · worked 1s · session a · 1s ago",
    ),
  ];
  const actions = threadActions(items, [a]);
  expect([...actions.values()].map((x) => [x.target, x.outcome, x.link])).toEqual([
    ["a", "done", undefined],
    ["b", "done", undefined],
  ]);
  expect(a.state).toBe("failed");
  expect(threadActions(items, [{ ...a, settledAt: 4 }]).get("a")?.link?.state).toBe("failed");
});

test("delivered failures and interruptions survive the removal of the local link", () => {
  for (const state of ["failed", "cancelled", "interrupted"] as const) {
    const items = [start("a"), wake(`- link_id p/1 · ${state} · “A” · session a\n  answer: Offline`)];
    const action = threadActions(items, []).get("a");
    expect(action?.outcome).toBe(state);
    if (state === "failed") expect(action?.detail).toBe("Offline");
  }
});

test("a sibling, another link, quoted answer or ordinary text cannot erase a failure", () => {
  const a = link("a");
  const line = "- link_id p/1 · done · “A” · session a";
  for (const notice of [
    wake(line.replace("session a", "session b")),
    wake(line.replace("p/1", "p/2")),
    wake(`  ${line}`),
    wake("- link_id p/1 · done · “A · session a · title”"),
    { ...wake(line), wake: false },
    wake(`${line}\n${line.replace("done", "failed")}`),
  ]) {
    expect(threadActions([start("a"), notice], [a]).get("a")?.link).toBe(a);
  }
  expect(threadActions([{ ...start("a"), status: "failed" }, wake(line)], [a]).get("a")?.launch).toBe(
    "failed",
  );
});

test("the delegate tree counts delivered successes by target and legacy id without changing links", () => {
  const links = [link("a"), { ...link("b"), id: "p/1~b", legacyId: "p/1" }];
  const items = [start("a"), start("b"), wake("- link_id p/1 · done · “B” · session b")];
  const views = delegateViews(delegateTree("p", links), {
    now: 4,
    title: (id) => id,
    harness: () => undefined,
    activity: () => undefined,
    completed: (id) => !!deliveredDone(links.find((l) => l.target === id)!, items),
    waitingSince: () => undefined,
    cost: () => undefined,
  });
  expect(views.map((v) => [v.id, v.state, v.total.counts.done])).toEqual([
    ["a", "failed", 0],
    ["b", "done", 1],
  ]);
  expect(links[1]?.state).toBe("failed");
  expect(threadActions(items, links).get("b")?.outcome).toBe("done");
});

test("a delivered success cannot mask active work, cancellation, a retry or a later failure", () => {
  const a = { ...link("a"), id: "p/1~a", legacyId: "p/1" };
  const done = wake("- link_id p/1 · done · “A” · session a");
  const items = [start("a"), done];
  for (const change of [
    { state: "working" },
    { state: "queued" },
    { state: "needs_user" },
    { state: "cancelled" },
    { startedAt: 4 },
    { resumedAt: 4 },
    { settledAt: 4 },
  ] as const) {
    expect(deliveredDone({ ...a, ...change }, items)).toBeUndefined();
  }
  expect(deliveredDone({ ...a, state: "interrupted" }, items)?.outcome).toBe("done");
  const retry = [...items, wake("- link_id p/1~a · failed · “A” · session a")];
  expect(deliveredDone(a, retry)).toBeUndefined();
  expect(threadActions(retry, [a]).get("a")?.link).toBe(a);
});

test("a failed start without a child supplies the inline launch reason", () => {
  const failed = { ...start("a"), status: "failed" as const, output: '{"error":"Model quota exceeded"}' };
  expect(threadActions([failed], []).get("a")).toMatchObject({
    launch: "failed",
    status: "Launch failed",
    detail: "Model quota exceeded",
    check: failed,
  });
});

test("a pending launch cannot control a fan-out, another harness or an ambiguous child", () => {
  const pending = {
    ...start("call"),
    status: "in_progress" as const,
    output: undefined,
    input: { prompt: "Review", harness: "gemini" },
  };
  const child = { ...link("a"), harness: "gemini" };
  const legacy = { ...pending, input: { prompt: "Review" } };
  expect(startedLinks([legacy], [link("a"), link("b")]).size).toBe(0);
  const fan = { ...child, fanOut: "group" };
  const other = { ...child, harness: "codex" };
  for (const links of [[fan], [other], [child, { ...child, target: "b" }]]) {
    expect(threadActions([pending], links, true).get("call")?.launch).toBe("starting");
  }
  expect(startedLinks([pending], [child, fan, other]).get("call")).toBe(child);
  expect(startedLinks([pending], [link("legacy")]).get("call")?.target).toBe("legacy");
});

test("removed follow-ups recover only their own later result from receipt and target", () => {
  const message = {
    ...start("a"),
    title: "message_thread",
    input: { thread_id: "a", message: "Review" },
    output: '{"link_id":"p/1"}',
  };
  const failed = wake("- link_id p/1 · failed · “A” · session a\n  answer: Offline");
  const live = { ...link("a"), started: false, state: "working" as const };
  for (const call of [message, { ...message, input: {}, output: start("a").output }]) {
    expect(threadActions([call, failed], []).get("a")).toMatchObject({
      target: "a",
      outcome: "failed",
      detail: "Offline",
    });
    expect(threadActions([call, failed], [live]).get("a")?.link).toBe(live);
  }
  expect(threadActions([failed, message], []).get("a")?.outcome).toBeUndefined();
  for (const output of ['{"link_id":"p/2"}', start("b").output, "ok"]) {
    const other = { ...message, id: "other", output };
    expect(threadActions([other, message, failed], []).get("other")?.outcome).toBeUndefined();
  }
  const earlier = { ...message, id: "earlier", output: "ok" };
  expect(startedLinks([earlier, message], [live]).get("a")).toBe(live);
});

test("only a unique pending follow-up can claim a link without a receipt", () => {
  const retry = { ...start("a"), title: "message_thread", input: { thread_id: "a", message: "Review" } };
  const old = { ...retry, id: "old", output: undefined, status: "in_progress" as const };
  const failed = { ...link("a"), started: false };
  expect([...startedLinks([old, retry], [failed])]).toEqual([["a", failed]]);
  expect(startedLinks([{ ...old, status: "interrupted" }], [failed]).size).toBe(0);
  expect(startedLinks([old], [failed]).get("old")).toBe(failed);
  expect(startedLinks([old, { ...old, id: "new", status: "pending" }], [failed]).size).toBe(0);
  expect(startedLinks([old], [failed, { ...failed, id: "p/2" }]).size).toBe(0);
});

test("removed follow-ups recover the collision ID only for the exact encoded target", () => {
  const target = "remote/a";
  const call = { ...start(target), title: "message_thread" };
  const book = mergeBooks(
    { ...emptyBook(), links: [link("b")] },
    { ...emptyBook(), links: [{ ...link(target), started: false }] },
  );
  const result = (id: string) => wake(`- link_id ${id} · failed · “A” · session ${target}`);
  const failed = result(book.links[1]!.id);
  const ask = wake(`- link_id p/1 · needs_user · “A” · session ${target}`);
  const sibling = wake("- link_id p/1 · done · “B” · session b");
  expect(threadActions([call, ask, failed, sibling], []).get(target)?.outcome).toBe("failed");
  expect(threadActions([call, failed, ask], []).get(target)?.outcome).toBeUndefined();
  expect(threadActions([call, result("p/1~b")], []).get(target)?.outcome).toBeUndefined();
});
