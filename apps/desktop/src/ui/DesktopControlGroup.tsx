import { useEffect, useState } from "react";
import { obj } from "../acp/jsonrpc";
import { openDesktopControlSettings } from "../lib/nativeAccess";
import { errorText, request, toast } from "../state/store";
import { addBundleId } from "./computerUse";
import { Switch } from "./primitives";
import { Action, Group, Loading, Row, useEngineData } from "./settingsKit";

const KEY = "desktop-control";
/** How often the page looks again while a permission is still off. */
const RECHECK_MS = 2000;
const MAX_ACTIONS_CEILING = 10_000;

type Patch = {
  request_permissions?: boolean;
  max_actions_per_turn?: number;
  sensitive_apps?: string[];
  keep_screenshots?: boolean;
  background_only?: boolean;
  prefer_ardia?: boolean;
};

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function permissionText(granted: unknown): string {
  if (granted === true) return "Allowed";
  if (granted === false) return "Off";
  return "Unknown";
}

function openPane(permission: "accessibility" | "screen_recording") {
  openDesktopControlSettings(permission).catch((e: unknown) => toast(errorText(e), "error"));
}

/**
 * Settings › Voice & computer use › Desktop control: the switch for the
 * `computer_*` tools on this machine, and the macOS permissions they need
 * (Windows asks for none).
 */
export function DesktopControlGroup() {
  const { data, error, reload, setData } = useEngineData(
    "_rustcode/settings/get",
    (answer) => obj(obj(answer)?.values)?.[KEY] ?? null,
    { keys: [KEY] },
  );
  const [pending, setPending] = useState(false);
  const settings = obj(data);
  async function save(enabled: boolean, patch: Patch = {}) {
    setPending(true);
    try {
      const answer = await request("_rustcode/settings/set", {
        values: { [KEY]: { enabled, ...patch } },
      });
      setData(obj(obj(answer)?.values)?.[KEY] ?? null);
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      setPending(false);
    }
  }
  if (!settings)
    return (
      <Group title="Desktop control">
        <Loading error={error} onRetry={() => void reload()} />
      </Group>
    );
  const enabled = settings.enabled === true;
  const supported = settings.supported === true;
  const portal = settings.backend === "wayland-portal";
  const mac = settings.platform === "macos";
  const missing = mac && (settings.accessibility !== true || settings.screen_recording !== true);
  const executable = typeof settings.executable === "string" ? settings.executable : null;
  const listedAs = settings.hosted === true ? "RustCode" : executable;
  const watching = supported && enabled && missing;
  return (
    <Group
      title="Desktop control · Native apps"
      switchLabel="Desktop control"
      intro={
        portal
          ? "Read-only on Wayland. Approve each read and choose the window to share for each screenshot. No screen access is saved."
          : "Let agents see and use apps on this computer with their own cursor."
      }
      enabled={enabled}
      disabled={!supported}
      onEnabledChange={(value) => {
        if (!pending) void save(value, { request_permissions: value });
      }}
      footer={
        portal
          ? "Keyboard, pointer and app launching are unavailable. Turn desktop control off to stop sharing."
          : "Full access skips approval for ordinary background actions and opening HTTPS links. Other threads ask the first time they use an app. Password managers, system settings and apps you list always ask. Turn off Desktop control to end access."
      }
    >
      {!supported && (
        <Row
          title="Not available on this computer yet"
          subtitle={typeof settings.reason === "string" ? settings.reason : undefined}
        />
      )}
      {watching && <Recheck reload={reload} />}
      {supported && (
        <>
          {mac && (
            <>
              <PermissionRow
                title="Accessibility"
                subtitle="Needed to read apps and act on them."
                granted={settings.accessibility}
                enabled={enabled}
                onOpen={() => openPane("accessibility")}
              />
              <PermissionRow
                title="Screen Recording"
                subtitle="Needed for window screenshots."
                granted={settings.screen_recording}
                enabled={enabled}
                onOpen={() => openPane("screen_recording")}
              />
            </>
          )}
          {watching && (
            <Row
              title="Turn RustCode on in each list"
              subtitle={
                listedAs
                  ? `This page notices the change by itself. macOS lists it as ${listedAs}.`
                  : "This page notices the change by itself; no restart needed."
              }
            >
              <Action disabled={pending} onClick={() => void save(true, { request_permissions: true })}>
                Ask macOS
              </Action>
            </Row>
          )}
          {enabled && (
            <Limits
              settings={settings}
              mac={mac}
              pending={pending}
              save={(patch) => void save(enabled, patch)}
            />
          )}
        </>
      )}
    </Group>
  );
}

