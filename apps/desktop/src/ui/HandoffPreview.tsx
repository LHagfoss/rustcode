import { obj, RpcError, str } from "../acp/jsonrpc";
import {
  askConfirm,
  connectionForThread,
  errorText,
  switchThreadHarness,
  toast,
  useApp,
} from "../state/store";
import { splitThreadKey } from "../state/threadKeys";

export async function previewSwitch(
  id: string,
  harness: string,
  name: string,
  account: string | null | undefined,
  model: string,
  effort?: string,
) {
  const conn = connectionForThread(id);
  if (!conn) return toast("That computer is not connected.", "error");
  const source = useApp.getState().threads[id]?.harness?.id;
  let result: ReturnType<typeof obj> | undefined;
  try {
    result = obj(
      await conn.request("_rustcode/session/handoffPreview", { sessionId: splitThreadKey(id).id, harness }),
    );
  } catch (error) {
    if (!(error instanceof RpcError && error.code === -32601))
      return toast(`Could not preview handoff: ${errorText(error)}`, "error");
  }
  const current = () =>
    useApp.getState().selectedId === id && useApp.getState().threads[id]?.harness?.id === source;
  if (!current() || useApp.getState().confirm) return;
  let pinned = str(result?.pinned);
  const context = str(result?.context);
  askConfirm({
    title: `Switch to ${name}?`,
    message: result
      ? "Review the conversation shared with the new agent on your next message."
      : "This engine cannot preview the conversation. Switch without reviewing it?",
    preview: result ? (
      <div className="mt-4 flex flex-col gap-3">
        <div>
          <div className="mb-1.5 font-medium text-callout">Conversation</div>
          <pre
            className="overflow-y-auto rounded-lg bg-fill-subtle p-3 font-sans text-callout whitespace-pre-wrap break-words select-text"
            style={{ maxHeight: "36vh", overflowWrap: "anywhere" }}
          >
            {context ?? "No conversation to transfer."}
          </pre>
        </div>
        <label className="flex flex-col gap-1.5 text-callout">
          <span className="font-medium">Pinned instructions</span>
          <textarea
            rows={3}
            maxLength={4096}
            defaultValue={pinned}
            onChange={(event) => {
              pinned = event.currentTarget.value;
            }}
            placeholder="Keep these instructions across agent switches…"
            className="w-full resize-none rounded-lg bg-fill p-3 text-fg"
          />
          <span className="text-caption text-fg-muted">
            Saved in thread history when you switch. Clear to stop including them.
          </span>
        </label>
      </div>
    ) : undefined,
    action: "Switch agent",
    run: () => {
      if (current()) void switchThreadHarness(id, harness, account, { model, effort, pinned });
    },
  });
}
