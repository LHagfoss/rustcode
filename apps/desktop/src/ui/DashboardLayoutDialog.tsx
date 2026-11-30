import { Dialog } from "radix-ui";
import { useState } from "react";
import {
  applyDashboardLayout,
  dashboardAgentPrompt,
  dashboardDocument,
  dashboardVersions,
  parseDashboardDocument,
  saveDashboardVersion,
} from "../state/dashboardDocument";
import { useWidgetLayout, widgetName } from "../state/widgetLayout";
import { copyText, Pill } from "./primitives";

export function DashboardLayoutDialog() {
  const layout = useWidgetLayout();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [versions, setVersions] = useState(dashboardVersions);
  let preview: ReturnType<typeof parseDashboardDocument> | undefined;
  let error: string | undefined;
  if (draft.trim()) {
    try {
      preview = parseDashboardDocument(draft);
    } catch (reason) {
      error =
        reason instanceof SyntaxError ? "Paste a valid dashboard JSON document." : (reason as Error).message;
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setVersions(dashboardVersions());
        else setDraft("");
      }}
    >
      <Dialog.Trigger asChild>
        <Pill quiet size="sm">
          Layout &amp; versions
        </Pill>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-5">
          <Dialog.Content className="elevated pointer-events-auto flex max-h-full w-full max-w-[560px] flex-col gap-4 overflow-auto rounded-xl p-5">
            <div className="flex items-center justify-between gap-2">
              <Dialog.Title className="font-semibold text-title3 text-fg">Layout &amp; versions</Dialog.Title>
              <Dialog.Close asChild>
                <Pill quiet size="sm">
                  Close
                </Pill>
              </Dialog.Close>
            </div>
            <Dialog.Description className="text-callout text-fg-muted">
              Copy the layout into an agent thread to rearrange cards or create text cards. Paste the revised
              layout here to review and apply it.
            </Dialog.Description>
            <div className="flex flex-wrap gap-2">
              <Pill size="sm" onClick={() => void copyText(dashboardAgentPrompt(layout))}>
                Copy for agent
              </Pill>
              <Pill quiet size="sm" onClick={() => setDraft(dashboardDocument(layout))}>
                Edit current JSON
              </Pill>
            </div>
            <label className="flex flex-col gap-1 text-caption text-fg-muted">
              Layout JSON
              <textarea
                className="min-h-32 rounded-lg border border-border bg-bg p-2 font-mono text-caption text-fg"
                rows={6}
                spellCheck={false}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            {error && (
              <p role="status" className="text-caption text-danger">
                {error}
              </p>
            )}
            {preview && (
              <p role="status" className="break-words text-caption text-fg-muted">
                {preview.length
                  ? preview.map((slot) => widgetName(slot.id, preview)).join(" · ")
                  : "Empty card grid"}
              </p>
            )}
            <Pill
              size="sm"
              className="self-start"
              disabled={!preview}
              onClick={() => {
                if (!preview) return;
                applyDashboardLayout(preview);
                setVersions(dashboardVersions());
                setDraft("");
              }}
            >
              Apply layout
            </Pill>
            <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
              <h3 className="font-medium text-callout text-fg">Saved versions</h3>
              <Pill
                quiet
                size="sm"
                onClick={() => {
                  saveDashboardVersion();
                  setVersions(dashboardVersions());
                }}
              >
                Save current
              </Pill>
            </div>
            {versions.length === 0 && (
              <p className="text-caption text-fg-muted">
                Applying a layout or resetting saves the previous layout here.
              </p>
            )}
            {versions.map(({ at, layout: saved }, index) => (
              <div
                key={`${at}-${index}`}
                className="flex items-center justify-between gap-2 text-caption text-fg-muted"
              >
                <span>
                  {new Date(at).toLocaleString()} · {saved.length} cards
                </span>
                <Pill quiet size="sm" onClick={() => setDraft(dashboardDocument(saved))}>
                  Review
                </Pill>
              </div>
            ))}
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
