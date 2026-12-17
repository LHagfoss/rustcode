import { beginTurn, finishTurn, isLoaded } from "./thread";
// The queue a thread keeps across a restart (state/queues.ts, wired in state/host.ts): the round trip
// through storage, the bounds, the ids that were sent so nothing is delivered twice, and a restart
// that puts a thread's queue back and runs it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MockTransport } from "../acp/mock";
import type { TransportEvent } from "../acp/transport";
import { Method } from "../acp/types";
import { resetQueues } from "./host";
import { PULL_WATCHES } from "./pullWatch";
import {
  MAX_ACKED,
  MAX_ROW_EXTRAS,
  MAX_ROW_TEXT,
  MAX_ROWS,
  MAX_THREADS,
  mergeQueueChanges,
  parseQueueBook,
  pendingRows,
  persistable,
  QUEUES_KEY,
  type QueueBook,
  queueOf,
  withQueue,
} from "./queues";
import {
  connect,
  engine,
  openThread,
  resetForTests,
  resumeQueue,
  retryThread,
  updateThread,
  useApp,
} from "./store";
import type { QueuedPrompt } from "./thread";

const item = (id: string, extra: Partial<QueuedPrompt> = {}): QueuedPrompt => ({
  id,
  text: `message ${id}`,
  ...extra,
});

const now = 1_760_000_000_000;

/** The book as a restart reads it: what was written, through JSON and back. */
const roundTrip = (book: QueueBook): QueueBook => parseQueueBook(JSON.stringify(book));

const ids = (queue: readonly QueuedPrompt[]) => queue.map((q) => q.id);

describe("the queue as it is kept", () => {
  test("a thread's queue comes back as it went in, in order, with what went with each row", () => {
    const queue = [
      item("a", { extras: { links: ["src/state/store.ts"], attachments: [] } }),
      item("w", {
        text: "1 child needs you",
        wake: true,
        wakeLinks: ["link-1", "link-2"],
        wakeAsking: ["link-2"],
      }),
      item("l", { link: "link-3", fromView: true }),
      item("r", { restart: true }),
    ];
    const book = roundTrip(withQueue({ threads: {}, acked: [] }, "t1", queue, now));
    expect(book.threads.t1).toHaveLength(4);
    expect(book.threads.t1![0]).toMatchObject({
      id: "a",
      kind: "user",
      created_at: now,
      extras: { links: ["src/state/store.ts"], attachments: [] },
    });
    expect(book.threads.t1![1]).toMatchObject({
      kind: "wake",
      wakeLinks: ["link-1", "link-2"],
      wakeAsking: ["link-2"],
    });
    expect(queueOf(book.threads.t1!)).toEqual(queue);
  });

  test("a row keeps the moment it was queued, however often the queue is written again", () => {
    const first = withQueue({ threads: {}, acked: [] }, "t1", [item("a")], now);
    const second = withQueue(first, "t1", [item("a"), item("b")], now + 60_000);
    expect(second.threads.t1!.map((row) => [row.id, row.created_at])).toEqual([
      ["a", now],
      ["b", now + 60_000],
    ]);
  });

  test("a row nobody could read back is not kept; an unreadably big attachment is marked lost", () => {
    const huge = "x".repeat(MAX_ROW_TEXT + 1);
    const big = {
      links: [],
      attachments: [{ id: "f", kind: "file" as const, name: "a.txt", text: "y".repeat(MAX_ROW_EXTRAS) }],
    };
    const book = roundTrip(
      withQueue(
        { threads: {}, acked: [] },
        "t1",
        [item("huge", { text: huge }), item("big", { extras: big })],
        now,
      ),
    );
    expect(book.threads.t1!.map((row) => row.id)).toEqual(["big"]);
    // The text is kept, and the row says what it lost, so a restart holds it rather than send it.
    expect(book.threads.t1![0]!.extras).toBeUndefined();
    expect(book.threads.t1![0]!.extrasLost).toBe(true);
    expect(book.threads.t1![0]!.text).toBe("message big");
  });

  test("a message that is only an attachment is kept across a restart", () => {
    const pic = {
      links: [],
      attachments: [{ id: "p", kind: "image" as const, name: "a.png", mimeType: "image/png", data: "abc" }],
    };
    const book = roundTrip(
      withQueue({ threads: {}, acked: [] }, "t1", [item("pic", { text: "", extras: pic })], now),
    );
    expect(queueOf(book.threads.t1!)).toEqual([{ id: "pic", text: "", extras: pic }]);
  });

  test("a queued question delivery keeps its identity across a restart", () => {
    const queued = item("question-delivery", { followUpDelivery: true });
    const book = roundTrip(withQueue({ threads: {}, acked: [] }, "t1", [queued], now));
    expect(queueOf(book.threads.t1!)).toEqual([queued]);
  });

  test("a book is bounded: rows per thread, threads kept, and ids remembered", () => {
    const many = Array.from({ length: MAX_ROWS + 3 }, (_, i) => item(`q${i}`));
    const kept = persistable(withQueue({ threads: {}, acked: [] }, "t1", many, now));
    expect(kept.threads.t1).toHaveLength(MAX_ROWS);
    // The head is kept: it is the next to run, and the overflow is what was queued last.
    expect(kept.threads.t1![0]!.id).toBe("q0");
    expect(kept.threads.t1!.at(-1)!.id).toBe(`q${MAX_ROWS - 1}`);

    let book: QueueBook = { threads: {}, acked: [] };
    for (let i = 0; i < MAX_THREADS + 2; i++) book = withQueue(book, `t${i}`, [item(`m${i}`)], now);
    expect(Object.keys(persistable(book).threads)).toHaveLength(MAX_THREADS);
    expect(Object.keys(persistable(book).threads)[0]).toBe("t2");

    const acked = persistable({
      threads: {},
      acked: Array.from({ length: MAX_ACKED + 5 }, (_, i) => `a${i}`),
    });
    expect(acked.acked).toHaveLength(MAX_ACKED);
    expect(acked.acked[0]).toBe("a5");
  });

  test("a book that is not one starts empty, and unreadable rows are dropped", () => {
    expect(parseQueueBook(null)).toEqual({ threads: {}, acked: [] });
    expect(parseQueueBook("not json")).toEqual({ threads: {}, acked: [] });
    expect(parseQueueBook("[1,2,3]")).toEqual({ threads: {}, acked: [] });
    const book = parseQueueBook(
      JSON.stringify({
        threads: {
          t1: [{ id: "a", text: "hi", kind: "user" }, { id: "b" }, { id: "", text: "x", kind: "user" }],
          junk: 5,
        },
        acked: ["z", 7, "y"],
      }),
    );
    expect(book.threads.t1!.map((row) => [row.id, row.created_at])).toEqual([["a", 0]]);
    expect(book.acked).toEqual(["z", "y"]);
  });
});

