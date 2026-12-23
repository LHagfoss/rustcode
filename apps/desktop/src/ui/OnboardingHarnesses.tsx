/**
 * The setup's harness page: every coding agent as a small card, grouped by its
 * next step (ready, one step left, not installed), each with the one action it
 * needs. Install and sign-in run the harness's own command in a terminal;
 * RustCode never sees the credentials.
 */

import { Popover } from "radix-ui";
import type { ReactNode } from "react";
import type { Harness } from "../acp/types";
import { canOpenTerminal, installInTerminal, openInTerminal } from "../lib/native";
import { accountSignIn, commandLine } from "../state/harness";
import { CHECK_STEP_LABEL, currentResult } from "../state/harnessCheck";
import { runHarnessCheck, useHarnessChecks } from "../state/harnessChecks";
import { harnessToggleKey, useHarnessToggles } from "../state/harnessToggles";
import {
  type HarnessStage,
  installWords,
  type OnboardingGroups,
  stageLabel,
  verifiedReady,
  type WaitingFor,
} from "../state/onboardingFlow";
import { errorText, setHarnessEnabled, toast } from "../state/store";
import { LOCAL_HOST } from "../state/threadKeys";
import { CopyButton } from "./CopyButton";
import { isOwnLoginDir } from "./Harnesses";
import { HarnessIcon } from "./HarnessIcon";
import { RefreshCw } from "./icons";
import { cx, Pill, Skeleton, Spinner, Switch, Tooltip } from "./primitives";

export interface SetupWaits {
  waiting: Record<string, WaitingFor>;
  wait: (id: string, what: WaitingFor) => void;
  stop: (id: string) => void;
  touch: (id: string) => void;
}

/** The command that signs `h` in: its first signed-out account's, else its own login. */
function signInCommand(h: Harness): { command: string[]; env: [string, string][] } | null {
  const signIn = accountSignIn(h);
  const account = h.accounts?.find((a) => a.auth === "needs_login");
  if (signIn && account)
    return { command: signIn.command, env: isOwnLoginDir(account) ? [] : [[signIn.env, account.config_dir]] };
  return h.login_command?.length ? { command: h.login_command, env: [] } : null;
}

