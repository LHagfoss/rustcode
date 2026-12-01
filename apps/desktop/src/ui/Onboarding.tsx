/**
 * First-run setup (and Settings › Diagnostics › Run setup, from its second
 * page): a welcome, the harnesses grouped by their next step, the defaults for
 * new threads, then a last page that starts the first thread. One dialog
 * height throughout; pages slide in the direction they were reached from.
 */

import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { Harness } from "../acp/types";
import { opRunning, useOp } from "../lib/op";
import { normalizeDefault, validateDefault } from "../state/harness";
import { currentResult } from "../state/harnessCheck";
import { runHarnessCheck, useHarnessChecks } from "../state/harnessChecks";
import {
  continueBlocker,
  defaultChoices,
  foundHarnesses,
  groupForOnboarding,
  harnessesToTurnOn,
  harnessStage,
  ONBOARDING_STEPS,
  type OnboardingStep,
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
import { HarnessIcon } from "./HarnessIcon";
import { Check } from "./icons";
import { OnboardingHarnesses, OnboardingHarnessesSkeleton, type SetupWaits } from "./OnboardingHarnesses";
import { cx, Pill, Spinner } from "./primitives";

const RECHECK_MS = 10_000;

const COPY: Record<OnboardingStep, { title: string; description: string }> = {
  welcome: {
    title: "Welcome to RustCode",
    description: "Run Claude Code, Codex and other coding agents side by side, each with its own sign-in.",
  },
  harnesses: {
    title: "Choose your harnesses",
    description: "Turn on the agents you want to use. Install or sign in to the rest from here.",
  },
  defaults: {
    title: "Defaults for new threads",
    description: "You can pick another harness or model whenever a thread starts.",
  },
  done: { title: "You're set", description: "Your agents are ready for a first thread." },
};

function isControl(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    !!target.closest("button, a, input, select, textarea, [role=combobox], [role=switch], [role=menu]")
  );
}

export function Onboarding({ onClose }: { onClose: () => void }) {
  const snapshot = useApp((s) => s.harnesses);
  const [firstRun] = useState(() => !useApp.getState().harnesses?.onboarded);
  const [step, setStep] = useState<OnboardingStep>(firstRun ? "welcome" : "harnesses");
  const [direction, setDirection] = useState<1 | -1>(1);
  const [choice, setChoice] = useState<NewThreadChoice | null>(null);
  const [waiting, setWaiting] = useState<Record<string, WaitingFor>>({});
  const touched = useRef(new Set<string>());
  const primaryRef = useRef<HTMLButtonElement>(null);
  const checks = useHarnessChecks((s) => s.byHarness);
  const [save, runSave] = useOp();
  const saving = opRunning(save);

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

  useEffect(() => {
    if (step) primaryRef.current?.focus({ preventScroll: true });
  }, [step]);

  const waits: SetupWaits = {
    waiting,
    wait: (id, what) => setWaiting((w) => ({ ...w, [id]: what })),
    touch: (id) => touched.current.add(id),
  };

  const startingDefault = (): NewThreadChoice => {
    if (!snapshot) return { harness: "", model: null, effort: null };
    const kept = !firstRun && !validateDefault(snapshot, snapshot.default) ? snapshot.default : null;
    return normalizeDefault(snapshot, kept ?? setupDefault(snapshot, resultOf));
  };
  const value = choice ?? startingDefault();
  const problem = snapshot ? validateDefault(snapshot, value) : "Loading";

  const go = (next: OnboardingStep) => {
    setDirection(ONBOARDING_STEPS.indexOf(next) > ONBOARDING_STEPS.indexOf(step) ? 1 : -1);
    if (next === "defaults" && snapshot && (!choice || validateDefault(snapshot, choice))) {
      setChoice(startingDefault());
    }
    setStep(next);
  };

  const finish = async () => {
    if (!snapshot || problem) return;
    const saved = await runSave(async () => {
      await setDefaultHarness(value);
      if (!(await completeOnboarding(false))) throw new Error("Setup was not saved.");
    });
    if (saved.status === "done") go("done");
  };

  const later = async () => {
    if (await completeOnboarding(false)) onClose();
  };

  const startThread = () => {
    onClose();
    startNewThreadFromContext();
  };

  const primary: { label: string; disabled: boolean; run: () => void } =
    step === "welcome"
      ? { label: "Get started", disabled: !snapshot, run: () => go("harnesses") }
      : step === "harnesses"
        ? { label: "Continue", disabled: !!blocker, run: () => go("defaults") }
        : step === "defaults"
          ? { label: "Finish", disabled: !!problem || saving, run: () => void finish() }
          : { label: "Start a thread", disabled: false, run: startThread };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.defaultPrevented || isControl(e.target) || primary.disabled) return;
    e.preventDefault();
    primary.run();
  };

  const canLeave = !!snapshot?.onboarded;
  const copy = COPY[step];
  const progress = Math.min(ONBOARDING_STEPS.indexOf(step), 2);
  const found = snapshot ? foundHarnesses(snapshot) : [];
  const chosen = snapshot?.harnesses.find((h) => h.id === value.harness);

  return (
    <Dialog.Root open onOpenChange={(open) => !open && canLeave && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content
          onKeyDown={onKeyDown}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            primaryRef.current?.focus();
          }}
          className="elevated fixed top-1/2 left-1/2 z-50 flex h-[min(620px,calc(100vh-56px))] w-[min(760px,calc(100vw-56px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rc-in"
          onEscapeKeyDown={(e) => !canLeave && e.preventDefault()}
        >
          <div className="flex items-center gap-3 px-6 pt-6">
            <img src="/icon.png" alt="" className="size-10" />
            <div className="min-w-0 flex-1">
              <Dialog.Title className="font-semibold text-title2">{copy.title}</Dialog.Title>
              <Dialog.Description className="text-callout text-fg-muted">
                {copy.description}
              </Dialog.Description>
            </div>
          </div>
          <div className="flex gap-1.5 px-6 pt-4" aria-hidden>
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className={cx(
                  "h-1 flex-1 rounded-full transition-[background-color] duration-200",
                  i <= progress || step === "done" ? "bg-accent" : "bg-fill",
                )}
              />
            ))}
          </div>
          <div
            key={step}
            className={cx(
              "min-h-0 flex-1 overflow-y-auto px-6 py-5",
              direction > 0 ? "rc-step-next" : "rc-step-back",
            )}
          >
            {step === "welcome" && <Welcome found={found} loading={!snapshot} />}
            {step === "harnesses" &&
              (snapshot && groups ? (
                <OnboardingHarnesses
                  groups={groups}
                  stageOf={(h) => harnessStage(h, resultOf(h))}
                  waits={waits}
                />
              ) : (
                <OnboardingHarnessesSkeleton />
              ))}
            {step === "defaults" && snapshot && (
              <DefaultsForm
                snapshot={snapshot}
                value={value}
                onChange={setChoice}
                choices={defaultChoices(snapshot, resultOf)}
              />
            )}
            {step === "done" && <Done harness={chosen} />}
          </div>
          <div className="rule-t [--rc-rule-inset:1.5rem] flex items-center gap-2 px-6 py-3">
            {canLeave && step !== "done" ? (
              <Pill quiet onClick={onClose}>
                Cancel
              </Pill>
            ) : firstRun && (step === "welcome" || step === "harnesses") ? (
              <Pill quiet onClick={() => void later()}>
                Set up later
              </Pill>
            ) : null}
            {step === "harnesses" && (
              <Pill quiet onClick={() => void refreshHarnesses()}>
                Detect again
              </Pill>
            )}
            <span className="flex-1" />
            {step === "harnesses" && blocker && blocker !== "Loading" && (
              <span className="text-caption text-fg-muted">{blocker}</span>
            )}
            {(step === "defaults" || (step === "harnesses" && firstRun)) && (
              <Pill onClick={() => go(step === "defaults" ? "harnesses" : "welcome")}>Back</Pill>
            )}
            <Pill ref={primaryRef} prominent size="lg" disabled={primary.disabled} onClick={primary.run}>
              {saving && <Spinner size={10} className="text-bg" />}
              {primary.label}
            </Pill>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const NEXT: [string, string][] = [
  ["Choose harnesses", "Turn on agents, install or sign in to others"],
  ["Pick a default", "The harness and model new threads start on"],
  ["Start a thread", "Ask for anything in any project folder"],
];

