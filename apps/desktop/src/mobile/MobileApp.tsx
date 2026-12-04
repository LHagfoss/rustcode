import { Tooltip } from "radix-ui";
import { useEffect, useMemo, useState } from "react";
import type { SessionSummary } from "../acp/types";
import { paintAppearance } from "../lib/appearance";
import { useOnline } from "../lib/connectivity";
import { useInboxItems } from "../state/inboxRead";
import { closeConfirm, selectThread, useApp } from "../state/store";
import { ChevronRight, Hand, WifiOff, X } from "../ui/icons";
import { Lightbox } from "../ui/Lightbox";
import { Pill } from "../ui/primitives";
import { Toaster } from "../ui/Toaster";
import "./mobile.css";
import { MobileModelSheet } from "./MobileModelSheet";
import {
  MobileChangesSheet,
  MobileInboxSheet,
  MobileMachineSheet,
  MobileNewThreadSheet,
  MobilePlanSheet,
  MobileSettingsSheet,
  MobileThreadActionsSheet,
} from "./MobileSheets";
import { MobileThreadList } from "./MobileThreadList";
import { MobileThreadView } from "./MobileThreadView";
import { ALL_MACHINES, buildMobileMachineOptions, crossThreadAttention } from "./mobileState";

type ActiveSheet =
  | { kind: "none" }
  | { kind: "new"; project?: string }
  | { kind: "model" }
  | { kind: "changes" }
  | { kind: "plan" }
  | { kind: "inbox" }
  | { kind: "machines" }
  | { kind: "settings" }
  | { kind: "actions"; session: SessionSummary };

function useMobileTheme() {
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    paintAppearance();
    media.addEventListener("change", paintAppearance);
    const unsubscribe = useApp.subscribe((state, prev) => {
      if (
        state.theme !== prev.theme ||
        state.themeActive !== prev.themeActive ||
        state.themes !== prev.themes ||
        state.font !== prev.font ||
        state.textSize !== prev.textSize ||
        state.reduceTransparency !== prev.reduceTransparency ||
        state.transparency !== prev.transparency
      ) {
        paintAppearance();
      }
    });
    return () => {
      media.removeEventListener("change", paintAppearance);
      unsubscribe();
    };
  }, []);
}

function MobileConfirmDialog() {
  const confirm = useApp((s) => s.confirm);
  if (!confirm) return null;
  return (
    <div
      className="rc-m-sheet-scrim absolute inset-0 z-50 flex items-end justify-center bg-bg/70 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeConfirm();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="rc-m-confirm-title"
        className="rc-m-sheet-panel rc-m-safe-bottom w-full max-w-[440px] rounded-2xl bg-surface p-5 shadow-2"
      >
        <h2 id="rc-m-confirm-title" className="font-semibold text-title3 text-fg">
          {confirm.title}
        </h2>
        <p className="mt-2 text-callout text-fg-muted">{confirm.message}</p>
        <div className="mt-5 flex flex-col gap-2">
          <Pill
            prominent={!confirm.destructive}
            danger={confirm.destructive}
            size="lg"
            onClick={() => {
              closeConfirm();
              confirm.run();
            }}
            className="h-11 w-full justify-center"
          >
            {confirm.action}
          </Pill>
          {confirm.alt && (
            <Pill
              danger
              size="lg"
              onClick={() => {
                closeConfirm();
                confirm.alt?.run();
              }}
              className="h-11 w-full justify-center"
            >
              {confirm.alt.action}
            </Pill>
          )}
          <Pill size="lg" onClick={closeConfirm} className="h-11 w-full justify-center">
            Cancel
          </Pill>
        </div>
      </div>
    </div>
  );
}

/** Tells the person why nothing new arrives: the page itself still opens from the service worker. */
function MobileOfflineBar() {
  const online = useOnline();
  if (online) return null;
  return (
    <div className="shrink-0 bg-bg px-3 pt-2">
      <div className="flex items-center gap-2 rounded-xl bg-warning/15 px-3 py-2 text-callout text-fg">
        <WifiOff size={14} className="shrink-0 text-warning" />
        <span className="min-w-0 flex-1 truncate">Offline — showing the threads this phone last read.</span>
      </div>
    </div>
  );
}