/** The per-turn action cap and the apps that ask on every action. */
function Limits({
  settings,
  mac,
  pending,
  save,
}: {
  settings: Record<string, unknown>;
  mac: boolean;
  pending: boolean;
  save: (patch: Patch) => void;
}) {
  const cap = typeof settings.max_actions_per_turn === "number" ? settings.max_actions_per_turn : 200;
  const apps = strings(settings.sensitive_apps);
  const keep = settings.keep_screenshots === true;
  const builtIn = strings(settings.built_in_sensitive_apps);
  const [capDraft, setCapDraft] = useState(String(cap));
  const [input, setInput] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const example = mac ? "com.example.Vault" : "vault.exe";
  useEffect(() => setCapDraft(String(cap)), [cap]);
  function commitCap() {
    const next = Number(capDraft);
    if (!Number.isInteger(next) || next < 1 || next > MAX_ACTIONS_CEILING) {
      setFailure(`Enter a whole number from 1 to ${MAX_ACTIONS_CEILING.toLocaleString()}.`);
      setCapDraft(String(cap));
      return;
    }
    setFailure(null);
    if (next !== cap) save({ max_actions_per_turn: next });
  }
  return (
    <>
      {typeof settings.background_only === "boolean" &&
        settings.backend !== "wayland-portal" &&
        settings.backend !== "hyprland" && (
          <Row
            title="Background only"
            subtitle="Keep your pointer and keyboard to yourself, even with Full access. Turn off to allow foreground requests."
          >
            <Switch
              label="Background only"
              checked={settings.background_only}
              disabled={pending}
              onChange={(on) => save({ background_only: on })}
            />
          </Row>
        )}
      {typeof settings.prefer_ardia === "boolean" && settings.backend !== "wayland-portal" && (
        <Row
          title="Prefer Ardia for signed-in browsing"
          subtitle="Ask Full access threads to use separate background tabs with your sign-ins on this computer. Requires Ardia’s Command Line plugin."
        >
          <Switch
            label="Prefer Ardia for signed-in browsing"
            checked={settings.prefer_ardia}
            disabled={pending}
            onChange={(on) => save({ prefer_ardia: on })}
          />
        </Row>
      )}
      <Row
        title="Actions per turn"
        subtitle="An agent stops after this many app actions until you send another message."
      >
        <input
          aria-label="Actions per turn"
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_ACTIONS_CEILING}
          className="w-24 rounded-lg bg-fill px-3 py-2 text-right text-body text-fg"
          value={capDraft}
          disabled={pending}
          onChange={(event) => setCapDraft(event.target.value)}
          onBlur={commitCap}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitCap();
          }}
        />
      </Row>
      <Row
        title="Keep screenshots"
        subtitle="Save each window screenshot an agent takes in the thread's folder, next to its action record."
      >
        <Switch
          label="Keep screenshots"
          checked={keep}
          disabled={pending}
          onChange={(on) => save({ keep_screenshots: on })}
        />
      </Row>
      <Row
        title="Always ask in these apps"
        subtitle={
          builtIn.length > 0
            ? `Every action asks you. Always asked, built in: ${builtIn.join(", ")}.`
            : "Every action in a listed app asks you, even when the thread allowed it."
        }
        stacked
      >
        <div className="flex w-full flex-col gap-2">
          {apps.map((app) => (
            <div key={app} className="flex items-center justify-between gap-2">
              <span className="break-all text-body text-fg">{app}</span>
              <Action
                disabled={pending}
                onClick={() => save({ sensitive_apps: apps.filter((other) => other !== app) })}
              >
                Remove <span className="sr-only">{app}</span>
              </Action>
            </div>
          ))}
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const next = addBundleId(apps, input);
              if (!next) {
                setFailure(
                  mac
                    ? `Enter a bundle id not listed yet, such as ${example}.`
                    : `Enter an app's file name not listed yet, such as ${example}.`,
                );
                return;
              }
              setFailure(null);
              save({ sensitive_apps: next });
              setInput("");
            }}
          >
            <input
              aria-label={mac ? "App bundle id" : "App file name"}
              className="min-w-0 flex-1 rounded-lg bg-fill px-3 py-2 text-body text-fg"
              placeholder={example}
              value={input}
              disabled={pending}
              onChange={(event) => setInput(event.target.value)}
            />
            <Action type="submit" disabled={pending || !input.trim()}>
              Add
            </Action>
          </form>
        </div>
      </Row>
      {failure && (
        <div role="alert" className="px-4 py-3 text-danger text-caption">
          {failure}
        </div>
      )}
    </>
  );
}

function PermissionRow({
  title,
  subtitle,
  granted,
  enabled,
  onOpen,
}: {
  title: string;
  subtitle: string;
  granted: unknown;
  enabled: boolean;
  onOpen: () => void;
}) {
  return (
    <Row title={title} subtitle={`${subtitle} ${permissionText(granted)}.`}>
      {enabled && granted !== true && <Action onClick={onOpen}>Open System Settings</Action>}
    </Row>
  );
}

/** Reads the status again every few seconds while a permission is off. */
function Recheck({ reload }: { reload: () => Promise<unknown> }) {
  useEffect(() => {
    const timer = window.setInterval(() => void reload(), RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return null;
}
