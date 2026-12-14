import { type ReactNode, useRef, useState } from "react";
import type { Harness } from "../acp/types";
import { readFlag, writeFlag } from "../lib/storage";
import { toast } from "../state/store";
import { EyeOff } from "./icons";
import { Tooltip } from "./primitives";
import { Action } from "./settingsKit";

const visibilityKey = (id: string) => `rustcode.settings.hiddenHarness.${id}`;

export type HideHarnessButton = (
  harness: Harness,
  options?: { iconOnly?: boolean; label?: string },
) => ReactNode;

export function HarnessCards({
  harnesses,
  children,
}: {
  harnesses: Harness[];
  children: (visible: Harness[], hide: HideHarnessButton) => ReactNode;
}) {
  const [, refresh] = useState(0);
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const hidden = harnesses.filter((h) => readFlag(visibilityKey(h.id), false));
  const change = (h: Harness, value: boolean) => {
    if (!writeFlag(visibilityKey(h.id), value)) {
      toast("Could not save harness visibility.", "error");
      return;
    }
    refresh((n) => n + 1);
    requestAnimationFrame(() => {
      const root = panel.current;
      if (!root) return;
      const target = value
        ? root.querySelector<HTMLButtonElement>("[data-hidden-toggle]")
        : (Array.from(root.querySelectorAll<HTMLButtonElement>("[data-hide-id]")).find(
            (button) => button.dataset.hideId === h.id,
          ) ?? root.querySelector<HTMLButtonElement>(`article[aria-label="${h.name}"] button`));
      target?.focus();
    });
  };
  const hide: HideHarnessButton = (h, options) => (
    <Tooltip label="Hide from this list only">
      {options?.iconOnly ? (
        <button
          type="button"
          data-hide-id={h.id}
          aria-label={`Hide ${h.name} from this list`}
          onClick={() => change(h, true)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
        >
          <EyeOff size={14} />
        </button>
      ) : (
        <button
          type="button"
          data-hide-id={h.id}
          aria-label={`Hide ${h.name} from this list`}
          onClick={() => change(h, true)}
          className="shrink-0 rounded-full px-2 py-1 text-callout text-fg-muted hover:bg-fill hover:text-fg"
        >
          {options?.label ?? "Hide from list"}
        </button>
      )}
    </Tooltip>
  );
  return (
    <div ref={panel} className="flex flex-col gap-3 bg-bg">
      {hidden.length > 0 && (
        <div className="rounded-xl bg-surface px-4 py-2">
          <button
            type="button"
            data-hidden-toggle
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 py-1 text-left text-callout"
          >
            <span className="font-medium">Hidden harnesses ({hidden.length})</span>
            <span className="min-w-36 flex-1 text-caption text-fg-muted">
              Hidden only in Settings. Enabled harnesses stay available.
            </span>
            <span>{open ? "Close" : "Manage"}</span>
          </button>
          {open &&
            hidden.map((h) => (
              <div key={h.id} className="flex items-center justify-between gap-2 py-1 text-body">
                <span className="break-all">{h.name}</span>
                <Action size="sm" aria-label={`Show ${h.name} in this list`} onClick={() => change(h, false)}>
                  Show
                </Action>
              </div>
            ))}
        </div>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] gap-3">
        {children(
          harnesses.filter((h) => !hidden.includes(h)),
          hide,
        )}
      </div>
    </div>
  );
}
