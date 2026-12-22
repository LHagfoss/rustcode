import "./WhatsNewCard.css";
import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { openExternal } from "../lib/native";
import { parseReleaseNotes, splitPullRefs } from "../lib/releaseNotes";
import { closeWhatsNew, openReleasePanel, type WhatsNew } from "../state/updates";
import { Sparkles, X } from "./icons";
import { ArrowRight } from "./iconsExtra";
import { Pill } from "./primitives";
import { Notes, REPO } from "./Updates";

export function changeSummary(raw: string | null) {
  const items = raw ? parseReleaseNotes(raw, REPO).groups.flatMap((group) => group.items) : [];
  const first = items[0];
  if (!first) return { preview: "See what changed in this update.", count: 0 };
  const preview = splitPullRefs(first, REPO)
    .text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`]/g, "")
    .replace(/\. .+$/, ".");
  return { preview, count: items.length };
}

export function WhatsNewCard({ release }: { release: WhatsNew }) {
  const { preview, count } = changeSummary(release.notes);
  return (
    <section data-testid="whats-new" className="rule-t relative mx-3 shrink-0 py-1 [--rc-rule-inset:0.25rem]">
      <button
        type="button"
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-3 text-left hover:bg-fill"
        onClick={openReleasePanel}
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Sparkles size={16} className="text-accent" />
        </span>
        <span className="flex min-w-0 flex-col gap-2 text-callout">
          <span className="flex flex-wrap items-baseline gap-x-2 pr-7">
            <span className="font-medium text-title3">What's new</span>
            <span className="wrap-anywhere text-fg-muted tabular">{release.version}</span>
          </span>
          <span className="line-clamp-2 text-fg-muted">{preview}</span>
          <span className="flex items-center gap-2">
            {count > 1 ? `View all ${count} changes` : "View changes"}
            <ArrowRight size={14} />
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss What's New"
        className="absolute top-3 right-1 flex size-7 cursor-pointer items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
        onClick={closeWhatsNew}
      >
        <X size={14} />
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
