import { Popover } from "radix-ui";
import { useRef } from "react";
import { type ComputerAction, computerActivity } from "../state/computerActivity";
import { useStops } from "../state/stopTrace";
import { cancel, showPanel, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { Globe, Monitor } from "./icons";
import { openLightbox } from "./Lightbox";
import { useStoredImages } from "./MessageGallery";
import { cx, Pill } from "./primitives";

function Capture({ entry, threadId }: { entry: ComputerAction; threadId: string }) {
  const stored = useStoredImages(threadId, entry.image?.path ? [entry.image.path] : []);
  const src = entry.image?.src ?? stored[0]?.src;
  if (!src) return null;
  const alt = `Last capture · ${entry.target}`;
  return (
    <div className="flex flex-col gap-1">
      <div className="truncate text-caption text-fg-muted">{alt}</div>
      <button
        type="button"
        className="relative mx-auto block max-w-full overflow-hidden rounded-md"
        onClick={(e) => openLightbox([{ src, alt }], 0, e.currentTarget)}
      >
        <img src={src} alt={alt} className="block max-h-40 max-w-full" />
        {entry.point && (
          <span
            aria-label="Click position"
            role="img"
            className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-bg"
            style={{ left: `${entry.point.x}%`, top: `${entry.point.y}%` }}
          />
        )}
      </button>
    </div>
  );
}

function sameEntries(a: readonly ComputerAction[], b: readonly ComputerAction[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.label !== y.label ||
      x.target !== y.target ||
      x.browser !== y.browser ||
      x.image?.src !== y.image?.src ||
      x.image?.path !== y.image?.path
    ) {
      return false;
    }
  }
  return true;
}

export function ComputerActivity({ threadId }: { threadId: string }) {
  const prev = useRef<ComputerAction[]>([]);
  const entries = useApp((s) => {
    const items = s.threads[threadId]?.items;
    const next = items?.length ? computerActivity(items) : [];
    if (sameEntries(prev.current, next)) return prev.current;
    prev.current = next;
    return next;
  });
  const running = useApp((s) => isRunning(s.threads[threadId]));
  const stopping = useStops((s) => !!s.pending[threadId]);
  const latest = entries[0];
  if (!latest) return null;
  const capture = entries.find((e) => e.image);
  const Icon = latest.browser ? Globe : Monitor;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Pill size="sm" aria-label="Computer activity">
          <Icon size={14} />
          Activity
        </Pill>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label="Computer activity"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          style={{
            maxHeight: "var(--radix-popover-content-available-height)",
            width: "min(360px, 100vw - 24px)",
          }}
          className="elevated z-[60] flex flex-col gap-3 overflow-y-auto p-3 rc-in"
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-body">Computer activity</span>
            <span className="text-caption text-fg-muted">Newest first</span>
          </div>
          {capture && <Capture key={capture.id} entry={capture} threadId={threadId} />}
          <ol className="flex max-h-64 shrink-0 flex-col gap-2 overflow-y-auto">
            {entries.map((e) => {
              const ActionIcon = e.browser ? Globe : Monitor;
              return (
                <li key={e.id} className="flex items-center gap-2">
                  <ActionIcon size={16} className="shrink-0 text-fg-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="text-callout">{e.label}</div>
                    <div className="truncate text-caption text-fg-muted">{e.target}</div>
                  </div>
                  <span
                    className={cx(
                      "text-caption",
                      e.status === "Running"
                        ? "text-accent"
                        : e.status === "Failed"
                          ? "text-danger"
                          : e.status === "Done" || e.status === "Text appeared"
                            ? "text-fg-muted"
                            : "text-warning",
                    )}
                  >
                    {e.status}
                  </span>
                </li>
              );
            })}
          </ol>
          {(entries.some((e) => e.browser) || running) && (
            <div className="flex items-center justify-end gap-2 border-border border-t pt-2">
              {entries.some((e) => e.browser) && (
                <Popover.Close asChild>
                  <Pill onClick={() => showPanel("preview")}>Open Preview</Pill>
                </Popover.Close>
              )}
              {running && (
                <Pill danger disabled={stopping} onClick={() => void cancel(threadId)}>
                  {stopping ? "Stopping…" : "Stop turn"}
                </Pill>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
