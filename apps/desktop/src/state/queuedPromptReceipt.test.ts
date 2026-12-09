import { describe, expect, test } from "bun:test";
import type { AcpConnection, Json, JsonObject } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { queuedPromptReceipt } from "./queuedPromptReceipt";
import { threadKey } from "./threadKeys";

describe("queuedPromptReceipt timeouts", () => {
  test("uses a longer timeout for remote threads than local threads", async () => {
    const seen: { method: string; sessionId: unknown; timeoutMs: number | undefined }[] = [];
    const connection = {
      async request<T = Json>(method: string, params: JsonObject = {}, timeoutMs?: number): Promise<T> {
        seen.push({ method, sessionId: params.sessionId, timeoutMs });
        return { status: "ready" } as T;
      },
    } as unknown as AcpConnection;

    expect(await queuedPromptReceipt(connection, "local-1", "delivery-1", true)).toBe("ready");
    expect(await queuedPromptReceipt(connection, threadKey("host-1", "remote-1"), "delivery-2", true)).toBe(
      "ready",
    );

    expect(seen).toEqual([
      { method: Method.queuedPromptReceipt, sessionId: "local-1", timeoutMs: 10_000 },
      { method: Method.queuedPromptReceipt, sessionId: "remote-1", timeoutMs: 20_000 },
    ]);
  });
});
