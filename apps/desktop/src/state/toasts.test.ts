import { describe, expect, test } from "bun:test";
import {
  clear,
  dismiss,
  due,
  enqueue,
  nextExpiry,
  pause,
  remove,
  resume,
  TOAST_ERROR_MS,
  TOAST_INFO_MS,
  TOAST_LIMIT,
  type Toast,
  type ToastInput,
} from "./toasts";

let counter = 0;
function add(toasts: Toast[], text: string, at: number, extra: Partial<ToastInput> = {}) {
  return enqueue(toasts, { id: `t${++counter}`, text, tone: "info", ...extra }, { now: at, paused: false });
}

describe("toast queue", () => {
  test("the newest sits on top", () => {
    let list = add([], "first", 0);
    list = add(list, "second", 1);
    expect(list.map((t) => t.text)).toEqual(["second", "first"]);
  });

  test("the same text and tone refreshes one card in place and restarts its time", () => {
    let list = add([], "Copied", 0, { tone: "success" });
    const id = list[0]!.id;
    const firstExpiry = list[0]!.expiresAt!;
    list = enqueue(list, { id: "another", text: "Copied", tone: "success" }, { now: 1000, paused: false });
    expect(list.length).toBe(1);
    expect(list[0]!.id).toBe(id);
    expect(list[0]!.expiresAt).toBe(1000 + TOAST_INFO_MS);
    expect(list[0]!.expiresAt!).toBeGreaterThan(firstExpiry);
  });

  test("attention toasts keep distinct request identities even with identical text", () => {
    const one = { attention: true, id: "thread:request:1" };
    const two = { attention: true, id: "thread:request:2" };
    let list = add([], "Approval needed", 0, one);
    list = add(list, "Approval needed", 1, two);
    list = add(list, "Approval needed", 2, one);
    expect(list.map((toast) => toast.id)).toEqual([two.id, one.id]);
  });

  test("a re-add while the old card still fades keeps one card, not a duplicate key", () => {
    let list = add([], "Starting the server…", 0, { id: "engine", persist: true });
    list = dismiss(list, "engine");
    list = enqueue(
      list,
      { id: "engine", text: "The server stopped.", tone: "error" },
      { now: 100, paused: false },
    );
    expect(list.map((t) => t.id)).toEqual(["engine"]);
    expect(list[0]!.leaving).toBeUndefined();
  });

  test("the same text in another tone is another notice", () => {
    let list = add([], "The server stopped.", 0);
    list = add(list, "The server stopped.", 1, { tone: "error" });
    expect(list.length).toBe(2);
  });

  test("an id replaces that card in place, without moving it", () => {
    let list = add([], "one", 0);
    list = add(list, "two", 1);
    list = enqueue(
      list,
      { id: list[1]!.id, text: "one changed", tone: "error", action: { label: "Open", run: () => {} } },
      { now: 2, paused: false },
    );
    expect(list.map((t) => t.text)).toEqual(["two", "one changed"]);
    expect(list[1]!.action?.label).toBe("Open");
  });

  test("a repeat still burns its full time while paused", () => {
    let list = add([], "one", 0);
    list = enqueue(list, { id: list[0]!.id, text: "one", tone: "info" }, { now: 10, paused: true });
    expect(list[0]!.expiresAt).toBeNull();
    expect(list[0]!.remainingMs).toBe(TOAST_INFO_MS);
  });

  test(`at most ${TOAST_LIMIT} show, and a burst of 20 keeps the newest three`, () => {
    let list: Toast[] = [];
    for (let i = 0; i < 20; i++) list = add(list, `Thread ${i} finished`, i);
    expect(list.length).toBe(TOAST_LIMIT);
    expect(list.map((t) => t.text)).toEqual([
      "Thread 19 finished",
      "Thread 18 finished",
      "Thread 17 finished",
    ]);
    expect(new Set(list.map((t) => t.id)).size).toBe(TOAST_LIMIT);
  });

  test("a burst never pushes out a toast that stays until dismissed", () => {
    let list = add([], "The server stopped.", 0, { id: "engine", persist: true, tone: "error" });
    for (let i = 0; i < 20; i++) list = add(list, `Thread ${i} finished`, i + 1);
    expect(list.length).toBe(TOAST_LIMIT);
    expect(list.map((t) => t.id)).toContain("engine");
    expect(list[0]!.text).toBe("Thread 19 finished");
  });

  test("passing notices make room before a failure, a request or an action does", () => {
    let list = add([], "Could not push", 0, { tone: "error" });
    list = add(list, "Settled", 1, { action: { label: "Undo", run: () => {} } });
    for (let i = 0; i < 5; i++) list = add(list, `Copied ${i}`, i + 2);
    expect(list.map((t) => t.text)).toEqual(["Copied 4", "Settled", "Could not push"]);
    list = add(list, "Bump the lockfile", 9, { attention: true });
    expect(list.map((t) => t.text)).toEqual(["Bump the lockfile", "Settled", "Could not push"]);
    list = add(list, "Copied", 10);
    expect(list.map((t) => t.text)).toEqual(["Bump the lockfile", "Settled", "Could not push"]);
    list = add(list, "Could not save", 11, { tone: "error" });
    expect(list.map((t) => t.text)).toEqual(["Could not save", "Bump the lockfile", "Settled"]);
  });

  test("a fading card does not take a live slot", () => {
    let list: Toast[] = [];
    for (let i = 0; i < TOAST_LIMIT; i++) list = add(list, `notice ${i}`, i);
    list = dismiss(list, list[0]!.id);
    list = add(list, "fresh", 10);
    expect(list.filter((t) => !t.leaving).length).toBe(TOAST_LIMIT);
    expect(list.filter((t) => t.leaving).length).toBe(1);
  });

  test("allow time to read longer notices and respond to actions", () => {
    const action = { label: "Undo", run: () => {} };
    expect(add([], "Saved", 0, { tone: "success" })[0]!.remainingMs).toBe(5000);
    expect(add([], "Error", 0, { tone: "error" })[0]!.remainingMs).toBe(8000);
    expect(add([], "Removed", 0, { action })[0]!.remainingMs).toBe(8000);
    expect(add([], "Title", 0, { detail: "a".repeat(120) })[0]!.remainingMs).toBeGreaterThan(8000);
    expect(add([], "a".repeat(500), 0)[0]!.remainingMs).toBe(15000);
    expect(TOAST_ERROR_MS).toBeGreaterThan(TOAST_INFO_MS);
  });

  test("pausing keeps what is left, resuming starts from it, and nothing expires while paused", () => {
    let list = add([], "notice", 0);
    expect(due(list, 4999)).toEqual([]);
    expect(due(list, 5000)).toEqual([list[0]!.id]);
    list = pause(list, 1000);
    expect(list[0]!.expiresAt).toBeNull();
    expect(list[0]!.remainingMs).toBe(4000);
    expect(due(list, 999_999)).toEqual([]);
    // Pausing twice does not eat the remaining time.
    list = pause(list, 5000);
    expect(list[0]!.remainingMs).toBe(4000);
    list = resume(list, 5000);
    expect(list[0]!.expiresAt).toBe(9000);
    expect(due(list, 8999)).toEqual([]);
    expect(due(list, 9000)).toEqual([list[0]!.id]);
  });

  test("a persistent toast never expires and is never paused", () => {
    let list = add([], "Starting the server…", 0, { persist: true, progress: 0.2 });
    expect(list[0]!.expiresAt).toBeNull();
    expect(due(list, 10_000_000)).toEqual([]);
    list = pause(list, 100);
    list = resume(list, 200);
    expect(list[0]!.expiresAt).toBeNull();
  });

  test("dismiss fades once, remove drops it, and only then is it gone", () => {
    let list = add([], "gone soon", 0);
    const id = list[0]!.id;
    list = dismiss(list, id);
    expect(list[0]!.leaving).toBe(true);
    expect(list[0]!.expiresAt).toBeNull();
    const again = dismiss(list, id);
    expect(again).toBe(list);
    list = remove(list, id);
    expect(list).toEqual([]);
    expect(remove(list, id)).toBe(list);
  });

  test("clear keeps the toasts that stay until dismissed", () => {
    let list = add([], "notice", 0);
    list = add(list, "Starting the server…", 1, { id: "engine", persist: true });
    list = clear(list);
    expect(list.map((t) => t.text)).toEqual(["Starting the server…"]);
  });

  test("one expiry feeds one timer, and a paused queue feeds none", () => {
    let list = add([], "first", 0);
    list = enqueue(list, { id: "slow", text: "slow", tone: "error" }, { now: 0, paused: false });
    expect(nextExpiry(list)).toBe(TOAST_INFO_MS);
    list = pause(list, 0);
    expect(nextExpiry(list)).toBeNull();
    list = resume(list, 0);
    expect(nextExpiry(list)).toBe(TOAST_INFO_MS);
  });
});
