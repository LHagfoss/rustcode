import { Tooltip } from "radix-ui";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Drawer } from "vaul";
import type { SessionSummary } from "../acp/types";
import { paintAppearance } from "../lib/appearance";
import { useOnline } from "../lib/connectivity";
import { observeSize } from "../lib/resize";
import { useInboxItems } from "../state/inboxRead";
import { closeConfirm, selectThread, useApp } from "../state/store";
import { setView } from "../state/viewActions";
import { ChevronRight, Hand, WifiOff, X } from "../ui/icons";
import { Lightbox } from "../ui/Lightbox";
import { MotionRoot } from "../ui/motion";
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

const Review = lazy(() => import("../ui/Review").then((m) => ({ default: m.Review })));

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
        state.windowTransparency !== prev.windowTransparency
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
  return (
    <Drawer.Root open={!!confirm} onOpenChange={(next) => !next && closeConfirm()}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-bg/70" />
        <Drawer.Content
          role="alertdialog"
          aria-describedby={undefined}
          className="rc-m-safe-bottom fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-[440px] rounded-t-2xl bg-surface p-5 shadow-2 outline-none"
        >
          <div className="mb-3 flex justify-center">
            <Drawer.Handle className="h-1 w-10 rounded-full bg-fill-strong" />
          </div>
          {confirm && (
            <>
              <Drawer.Title className="font-semibold text-title3 text-fg">{confirm.title}</Drawer.Title>
              <Drawer.Description className="mt-2 text-callout text-fg-muted">
                {confirm.message}
              </Drawer.Description>
              {confirm.preview}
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
            </>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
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

  const view = useApp((s) => s.view);
  const reviewing = view.kind === "review" && view.threadId === selectedId;
  const [screenChoice, setScreen] = useState<"auto" | "list" | "thread">("auto");
  const screen = screenChoice === "auto" ? (selectedId ? "thread" : "list") : screenChoice;
  const [sheet, setSheet] = useState<ActiveSheet>({ kind: "none" });
  const [machineFilter, setMachineFilter] = useState<string>(ALL_MACHINES);
  const [dismissedAttentionKey, setDismissedAttentionKey] = useState<string | null>(null);
  const topBannerRef = useRef<HTMLDivElement>(null);
  const [topBannerHeight, setTopBannerHeight] = useState(0);

  useEffect(() => {
    const node = topBannerRef.current;
    if (!node) return;
    const measure = () => setTopBannerHeight(Math.round(node.getBoundingClientRect().height));
    measure();
    return observeSize(node, measure);
  }, []);

  const inboxItems = useInboxItems(screen === "list");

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
    () => (screen === "thread" && !reviewing ? crossThreadAttention(inboxItems, selectedId) : null),
    [screen, inboxItems, reviewing, selectedId],
  );
  const shownAttention =
    otherAttention && otherAttention.key !== dismissedAttentionKey ? otherAttention : null;

  const coveredToastIds = useMemo(
    () =>
      new Set(
        screen === "list" || sheet.kind === "inbox"
          ? inboxItems.map((item) => item.key)
          : otherAttention
            ? [otherAttention.key]
            : [],
      ),
    [screen, sheet.kind, inboxItems, otherAttention],
  );

  const openThread = (id: string) => {
    selectThread(id);
    setScreen("thread");
  };

  return (
    <MotionRoot>
      <Tooltip.Provider>
        <div className="rc-mobile-root">
          <div ref={topBannerRef} className="shrink-0">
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
          </div>

          {reviewing ? (
            <Suspense
              fallback={
                <div role="status" className="p-4">
                  Loading review…
                </div>
              }
            >
              <Review
                key={view.threadId}
                threadId={view.threadId}
                mobile
                fromChanges={view.fromChanges}
                onBackToChanges={() => {
                  setView({ kind: "chat" });
                  setSheet({ kind: "changes" });
                }}
              />
            </Suspense>
          ) : screen === "list" ? (
            <MobileThreadList
              machineFilter={machineFilter}
              machines={machines}
              inboxItems={inboxItems}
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
          <MobileChangesSheet
            open={sheet.kind === "changes"}
            onClose={() => setSheet({ kind: "none" })}
            onReview={(threadId) => {
              setSheet({ kind: "none" });
              setView({ kind: "review", threadId, fromChanges: true });
            }}
          />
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
          <Toaster mobile topOffset={topBannerHeight} coveredToastIds={coveredToastIds} />
          <Lightbox />
        </div>
      </Tooltip.Provider>
    </MotionRoot>
  );
}
