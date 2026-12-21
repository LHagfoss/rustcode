import "./WhatsNewCard.css";
import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { openExternal } from "../lib/native";
import { parseReleaseNotes, splitPullRefs } from "../lib/releaseNotes";
import { closeWhatsNew, openReleasePanel, type WhatsNew } from "../state/updates";
import { X } from "./icons";
import { Pill } from "./primitives";
import { Notes, REPO } from "./Updates";

export function changeSummary(raw: string | null) {
  const items = raw ? parseReleaseNotes(raw, REPO).groups.flatMap((group) => group.items) : [];
  const first = items[0];
  if (!first) return "See what changed in this update.";
  const title = splitPullRefs(first, REPO)
    .text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`]/g, "");
  if (items.length === 1) return title;
  const lead = title.split(/[,;] |\. /)[0] ?? title;
  const preview = lead.length > 40 ? lead.slice(0, 40).replace(/\s+\S*$/, "") + "…" : lead.replace(/\.$/, "");
  return `${preview} and ${items.length - 1} more ${items.length === 2 ? "change" : "changes"}.`;
}

export function WhatsNewCard({ release }: { release: WhatsNew }) {
  return (
    <section
      data-testid="whats-new"
      className="relative mx-3 my-2 shrink-0 rounded-2xl border border-border bg-surface rc-release-card hover:bg-surface-2"
    >
      <button
        type="button"
        className="flex w-full cursor-pointer flex-col gap-1 rounded-2xl p-3 text-left"
        onClick={openReleasePanel}
      >
        <span className="pr-5 font-medium text-callout">What's new in {release.version}</span>
        <span className="line-clamp-2 text-caption text-fg-muted">{changeSummary(release.notes)}</span>
        <span className="mt-1 text-caption">View changes　→</span>
      </button>
      <button
        type="button"
        aria-label="Dismiss What's New"
        className="absolute top-2 right-2 flex size-6 cursor-pointer items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
        onClick={closeWhatsNew}
      >
        <X size={12} />
      </button>
    </section>
  );
}

export function ReleasePanel({ release, overlay = false }: { release: WhatsNew; overlay?: boolean }) {
  const page = `https://github.com/${REPO}/releases/tag/v${release.version}`;
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1100);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth < 1100);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const modal = narrow || overlay;
  useEffect(() => {
    if (!modal) close.current?.focus();
  }, [modal]);
  const content = (
    <>
      <header className="flex items-center justify-between p-5">
        <h2 className="font-medium text-title3">What's new in {release.version}</h2>
        <button
          ref={close}
          type="button"
          aria-label="Close What's New"
          onClick={closeWhatsNew}
          className="flex size-7 cursor-pointer items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
        >
          <X size={14} />
        </button>
      </header>
      <div
        aria-busy={release.state === "loading"}
        className="selectable min-h-0 flex-1 overflow-y-auto px-5 pb-3"
      >
        <Notes whatsNew={release} page={page} />
      </div>
      <footer className="p-4">
        <Pill size="sm" quiet onClick={() => openExternal(page)}>
          Release page
        </Pill>
      </footer>
    </>
  );
  if (!modal)
    return (
      <aside
        aria-label="What's New"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            closeWhatsNew();
          }
        }}
        className="flex rc-release-panel shrink-0 flex-col border-border border-l bg-surface"
      >
        {content}
      </aside>
    );
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) closeWhatsNew();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[460px] flex-col bg-surface"
        >
          <Dialog.Title className="sr-only">What's New</Dialog.Title>
          {content}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