function CommandPopover({
  trigger,
  line,
  note,
  onDismiss,
}: {
  trigger: ReactNode;
  line: string;
  note: string;
  onDismiss: () => void;
}) {
  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          className="elevated z-[60] flex w-[320px] flex-col gap-2 p-3 rc-in"
        >
          <p className="text-callout text-fg-muted">{note}</p>
          <div className="flex items-center gap-2 rounded-md bg-fill-subtle py-1 pr-1 pl-2">
            <code className="selectable flex-1 truncate font-mono text-callout" title={line}>
              {line}
            </code>
            <CopyButton text={line} />
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function InstallAction({ harness, waits }: { harness: Harness; waits: SetupWaits }) {
  const hint = harness.install_hint;
  if (!hint) return <span className="text-caption text-fg-faint">See its website</span>;
  const words = installWords(hint);
  const copy = (
    <CommandPopover
      line={hint}
      onDismiss={() => waits.wait(harness.id, "install")}
      note="Run this in a terminal. RustCode notices the install when you come back."
      trigger={<Pill size="sm">Install</Pill>}
    />
  );
  if (!words || !canOpenTerminal()) return copy;
  const run = () =>
    void installInTerminal(words).then(
      () => waits.wait(harness.id, "install"),
      (error) => toast(`Could not open a terminal: ${errorText(error)}`, "error"),
    );
  return (
    <Tooltip label={hint}>
      <Pill size="sm" onClick={run}>
        Install
      </Pill>
    </Tooltip>
  );
}

function SignInAction({ harness, waits }: { harness: Harness; waits: SetupWaits }) {
  const signIn = signInCommand(harness);
  if (!signIn) return null;
  const line = [...signIn.env.map(([k, v]) => `${k}=${v}`), commandLine(signIn.command)].join(" ");
  if (!canOpenTerminal())
    return (
      <CommandPopover
        line={line}
        onDismiss={() => waits.wait(harness.id, "signin")}
        note="Run this in a terminal to sign in. RustCode never sees the credentials."
        trigger={
          <Pill size="sm" prominent>
            Sign in
          </Pill>
        }
      />
    );
  const run = () =>
    void openInTerminal(signIn.command, signIn.env).then(
      () => waits.wait(harness.id, "signin"),
      (error) => toast(`Could not open a terminal: ${errorText(error)}`, "error"),
    );
  return (
    <Pill size="sm" prominent onClick={run}>
      Sign in
    </Pill>
  );
}

function Dot({ stage }: { stage: HarnessStage }) {
  return (
    <span
      className={cx(
        "inline-block size-[7px] shrink-0 rounded-full rc-dot-in",
        stage === "ready" ? "bg-success" : stage === "install" ? "bg-fg-faint" : "bg-warning",
      )}
    />
  );
}

function SetupCard({ harness, stage, waits }: { harness: Harness; stage: HarnessStage; waits: SetupWaits }) {
  const key = harnessToggleKey(LOCAL_HOST, harness.id);
  const enabled = useHarnessToggles((state) => state.pending[key]?.value) ?? harness.enabled;
  const entry = useHarnessChecks((s) => s.byHarness[harness.id]);
  const checking = !!entry && "running" in entry;
  const waiting = waits.waiting[harness.id];
  const result = currentResult(harness, entry);
  const label =
    checking && entry && "running" in entry
      ? CHECK_STEP_LABEL[entry.running]
      : stage === "ready" && !verifiedReady(harness, result)
        ? "Installed"
        : stageLabel(harness, stage, waiting);
  const toggle = (on: boolean) => {
    waits.touch(harness.id);
    void setHarnessEnabled(harness.id, on).then((snap) => {
      if (on && snap && !useHarnessToggles.getState().pending[key]) void runHarnessCheck(harness.id);
    });
  };
  const failure = stage === "attention" ? (result?.state === "error" ? result.text : harness.error) : null;
  return (
    <div
      className={cx(
        "flex items-center gap-3 rounded-lg p-3 rc-row-in",
        stage === "ready" && enabled ? "bg-fill" : "bg-fill-subtle",
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill">
        <HarnessIcon id={harness.id} name={harness.name} size={16} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold text-callout">{harness.name}</span>
        <span className="flex items-center gap-1.5 text-caption text-fg-muted">
          {checking || waiting ? <Spinner size={10} /> : <Dot stage={stage} />}
          <span className="truncate" title={failure ?? label}>
            {label}
          </span>
        </span>
        {failure && <span className="selectable break-words text-caption text-warning">{failure}</span>}
      </span>
      {stage === "ready" ? (
        <Switch label={`Use ${harness.name}`} checked={enabled} onChange={toggle} />
      ) : (
        <span className="flex shrink-0 items-center gap-1">
          {(stage === "attention" || waiting) && (
            <Tooltip label={failure ?? "Check again"}>
              <button
                type="button"
                aria-label={`Check ${harness.name} again`}
                disabled={checking}
                onClick={() => void runHarnessCheck(harness.id)}
                className="inline-flex size-6 items-center justify-center rounded-full text-fg-muted enabled:hover:bg-fill enabled:hover:text-fg disabled:opacity-60"
              >
                <RefreshCw size={13} />
              </button>
            </Tooltip>
          )}
          {waiting && (
            <Pill size="sm" quiet onClick={() => waits.stop(harness.id)}>
              Stop waiting
            </Pill>
          )}
          {!waiting && stage === "install" && <InstallAction harness={harness} waits={waits} />}
          {!waiting && stage === "signin" && <SignInAction harness={harness} waits={waits} />}
        </span>
      )}
    </div>
  );
}

function Group({
  title,
  hint,
  list,
  stageOf,
  waits,
}: {
  title?: string;
  hint: string;
  list: Harness[];
  stageOf: (h: Harness) => HarnessStage;
  waits: SetupWaits;
}) {
  if (!list.length) return null;
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        {title && <h3 className="font-medium text-callout">{title}</h3>}
        <span className="text-caption text-fg-faint">{hint}</span>
      </div>
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,245px),1fr))]">
        {list.map((h) => (
          <SetupCard key={h.id} harness={h} stage={stageOf(h)} waits={waits} />
        ))}
      </div>
    </section>
  );
}

export function OnboardingHarnesses({
  groups,
  stageOf,
  waits,
}: {
  groups: OnboardingGroups;
  stageOf: (h: Harness) => HarnessStage;
  waits: SetupWaits;
}) {
  return (
    <div className="flex flex-col gap-4">
      <Group
        title="Installed"
        hint="Turn on to show in the model picker"
        list={groups.ready}
        stageOf={stageOf}
        waits={waits}
      />
      <Group
        title="Needs attention"
        hint="Sign in or retry the check"
        list={groups.pending}
        stageOf={stageOf}
        waits={waits}
      />
      {groups.install.length > 0 && (
        <details open={!groups.ready.length && !groups.pending.length}>
          <summary className="cursor-pointer py-1 text-callout text-fg-muted">
            {groups.ready.length || groups.pending.length
              ? "Install another agent"
              : "Choose an agent to install"}{" "}
            ({groups.install.length})
          </summary>
          <Group
            hint="Finish installation in your terminal"
            list={groups.install}
            stageOf={stageOf}
            waits={waits}
          />
        </details>
      )}
    </div>
  );
}

/** The cards' places while the engine answers. */
export function OnboardingHarnessesSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading"
      className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,245px),1fr))]"
    >
      {Array.from({ length: 6 }, (_, i) => (
        <Skeleton key={i} className="h-14 rounded-lg" />
      ))}
    </div>
  );
}
