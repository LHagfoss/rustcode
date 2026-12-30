import type { AcpConnection, JsonObject } from "../acp/jsonrpc";
import { Method, parseSessionList, type SessionSummary } from "../acp/types";

export async function readSessionPages(
  connection: Pick<AcpConnection, "request">,
  timeout: number,
  isCurrent: () => boolean,
  options: {
    findId?: string;
    onFirstPage?: (page: SessionSummary[]) => void;
    continuationSize?: number;
  } = {},
): Promise<SessionSummary[] | undefined> {
  const rows = new Map<string, SessionSummary>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const params: JsonObject = cursor ? { cursor } : {};
    if (cursor && options.continuationSize)
      params._meta = { rustcode: { pageSize: options.continuationSize } };
    const answer = await connection.request(Method.sessionList, params, timeout);
    if (!isCurrent()) return;
    const page = parseSessionList(answer);
    const previous = rows.size;
    for (const row of page.sessions) {
      if (row.id === options.findId) return [row];
      rows.set(row.id, row);
    }
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor) || rows.size === previous) throw new Error("Thread listing stopped advancing");
      cursors.add(cursor);
      if (previous === 0) options.onFirstPage?.([...rows.values()]);
    }
  } while (cursor);
  return [...rows.values()];
}