/** Dedicated touch-first Mobile PWA interface over RustCode's shared ACP store. */
export function MobileApp() {
  useMobileTheme();

  const sessions = useApp((s) => s.sessions);
  const archived = useApp((s) => s.archived);
  const machineNames = useApp((s) => s.machineNames);
  const connectedHosts = useApp((s) => s.connectedHosts);
  const selectedId = useApp((s) => s.selectedId);
  const activeThread = useApp((s) => (s.selectedId ? s.threads[s.selectedId] : undefined));
  const activeSession = useApp((s) =>
    s.selectedId ? s.sessions.find((item) => item.id === s.selectedId) : undefined,
  );

  const [screen, setScreen] = useState<"list" | "thread">("list");
  const [sheet, setSheet] = useState<ActiveSheet>({ kind: "none" });
  const [machineFilter, setMachineFilter] = useState<string>(ALL_MACHINES);
  const [dismissedAttentionKey, setDismissedAttentionKey] = useState<string | null>(null);

  const inboxItems = useInboxItems();

  const machines = useMemo(
    () =>
      buildMobileMachineOptions({
        sessions,
        archived,
        machineNames,
        connectedHosts,
      }),
    [sessions, archived, machineNames, connectedHosts],
  );

  useEffect(() => {
    if (!machines.some((m) => m.id === machineFilter)) {
      setMachineFilter(machines[0]?.id ?? ALL_MACHINES);
    }
  }, [machines, machineFilter]);

  const otherAttention = useMemo(
    () => (screen === "thread" ? crossThreadAttention(inboxItems, selectedId) : null),
    [screen, inboxItems, selectedId],
  );
  const shownAttention =
    otherAttention && otherAttention.key !== dismissedAttentionKey ? otherAttention : null;

  const openThread = (id: string) => {
    selectThread(id);
    setScreen("thread");
  };

  return (
    <Tooltip.Provider>
      <div className="rc-mobile-root">
        <MobileOfflineBar />
        {shownAttention && (
          <div className="shrink-0 bg-bg px-3 pt-2">
            <div className="flex items-center gap-2 rounded-xl bg-warning/15 px-3 py-2">
              <button
                type="button"
                onClick={() => openThread(shownAttention.threadId)}
                className="rc-m-tap flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <Hand size={14} className="shrink-0 text-warning" />
                <span className="min-w-0 flex-1 truncate text-callout text-fg">
                  <span className="font-medium">{shownAttention.title}:</span>{" "}
                  <span className="text-fg-muted">{shownAttention.detail}</span>
                </span>
                <ChevronRight size={14} className="shrink-0 text-fg-muted" />
              </button>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setDismissedAttentionKey(shownAttention.key)}
                className="rc-m-tap flex size-7 shrink-0 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {screen === "list" ? (
          <MobileThreadList
            machineFilter={machineFilter}
            machines={machines}
            onOpenMachineSheet={() => setSheet({ kind: "machines" })}
            onOpenSettings={() => setSheet({ kind: "settings" })}
            onOpenInbox={() => setSheet({ kind: "inbox" })}
            onOpenNewThread={(project) => setSheet({ kind: "new", project })}
            onOpenThread={openThread}
            onThreadActions={(session) => setSheet({ kind: "actions", session })}
          />
        ) : (
          <MobileThreadView
            thread={activeThread}
            onBack={() => setScreen("list")}
            onOpenChanges={() => setSheet({ kind: "changes" })}
            onOpenPlan={() => setSheet({ kind: "plan" })}
            onOpenModelSheet={() => setSheet({ kind: "model" })}
            onOpenActions={() => {
              if (activeSession) setSheet({ kind: "actions", session: activeSession });
            }}
          />
        )}

        <MobileNewThreadSheet
          open={sheet.kind === "new"}
          initialProject={sheet.kind === "new" ? sheet.project : undefined}
          machines={machines}
          onClose={() => setSheet({ kind: "none" })}
          onStart={() => setScreen("thread")}
        />
        <MobileModelSheet
          open={sheet.kind === "model"}
          thread={activeThread}
          onClose={() => setSheet({ kind: "none" })}
        />
        <MobileChangesSheet open={sheet.kind === "changes"} onClose={() => setSheet({ kind: "none" })} />
        <MobilePlanSheet
          open={sheet.kind === "plan"}
          thread={activeThread}
          onClose={() => setSheet({ kind: "none" })}
        />
        <MobileInboxSheet
          open={sheet.kind === "inbox"}
          items={inboxItems}
          onClose={() => setSheet({ kind: "none" })}
          onOpenThread={openThread}
        />
        <MobileMachineSheet
          open={sheet.kind === "machines"}
          selected={machineFilter}
          machines={machines}
          onSelect={setMachineFilter}
          onClose={() => setSheet({ kind: "none" })}
        />
        <MobileThreadActionsSheet
          session={sheet.kind === "actions" ? sheet.session : null}
          onClose={() => setSheet({ kind: "none" })}
          onArchived={() => {
            if (sheet.kind === "actions" && sheet.session.id === selectedId) {
              setScreen("list");
            }
          }}
        />
        <MobileSettingsSheet open={sheet.kind === "settings"} onClose={() => setSheet({ kind: "none" })} />
        <MobileConfirmDialog />
        <Toaster />
        <Lightbox />
      </div>
    </Tooltip.Provider>
  );
}