describe("a row that was sent is never sent again", () => {
  test("what left the queue is recorded, and a restart does not put it back", () => {
    const first = withQueue({ threads: {}, acked: [] }, "t1", [item("a"), item("b")], now);
    // The app sent `a` off the head of the queue: only `b` waits now.
    const second = withQueue(first, "t1", [item("b")], now);
    expect(second.acked).toContain("a");
    // Even a queue written back with `a` in it cannot bring it back: the id is spent.
    const third = withQueue(second, "t1", [item("a"), item("b")], now);
    expect(ids(queueOf(pendingRows(third, "t1"), third.acked))).toEqual(["b"]);
  });

  test("a thread with nothing left keeps no rows, and its saved queue is gone", () => {
    const book = withQueue({ threads: {}, acked: [] }, "t1", [item("a")], now, true);
    const emptied = withQueue(book, "t1", [], now);
    expect(emptied.threads.t1).toBeUndefined();
    expect(emptied.heldThreads).toBeUndefined();
    expect(pendingRows(emptied, "t1")).toEqual([]);
    expect(roundTrip(emptied).acked).toEqual(["a"]);
  });

  test("saving from a second window keeps other threads and does not restore an acknowledged row", () => {
    const queued = withQueue({ threads: {}, acked: [] }, "t1", [item("a"), item("b")], now, true);
    const sent = withQueue(queued, "t1", [item("b")], now);
    const saved = withQueue(sent, "t2", [item("c")], now, true);
    const stale = withQueue(queued, "t1", [item("a"), item("b"), item("d")], now);

    const merged = mergeQueueChanges(saved, queued, stale);

    expect(merged.acked).toEqual(["a"]);
    expect(merged.heldThreads).toEqual(["t2"]);
    expect(ids(queueOf(pendingRows(merged, "t1")))).toEqual(["b", "d"]);
    expect(ids(queueOf(pendingRows(merged, "t2")))).toEqual(["c"]);
  });
});

