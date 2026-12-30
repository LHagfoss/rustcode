import { type ReactNode, useId, useRef, useState } from "react";
import type { PermissionRequest } from "../acp/types";
import { openExternal } from "../lib/native";
import { answerSecret, useApp } from "../state/store";
import { isRemoteThread } from "../state/threadKeys";
import { ExternalLink, Eye, EyeOff, Info } from "./icons";

import { ChromeButton, cx, Pill, Tooltip } from "./primitives";
import { requestCard, requestField, requestFooter } from "./TranscriptParts";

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
export function SecretCard({ request, queue }: { request: PermissionRequest; queue?: ReactNode }) {
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const thread = useApp((s) => s.threads[request.sessionId]);
  const secret = request.secret!;
  const github = secret.name === "GITHUB_TOKEN";
  const label = github ? "GitHub token" : secret.name;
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
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-1">
          <h2 className="min-w-0 text-body font-semibold [overflow-wrap:anywhere]">{label}</h2>
          <ChromeButton
            label="Request details"
            className="-my-1 shrink-0 pointer-coarse:size-9"
            aria-expanded={details}
            aria-controls={detailsId}
            onClick={() => setDetails(!details)}
          >
            <Info size={16} />
          </ChromeButton>
          {queue && <div className="ml-auto">{queue}</div>}
        </div>
        <div hidden={!details} id={detailsId} className="text-callout text-fg-muted [overflow-wrap:anywhere]">
          <p>{secret.reason}</p>
          <p>
            {thread?.harness?.id || "Agent"}
            {github && ` · ${secret.name}`}
            {secret.env && !secret.destination && " · For this thread’s commands, in memory only"}
          </p>
        </div>
      </div>
      <div className={cx(requestField, "focus-within:bg-fill hover:bg-fill")}>
        <input
          ref={field}
          aria-label={secret.name}
          className="h-9 min-w-0 flex-1 font-mono text-body text-fg outline-none placeholder:font-sans placeholder:text-fg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40"
          type={show ? "text" : "password"}
          value={value}
          placeholder={github ? "Paste token" : "Paste secret"}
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
        <ChromeButton
          className="-mr-2 shrink-0 pointer-coarse:size-9"
          label={show ? "Hide secret" : "Show secret"}
          aria-pressed={show}
          onClick={() => setShow(!show)}
        >
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </ChromeButton>
      </div>
      <div className="text-caption text-fg-muted empty:hidden">
        {secret.destination && (
          <p className="[overflow-wrap:anywhere]">
            Saves to {secret.destination}
            {secret.env && " and sets it for this thread"}.
          </p>
        )}
        {isRemoteThread(request.sessionId) && (
          <p className="text-warning">The value will be sent to the machine running this thread.</p>
        )}
      </div>
      <div className={requestFooter}>
        {secret.url && (
          <Tooltip label={secret.url}>
            <Pill
              quiet
              className="-ml-3 mr-auto max-w-full pointer-coarse:min-h-9"
              onClick={() => {
                openExternal(secret.url!);
                field.current?.focus();
              }}
            >
              <span className="min-w-0 truncate">{linkHost(secret.url)}</span>
              <ExternalLink size={13} className="shrink-0" />
            </Pill>
          </Tooltip>
        )}
        <Pill quiet className="pointer-coarse:min-h-9" size="lg" onClick={() => send(null)}>
          Decline
        </Pill>
        <Pill
          prominent
          className="disabled:bg-fill disabled:text-fg-muted disabled:opacity-100 pointer-coarse:min-h-9"
          size="lg"
          type="submit"
          disabled={!clean}
        >
          {secret.destination ? (github ? "Save token" : "Save") : secret.env ? "Use for thread" : "Submit"}
        </Pill>
      </div>
    </form>
  );
}
