import type { Harness, HarnessSnapshot } from "../acp/types";
import { accountState, orderHarnesses, preferredDefault, usableHarnesses } from "./harness";
import type { CheckResult } from "./harnessCheck";

/** The setup's pages, in order. A run from Settings starts at `harnesses`. */
export const ONBOARDING_STEPS = ["welcome", "harnesses", "defaults", "done"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * Where a harness stands on the way to running a thread: ready, one sign-in
 * away, failing to start, or not on this computer.
 */
export type HarnessStage = "ready" | "signin" | "attention" | "install";

export function harnessStage(h: Harness, result: CheckResult | null): HarnessStage {
  if (!h.installed) return "install";
  if (result?.state === "needs_login") return "signin";
  if (result?.state === "error") return "attention";
  if (result?.state === "ready") return "ready";
  if (h.error) return "attention";
  const accounts = accountState(h);
  if (accounts === "needs_login" || (accounts === undefined && h.auth === "needs_login")) return "signin";
  return "ready";
}

/** Known to be signed in, so a first run turns it on without asking; `unknown` sign-ins wait for a click. */
export function verifiedReady(h: Harness, result: CheckResult | null): boolean {
  if (h.builtin || harnessStage(h, result) !== "ready") return false;
  if (result?.state === "ready") return true;
  const accounts = accountState(h);
  return accounts ? accounts === "ok" : h.auth === "ok";
}

export interface OnboardingGroups {
  ready: Harness[];
  /** Installed but signed out, or failing to start: one step left. */
  pending: Harness[];
  install: Harness[];
}

/** The setup's three groups, each in the app's usual order. RustCode's own harness is in none. */
export function groupForOnboarding(
  list: Harness[],
  resultOf: (h: Harness) => CheckResult | null,
): OnboardingGroups {
  const groups: OnboardingGroups = { ready: [], pending: [], install: [] };
  for (const h of orderHarnesses(list)) {
    if (h.builtin) continue;
    const stage = harnessStage(h, resultOf(h));
    if (stage === "ready") groups.ready.push(h);
    else if (stage === "install") groups.install.push(h);
    else groups.pending.push(h);
  }
  return groups;
}

/**
 * The harnesses a first run turns on by itself: signed in and off, and never
 * one the user already switched by hand during this setup.
 */
export function harnessesToTurnOn(
  snapshot: HarnessSnapshot,
  resultOf: (h: Harness) => CheckResult | null,
  touched: ReadonlySet<string>,
): Harness[] {
  return snapshot.harnesses.filter((h) => !h.enabled && !touched.has(h.id) && verifiedReady(h, resultOf(h)));
}

/** Why the harness page cannot continue yet, or null when a thread could start on something. */
export function continueBlocker(snapshot: HarnessSnapshot, groups: OnboardingGroups): string | null {
  if (usableHarnesses(snapshot).length) return null;
  if (groups.ready.length) return "Turn on a harness to continue.";
  const [pending] = groups.pending;
  if (pending) return `Sign in to ${pending.name} to continue.`;
  return "Install a harness to continue.";
}

/** The harnesses the defaults page offers: the ones a thread can start on now. */
export function defaultChoices(snapshot: HarnessSnapshot): Harness[] {
  return orderHarnesses(usableHarnesses(snapshot));
}

/** The coding agents found on this computer, for the welcome page. */
export function foundHarnesses(snapshot: HarnessSnapshot): Harness[] {
  return orderHarnesses(snapshot.harnesses).filter((h) => !h.builtin && h.installed);
}

const SHELL_SYNTAX = /[|;&$`<>()'"\\*?~{}[\]!#]/;
const INSTALLERS = new Set(["brew", "npm", "pnpm", "bun", "winget"]);

/**
 * An install hint as the words a terminal can run without a shell, or null
 * for one that needs a shell (`curl … | bash`) and is only copied. The app's
 * shell checks the words again against the harness installs it knows.
 */
export function installWords(hint: string | undefined): string[] | null {
  if (!hint || SHELL_SYNTAX.test(hint)) return null;
  const words = hint.trim().split(/\s+/);
  const [tool, verb] = words;
  return words.length >= 3 && tool && INSTALLERS.has(tool) && verb === "install" ? words : null;
}

/** A harness waiting on a step the user takes outside the app, in a terminal. */
export type WaitingFor = "install" | "signin";

/** The status line under a harness's name in the setup. */
export function stageLabel(h: Harness, stage: HarnessStage, waiting: WaitingFor | undefined): string {
  if (waiting === "install") return "Installing in Terminal…";
  if (waiting === "signin") return "Waiting for sign-in…";
  const accounts = h.accounts?.length ?? 0;
  const count = accounts > 1 ? ` · ${accounts} accounts` : "";
  if (stage === "install") return "Not installed";
  if (stage === "signin") return accountState(h) === "needs_login" ? "Sign in an account" : "Sign in needed";
  if (stage === "attention") return "Didn't start";
  return `${h.version ? `Ready · ${h.version}` : "Ready"}${count}`;
}

/** The first-run default among the harnesses that are on: never one setup would then refuse. */
export function setupDefault(snapshot: HarnessSnapshot): ReturnType<typeof preferredDefault> {
  return preferredDefault({ ...snapshot, harnesses: snapshot.harnesses.filter((h) => h.enabled) });
}
