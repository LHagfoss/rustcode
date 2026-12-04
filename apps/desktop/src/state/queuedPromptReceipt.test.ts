import { describe, expect, test } from "bun:test";
import { AcpConnection, RpcError } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import {
  configureQueuedPromptReceipts,
  queuedPromptReceipt,
  supportsQueuedPromptReceipts,
} from "./queuedPromptReceipt";

const REMOTE = "gw-linux/4f2c";

function pair() {
  const sent: { id: number; method: string; params: Record<string, unknown> }[] = [];
  const conn = new AcpConnection((line) => sent.push(JSON.parse(line)));
  const answer = (id: number, result: unknown) =>
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const fail = (id: number, error: unknown) => conn.receive(JSON.stringify({ jsonrpc: "2.0", id, error }));
  return { conn, sent, answer, fail };
}

describe("queued prompt receipts", () => {
  test("asks the machine for the thread's own id and returns its status", async () => {
    const { conn, sent, answer } = pair();
    const receipt = queuedPromptReceipt(conn, REMOTE, "queued-1", true);
    expect(sent[0]!.method).toBe(Method.queuedPromptReceipt);
    expect(sent[0]!.params).toEqual({
      sessionId: "4f2c",
      deliveryId: "queued-1",
      prepare: true,
    });
    answer(sent[0]!.id, { status: "ready" });
    expect(await receipt).toBe("ready");
  });

  test("a method the machine does not have at all reads as unsupported", async () => {
    const { conn, sent, fail } = pair();
    const receipt = queuedPromptReceipt(conn, REMOTE, "queued-1");
    fail(sent[0]!.id, { code: -32601, message: "Method not found" });
    expect(await receipt).toBe("unsupported");
  });

  test("a paired computer that refuses the method is a failure, not an old server", async () => {
    const { conn, sent, fail } = pair();
    const receipt = queuedPromptReceipt(conn, REMOTE, "queued-1");
    fail(sent[0]!.id, {
      code: -32601,
      message: "method is not permitted over remote ACP",
      data: { code: "unauthorized_access", access: "threads" },
    });
    const error = await receipt.catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).data).toEqual({ code: "unauthorized_access", access: "threads" });
  });

  test("only a server that advertises receipts is asked", () => {
    const advertising = new AcpConnection(() => {});
    const older = new AcpConnection(() => {});
    configureQueuedPromptReceipts(advertising, {
      agentCapabilities: { _meta: { rustcode: { queuedPromptReceipts: 1 } } },
    });
    configureQueuedPromptReceipts(older, { agentCapabilities: { _meta: { rustcode: {} } } });
    expect(supportsQueuedPromptReceipts(advertising)).toBe(true);
    expect(supportsQueuedPromptReceipts(older)).toBe(false);
  });
});
