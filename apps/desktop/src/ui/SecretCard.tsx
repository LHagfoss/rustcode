import { useRef, useState } from "react";
import type { PermissionRequest } from "../acp/types";
import { openExternal } from "../lib/native";
import { answerSecret, secretTargets, useApp } from "../state/store";
import { isRemoteThread } from "../state/threadKeys";
import { ExternalLink } from "./icons";
import { KeyRound } from "./iconsExtra";
import { Pill, Tooltip } from "./primitives";
import { RequestHeading, RowMark, requestCard } from "./TranscriptParts";

/** The host a secret's link opens, as the card names it. */
export function linkHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** A pasted key often carries the copied line's newline or a stray space; neither is ever part of it. */
export function cleanSecret(value: string): string {
  return value.trim();
}

/**
 * Asks for a credential above the composer. The link opens where the
 * value comes from and leaves the field focused, so returning to the app and pasting is enough.
 * Local field state is discarded as soon as the response leaves this card.
 */
export function SecretCard({ request, child }: { request: PermissionRequest; child?: boolean }) {
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const thread = useApp((s) => s.threads[request.sessionId]);
  const secret = request.secret!;
  const clean = cleanSecret(value);
  const send = (answer: string | null) => {
    if (answerSecret(request, answer)) setValue("");
  };
  return (
    <form
      className={requestCard}
      autoComplete="off"
      aria-label={`Secret ${secret.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (clean) send(clean);
      }}
    >
      <RequestHeading
        icon={
          <RowMark tone="accent">
            <KeyRound size={16} />
          </RowMark>
        }
        title={<span className="font-mono text-callout">{secret.name}</span>}
        detail={secret.reason}
      >
        <span className="max-w-[45%] truncate text-caption text-fg-muted leading-6">
          {!child && `${thread?.title || "Thread"} · `}
          {thread?.harness?.id || "Agent"}
        </span>
      </RequestHeading>
      <div className="flex min-h-9 items-center gap-2 rounded-full bg-fill-subtle pl-4 pr-1 focus-within:bg-fill hover:bg-fill">
        <input
          ref={field}
          aria-label={secret.name}
          className="h-9 min-w-0 flex-1 font-mono text-body text-fg outline-none placeholder:font-sans placeholder:text-fg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40"
          type={show ? "text" : "password"}
          value={value}
          placeholder="Paste secret…"
          onChange={(e) => setValue(e.target.value)}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text");
            if (!pasted || pasted === cleanSecret(pasted)) return;
            e.preventDefault();
            setValue(cleanSecret(pasted));
          }}
          autoComplete="new-password"
          spellCheck={false}
          autoCapitalize="none"
          data-1p-ignore
          data-lpignore="true"
        />
        {clean && !show && (
          <span className="shrink-0 text-caption text-fg-muted tabular">{clean.length} characters</span>
        )}
        <Pill quiet className="pointer-coarse:min-h-9" aria-pressed={show} onClick={() => setShow(!show)}>
          {show ? "Hide" : "Show"}
        </Pill>
      </div>
      <div className="px-1 text-sub text-fg-muted leading-5">
        {secretTargets(secret).map((target) => (
          <p key={target} className="break-words first-letter:uppercase">
            {target}
          </p>
        ))}
        {isRemoteThread(request.sessionId) && (
          <p className="text-warning">The value will be sent to the machine running this thread.</p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {secret.url && (
          <Tooltip label={secret.url}>
            <Pill
              quiet
              className="mr-auto max-w-full pointer-coarse:min-h-9"
              onClick={() => {
                openExternal(secret.url!);
                field.current?.focus();
              }}
            >
              <ExternalLink size={14} className="shrink-0" />
              <span className="min-w-0 truncate">Get it at {linkHost(secret.url)}</span>
            </Pill>
          </Tooltip>
        )}
        <Pill className="pointer-coarse:min-h-9" size="lg" onClick={() => send(null)}>
          Decline
        </Pill>
        <Pill prominent className="pointer-coarse:min-h-9" size="lg" type="submit" disabled={!clean}>
          Save
        </Pill>
      </div>
    </form>
  );
}
