import { type ChangeEvent, type KeyboardEvent, useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { effortLabel, modelName } from "../acp/types";
import { useOnline } from "../lib/connectivity";
import { emptyExtras, hasExtras } from "../state/compose";
import { selectOption } from "../state/harness";
import { setupInProgress } from "../state/setup";
import { composerKey } from "../state/setupDrafts";
import {
  acceptsImages,
  answerPermission,
  cancel,
  harnessesOn,
  newThreadChoice,
  setDraft,
  setExtras,
  steerOrSubmit,
  submit,
  threadHarness,
  useApp,
  useThreadOffline,
} from "../state/store";
import { isRunning, type ThreadState } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { AttachmentStrip, attachmentsFromFiles } from "../ui/Attachments";
import { DeclineNotice, redirectFor } from "../ui/DeclineNotice";
import { HarnessIcon } from "../ui/HarnessIcon";
import { ArrowUp, ChevronUp, Paperclip, Square } from "../ui/icons";
import { cx, noTextHelpers } from "../ui/primitives";
import { shownModelName } from "./MobileModelSheet";

const MAX_TEXTAREA_PX = 160;

export function StopTurnButton({ threadId }: { threadId?: string }) {
  return (
    <button
      type="button"
      aria-label="Stop turn"
      onClick={() => void cancel(threadId)}
      className="rc-m-tap flex size-9 items-center justify-center rounded-full bg-danger text-accent-fg active:opacity-80"
    >
      <Square size={14} fill="currentColor" />
    </button>
  );
}

/** Touch-first composer with auto-growing 16px field, attachments, model/effort sheet trigger, steer/send, and stop. */
export function MobileComposer({
  thread,
  onOpenModelSheet,
}: {
  thread?: ThreadState;
  onOpenModelSheet: () => void;
}) {
  const key = useApp((s) => composerKey(thread?.id, s.pendingSetup));
  const draft = useApp((s) => s.drafts[key] ?? "");
  const extras = useApp((s) => s.extras[key] ?? emptyExtras);
  const engineReady = useApp((s) => s.engine.phase === "ready");
  const newChoice = useApp(useShallow((s) => newThreadChoice(s)));
  const newHost = useApp((s) => s.newThreadHost);
  const harnesses = useApp((s) => harnessesOn(s, thread ? splitThreadKey(thread.id).host : newHost));
  const offline = useThreadOffline(thread?.id);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  const starting = useApp((s) => !thread && setupInProgress(s.pendingSetup));
  const running = Boolean((thread && isRunning(thread)) || starting);
  const online = useOnline();
  const redirect = redirectFor(thread?.permissions[0]);
  const canSend = Boolean(
    online && (draft.trim().length > 0 || hasExtras(extras)) && engineReady && !offline,
  );

  const harness = threadHarness(thread);
  const harnessId = harness?.id ?? thread?.harness?.id ?? newChoice?.harness ?? "rustcode";
  const harnessName = harness?.name ?? harnessId;
  const imagesOk = acceptsImages(thread);

  const modelOption = thread ? selectOption(thread.configOptions, "model") : undefined;
  const effortOption = thread ? selectOption(thread.configOptions, "reasoning_effort") : undefined;
  const activeModelId = thread ? modelOption?.current : (newChoice?.model ?? undefined);
  const activeEffort = thread ? effortOption?.current : (newChoice?.effort ?? undefined);
  const harnessRecord = harnesses?.harnesses.find((h) => h.id === harnessId);
  const resolvedModel = activeModelId
    ? (shownModelName(harnessRecord, activeModelId) ?? modelName(activeModelId))
    : (harnessName ?? "Model");
  const resolvedEffort = activeEffort ? effortLabel(activeEffort) : "";

  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = draft.length === 0 ? 40 : Math.min(MAX_TEXTAREA_PX, Math.max(40, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [draft]);

  const send = () => {
    if (!canSend) return;
    if (redirect) answerPermission(redirect.request, redirect.decline);
    const text = draft;
    const currentExtras = extras;
    setDraft(key, "");
    setExtras(key, () => emptyExtras);
    const sending = running ? steerOrSubmit(text, currentExtras) : submit(text, currentExtras);
    void sending.then((sent) => {
      const current = useApp.getState();
      if (!sent && !current.drafts[key] && !hasExtras(current.extras[key] ?? emptyExtras)) {
        setDraft(key, text);
        setExtras(key, () => currentExtras);
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      const coarse = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
      if (!coarse) {
        event.preventDefault();
        send();
      }
    }
  };

  const onPickFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (!files.length) return;
    const added = await attachmentsFromFiles(files, imagesOk, harnessName);
    if (!added.length) return;
    setExtras(key, (prev) => ({ ...prev, attachments: [...prev.attachments, ...added] }));
  };

  return (
    <div className="rc-m-safe-bottom shrink-0 bg-bg px-3 pt-2">
      <div className="flex flex-col rounded-2xl bg-surface shadow-1">
        {redirect && canSend && (
          <DeclineNotice waiting={thread?.permissions.filter((p) => !p.question).length ?? 0} />
        )}
        {extras.attachments.length > 0 && (
          <AttachmentStrip
            attachments={extras.attachments}
            onRemove={(id) =>
              setExtras(key, (prev) => ({
                ...prev,
                attachments: prev.attachments.filter((item) => item.id !== id),
              }))
            }
            className="px-3 pt-3 pb-1"
          />
        )}
        <textarea
          ref={fieldRef}
          rows={1}
          value={draft}
          disabled={offline}
          onChange={(event) => setDraft(key, event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={
            offline || !online
              ? "Machine is offline"
              : redirect
                ? "Send to deny and redirect…"
                : running
                  ? "Send a follow-up or steer…"
                  : "Ask anything…"
          }
          aria-label="Message"
          {...noTextHelpers}
          className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-body text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
        />
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={
                imagesOk
                  ? "image/*,.txt,.md,.json,.ts,.tsx,.rs,.py,.js,.css,.html,.yaml,.yml,.toml,.log"
                  : ".txt,.md,.json,.ts,.tsx,.rs,.py,.js,.css,.html,.yaml,.yml,.toml,.log"
              }
              className="hidden"
              onChange={(event) => void onPickFiles(event)}
            />
            <button
              type="button"
              aria-label="Attach image or file"
              disabled={offline}
              onClick={() => fileInputRef.current?.click()}
              className="rc-m-tap flex size-9 shrink-0 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong disabled:opacity-40"
            >
              <Paperclip size={16} />
            </button>
            <button
              type="button"
              aria-label="Choose harness, model, and effort"
              disabled={offline}
              onClick={onOpenModelSheet}
              className="rc-m-tap flex h-9 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 text-callout text-fg active:bg-fill-strong disabled:opacity-40"
            >
              <HarnessIcon id={harnessId} name={harnessName} size={14} />
              <span className="truncate font-medium">{resolvedModel}</span>
              {resolvedEffort && (
                <span className="shrink-0 text-caption text-fg-muted">{resolvedEffort}</span>
              )}
              <ChevronUp size={12} className="shrink-0 text-fg-muted" />
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {running && !starting && canSend && (
              <button
                type="button"
                aria-label="Send follow-up"
                onClick={send}
                className="rc-m-tap flex size-9 items-center justify-center rounded-full bg-fg text-bg active:opacity-80"
              >
                <ArrowUp size={16} />
              </button>
            )}
            {running ? (
              <StopTurnButton threadId={thread?.id} />
            ) : (
              <button
                type="button"
                aria-label="Send message"
                disabled={!canSend}
                onClick={send}
                className={cx(
                  "rc-m-tap flex size-9 items-center justify-center rounded-full transition-opacity",
                  canSend ? "bg-fg text-bg active:opacity-80" : "bg-surface-2 text-fg-faint opacity-60",
                )}
              >
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