// ---------------------------------------------------------------- across a restart

const data = new Map<string, string>();
const scope = globalThis as unknown as Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 4000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await sleep(2);
  }
};

/** A window that has a web view's storage: queued rows written there, as the last run left them. */
const withStorage = async (book: unknown, run: () => Promise<void>) => {
  data.clear();
  if (book) data.set(QUEUES_KEY, JSON.stringify(book));
  scope.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  } as unknown as Storage;
  try {
    await run();
  } finally {
    delete scope.localStorage;
  }
};

class QueueTransport extends MockTransport {
  readonly queuesRestored = Promise.withResolvers<void>();

  override send(line: string): void {
    super.send(line);
    if (JSON.parse(line).method === PULL_WATCHES) this.queuesRestored.resolve();
  }
}

async function connectWithQueues(transport = new QueueTransport({ delayMs: 0 })) {
  await connect(transport);
  await transport.queuesRestored.promise;
}

type ReceiptStatus = "ready" | "claimed" | "finished";

class ReceiptTransport extends QueueTransport {
  private emit!: (event: TransportEvent) => void;
  private initializeId?: number;
  readonly attempted = Promise.withResolvers<string>();
  sentCount = 0;

  constructor(
    private readonly receipts: Map<string, ReceiptStatus>,
    private readonly dropped?: ReceiptStatus,
  ) {
    super({ delayMs: 0 });
  }

  override start(emit: (event: TransportEvent) => void): Promise<void> {
    this.emit = emit;
    return super.start((event) => {
      if (event.type !== "line" || this.initializeId === undefined) return emit(event);
      const message = JSON.parse(event.line);
      if (message.id !== this.initializeId || !message.result) return emit(event);
      this.initializeId = undefined;
      const capabilities = message.result.agentCapabilities;
      capabilities._meta = { rustcode: { ...capabilities._meta?.rustcode, queuedPromptReceipts: 1 } };
      emit({ type: "line", line: JSON.stringify(message) });
    });
  }

  override send(line: string): void {
    const request = JSON.parse(line);
    if (request.method === Method.initialize) this.initializeId = request.id;
    if (request.method === Method.queuedPromptReceipt) {
      const { deliveryId, prepare } = request.params;
      if (prepare && !this.receipts.has(deliveryId)) this.receipts.set(deliveryId, "ready");
      queueMicrotask(() =>
        this.emit({
          type: "line",
          line: JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { status: this.receipts.get(deliveryId) ?? "missing" },
          }),
        }),
      );
      return;
    }
    if (request.method === Method.sessionPrompt) {
      const deliveryId = request.params._meta?.rustcode?.queuedPromptDeliveryId;
      this.sentCount++;
      expect(this.receipts.get(deliveryId)).toBe("ready");
      this.receipts.set(deliveryId, this.dropped ?? "finished");
      this.attempted.resolve(deliveryId);
      if (this.dropped) return;
    }
    super.send(line);
  }
}

function whenQueuedRowLeaves(id: string, rowId: string): Promise<void> {
  const left = Promise.withResolvers<void>();
  const unsubscribe = useApp.subscribe(() => {
    const thread = useApp.getState().threads[id];
    if (!isLoaded(thread) || thread.queue.some((row) => row.id === rowId)) return;
    if (!parseQueueBook(data.get(QUEUES_KEY) ?? null).acked.includes(rowId)) return;
    unsubscribe();
    left.resolve();
  });
  return left.promise;
}

