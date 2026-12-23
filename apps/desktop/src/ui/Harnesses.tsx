import { repeatedModelNames } from "./modelDuplicates";
// Harness cards and the default-harness form, shared by first-run
// onboarding and Settings › Harnesses (docs/harnesses.md). RustCode never
// signs in for a harness: "Sign in" shows the harness's own login command.

import { Popover } from "radix-ui";
import { type ReactNode, useEffect, useMemo, useReducer, useState } from "react";
import {
  effortLabel,
  type Harness,
  type HarnessAccount,
  type HarnessSnapshot,
  modelName,
} from "../acp/types";
import { canOpenTerminal, openInTerminal } from "../lib/native";
import {
  addRowOpen,
  anyWaiting,
  initialAccountsSignIn,
  transitionAccountsSignIn,
} from "../state/accountSignIn";
import {
  accountLoginCommand,
  accountSignIn,
  capabilityRows,
  commandLine,
  concreteModels,
  defaultEffort,
  firstModel,
  groupHarnesses,
  harnessStatus,
  listedModel,
  normalizeDefault,
  orderHarnesses,
  pickerStatus,
  selectOption,
  validateDefault,
} from "../state/harness";
import { buildHarnessChange } from "../state/harnessAdvanced";
import { harnessMatches } from "../state/harnessCatalog";
import { CHECK_STEP_LABEL, currentResult, resultTone } from "../state/harnessCheck";
import { forgetHarnessCheck, runHarnessCheck, useHarnessChecks } from "../state/harnessChecks";
import { type HarnessForm, hasFormErrors, validateHarnessForm } from "../state/harnessForm";
import { harnessToggleKey, useHarnessToggles } from "../state/harnessToggles";
import { accountToSignIn } from "../state/logins";
import {
  accountSlug,
  addHarnessAccount,
  askConfirm,
  checkHarnessAccounts,
  ensureHarnessModels,
  errorText,
  type NewThreadChoice,
  removeHarness,
  removeHarnessAccount,
  setHarnessAdvanced,
  setHarnessEnabled,
  useApp,
} from "../state/store";
import { LOCAL_HOST } from "../state/threadKeys";
import { HarnessCommandFields } from "./AddHarness";
import { CopyButton } from "./CopyButton";
import { Fold } from "./Fold";
import { HarnessCards } from "./HarnessCards";
import { HarnessIcon } from "./HarnessIcon";
import { Check, ChevronRight, Minus, Plus, RefreshCw } from "./icons";
import { modelDisplayName, modelProviderOf } from "./ModelPicker";
import { cx, noTextHelpers, Spinner, Switch, Tooltip } from "./primitives";
import { Action, Chip, Choice, ErrorDetails, PathText, Select, type SelectOption } from "./settingsKit";

function StatusDot({ tone }: { tone: "ok" | "warn" | "off" }) {
  return (
    <span
      className={cx(
        "inline-block size-[7px] shrink-0 rounded-full",
        tone === "ok" ? "bg-success" : tone === "warn" ? "bg-warning" : "bg-fg-faint",
      )}
    />
  );
}

