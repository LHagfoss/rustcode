import { useEffect, useState } from "react";
import { Method } from "../acp/types";
import { request } from "../state/store";
import { Action } from "./settingsKit";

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
    <div className="flex flex-wrap items-center gap-2 px-1 text-callout text-fg-muted" aria-live="polite">
      {message && <span>{message}</span>}
      {phase === "busy"
        ? "Applying reset…"
        : offer &&
          (phase === "confirm" ? (
            <>
              <span>
                Use one {kind}reset for {name} on this computer? This can’t be undone.
              </span>
              <Action size="sm" onClick={() => setPhase("idle")}>
                Cancel
              </Action>
              <Action size="sm" prominent onClick={consume}>
                Confirm reset
              </Action>
            </>
          ) : (
            <>
              <span>
                {offer.count} {offer.count === 1 ? "reset" : "resets"} available
              </span>
              <Action
                size="sm"
                onClick={() => {
                  setMessage("");
                  setPhase("confirm");
                }}
              >
                Use reset
              </Action>
            </>
          ))}
    </div>
  );
}