describe("a restart puts a thread's queue back", () => {
  beforeEach(() => {
    resetForTests();
    resetQueues();
  });

  afterEach(() => {
    resetForTests();
    resetQueues();
  });

  test("a message queued before the restart runs, and is not kept for a later one", async () => {
    const kept = withQueue(
      { threads: {}, acked: [] },
      "mock-thread-1",
      [item("q1", { text: "carry on with the diff" })],
      now,
    );
    await withStorage(kept, async () => {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => isLoaded(useApp.getState().threads["mock-thread-1"]) === true);
      const thread = useApp.getState().threads["mock-thread-1"]!;
      // It started a turn of its own: the queue is empty and the message is in the transcript.
      await until(() =>
        thread.items.some((row) => row.kind === "user" && row.text.includes("carry on with the diff")),
      );
      expect(useApp.getState().threads["mock-thread-1"]!.queue).toEqual([]);
      await until(() => !(JSON.parse(data.get(QUEUES_KEY) ?? "{}") as QueueBook).threads["mock-thread-1"]);
      const written = JSON.parse(data.get(QUEUES_KEY) ?? "{}") as QueueBook;
      // Sent, so recorded: a second restart cannot deliver it again.
      expect(written.acked).toContain("q1");
    });
  });

  test.each(["cancelled", "failed"] as const)(
    "a %s turn keeps its queue held after restart",
    async (outcome) => {
      const id = "mock-thread-1";
      const pending = item("q1", { text: "yolo follow-up" });
      await withStorage(undefined, async () => {
        await connectWithQueues();
        expect(await openThread(id)).toBeNull();
        updateThread(id, (thread) => ({ ...beginTurn(thread, "initial message"), queue: [pending] }));
        updateThread(id, (thread) => finishTurn(thread, outcome));
        expect(useApp.getState().threads[id]?.queueHeld).toBe(true);
        expect(parseQueueBook(data.get(QUEUES_KEY) ?? null).heldThreads).toEqual([id]);

        resetForTests();
        resetQueues();
        await connectWithQueues();
        expect(await openThread(id)).toBeNull();
        const restored = useApp.getState().threads[id]!;
        expect(restored.queueHeld).toBe(true);
        expect(restored.queue).toEqual([pending]);
        expect(restored.items).not.toContainEqual(
          expect.objectContaining({ kind: "user", text: pending.text }),
        );

        expect(await resumeQueue(id)).toBe(true);
        const resumed = useApp.getState().threads[id]!;
        expect(resumed.queueHeld).toBeUndefined();
        expect(resumed.queue).toEqual([]);
        expect(resumed.items).toContainEqual(expect.objectContaining({ kind: "user", text: pending.text }));
      });
    },
  );

  test("Resume keeps an unsent message held when the connection is closed", async () => {
    const id = "mock-thread-1";
    const pending = item("q1", { text: "yolo follow-up" });
    await withStorage(undefined, async () => {
      await connectWithQueues();
      expect(await openThread(id)).toBeNull();
      updateThread(id, (thread) => ({ ...thread, queue: [pending], queueHeld: true }));
      engine().close("The server disconnected.");

      expect(await resumeQueue(id)).toBe(false);
      expect(useApp.getState().threads[id]).toMatchObject({ queue: [pending], queueHeld: true });
      const saved = parseQueueBook(data.get(QUEUES_KEY) ?? null);
      expect(saved.heldThreads).toEqual([id]);
      expect(queueOf(pendingRows(saved, id))).toEqual([pending]);

      resetForTests();
      resetQueues();
      await connectWithQueues();
      expect(await openThread(id)).toBeNull();
      expect(useApp.getState().threads[id]).toMatchObject({ queue: [pending], queueHeld: true });

      expect(await resumeQueue(id)).toBe(true);
      const thread = useApp.getState().threads[id]!;
      expect(thread.items.filter((row) => row.kind === "user" && row.text === pending.text)).toHaveLength(1);
      expect(thread.queue).toEqual([]);
      expect(parseQueueBook(data.get(QUEUES_KEY) ?? null).acked).toContain(pending.id);
    });
  });

  test.each(["finished", "claimed", "ready"] as const)(
    "a dropped prompt reply with a %s receipt preserves delivery across restart",
    async (status) => {
      const id = "mock-thread-1";
      const pending = item("q1", { text: "yolo follow-up" });
      const second = item("q2");
      await withStorage(undefined, async () => {
        const receipts = new Map<string, ReceiptStatus>();
        const before = new ReceiptTransport(receipts, status);
        await connectWithQueues(before);
        expect(await openThread(id)).toBeNull();
        updateThread(id, (thread) => ({ ...thread, queue: [pending, second], queueHeld: true }));
        const sending = resumeQueue(id);
        const dispatchId = await before.attempted.promise;
        const active = parseQueueBook(data.get(QUEUES_KEY) ?? null);
        expect(queueOf(pendingRows(active, id))).toEqual([{ ...pending, dispatchPending: true }, second]);
        expect(active.acked).not.toContain(pending.id);

        engine().close("The prompt reply was lost.");
        await sending;
        expect(useApp.getState().threads[id]).toMatchObject({
          queue: [{ ...pending, dispatchPending: true }, second],
          queueHeld: true,
        });
        expect(useApp.getState().threads[id]?.items).not.toContainEqual(
          expect.objectContaining({ kind: "user", text: pending.text }),
        );

        resetForTests();
        resetQueues();
        const after = new ReceiptTransport(receipts);
        const removed = status === "finished" ? whenQueuedRowLeaves(id, pending.id) : undefined;
        await connectWithQueues(after);
        expect(await openThread(id)).toBeNull();
        await removed;
        expect(after.sentCount).toBe(0);
        const restored = useApp.getState().threads[id]!;
        expect(restored.queueHeld).toBe(true);
        if (status === "finished") {
          expect(restored.queue).toEqual([second]);
          expect(parseQueueBook(data.get(QUEUES_KEY) ?? null).acked).toContain(pending.id);
        } else if (status === "claimed") {
          await retryThread(id);
          expect(after.sentCount).toBe(0);
          expect(restored.queue).toEqual([{ ...pending, dispatchPending: true }, second]);
        } else {
          updateThread(id, (thread) => ({ ...thread, queue: thread.queue.slice(0, 1) }));
          expect(await resumeQueue(id)).toBe(true);
          expect(after.sentCount).toBe(1);
          expect(receipts.get(dispatchId)).toBe("finished");
        }
      });
    },
  );

  test("a message that lost its attachments in the restart holds its queue instead of sending", async () => {
    const big = {
      links: [],
      attachments: [{ id: "f", kind: "file" as const, name: "a.txt", text: "y".repeat(MAX_ROW_EXTRAS) }],
    };
    const kept = withQueue(
      { threads: {}, acked: [] },
      "mock-thread-1",
      [item("q1", { text: "look at this file", extras: big })],
      now,
    );
    await withStorage(kept, async () => {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().threads["mock-thread-1"]?.queue.length === 1);
      await sleep(50);
      const thread = useApp.getState().threads["mock-thread-1"]!;
      expect(thread.queueHeld).toBe(true);
      expect(thread.items.some((row) => row.kind === "user" && row.text.includes("look at this file"))).toBe(
        false,
      );
      expect(useApp.getState().toasts.some((t) => t.text.includes("lost its attachments"))).toBe(true);
    });
  });

  test("a row whose id was already sent is not put back by a second window", async () => {
    const kept = withQueue({ threads: {}, acked: ["q1"] }, "mock-thread-1", [item("q1")], now);
    await withStorage(kept, async () => {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready");
      // Nothing to run in storage, so the thread is not opened for it, and no turn starts.
      await sleep(50);
      expect(useApp.getState().threads["mock-thread-1"]).toBeUndefined();
      await openThread("mock-thread-1");
      await sleep(50);
      // Opened by hand, it is still empty: the id was spent, and the row is never run twice.
      expect(useApp.getState().threads["mock-thread-1"]!.queue).toEqual([]);
      expect(
        useApp
          .getState()
          .threads["mock-thread-1"]!.items.some((row) => row.kind === "user" && row.text.includes("q1")),
      ).toBe(false);
    });
  });

  test("a queue waiting behind a reloaded thread is written back as it was", async () => {
    await withStorage(undefined, async () => {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready");
      const id = "mock-thread-1";
      await openThread(id);
      await until(() => isLoaded(useApp.getState().threads[id]) === true);
      // The user queues two messages: they are written down without anything being sent.
      updateThread(id, (t) => ({ ...t, queue: [item("q1"), item("q2")] }));
      await until(() => (JSON.parse(data.get(QUEUES_KEY) ?? "{}") as QueueBook).threads[id]?.length === 2);
      const written = parseQueueBook(data.get(QUEUES_KEY) ?? null);
      expect(written.threads[id]!.map((row) => row.id)).toEqual(["q1", "q2"]);
      expect(written.acked).toEqual([]);
    });
  });
});
