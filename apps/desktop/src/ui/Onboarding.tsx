import { Dialog } from "radix-ui";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Harness } from "../acp/types";
import { opError, opRunning, useOp } from "../lib/op";
import { normalizeDefault, validateDefault } from "../state/harness";
import { currentResult } from "../state/harnessCheck";
import { runHarnessCheck, useHarnessChecks } from "../state/harnessChecks";
import {
  continueBlocker,
  defaultChoices,
  groupForOnboarding,
  harnessesToTurnOn,
  harnessStage,
  setupDefault,
  type WaitingFor,
} from "../state/onboardingFlow";
import {
  completeOnboarding,
  type NewThreadChoice,
  refreshHarnesses,
  setDefaultHarness,
  setHarnessEnabled,
  useApp,
} from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { DefaultsForm } from "./Harnesses";
import { OnboardingHarnesses, OnboardingHarnessesSkeleton, type SetupWaits } from "./OnboardingHarnesses";
import { Pill, Spinner } from "./primitives";

const RECHECK_MS = 10_000;

export function HarnessSetup({ firstRun = false, onClose }: { firstRun?: boolean; onClose?: () => void }) {
  const snapshot = useApp((s) => s.harnesses);
  const [choice, setChoice] = useState<NewThreadChoice | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [save, runSave] = useOp();
  const saving = opRunning(save);
  const [waiting, setWaiting] = useState<Record<string, WaitingFor>>({});
  const touched = useRef(new Set<string>());

  const checks = useHarnessChecks((s) => s.byHarness);

  const resultOf = useMemo(() => (h: Harness) => currentResult(h, checks[h.id]), [checks]);
  const groups = useMemo(
    () => (snapshot ? groupForOnboarding(snapshot.harnesses, resultOf) : null),
    [snapshot, resultOf],
  );
  const blocker = snapshot && groups ? continueBlocker(snapshot, groups, resultOf) : "Loading";

  useEffect(() => {
    if (!firstRun || !snapshot) return;
    for (const h of harnessesToTurnOn(snapshot, resultOf, touched.current)) {
      touched.current.add(h.id);
      void setHarnessEnabled(h.id, true).then((snap) => snap && runHarnessCheck(h.id));
    }
  }, [firstRun, snapshot, resultOf]);

  useEffect(() => {
    if (!snapshot) return;
    setWaiting((current) => {
      const next = { ...current };
      for (const [id, what] of Object.entries(current)) {
        const h = snapshot.harnesses.find((x) => x.id === id);
        const done = !h || (what === "install" ? h.installed : harnessStage(h, resultOf(h)) === "ready");
        if (done) delete next[id];
      }
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [snapshot, resultOf]);

  useEffect(() => {
    const ids = Object.keys(waiting);
    if (!ids.length) return;
    const recheck = () => {
      if (document.visibilityState !== "visible") return;
      for (const id of ids) void runHarnessCheck(id);
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    const timer = window.setInterval(recheck, RECHECK_MS);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
      window.clearInterval(timer);
    };
  }, [waiting]);

  const waits: SetupWaits = {
    waiting,
    wait: (id, what) => setWaiting((w) => ({ ...w, [id]: what })),
    stop: (id) =>
      setWaiting((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      }),
    touch: (id) => touched.current.add(id),
  };

  if (!snapshot || !groups) return <OnboardingHarnessesSkeleton />;
  const choices = defaultChoices(snapshot, resultOf);
  const initial = firstRun ? null : snapshot.default;
  const selected = choice ?? initial;
  const valid =
    selected && choices.some((h) => h.id === selected.harness) && !validateDefault(snapshot, selected);
  const value = normalizeDefault(snapshot, valid ? selected : setupDefault(snapshot, resultOf));
  const chosen = choices.find((h) => h.id === value.harness);
  const check = checks[value.harness];
  const problem =
    blocker ?? (check && "running" in check ? `Checking ${chosen?.name}…` : validateDefault(snapshot, value));
  const finish = async () => {
    if (problem || saving || !onClose) return;
    const saved = await runSave(async () => {
      if (!(await setDefaultHarness(value))) throw new Error("Couldn’t save your default. Try again.");
      if (firstRun && !(await completeOnboarding(false)))
        throw new Error("Couldn’t finish setup. Try again.");
    });
    if (saved.status === "done") {
      onClose();
      if (firstRun) startNewThreadFromContext();
    }
  };
  return (
    <>
      <div inert={saving} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {onClose && chosen && (
          <details
            onToggle={(event) => setExpanded(event.currentTarget.open)}
            className="mb-4 rounded-xl bg-fill-subtle"
          >
            <summary className="cursor-pointer px-4 py-3 text-callout">
              <span className="text-fg-muted">New threads start with </span>
              <strong>{chosen.name}</strong>
              <span className="float-right text-accent">
                {expanded ? "Hide defaults" : "Change defaults"}
              </span>
            </summary>
            {expanded && (
              <DefaultsForm snapshot={snapshot} value={value} onChange={setChoice} choices={choices} />
            )}
          </details>
        )}
        <OnboardingHarnesses groups={groups} stageOf={(h) => harnessStage(h, resultOf(h))} waits={waits} />
      </div>
      <div className="rule-t flex flex-wrap items-center gap-2 px-5 py-3">
        <Pill quiet disabled={saving} onClick={() => void refreshHarnesses()}>
          Detect again
        </Pill>
        <span role="status" className="min-w-24 flex-1 text-caption text-fg-muted">
          {onClose && (opError(save) ?? problem)}
        </span>
        {onClose && !firstRun && (
          <Pill quiet disabled={saving} onClick={onClose}>
            Cancel
          </Pill>
        )}
        {onClose && (
          <Pill prominent size="lg" disabled={!!problem || saving} onClick={() => void finish()}>
            {saving && <Spinner size={10} />}
            {firstRun ? "Start a thread" : "Save default"}
          </Pill>
        )}
      </div>
    </>
  );
}

export function Onboarding({ onClose }: { onClose: () => void }) {
  const [firstRun] = useState(() => !useApp.getState().harnesses?.onboarded);
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !firstRun && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content className="elevated fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100vh-40px)] w-[min(680px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rc-in">
          <div className="flex items-center gap-3 px-5 pt-5">
            <img src="/icon.png" alt="" className="size-10" />
            <div>
              <Dialog.Title className="font-semibold text-title2">
                {firstRun ? "Welcome to RustCode" : "Set up coding agents"}
              </Dialog.Title>
              <Dialog.Description className="text-callout text-fg-muted">
                Each thread runs on a coding agent, called a harness. You can switch agents in the composer.
              </Dialog.Description>
            </div>
          </div>
          <HarnessSetup firstRun={firstRun} onClose={onClose} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
