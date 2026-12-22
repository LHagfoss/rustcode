import type { AcpConnection } from "../acp/jsonrpc";
import { Method, parseSessionList, type SessionSummary } from "../acp/types";

export async function readSessionPages(
  connection: Pick<AcpConnection, "request">,
  timeout: number,
  isCurrent: () => boolean,
  findId?: string,
): Promise<SessionSummary[] | undefined> {
  const rows = new Map<string, SessionSummary>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const answer = await connection.request(Method.sessionList, cursor ? { cursor } : {}, timeout);
    if (!isCurrent()) return;
    const page = parseSessionList(answer);
    const previous = rows.size;
    for (const row of page.sessions) {
      if (row.id === findId) return [row];
      rows.set(row.id, row);
    }
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor) || rows.size === previous) throw new Error("Thread listing stopped advancing");
      cursors.add(cursor);
    }
  } while (cursor);
  return [...rows.values()];
}
