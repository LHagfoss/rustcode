import { useRef, useState } from "react";
import type { PermissionRequest } from "../acp/types";
import { openExternal } from "../lib/native";
import { answerSecret, secretTargets, useApp } from "../state/store";
import { isRemoteThread } from "../state/threadKeys";
import { ExternalLink } from "./icons";
import { KeyRound } from "./iconsExtra";
import { Pill, Tooltip } from "./primitives";
import { RowMark, requestCard } from "./TranscriptParts";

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
export function SecretCard({ request, from }: { request: PermissionRequest; from?: string }) {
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
      <div className="flex items-center gap-2 text-caption text-fg-muted">
        <RowMark tone="accent">
          <KeyRound size={16} />
        </RowMark>
        <span className="min-w-0 truncate">
          {from || thread?.title || "Thread"} · {thread?.harness?.id || "Agent"}
        </span>
      </div>
      <div className="space-y-1">
        <div className="font-medium font-mono text-callout text-fg">{secret.name}</div>
        <p className="text-callout text-fg-muted">{secret.reason}</p>
      </div>
      {secret.url && (
        <Tooltip label={secret.url}>
          <Pill
            className="self-start"
            onClick={() => {
              openExternal(secret.url!);
              field.current?.focus();
            }}
          >
            <ExternalLink size={13} />
            Get it at {linkHost(secret.url)}
          </Pill>
        </Tooltip>
      )}
      <label className="block">
        <span className="sr-only">{secret.name}</span>
        <input
          ref={field}
          className="h-8 w-full rounded-lg bg-fill px-3 font-mono text-callout text-fg outline-none placeholder:font-sans placeholder:text-fg-faint hover:bg-fill-strong focus:bg-fill-strong keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40"
          type={show ? "text" : "password"}
          value={value}
          placeholder={`Paste ${secret.name}`}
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
      </label>
      <div className="space-y-0.5 text-caption text-fg-muted">
        {secretTargets(secret).map((target) => (
          <p key={target} className="break-all first-letter:uppercase">
            {target}
          </p>
        ))}
        {isRemoteThread(request.sessionId) && (
          <p className="text-warning">The value will be sent to the machine running this thread.</p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Pill quiet aria-pressed={show} onClick={() => setShow(!show)}>
          {show ? "Hide" : "Show"}
        </Pill>
        {clean && !show && (
          <span className="text-caption text-fg-faint tabular">{clean.length} characters</span>
        )}
        <span className="flex-1" />
        <Pill quiet onClick={() => send(null)}>
          Decline
        </Pill>
        <Pill prominent type="submit" disabled={!clean}>
          Save
        </Pill>
      </div>
    </form>
  );
}
