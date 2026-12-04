import { type AcpConnection, obj, RpcError, rustcodeMeta, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { splitThreadKey } from "./threadKeys";

type ReceiptStatus = "ready" | "claimed" | "finished" | "missing" | "unsupported";

const supported = new WeakSet<AcpConnection>();

export function configureQueuedPromptReceipts(conn: AcpConnection, initialization: unknown): void {
  if (rustcodeMeta(obj(initialization)?.agentCapabilities)?.queuedPromptReceipts === 1) supported.add(conn);
}

export function supportsQueuedPromptReceipts(conn: AcpConnection): boolean {
  return supported.has(conn);
}

export async function queuedPromptReceipt(
  connection: AcpConnection,
  id: string,
  deliveryId: string,
  prepare = false,
): Promise<ReceiptStatus> {
  try {
    const result = await connection.request(
      Method.queuedPromptReceipt,
      { sessionId: splitThreadKey(id).id, deliveryId, ...(prepare ? { prepare } : {}) },
      10_000,
    );
    const status = obj(result)?.status;
    if (status === "ready" || status === "claimed" || status === "finished" || status === "missing")
      return status;
    throw new Error("The server returned an invalid queued message receipt.");
  } catch (error) {
    if (error instanceof RpcError && error.isMethodNotFound && !refusedForAccess(error)) return "unsupported";
    throw error;
  }
}

/** A paired computer whose relay does not carry the method answers it with this code. */
function refusedForAccess(error: RpcError): boolean {
  return str(obj(error.data)?.code) === "unauthorized_access";
}
