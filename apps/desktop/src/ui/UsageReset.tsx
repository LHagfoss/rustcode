import { useEffect, useState } from "react";
import { Method } from "../acp/types";
import { request } from "../state/store";
import { RefreshCw } from "./icons";
import { Spinner, Tooltip } from "./primitives";

interface Offer {
  count: number;
  kind: string;
  key: string;
}

export function resetMessage(status?: string) {
  switch (status) {
    case "reset":
      return "Reset applied.";
    case "nothing":
      return "This account hasn’t reached its limit yet.";
    case "changed":
      return "This reset is no longer available.";
    case "cooldown":
      return "Claude requires a wait between resets. Try again later.";
    default:
      return "Couldn’t confirm the reset. Refresh usage before trying again.";
  }
}

export function UsageReset({
  id,
  fingerprint,
  name,
  readAt,
  refresh,
}: {
  id: string;
  fingerprint: string;
  name: string;
  readAt?: number | null;
  refresh: () => void;
}) {
  const [offer, setOffer] = useState<Offer>();
  const [phase, setPhase] = useState<"idle" | "confirm" | "busy">("idle");
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!readAt) return;
    let active = true;
    setOffer(undefined);
    setPhase((current) => (current === "confirm" ? "idle" : current));
    void request<Offer>(Method.usageReset, { id, fingerprint })
      .then((result) => {
        if (active && result?.count > 0 && result.key) setOffer(result);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [id, fingerprint, readAt]);

  async function consume() {
    if (!offer || phase !== "confirm") return;
    setPhase("busy");
    try {
      const result = await request<{ status: string }>(
        Method.usageReset,
        { id, fingerprint, confirm: offer.key },
        25000,
      );
      setMessage(resetMessage(result.status));
    } catch {
      setMessage(resetMessage());
    }
    setOffer(undefined);
    setPhase("idle");
    refresh();
  }

  if (!offer && !message && phase !== "busy") return null;
  const kind = offer && ["weekly", "session", "full", "Fable"].includes(offer.kind) ? `${offer.kind} ` : "";
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" aria-live="polite">
      {phase === "busy" ? (
        <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-fill-subtle px-2 text-caption text-fg-muted">
          <Spinner size={12} />
          <span>Applying…</span>
        </span>
      ) : offer && phase === "confirm" ? (
        <span className="inline-flex flex-wrap items-center gap-1 rounded-full bg-fill-subtle py-0.5 pr-1 pl-2 text-caption">
          <span className="text-fg">Use {kind}reset?</span>
          <button
            type="button"
            onClick={() => setPhase("idle")}
            className="cursor-pointer rounded-full px-1.5 py-0.5 font-medium text-fg-muted hover:bg-fill hover:text-fg"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={consume}
            className="cursor-pointer rounded-full bg-accent px-2 py-0.5 font-medium text-accent-fg hover:brightness-110"
          >
            Confirm
          </button>
        </span>
      ) : offer ? (
        <Tooltip label={`Use one ${kind}reset for ${name} on this computer. This can’t be undone.`}>
          <button
            type="button"
            onClick={() => {
              setMessage("");
              setPhase("confirm");
            }}
            className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent/14 px-2 font-medium text-caption text-accent hover:bg-accent/22"
          >
            <RefreshCw size={12} className="shrink-0" />
            <span>
              {offer.count} {offer.count === 1 ? "reset" : "resets"}
            </span>
          </button>
        </Tooltip>
      ) : null}
      {message && (
        <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-fill-subtle px-2 text-caption text-fg-muted">
          {message}
        </span>
      )}
    </span>
  );
}