function SignIn({ harness }: { harness: Harness }) {
  const command = harness.login_command;
  if (!command?.length) return null;
  const line = commandLine(command);
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Action prominent={harness.auth === "needs_login"} disabled={!harness.installed}>
          Sign in
        </Action>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          className="elevated z-[60] flex w-[340px] flex-col gap-2 p-3"
        >
          <p className="text-callout text-fg-muted">
            Run this in a terminal to sign in. RustCode never sees the credentials.
          </p>
          <div className="flex items-center gap-2 rounded-md bg-fill-subtle py-1 pr-1 pl-2">
            <code className="selectable min-w-0 flex-1 break-all font-mono text-callout" title={line}>
              {line}
            </code>
            <CopyButton text={line} />
          </div>
          {canOpenTerminal() && (
            <Action onClick={() => void openInTerminal(command)} className="self-start">
              Open in Terminal
            </Action>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Whether the account is the harness's own login (`~/.claude`, `~/.codex`),
 * which runs with no `CLAUDE_CONFIG_DIR`/`CODEX_HOME` at all: macOS keys
 * Claude Code's Keychain item on the variable, so setting one would look signed
 * out. The engine decides it on the resolved path, so an account written as an
 * absolute path is still the own login.
 */
export function isOwnLoginDir(account: Pick<HarnessAccount, "own_dir">): boolean {
  return account.own_dir === true;
}

/** What the engine last read about an account's sign-in. */
function accountStatus(account: HarnessAccount): string {
  if (account.auth === "ok") return "Signed in";
  // A look found no credentials file, Keychain item or status command behind it.
  if (account.auth === "needs_login") return "Not signed in";
  // The harness could not say: Check looked and got no answer.
  return "Unknown";
}

/** Signs the account in: the harness's own command, under the account's own directory. */
function signAccountIn(
  harness: Pick<Harness, "account_env" | "account_login_command">,
  account: Pick<HarnessAccount, "config_dir" | "own_dir">,
): Promise<boolean> {
  const signIn = accountSignIn(harness);
  if (!signIn) return Promise.resolve(false);
  return openInTerminal(signIn.command, isOwnLoginDir(account) ? [] : [[signIn.env, account.config_dir]]);
}

/**
 * A harness's named logins: each its own config directory, added and removed
 * by hand (`docs/harnesses.md`). RustCode never reads or copies their tokens;
 * "Sign in" is the harness's own login command, run in a terminal.
 */
export function AccountsList({ harness }: { harness: Harness }) {
  const accounts = harness.accounts ?? [];
  const discovered = harness.discovered_accounts ?? [];
  // Threads the list already knows about: no request, just a count for the
  // remove dialog.
  const [name, setName] = useState("");
  // The add row and each account's sign-in (`state/accountSignIn.ts`).
  const [state, dispatch] = useReducer(transitionAccountsSignIn, initialAccountsSignIn);
  const busy = state.add.phase === "adding";
  const waiting = anyWaiting(state);
  // The sign-in of each account is read when the page opens, when the window
  // regains focus and by Check (`useAutoDetect`), so a row never waits to be asked.
  // While any row waits, the list asks again every three seconds; each wait
  // ends on its own five-minute deadline while this section is mounted.
  useEffect(() => {
    if (!waiting) return;
    // A read still on its way is not asked again: an engine that is slow would pile them up.
    let reading = false;
    const timer = setInterval(() => {
      dispatch({ type: "timedOut", now: Date.now() });
      if (reading) return;
      reading = true;
      void checkHarnessAccounts(false).then((snapshot) => {
        reading = false;
        const ids =
          snapshot?.harnesses
            .find((h) => h.id === harness.id)
            ?.accounts?.filter((a) => a.auth === "ok")
            .map((a) => a.id) ?? [];
        dispatch({ type: "signedIn", ids });
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [waiting, harness.id]);
  const signIn = async (account: HarnessAccount) => {
    await signAccountIn(harness, account);
    dispatch({ type: "startSignIn", id: account.id, now: Date.now() });
  };
  const add = async () => {
    const id = accountSlug(name);
    if (!id || busy) return;
    dispatch({ type: "startAdd", kind: "named" });
    const snapshot = await addHarnessAccount(harness.id, id, name.trim());
    if (!snapshot) {
      dispatch({ type: "addFailed" });
      return;
    }
    dispatch({ type: "added" });
    setName("");
    const added = snapshot.harnesses.find((h) => h.id === harness.id)?.accounts?.find((a) => a.id === id);
    if (!added) return;
    if (canOpenTerminal()) await signIn(added);
    else dispatch({ type: "noTerminal", id });
  };
  const addFound = async (configDir: string, suggested: string) => {
    const id = accountSlug(suggested) || accountSlug(configDir.replace(/^.*[./]/, "")) || "account";
    dispatch({ type: "startAdd", kind: "found" });
    await addHarnessAccount(harness.id, id, suggested, configDir);
    // `accounts/add` answers without probing, so its row alone reads `unknown`:
    // ask what the account's sign-in is before opening a Terminal for it.
    const checked = await checkHarnessAccounts(false);
    dispatch({ type: "added" });
    const added = accountToSignIn(checked, harness.id, configDir);
    if (added && canOpenTerminal()) await signIn(added);
  };
  const remove = (account: HarnessAccount) => {
    askConfirm({
      title: `Remove the account “${account.name}”?`,
      message: `Your sign-in and conversations stay in ${account.config_dir}. You can still read past threads. Choose another account to continue them.`,
      action: "Remove account",
      destructive: true,
      run: () => void removeHarnessAccount(harness.id, account.id),
    });
  };
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <SectionLabel>Accounts</SectionLabel>
          {harness.id === "codex" && (
            <span className="text-caption text-fg-faint">Each has its own Codex settings</span>
          )}
        </div>
        {!addRowOpen(state.add) && (
          <button
            type="button"
            onClick={() => dispatch({ type: "openAdd" })}
            className="flex items-center gap-1 rounded-full px-2 py-0.5 text-caption text-accent hover:bg-fill"
          >
            <Plus size={12} />
            Add account
          </button>
        )}
      </div>
      {accounts.length ? (
        <ul className="rule-rows overflow-hidden rounded-lg bg-fill-subtle">
          {accounts.map((account) => (
            <li key={account.id} className="flex flex-col gap-1.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-20 flex-1 break-all text-body">{account.name}</span>
                {state.accounts[account.id]?.phase === "waiting" ? (
                  <span className="flex shrink-0 items-center gap-1 text-caption text-fg-muted">
                    <Spinner size={10} />
                    Waiting for sign-in…
                  </span>
                ) : state.accounts[account.id]?.phase === "gaveUp" || account.auth === "needs_login" ? (
                  <Chip tone="warn">Not signed in</Chip>
                ) : account.auth === "ok" ? (
                  <Chip tone="ok">Signed in</Chip>
                ) : (
                  <Chip>{accountStatus(account)}</Chip>
                )}
                {account.auth !== "ok" &&
                  state.accounts[account.id]?.phase !== "waiting" &&
                  accountSignIn(harness) && (
                    <Tooltip label={canOpenTerminal() ? undefined : "Only the app can open Terminal"}>
                      <span>
                        <Action
                          size="sm"
                          disabled={!canOpenTerminal() || busy}
                          onClick={() => void signIn(account)}
                        >
                          Sign in
                        </Action>
                      </span>
                    </Tooltip>
                  )}
                <Tooltip label="Remove from RustCode; the directory stays">
                  <button
                    type="button"
                    aria-label={`Remove the ${account.name} account`}
                    onClick={() => remove(account)}
                    className="rounded-full px-2 py-0.5 text-caption text-fg-muted hover:bg-fill hover:text-danger"
                  >
                    Remove
                  </button>
                </Tooltip>
              </div>
              {account.auth !== "ok" && accountSignIn(harness) && (
                <div className="flex items-center gap-2 rounded-md bg-fill py-1 pr-1 pl-2">
                  <code
                    className="selectable flex-1 truncate font-mono text-caption text-fg-muted"
                    title={accountLoginCommand(harness, account)}
                  >
                    {accountLoginCommand(harness, account)}
                  </code>
                  <CopyButton text={accountLoginCommand(harness, account)} />
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-caption text-fg-muted">
          Uses {harness.name}'s own sign-in. Add an account to switch subscriptions.
        </p>
      )}
      {addRowOpen(state.add) && (
        <div className="flex items-center gap-1.5">
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void add();
              if (e.key === "Escape") dispatch({ type: "closeAdd" });
            }}
            placeholder="Name, e.g. Work"
            aria-label="Account name"
            {...noTextHelpers}
            className="h-7 min-w-0 flex-1 rounded-md bg-fill px-2 text-callout outline-none focus:bg-fill-strong"
          />
          <Action size="sm" onClick={() => void add()} disabled={busy || !accountSlug(name)}>
            Add and sign in
          </Action>
          <Action size="sm" quiet onClick={() => dispatch({ type: "closeAdd" })}>
            Cancel
          </Action>
        </div>
      )}
      {discovered.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded-lg bg-fill-subtle px-3 py-2">
          <span className="text-caption text-fg-muted">Found on this computer</span>
          {discovered.map((found) => (
            <div key={found.config_dir} className="flex items-center gap-2">
              <PathText path={found.config_dir} className="flex-1 text-caption text-fg-muted" />
              <span className="shrink-0 text-caption text-fg-muted">{found.suggested_name}</span>
              <Action
                size="sm"
                quiet
                disabled={busy}
                onClick={() => void addFound(found.config_dir, found.suggested_name)}
              >
                Add
              </Action>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Detects every harness again when the page opens and whenever the window
 * regains focus, with each account's sign-in read, so Check is rarely needed.
 * It does not start a harness: listing models is Check's.
 */
let lastAutoDetect = 0;
let autoDetectPending = false;

export function useAutoDetect() {
  useEffect(() => {
    const detect = () => {
      // A focus that follows a focus within seconds asks nothing new.
      if (autoDetectPending || Date.now() - lastAutoDetect < 30_000) return;
      lastAutoDetect = Date.now();
      autoDetectPending = true;
      const ids = useApp.getState().harnesses?.harnesses.map((h) => h.id) ?? [];
      checkHarnessAccounts(false, ids, false)
        .catch(() => undefined)
        .finally(() => {
          autoDetectPending = false;
        });
    };
    detect();
    window.addEventListener("focus", detect);
    return () => window.removeEventListener("focus", detect);
  }, []);
}

function HarnessAdvanced({ harness, onClose }: { harness: Harness; onClose: () => void }) {
  const [form, setForm] = useState<HarnessForm>(() => ({
    name: harness.name,
    executable: harness.command[0] ?? "",
    args: harness.command.slice(1),
    env: (harness.env_names ?? []).map((name) => ({ name, value: "" })),
  }));
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const errors = validateHarnessForm(form);
  const change = buildHarnessChange(harness, form, harness.env_names ?? []);
  const dirty = Object.keys(change).length > 1;
  const save = async () => {
    if (busy || hasFormErrors(errors)) return;
    setBusy(true);
    setFailure(null);
    try {
      await setHarnessAdvanced(change);
      forgetHarnessCheck(harness.id);
      onClose();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-3 text-callout"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        <div className="text-caption text-fg-muted">
          Command runs directly, with one argument per row. Saved environment values stay masked; type to
          replace one, or remove its row to clear it.
        </div>
        {harness.default_command && (
          <Action
            quiet
            onClick={() =>
              setForm((f) => ({
                ...f,
                executable: harness.default_command![0]!,
                args: harness.default_command!.slice(1),
              }))
            }
          >
            Reset to default
          </Action>
        )}
        <HarnessCommandFields
          form={form}
          patch={(patch) => setForm((f) => ({ ...f, ...patch }))}
          shown={errors}
          saved={form.env.flatMap((row, i) => (harness.env_names?.includes(row.name) ? [i] : []))}
        />
        {failure && (
          <p role="alert" className="whitespace-pre-wrap text-caption text-warning">
            {failure}
          </p>
        )}
        <div className="flex gap-2">
          <Action type="submit" prominent disabled={!dirty || busy || hasFormErrors(errors)}>
            {busy ? "Saving…" : "Save"}
          </Action>
          <Action type="button" quiet onClick={onClose}>
            Cancel
          </Action>
        </div>
      </fieldset>
    </form>
  );
}

function HarnessCard({ harness, hide }: { harness: Harness; hide: ReactNode }) {
  const key = harnessToggleKey(LOCAL_HOST, harness.id);
  const enabled = useHarnessToggles((state) => state.pending[key]?.value) ?? harness.enabled;
  const entry = useHarnessChecks((s) => s.byHarness[harness.id]);
  const checking = !!entry && "running" in entry;
  const result = currentResult(harness, entry);
  const check = () => void runHarnessCheck(harness.id);
  // After a Check the status line says where it ended; before one, what the engine detected.
  const status =
    entry && "running" in entry
      ? { tone: "off" as const, label: CHECK_STEP_LABEL[entry.running] }
      : result
        ? { tone: resultTone(result), label: result.state === "error" ? "Error" : result.text }
        : harnessStatus(harness);
  const local = harness.builtin;
  // RustCode turns off only once another harness starts new threads: the engine refuses otherwise.
  const isDefault = useApp((s) => s.harnesses?.default.harness === harness.id);
  const pinned = local && isDefault && harness.enabled;
  // The engine says which harnesses are standard; only a hand-added one can go.
  const custom = !local && !harness.known;
  // Sign in stays out of the way once the harness is known to be signed in.
  // A harness with named accounts signs in per account, in the Accounts list;
  // its own sign-in button would be the wrong one.
  const signIn =
    !local &&
    harness.installed &&
    harness.auth !== "ok" &&
    result?.state !== "ready" &&
    !harness.accounts?.length;
  const accounts = harness.accounts ?? [];
  const hasAccounts = !!accountSignIn(harness) || accounts.length > 0;
  // An account waiting for its sign-in opens the card: that is the next thing to do on it.
  const [open, setOpen] = useState(() => accounts.some((a) => a.auth === "needs_login"));
  const [editing, setEditing] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const signedInCount = accounts.filter((a) => a.auth === "ok").length;
  const anyNeedsLogin = accounts.some((a) => a.auth === "needs_login");
  const statusLine = [status.label, local ? "optional · standalone TUI and local models" : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <article aria-label={harness.name} className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 has-[button[aria-expanded]:hover]:bg-fill-subtle has-[button[aria-expanded]:focus-visible]:bg-fill-subtle">
        <button
          type="button"
          aria-description={statusLine}
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${harness.name} settings`}
          onClick={() => setOpen(!open)}
          className="-ml-4 flex min-w-0 flex-1 basis-40 items-center gap-3 py-3 pl-4 text-left"
        >
          <ChevronRight
            size={14}
            aria-hidden
            className={cx("shrink-0 text-fg-muted motion-safe:transition-transform", open && "rotate-90")}
          />
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-fill">
            <HarnessIcon id={harness.id} name={harness.name} size={18} />
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 font-semibold text-body [overflow-wrap:anywhere]">
              <span>{harness.name}</span>
              {accounts.length > 0 && (
                <span
                  className={cx(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-normal text-caption",
                    anyNeedsLogin ? "bg-warning/15 text-warning" : "bg-fill text-fg-muted",
                  )}
                >
                  {anyNeedsLogin
                    ? `${signedInCount}/${accounts.length} signed in`
                    : `${accounts.length} ${accounts.length === 1 ? "login" : "logins"}`}
                </span>
              )}
            </span>
            <span className="flex items-baseline gap-1.5 text-caption text-fg-muted [overflow-wrap:anywhere]">
              <StatusDot tone={status.tone} />
              {statusLine}
            </span>
          </span>
        </button>
        <div className="ml-auto flex items-center gap-2 py-2">
          {signIn && <SignIn harness={harness} />}
          <Tooltip
            label={
              !harness.installed
                ? "Install it first"
                : pinned
                  ? "Choose another default harness first"
                  : undefined
            }
          >
            <span className="flex">
              <Switch
                label={`Use ${harness.name}`}
                checked={enabled}
                disabled={!harness.installed || pinned}
                onChange={(v) =>
                  void setHarnessEnabled(harness.id, v).then((snap) => {
                    if (v && snap && !useHarnessToggles.getState().pending[key]) check();
                  })
                }
              />
            </span>
          </Tooltip>
        </div>
      </div>
      {(result ? result.state === "error" : harness.error) && !checking && (
        <ErrorDetails
          className="px-4 pb-3 text-warning"
          summary={`${harness.name} could not be checked.`}
          detail={result ? result.text : harness.error}
        />
      )}
      <Fold open={open}>
        <div className="rule-t flex min-w-0 flex-col gap-3 px-4 py-3">
          {!harness.installed && harness.install_hint && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="shrink-0 text-caption text-fg-muted">Install</span>
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-fill-subtle py-1 pr-1 pl-2">
                <code
                  className="selectable min-w-0 flex-1 break-all font-mono text-callout"
                  title={harness.install_hint}
                >
                  {harness.install_hint}
                </code>
                <CopyButton text={harness.install_hint} label="Copy install command" iconOnly />
              </div>
            </div>
          )}
          {editing && (
            <HarnessAdvanced
              key={JSON.stringify([harness.command, harness.env_names])}
              harness={harness}
              onClose={() => setEditing(false)}
            />
          )}
          {hasAccounts && <AccountsList harness={harness} />}
          <div className="flex flex-wrap items-center gap-1.5">
            {!local && (
              <Tooltip label={checking ? "Checking…" : "Check: runs it and lists its models"}>
                <button
                  type="button"
                  aria-label={`Check ${harness.name}`}
                  onClick={check}
                  disabled={checking}
                  className="inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-callout text-fg-muted enabled:hover:bg-fill enabled:hover:text-fg disabled:opacity-40"
                >
                  {checking ? <Spinner size={12} /> : <RefreshCw size={14} />}
                  <span>{checking ? "Checking…" : "Check"}</span>
                </button>
              </Tooltip>
            )}
            {!local && !editing && (
              <Action
                size="sm"
                quiet
                aria-label={`Edit ${harness.name} command and environment`}
                onClick={() => setEditing(true)}
              >
                Edit command
              </Action>
            )}
            {hide}
            {custom && (
              <button
                type="button"
                onClick={() =>
                  askConfirm({
                    title: `Remove “${harness.name}”?`,
                    message:
                      "This removes the harness configuration from this machine. The executable stays installed. To keep the settings, turn the harness off instead.",
                    action: "Remove harness",
                    destructive: true,
                    run: () => void removeHarness(harness.id),
                  })
                }
                className="rounded-full px-2 py-1 text-callout text-danger hover:bg-fill"
              >
                Remove harness
              </button>
            )}
            <button
              type="button"
              aria-expanded={showDetails}
              onClick={() => setShowDetails(!showDetails)}
              className="ms-auto inline-flex items-center gap-1 rounded-full px-2 py-1 text-caption text-fg-muted hover:bg-fill hover:text-fg"
            >
              <ChevronRight
                size={14}
                aria-hidden
                className={cx("shrink-0 motion-safe:transition-transform", showDetails && "rotate-90")}
              />
              <span>Details</span>
            </button>
          </div>
          <Fold open={showDetails}>
            <section className="flex flex-col gap-2 rounded-lg bg-fill-subtle p-3">
              {!local && harness.command.length > 0 && (
                <div className="flex items-center gap-2 text-caption">
                  <span className="w-20 shrink-0 text-fg-muted">Runs</span>
                  <code
                    className="selectable truncate font-mono text-fg"
                    title={commandLine(harness.command)}
                  >
                    {commandLine(harness.command)}
                  </code>
                </div>
              )}
              {!local && !!harness.env_names?.length && (
                <div className="flex items-center gap-2 text-caption">
                  <span className="w-20 shrink-0 text-fg-muted">Environment</span>
                  <span className="selectable truncate text-fg" title={harness.env_names.join(", ")}>
                    {harness.env_names.join(", ")}
                  </span>
                </div>
              )}
              <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-x-4 gap-y-1">
                {capabilityRows(harness.capabilities).map((row) => (
                  <li
                    key={row.key}
                    className={cx("flex items-start gap-1.5 text-caption", !row.available && "text-fg-faint")}
                  >
                    {row.available ? (
                      <Check size={12} className="mt-px text-success" />
                    ) : (
                      <Minus size={12} className="mt-px" />
                    )}
                    <span>
                      {row.label}
                      {row.detail && <span className="block text-fg-muted">{row.detail}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              {!local && (
                <p className="text-caption text-fg-muted">
                  Runs with its own tools and permission rules; RustCode's sandbox does not apply.
                </p>
              )}
            </section>
          </Fold>
        </div>
      </Fold>
    </article>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <span className="font-medium text-caption text-fg-muted">{children}</span>;
}

export function HarnessList({ snapshot, query = "" }: { snapshot: HarnessSnapshot; query?: string }) {
  // The agents RustCode ships with, then the ones the user added by hand.
  const matches = snapshot.harnesses.filter((h) => harnessMatches(h, query));
  if (!matches.length)
    return <p className="px-4 py-3 text-callout text-fg-muted">No harness matches “{query}”.</p>;
  return (
    <HarnessCards harnesses={matches}>
      {(visible, hide) => {
        const { standard, custom } = groupHarnesses(visible);
        return (
          <>
            {standard.map((h) => (
              <HarnessCard key={h.id} harness={h} hide={hide(h)} />
            ))}
            {custom.length > 0 && (
              <div className="flex flex-wrap items-baseline gap-x-2 bg-fill-subtle px-4 py-2">
                <span className="font-medium text-caption text-fg-muted">Added by you</span>
                <span className="text-caption text-fg-muted">
                  Local ACP commands, also <code className="font-mono">[[harnesses]]</code> in config.toml
                </span>
              </div>
            )}
            {custom.map((h) => (
              <HarnessCard key={h.id} harness={h} hide={hide(h)} />
            ))}
          </>
        );
      }}
    </HarnessCards>
  );
}

function SelectRow({
  label,
  ...select
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <span className="text-body">{label}</span>
      <Select label={label} {...select} />
    </div>
  );
}

/** Default harness, model and effort for new threads. */
export function DefaultsForm({
  snapshot,
  value,
  onChange,
  choices,
}: {
  snapshot: HarnessSnapshot;
  value: NewThreadChoice;
  onChange: (v: NewThreadChoice) => void;
  /** The harnesses to offer; every one, with why it cannot run, when absent. */
  choices?: Harness[];
}) {
  const threads = useApp((s) => s.threads);
  const harness = snapshot.harnesses.find((h) => h.id === value.harness);
  const [listing, setListing] = useState(false);
  // An external harness lists its models once asked; ask as soon as it is picked.
  useEffect(() => {
    if (!harness || harness.builtin || harness.models.length || !harness.installed) return;
    let live = true;
    setListing(true);
    void ensureHarnessModels(harness.id).finally(() => live && setListing(false));
    return () => {
      live = false;
    };
  }, [harness]);
  // The built-in harness lists its models through a thread's config options.
  const known = useMemo(
    () => Object.values(threads).find((t) => t.configOptions.length)?.configOptions ?? [],
    [threads],
  );
  const models = harness?.models.length
    ? concreteModels(harness.id, harness.models)
    : harness?.builtin
      ? (selectOption(known, "model")?.choices ?? []).map((c) => ({
          id: c.value,
          name: c.name,
          efforts: selectOption(known, "effort")?.choices.map((e) => e.value) ?? [],
        }))
      : [];
  const modelChoices = models.map((m) => ({ value: m.id, name: m.name }));
  const duplicates = repeatedModelNames(modelChoices);
  const model = listedModel(value.harness, models, value.model) ?? firstModel(value.harness, models);
  const efforts = model?.efforts ?? [];
  const effort =
    value.effort && efforts.includes(value.effort) ? value.effort : defaultEffort(model, efforts);
  const effortOptions = efforts.map((e) => ({ value: e, label: effortLabel(e) }));
  const problem = validateDefault(snapshot, value);
  const set = (next: Partial<NewThreadChoice>) => {
    const merged = { ...value, model: model?.id ?? value.model, ...next };
    onChange(harness?.models.length || next.harness ? normalizeDefault(snapshot, merged) : merged);
  };
  return (
    <div className="flex flex-col">
      <div className="rule-rows">
        <SelectRow
          label="Harness"
          value={value.harness}
          onChange={(harnessId) => set({ harness: harnessId, model: null, effort: null })}
          options={orderHarnesses(choices ?? snapshot.harnesses).map((h) => {
            const reason = pickerStatus(h);
            const name = h.builtin ? `${h.name} (local)` : h.name;
            return { value: h.id, label: name, detail: reason, disabled: !!reason };
          })}
        />
        <SelectRow
          label="Model"
          value={model?.id ?? ""}
          disabled={!models.length}
          onChange={(model) => set({ model })}
          options={
            models.length
              ? modelChoices.map((choice) => {
                  const name = modelDisplayName(choice);
                  return {
                    value: choice.value,
                    label: duplicates.has(name.toLowerCase())
                      ? `${name} · ${modelProviderOf(choice.value) ?? choice.value}`
                      : name,
                  };
                })
              : [
                  {
                    value: "",
                    label: listing
                      ? "Loading models…"
                      : (value.model !== "default" && modelName(value.model ?? undefined)) ||
                        "Managed by harness",
                  },
                ]
          }
        />
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <span className="text-body">
            Effort
            {model && "efforts_unknown" in model && !!model.efforts_unknown && efforts.length > 0 && (
              <span className="block text-caption text-fg-muted">
                Model and provider decide which levels apply.
              </span>
            )}
          </span>
          {harness && !harness.capabilities.effort ? (
            <span className="text-callout text-fg-muted">{harness.name} has no effort setting</span>
          ) : efforts.length > 0 && efforts.length <= 4 ? (
            // Two to four efforts are all named at once, so the choice reads without a menu.
            <Choice
              label="Effort"
              value={effort ?? ""}
              onChange={(effort) => set({ effort })}
              options={effortOptions}
            />
          ) : efforts.length ? (
            <Select
              label="Effort"
              value={effort ?? ""}
              onChange={(effort) => set({ effort })}
              options={effortOptions}
            />
          ) : (
            <span className="text-callout text-fg-muted">Managed by model</span>
          )}
        </div>
      </div>
      {problem && <p className="mt-2 px-3 text-caption text-warning sm:px-4">{problem}</p>}
    </div>
  );
}
