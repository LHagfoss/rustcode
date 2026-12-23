import { isLoading } from "../state/thread";
// A thread next to the one you are in: the panel's Thread tab reads another
// thread live, so you can watch a thread you started without leaving yours.
// To write in a thread seen here, open it. A side chat is the exception: it was opened to be
// asked in beside its parent, so its tab has a field of its own (`SideChatField`), and closing
// the panel keeps the thread.

import { useCallback } from "react";
import { modelName, relationshipOf } from "../acp/types";
import { currentChoice } from "../state/harness";
import { useStops } from "../state/stopTrace";
import { cancel, runPrompt, selectThread, setDraft, useApp, useThreadOffline } from "../state/store";
import { isRunning } from "../state/thread";
import { PermissionMenu } from "./Composer";
import { HarnessIcon } from "./HarnessIcon";
import { ExternalLink, MessageSquareQuote } from "./icons";
import { noTextHelpers, Pill, Spinner } from "./primitives";
import { Transcript } from "./Transcript";

/** The peeked thread's composer when it is a side chat: send, or stop the turn it is running. */
function SideChatField({ id }: { id: string }) {
  const draft = useApp((s) => s.drafts[id] ?? "");
  const running = useApp((s) => isRunning(s.threads[id]));
  const stopping = useStops((s) => !!s.pending[id]);
  // Opened from a message, the field starts on its quote: it mounts per thread (`key`), takes the
  // keyboard and puts the caret at the end of the quote.
  const start = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const send = () => {
    const text = draft.trim();
    if (!text || running) return;
    setDraft(id, "");
    void runPrompt(id, text);
  };
  return (
    <div className="rule-t [--rc-rule-inset:0.5rem] shrink-0 p-2">
      <textarea
        ref={start}
        value={draft}
        rows={Math.min(8, Math.max(2, draft.split("\n").length))}
        placeholder="Ask anything…"
        aria-label="Message the side chat"
        {...noTextHelpers}
        onChange={(e) => setDraft(id, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        className="selectable w-full resize-none rounded-lg bg-fill-subtle px-3 py-2 text-body outline-none placeholder:text-fg-faint"
      />
      <div className="mt-1 flex items-center justify-between gap-2">
        <PermissionMenu threadId={id} compact />
        {running ? (
          <Pill onClick={() => void cancel(id)} aria-busy={stopping || undefined}>
            {stopping ? "Stopping…" : "Stop"}
          </Pill>
        ) : (
          <Pill onClick={send} aria-disabled={!draft.trim()}>
            Send
          </Pill>
        )}
      </div>
    </div>
  );
}

export function ThreadPeek() {
  const id = useApp((s) => s.peekId);
  const thread = useApp((s) => (s.peekId ? s.threads[s.peekId] : undefined));
  const session = useApp((s) => s.sessions.find((x) => x.id === s.peekId));
  const offline = useThreadOffline(id);
  const choice = currentChoice(thread, session);
  const sideChat = session?.parent ? relationshipOf(session.parent) === "side_chat" : false;
  if (!id) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center">
        <span className="font-medium text-callout text-fg">No thread open here</span>
        <span className="max-w-[26ch] text-caption text-fg-muted">
          Peek a delegate or linked thread from the chat to follow it side by side.
        </span>
      </div>
    );
  }
  return (
    <div className="rc-peek flex min-h-0 flex-1 flex-col">
      <div className="rule-b [--rc-rule-inset:0.75rem] flex h-9 shrink-0 items-center gap-2 px-3">
        {sideChat && <MessageSquareQuote size={13} className="shrink-0 text-fg-muted" />}
        {choice.harness && <HarnessIcon id={choice.harness} size={13} />}
        <span className="min-w-0 flex-1 truncate font-medium text-callout">
          {session?.title || thread?.title || "Thread"}
        </span>
        {choice.model && (
          <span className="min-w-0 max-w-[40%] shrink truncate text-caption text-fg-faint">
            {modelName(choice.model)}
          </span>
        )}
        <Pill quiet onClick={() => selectThread(id)}>
          {!offline && (thread?.permissions.length || thread?.followUpQuestion) ? "Open to answer" : "Open"}
          <ExternalLink size={12} />
        </Pill>
      </div>
      <div className="relative min-h-0 flex-1">
        {thread && !isLoading(thread) ? (
          <Transcript key={id} thread={thread} bottomInset={16} peek />
        ) : (
          <div role="status" aria-label="Loading" className="flex h-full items-center justify-center">
            <Spinner size={14} />
          </div>
        )}
      </div>
      {sideChat && <SideChatField key={id} id={id} />}
    </div>
  );
}