function Welcome({ found, loading }: { found: Harness[]; loading: boolean }) {
  return (
    <div className="flex h-full flex-col justify-center gap-6">
      <div className="flex flex-col gap-1.5">
        <p className="text-body">A harness is the coding agent that runs a thread.</p>
        <p className="text-callout text-fg-muted">
          RustCode keeps your threads, projects and usage in one place, and each agent keeps its own sign-in,
          models and rules. Nothing you sign in to passes through RustCode.
        </p>
      </div>
      <section className="flex flex-col gap-2">
        <h3 className="font-medium text-callout">Found on this computer</h3>
        {loading ? (
          <span className="flex items-center gap-2 text-callout text-fg-muted">
            <Spinner size={12} /> Looking for coding agents…
          </span>
        ) : found.length ? (
          <ul className="flex flex-wrap gap-2">
            {found.map((h, i) => (
              <li
                key={h.id}
                style={{ animationDelay: `${i * 40}ms` }}
                className="flex items-center gap-2 rounded-full bg-fill-subtle py-1 pr-3 pl-1.5 text-callout rc-row-in"
              >
                <span className="flex size-6 items-center justify-center rounded-full bg-fill">
                  <HarnessIcon id={h.id} name={h.name} size={13} />
                </span>
                {h.name}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-callout text-fg-muted">None yet. The next page installs one for you.</p>
        )}
      </section>
      <ol className="grid grid-cols-3 gap-2">
        {NEXT.map(([title, detail], i) => (
          <li key={title} className="flex flex-col gap-1 rounded-lg bg-fill-subtle p-3">
            <span className="text-caption text-fg-faint">{i + 1}</span>
            <span className="font-medium text-callout">{title}</span>
            <span className="text-caption text-fg-muted">{detail}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Done({ harness }: { harness: Harness | undefined }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-success/15 text-success rc-dot-in">
        <Check size={24} />
      </span>
      <p className="text-body">
        New threads start on <span className="font-semibold">{harness?.name ?? "your default harness"}</span>.
      </p>
      <p className="max-w-[420px] text-callout text-fg-muted">
        Turn harnesses on or off, add accounts or run this setup again in Settings.
      </p>
    </div>
  );
}
