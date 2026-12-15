import { afterEach, expect, test } from "bun:test";
import { Method } from "../acp/types";
import { reconcileRunState } from "./runStatePoll";
import { handleInbound, resetForTests, statusOf, useApp } from "./store";
import { emptyThread, finishLoad } from "./thread";
import { guardListedStatus } from "./threadStatus";

afterEach(() => resetForTests());

test("an idle notice clears adopted work before the next list and a later turn can run", async () => {
  const id = "finished";
  const row = { id, cwd: "/", status: "running" as const };
  useApp.setState({ sessions: [row], threads: { [id]: finishLoad(emptyThread(id, row.cwd)) } });
  reconcileRunState([row]);
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("running");
  const pending = guardListedStatus();
  await handleInbound({
    type: "notification",
    method: Method.sessionUpdate,
    params: {
      sessionId: id,
      update: { sessionUpdate: "session_info_update", _meta: { rustcode: { status: "idle" } } },
    },
  });
  expect(statusOf(useApp.getState(), id)).toBe("idle");
  expect(pending(row).status).toBe("idle");
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("idle");
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("running");
});
