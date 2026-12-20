// Claim through the engine's durable cursor: reconnects and duplicate notifications
// cannot repeat an event, even when another client already handed it to the thread.
import { type AcpConnection, arr, type JsonObject, obj, str } from "../acp/jsonrpc";
import { deliver } from "./host";
import { currentNews, pullNoticeText } from "./pullNotices";
import { recordLinkedPull } from "./pulls";
import { openThread, useApp } from "./store";
import { isLoaded } from "./thread";
import { threadKey } from "./threadKeys";
import { sessionById } from "./threadStatus";

export const PULL_WATCHES = "_rustcode/pulls/watches";
export const PULL_WATCH = "_rustcode/pulls/watch";

export async function subscribePullWatches(conn: AcpConnection, host = ""): Promise<void> {
  const answer = obj(await conn.request(PULL_WATCHES, {}, 15_000));
  for (const value of arr(answer?.watches)) {
    await deliverPullWatch(conn, { watch: value }, host);
  }
}

export async function deliverPullWatch(conn: AcpConnection, params: JsonObject, host = ""): Promise<void> {
  const watch = obj(params.watch);
  const sessionId = str(watch?.sessionId);
  const number = watch?.number;
  if (watch?.link !== true || !sessionId || typeof number !== "number") return;
  const id = threadKey(host, sessionId);
  recordLinkedPull(id, number);
  if (Array.isArray(watch.events) && watch.events.length <= Number(watch.delivered ?? 0)) return;
  const settled = () => {
    const state = useApp.getState();
    return (state.statusMarks[id] ?? sessionById(state, id)?.status) === "done";
  };
  if (settled()) return;
  const state = useApp.getState();
  if (host && !isLoaded(state.threads[id]) && !state.sessions.some((s) => s.host === host)) return;
  // Load before claiming: a failed load leaves the durable events pending.
  await openThread(id);
  if (!isLoaded(useApp.getState().threads[id]) || settled()) return;
  const url = str(watch.url) ?? "";
  const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(url)?.[1] || str(watch.repo);
  const answer = obj(
    await conn.request(PULL_WATCHES, { sessionId, take: number, ...(repo ? { repo } : {}) }, 15_000),
  );
  const said = arr(answer?.events).flatMap((event) => {
    const message = str(obj(event)?.message);
    return message ? [message] : [];
  });
  if (said.length && !settled()) deliver(id, pullNotice(number, said), "", "");
}

/**
 * The one message a batch of a pull request's news makes: one turn for all of it, marked as the
 * app's, so it shows as a notice row and not as something the user typed. Check news a merge or a
 * later check result makes moot is left out.
 */
export function pullNotice(number: number, said: string[]): string {
  return pullNoticeText([[number, currentNews(said)]]);
}

/** Only successful create commands opt a thread into automatic CI delivery. */
export function createdPull(input: unknown, output: string): { repo: string; number: number } | undefined {
  const command = JSON.stringify(input ?? "");
  if (!/\bgh\s+pr\s+create\b/.test(command)) return;
  const match = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/.exec(output);
  if (match && Number.isSafeInteger(Number(match[2])) && Number(match[2]) > 0)
    return { repo: match[1] ?? "", number: Number(match[2]) };
}
