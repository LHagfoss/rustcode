import { useVirtualizer } from "@tanstack/react-virtual";
import { setTabMovesFocus, tabMovesFocus } from "../lib/focusModality";
import { appPlatform, currentPlatform } from "../lib/platform";
import { ComputerUseGroup } from "./ComputerUseGroup";
import { DesktopControlGroup } from "./DesktopControlGroup";
import { ProjectGenerators } from "./ProjectGenerators";
import { ProjectMemory } from "./ProjectMemory";
import { findSetting, SettingsSubpages } from "./SettingsSubpages";
import { TextGeneration } from "./TextGeneration";
import { VoiceGroup } from "./VoiceGroup";

// Settings, a full panel inside the window: the shell stays mounted behind it,
// hidden and inert, so closing Settings shows the thread exactly where it was.
// A grouped nav on the left searches every row's title and keywords
// (settingsIndex.ts) and shows one page at a time beside it; picking a result
// opens its page and lights the row. After SettingsView.swift.
// Server-backed pages (Harnesses, Connections, Capabilities, Appearance's
// themes, Usage, Statistics) read and write through `_rustcode/*` requests.
// Diagnostics (DiagnosticsPage.tsx) asks the shell about the server itself.

import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Json, type JsonObject, obj } from "../acp/jsonrpc";
import { CHAT_WIDTH_LABEL, type ChatWidth } from "../lib/chatWidth";
import {
  CRASH_REPORTS_DEFAULT,
  crashReportsEnabled,
  setCrashReportsEnabled,
  subscribeCrashReports,
} from "../lib/crashReport";
import { HAPTICS_DEFAULT, haptic, hapticsEnabled, setHaptics } from "../lib/haptics";
import { LINK_PREVIEWS_DEFAULT, linkPreviewsEnabled, setLinkPreviews } from "../lib/links";
import { pickFolder } from "../lib/native";
import { NEXT_PROMPT_DEFAULT, nextPromptEnabled, setNextPrompt } from "../lib/nextPrompt";
import { NOTIFY_SOUND_TONES, type NotifySoundTone, playNotificationSound } from "../lib/notifySound";
import {
  AUTO_COMPACT_DEFAULT_THRESHOLD,
  AUTO_COMPACT_MODES,
  parseAutoCompactMode,
} from "../state/autoCompact";
import { validateDefault } from "../state/harness";
import { runAllHarnessChecks, useHarnessChecks } from "../state/harnessChecks";
import { RECAP_MINUTE_OPTIONS, recapMinutesLabel } from "../state/recap";
import {
  useLoadScopeSettings,
  useProjectScope,
  useScope,
  useScopedDefaultHarness,
  useScopedSetting,
  useSettingsSave,
} from "../state/settingsScope";
import {
  errorText,
  type NewThreadChoice,
  openSettingAt,
  openSettings,
  request,
  SETTINGS_DEFAULTS,
  type SettingsSection,
  setChatRecaps,
  setChatWidth,
  setDefaultCwd,
  setNotificationSound,
  setNotificationSoundTone,
  setNotificationSoundVolume,
  setNotificationsBackgroundOnly,
  setRecapMinutes,
  setShowToolCalls,
  setSmartUi,
  setSystemNotifications,
  settingLanded,
  useApp,
} from "../state/store";
import { ConfigIssueNotice } from "./ConfigIssueNotice";
import { AddHarnessPanel } from "./HarnessCatalog";
import {
  ArrowLeft,
  Blocks,
  BookOpen,
  ChartColumn,
  Check,
  Gauge,
  Settings as Gear,
  Info,
  Keyboard,
  KeyRound,
  Laptop,
  Layers,
  MessageSquare,
  Mic,
  Network,
  Palette,
  Plug,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Stethoscope,
  X,
} from "./icons";
import { HEADER_HEIGHT, SidebarCluster } from "./MainHeader";
import { RestartToApply } from "./RestartToApply";
import { AboutPage, STATUS_READ_MS } from "./SettingsAbout";
import { AppearancePage } from "./SettingsAppearance";
import { ConnectionsPage } from "./SettingsConnections";
import { OrchestrationPage } from "./SettingsOrchestration";
import { useLightsInset } from "./Titlebar";
import { onTitleRowDoubleClick, windowControlsInset } from "./WindowControls";

const CapabilitiesPage = lazy(() => import("./Capabilities").then((m) => ({ default: m.CapabilitiesPage })));

const DiagnosticsPage = lazy(() => import("./DiagnosticsPage").then((m) => ({ default: m.DiagnosticsPage })));

import { DefaultsForm, HarnessList, useAutoDetect } from "./Harnesses";
import { HeaderButtonsSetting } from "./HeaderButtonsSetting";
import { MachineSettingsPage } from "./MachineSettingsPage";
import { MachinesPage } from "./MachinesPage";

const OutsideAgentsPage = lazy(() =>
  import("./OutsideAgentsPage").then((m) => ({ default: m.OutsideAgentsPage })),
);
const PermissionsPage = lazy(() => import("./PermissionsPage").then((m) => ({ default: m.PermissionsPage })));

import {
  ChromeButton,
  cx,
  Kbd,
  MenuSearchField,
  noTextHelpers,
  Spinner,
  Switch,
  Tooltip,
} from "./primitives";
import { RemoteAccessPage } from "./RemoteAccessPage";
import { SchemeWarning } from "./SchemeWarning";
import { ScopedHarnessList } from "./ScopedHarnesses";
import { MixedChip, ScopedValue, SettingsScopePill, SourceChip } from "./SettingsScope";
import { ShortcutsPage } from "./ShortcutSettings";

const StatisticsPage = lazy(() => import("./StatisticsPage").then((m) => ({ default: m.StatisticsPage })));

import { refreshServerService, useMachines } from "../state/machines";
import { useSettingsAttention } from "../state/settingsAttention";
import { type SettingsNavPage, SettingsSectionList } from "./SettingsSectionList";
import { SettleAfterSetting } from "./SidebarDensitySetting";
import { type SettingEntry, searchSettings } from "./settingsIndex";
import {
  Action,
  boolLabel,
  Chip,
  Choice,
  Group,
  Loading,
  Row,
  RowResets,
  Select,
  SettingsHeaderActions,
  SettingsHeaderProvider,
  type SettingsPageMeta,
  Slider,
  useRowResets,
} from "./settingsKit";
import { ToastPositionSetting } from "./ToastPositionSetting";

const UsagePage = lazy(() => import("./UsagePage").then((m) => ({ default: m.UsagePage })));

type Page = SettingsNavPage;

/**
 * The nav, top to bottom: pages, then groups of pages under a heading. One
 * page shows at a time (Settings.tsx renders it), so a long list of settings
 * never lives in one scroll.
 */
const NAV: { heading?: string; pages: Page[] }[] = [
  {
    pages: [
      { id: "general", label: "General", icon: Gear },
      { id: "chat", label: "Chat", icon: MessageSquare },
      { id: "permissions", label: "Permissions", icon: ShieldCheck },
      { id: "appearance", label: "Appearance", icon: Palette },
      { id: "keyboard", label: "Keyboard", icon: Keyboard },
    ],
  },
  {
    // What runs a thread and what it can reach.
    heading: "Agents",
    pages: [
      { id: "agents", label: "Harnesses", icon: Layers },
      { id: "orchestration", label: "Delegation", icon: Network },
      { id: "mcp", label: "MCP Servers", icon: Blocks },
      { id: "skills", label: "Skills", icon: BookOpen },
      { id: "connections", label: "Connections", icon: KeyRound },
      { id: "voice", label: "Voice & computer use", icon: Mic },
    ],
  },
  {
    // Other computers, phones and agents that work with this app.
    heading: "Devices & access",
    pages: [
      { id: "machines", label: "Machines", icon: Laptop },
      { id: "remote", label: "Remote access", icon: Smartphone },
      { id: "outside", label: "Outside agents", icon: Plug },
    ],
  },
  {
    heading: "System",
    pages: [
      { id: "usage", label: "Usage", icon: Gauge },
      { id: "statistics", label: "Statistics", icon: ChartColumn },
      { id: "diagnostics", label: "Diagnostics", icon: Stethoscope },
      { id: "about", label: "About", icon: Info },
    ],
  },
];

const PAGES: Page[] = NAV.flatMap((group) => group.pages);

const pageLabel = (id: SettingsSection) => PAGES.find((p) => p.id === id)?.label ?? id;

// ---------------------------------------------------------------- pages

/**
 * Discord Rich Presence (docs/discord-rich-presence.md): the engine publishes the open project's
 * folder name and whether a turn runs. It reads the same `discord_rpc_enabled` the CLI writes, so
 * this row and `rustcode discord` are one setting.
 */

function PresenceRow() {
  const projectCwd = useApp((s) => s.projectCwd || s.defaultCwd);
  const status = useApp((s) => s.engine.phase);
  const [state, setState] = useState<{ enabled: boolean; discordDetected: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const show = (value: Json) => {
      const root = obj(value);
      setState({
        enabled: root?.enabled === true,
        discordDetected: root?.discordDetected === true,
      });
      setError(null);
    };
    try {
      const params: JsonObject = {};
      if (projectCwd) params.cwd = projectCwd;
      show(await request("_rustcode/presence", params, STATUS_READ_MS));
    } catch (e) {
      setError(errorText(e));
    }
  }, [projectCwd]);
  useEffect(() => {
    if (status === "ready") void load();
  }, [status, load]);
  const setEnabled = (enabled: boolean) => {
    const params: JsonObject = { enabled };
    if (projectCwd) params.cwd = projectCwd;
    void request("_rustcode/presence/set", params).then(
      (value) => {
        const root = obj(value);
        setState({ enabled: root?.enabled === true, discordDetected: root?.discordDetected === true });
        setError(null);
      },
      (e) => setError(errorText(e)),
    );
  };
  const subtitle = error
    ? error
    : !state
      ? "Checking Discord…"
      : !state.enabled
        ? "Off: nothing is shared with Discord."
        : state.discordDetected
          ? "Shares the project folder's name and whether a turn runs."
          : "Shares the project folder's name and whether a turn runs. Discord is not running.";
  // Off is the default: presence shares what you work on, so turning it on is the user's call.
  const reset = state?.enabled ? () => setEnabled(false) : undefined;
  return (
    <Row title="Discord Rich Presence" subtitle={subtitle} reset={reset}>
      {state && <Switch label="Discord Rich Presence" checked={state.enabled} onChange={setEnabled} />}
    </Row>
  );
}

const compactLabel = (value: Json | undefined) =>
  AUTO_COMPACT_MODES.find((mode) => mode.value === parseAutoCompactMode(value))?.label ?? "Off";
const thresholdLabel = (value: Json | undefined) =>
  typeof value === "number" ? `${Math.round(value / 1_000)}k tokens` : "150k tokens";

function GeneralPage() {
  const defaultCwd = useApp((s) => s.defaultCwd);
  useLoadScopeSettings();
  const resume = useScopedSetting("resume-after-restart", boolLabel);
  const afterLimit = useScopedSetting("continue-after-limit", boolLabel);
  const mergeWhenGreen = useScopedSetting("merge-when-green", boolLabel);
  const autoCompactMode = useScopedSetting("auto-compact-mode", compactLabel);
  const autoCompactThreshold = useScopedSetting("auto-compact-threshold", thresholdLabel);
  const resumeValue = Boolean(resume.value ?? SETTINGS_DEFAULTS.resumeAfterRestart);
  const afterLimitValue = Boolean(afterLimit.value ?? SETTINGS_DEFAULTS.continueAfterLimit);
  const mergeWhenGreenValue = mergeWhenGreen.value === true;
  const autoCompactValue = parseAutoCompactMode(autoCompactMode.value ?? SETTINGS_DEFAULTS.autoCompact.mode);
  const autoCompactThresholdValue = Number(autoCompactThreshold.value ?? AUTO_COMPACT_DEFAULT_THRESHOLD);
  const notifications = useApp((s) => s.systemNotifications);
  const backgroundOnly = useApp((s) => s.notificationsBackgroundOnly);
  const notificationSound = useApp((s) => s.notificationSound);
  const soundTone = useApp((s) => s.notificationSoundTone);
  const soundVolume = useApp((s) => s.notificationSoundVolume);
  const recap = useApp((s) => s.chatRecaps);
  const recapMinutes = useApp((s) => s.recapMinutes);
  const [tabFocus, setTabFocus] = useState(tabMovesFocus);
  const [haptics, setHapticsState] = useState(hapticsEnabled);
  const [crashReports, setCrashReportsState] = useState(crashReportsEnabled);
  useEffect(() => subscribeCrashReports(() => setCrashReportsState(crashReportsEnabled())), []);
  return (
    <>
      <SettingsScopePill />
      <SchemeWarning />
      <SettingsSubpages
        title="General"
        pages={[
          {
            title: "Thread recovery & automation",
            description: "Restart recovery, automatic continuation and pull request merging.",
            content: (
              <>
                <Group title="Recovery and automation">
                  <Row
                    title="Continue threads after a restart"
                    reset={
                      resume.mixed || !resumeValue
                        ? () => void resume.set(SETTINGS_DEFAULTS.resumeAfterRestart)
                        : undefined
                    }
                    subtitle="Pick up a turn that quitting or an update cut short, with “Continue where you left off”."
                  >
                    <ScopedValue mixed={resume.mixed} breakdown={resume.breakdown} project={resume.project}>
                      <Switch
                        label="Continue threads after a restart"
                        checked={resumeValue}
                        onChange={(value) => void resume.set(value)}
                      />
                    </ScopedValue>
                  </Row>
                  <Row
                    title="Continue threads on their own"
                    reset={
                      afterLimit.mixed || !afterLimitValue
                        ? () => void afterLimit.set(SETTINGS_DEFAULTS.continueAfterLimit)
                        : undefined
                    }
                    subtitle="Carry on after a limit, an overload or a dropped network, unless you moved the thread."
                  >
                    <ScopedValue
                      mixed={afterLimit.mixed}
                      breakdown={afterLimit.breakdown}
                      project={afterLimit.project}
                    >
                      <Switch
                        label="Continue threads on their own"
                        checked={afterLimitValue}
                        onChange={(value) => void afterLimit.set(value)}
                      />
                    </ScopedValue>
                  </Row>
                  <Row
                    title="Merge pull requests when checks pass"
                    reset={
                      mergeWhenGreen.mixed || mergeWhenGreenValue
                        ? () => void mergeWhenGreen.set(false)
                        : undefined
                    }
                    subtitle="Squash-merge once checks pass, then settle. A failing check waits for the fix, three times."
                  >
                    <ScopedValue
                      mixed={mergeWhenGreen.mixed}
                      breakdown={mergeWhenGreen.breakdown}
                      project={mergeWhenGreen.project}
                    >
                      <Switch
                        label="Merge pull requests when checks pass"
                        checked={mergeWhenGreenValue}
                        onChange={(value) => void mergeWhenGreen.set(value)}
                      />
                    </ScopedValue>
                  </Row>
                </Group>
              </>
            ),
          },
          {
            title: "Context & cleanup",
            description: "Auto-compact and settle idle threads.",
            content: (
              <>
                <Group title="Compact and settle">
                  {" "}
                  <Row
                    title="Auto-compact"
                    reset={
                      autoCompactMode.mixed || autoCompactValue !== SETTINGS_DEFAULTS.autoCompact.mode
                        ? () => void autoCompactMode.set(SETTINGS_DEFAULTS.autoCompact.mode)
                        : undefined
                    }
                    subtitle="Compact a thread's context after a turn, while its prompt cache is still warm."
                  >
                    <ScopedValue
                      mixed={autoCompactMode.mixed}
                      breakdown={autoCompactMode.breakdown}
                      project={autoCompactMode.project}
                    >
                      <Choice
                        label="Auto-compact"
                        value={autoCompactValue}
                        options={AUTO_COMPACT_MODES}
                        onChange={(value) => void autoCompactMode.set(value)}
                      />
                    </ScopedValue>
                  </Row>
                  {autoCompactValue !== "off" && (
                    <Row
                      title="Auto-compact threshold"
                      reset={
                        autoCompactThreshold.mixed ||
                        autoCompactThresholdValue !== AUTO_COMPACT_DEFAULT_THRESHOLD
                          ? () => void autoCompactThreshold.set(AUTO_COMPACT_DEFAULT_THRESHOLD)
                          : undefined
                      }
                      subtitle="Context size that triggers it. The second mode's idle rule uses 60k."
                    >
                      <ScopedValue
                        mixed={autoCompactThreshold.mixed}
                        breakdown={autoCompactThreshold.breakdown}
                        project={autoCompactThreshold.project}
                      >
                        <Slider
                          label="Auto-compact threshold"
                          value={Math.round(autoCompactThresholdValue / 1_000)}
                          min={20}
                          max={500}
                          step={10}
                          onCommit={(value) => void autoCompactThreshold.set(value * 1_000)}
                          unit="k tokens"
                        />
                      </ScopedValue>
                    </Row>
                  )}
                  <SettleAfterSetting />
                </Group>
              </>
            ),
          },
          {
            title: "Notifications",
            description: "System alerts, sounds and toast placement.",
            content: (
              <>
                <Group title="Notifications">
                  <Row
                    title="System notifications"
                    reset={
                      notifications
                        ? undefined
                        : () => setSystemNotifications(SETTINGS_DEFAULTS.systemNotifications)
                    }
                    subtitle="When a thread needs approval, asks a question, hits a limit or finishes. macOS asks once."
                  >
                    <Switch
                      label="System notifications"
                      checked={notifications}
                      onChange={setSystemNotifications}
                    />
                  </Row>
                  <Row
                    title="Only when RustCode is in the background"
                    reset={
                      backgroundOnly
                        ? undefined
                        : () => setNotificationsBackgroundOnly(SETTINGS_DEFAULTS.notificationsBackgroundOnly)
                    }
                    subtitle="With the window in front, a toast says it instead. The thread's row still marks it."
                  >
                    <Switch
                      label="Only when RustCode is in the background"
                      checked={backgroundOnly}
                      onChange={setNotificationsBackgroundOnly}
                    />
                  </Row>
                  <Row
                    title="Notification sound"
                    reset={
                      notificationSound !== SETTINGS_DEFAULTS.notificationSound
                        ? () => setNotificationSound(SETTINGS_DEFAULTS.notificationSound)
                        : undefined
                    }
                    subtitle="A quiet tone when a background thread needs you or finishes, by the same rules."
                  >
                    <Switch
                      label="Notification sound"
                      checked={notificationSound}
                      onChange={setNotificationSound}
                    />
                  </Row>
                  {notificationSound && (
                    <>
                      <Row
                        title="Sound tone"
                        reset={
                          soundTone !== SETTINGS_DEFAULTS.notificationSoundTone
                            ? () => setNotificationSoundTone(SETTINGS_DEFAULTS.notificationSoundTone)
                            : undefined
                        }
                        subtitle="A rising tone when a thread needs input, a softer cadence when a turn finishes."
                      >
                        <Select
                          label="Sound tone"
                          value={soundTone}
                          options={NOTIFY_SOUND_TONES.map((option) => ({
                            value: option.value,
                            label: option.label,
                          }))}
                          onChange={(value) => {
                            const next = value as NotifySoundTone;
                            setNotificationSoundTone(next);
                            void playNotificationSound(next, soundVolume, "attention");
                          }}
                        />
                        <Action
                          disabled={soundVolume === 0}
                          onClick={() => void playNotificationSound(soundTone, soundVolume, "attention")}
                        >
                          Preview
                        </Action>
                      </Row>
                      <Row
                        title="Sound volume"
                        reset={
                          soundVolume !== SETTINGS_DEFAULTS.notificationSoundVolume
                            ? () => setNotificationSoundVolume(SETTINGS_DEFAULTS.notificationSoundVolume)
                            : undefined
                        }
                        subtitle="Zero mutes notification sounds without changing your tone."
                      >
                        <Slider
                          label="Sound volume"
                          value={soundVolume}
                          min={0}
                          max={100}
                          step={5}
                          onCommit={(value) => {
                            setNotificationSoundVolume(value);
                            void playNotificationSound(soundTone, value, "finished");
                          }}
                          unit="%"
                        />
                      </Row>
                    </>
                  )}
                  <ToastPositionSetting />
                </Group>
              </>
            ),
          },
          {
            title: "Chat recaps",
            description: "Choose when returning to a chat shows a recap.",
            content: (
              <>
                <Group title="Recap timing">
                  {" "}
                  <Row
                    title="Chat recaps"
                    reset={recap ? undefined : () => setChatRecaps(SETTINGS_DEFAULTS.chatRecaps)}
                    subtitle="Back in a chat after a while, a card recaps it from the transcript, with no model turn."
                  >
                    <Switch label="Chat recaps" checked={recap} onChange={setChatRecaps} />
                  </Row>
                  <Row
                    title="Recap after"
                    reset={
                      recapMinutes !== SETTINGS_DEFAULTS.recapMinutes
                        ? () => setRecapMinutes(SETTINGS_DEFAULTS.recapMinutes)
                        : undefined
                    }
                    subtitle="How long a chat goes unseen before its recap."
                  >
                    <Choice
                      label="Unseen before the recap"
                      value={String(recapMinutes)}
                      options={RECAP_MINUTE_OPTIONS.map((m) => ({
                        value: String(m),
                        label: recapMinutesLabel(m),
                      }))}
                      onChange={(value) => setRecapMinutes(Number(value))}
                    />
                  </Row>
                </Group>
              </>
            ),
          },
          {
            title: "This computer",
            description: "Presence, keyboard focus, trackpad haptics and crash reporting.",
            content: (
              <>
                <Group title="This computer">
                  <PresenceRow />
                  <Row title="Tab moves focus between controls" hint="Use Shift+Tab to move backward.">
                    <Switch
                      label="Tab moves focus between controls"
                      checked={tabFocus}
                      onChange={(value) => {
                        setTabMovesFocus(value);
                        setTabFocus(value);
                      }}
                    />
                  </Row>
                  {currentPlatform() === "mac" && (
                    <Row
                      title="Trackpad haptics"
                      reset={
                        haptics
                          ? undefined
                          : () => {
                              setHaptics(HAPTICS_DEFAULT);
                              setHapticsState(HAPTICS_DEFAULT);
                            }
                      }
                      subtitle="A light tap when you send or stop a turn."
                    >
                      <Switch
                        label="Trackpad haptics"
                        checked={haptics}
                        onChange={(v) => {
                          setHaptics(v);
                          setHapticsState(v);
                          if (v) haptic("generic");
                        }}
                      />
                    </Row>
                  )}
                  <Row
                    title="Send crash reports"
                    reset={
                      crashReports !== CRASH_REPORTS_DEFAULT
                        ? () => {
                            setCrashReportsEnabled(CRASH_REPORTS_DEFAULT);
                            setCrashReportsState(CRASH_REPORTS_DEFAULT);
                          }
                        : undefined
                    }
                    subtitle="Sends stack traces, app version and OS when RustCode crashes. Never prompts, code, file paths or secrets."
                  >
                    <Switch
                      label="Send crash reports"
                      checked={crashReports}
                      onChange={(value) => {
                        setCrashReportsEnabled(value);
                        setCrashReportsState(value);
                      }}
                    />
                  </Row>
                </Group>
              </>
            ),
          },
        ]}
      >
        <Group title="New threads">
          <Row
            title="Default project folder"
            subtitle="A folder you pick for an individual thread takes precedence."
            status={defaultCwd || "None chosen"}
          >
            <Action onClick={() => void pickFolder(defaultCwd).then((p) => p && setDefaultCwd(p))}>
              {defaultCwd ? "Change folder" : "Choose folder"}
            </Action>
          </Row>
        </Group>
      </SettingsSubpages>
    </>
  );
}

function ChatPage() {
  const smartUi = useApp((s) => s.smartUi);
  const smartUiPending = useApp((s) => s.smartUiPending);
  const chatWidth = useApp((s) => s.chatWidth);
  const showToolCalls = useApp((s) => s.showToolCalls);
  const [linkPreviews, setLinkPreviewsState] = useState(linkPreviewsEnabled);
  const [nextPrompt, setNextPromptState] = useState(nextPromptEnabled);
  return (
    <Group title="In the chat">
      <Row
        title="Chat width"
        reset={
          chatWidth !== SETTINGS_DEFAULTS.chatWidth
            ? () => setChatWidth(SETTINGS_DEFAULTS.chatWidth)
            : undefined
        }
        subtitle="How wide the transcript and composer grow on a large window."
      >
        <Choice<ChatWidth>
          label="Chat width"
          value={chatWidth}
          onChange={setChatWidth}
          options={[
            { value: "comfortable", label: CHAT_WIDTH_LABEL.comfortable },
            { value: "wide", label: CHAT_WIDTH_LABEL.wide },
            { value: "full", label: CHAT_WIDTH_LABEL.full },
          ]}
        />
      </Row>
      <Row
        title="Smart UI"
        reset={smartUi ? undefined : () => setSmartUi(SETTINGS_DEFAULTS.smartUi)}
        subtitle="Let replies include a small interactive view, sandboxed in the chat with no network."
      >
        <Switch label="Smart UI" checked={smartUi} onChange={setSmartUi} />
      </Row>
      <Row
        title="Show tool calls"
        reset={showToolCalls ? undefined : () => setShowToolCalls(SETTINGS_DEFAULTS.showToolCalls)}
        subtitle="Show the commands, reads and edits a turn makes. Approvals and errors always show."
      >
        <Switch label="Show tool calls" checked={showToolCalls} onChange={setShowToolCalls} />
      </Row>
      {smartUiPending && <RestartToApply />}
      <Row
        title="Link previews"
        reset={
          linkPreviews
            ? undefined
            : () => {
                setLinkPreviews(LINK_PREVIEWS_DEFAULT);
                setLinkPreviewsState(LINK_PREVIEWS_DEFAULT);
              }
        }
        subtitle="Show links as chips with the page's title and icon, fetched without cookies."
      >
        <Switch
          label="Link previews"
          checked={linkPreviews}
          onChange={(v) => {
            setLinkPreviews(v);
            setLinkPreviewsState(v);
          }}
        />
      </Row>
      <Row
        title="Suggested next prompt"
        reset={
          nextPrompt === NEXT_PROMPT_DEFAULT
            ? undefined
            : () => {
                setNextPrompt(NEXT_PROMPT_DEFAULT);
                setNextPromptState(NEXT_PROMPT_DEFAULT);
              }
        }
        subtitle="The empty composer suggests a next step. Tab edits it, Esc dismisses it, and it never sends."
      >
        <Switch
          label="Suggested next prompt"
          checked={nextPrompt}
          onChange={(v) => {
            setNextPrompt(v);
            setNextPromptState(v);
          }}
        />
      </Row>
      <HeaderButtonsSetting />
    </Group>
  );
}

function AgentsPage() {
  useLoadScopeSettings();
  const { scope, targets, writes } = useScope();
  const scoped = useScopedDefaultHarness();
  const snapshot = scoped.snapshot;
  const thisMachine = scope.mode === "this";
  const chosenProject = useProjectScope((state) => state.project);
  const [saved, setSaved] = useState(false);
  const [adding, setAdding] = useState(false);
  const [harnessQuery, setHarnessQuery] = useState("");
  const harnessesRef = useRef<HTMLDivElement>(null);
  const checking = useHarnessChecks((s) => Object.values(s.byHarness).some((e) => "running" in e));
  const checkingAll = useHarnessChecks((s) => s.all);
  // Installed, signed in, versions: detected again each time the page opens and the window is back.
  useAutoDetect();
  // An unsaved choice stays here while it is not valid yet (a harness that still lists models).
  const [choice, setChoice] = useState<NewThreadChoice | null>(null);
  if (!snapshot) return <Loading error={scoped.error} onRetry={scoped.reload} />;
  // The default saves as it changes: there is nothing to confirm, and the choice is easy to undo.
  const change = (next: NewThreadChoice) => {
    setSaved(false);
    setChoice(next);
    if (validateDefault(snapshot, next)) return;
    void scoped.set(next).then(
      () => {
        setChoice(null);
        setSaved(true);
      },
      () => undefined,
    );
  };
  const value = choice ?? scoped.value ?? snapshot.default;
  return (
    <>
      {thisMachine && (
        <SettingsHeaderActions>
          {checkingAll && (
            <span className="text-caption text-fg-muted tabular-nums">
              Checking {Math.min(checkingAll.done + 1, checkingAll.total)} of {checkingAll.total}…
            </span>
          )}
          <Tooltip label="Check all harnesses">
            <button
              type="button"
              aria-label="Check all harnesses"
              onClick={() => void runAllHarnessChecks()}
              disabled={checking}
              className="inline-flex size-7 items-center justify-center rounded-full text-fg-muted enabled:hover:bg-fill enabled:hover:text-fg disabled:opacity-60"
            >
              {checking ? <Spinner size={12} /> : <RefreshCw size={14} />}
            </button>
          </Tooltip>
          <Action
            onClick={() => {
              setAdding(true);
              requestAnimationFrame(() =>
                harnessesRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
              );
            }}
            disabled={adding}
          >
            Add harness
          </Action>
        </SettingsHeaderActions>
      )}
      <SettingsScopePill />
      {snapshot.unsupported && (
        <p className="mb-4 rounded-lg bg-warning/10 px-3 py-2 text-callout">
          This server does not run other harnesses yet. Threads use the built-in harness; update RustCode to
          add more.
        </p>
      )}
      {!snapshot.unsupported && (
        <Group
          title="New threads start on"
          action={
            // Where the value comes from sits in the title row, beside the title it qualifies,
            // instead of crowding the top edge of the card.
            saved || scoped.project || scoped.mixed ? (
              <div className="flex items-center gap-2">
                {scoped.project ? (
                  <SourceChip project={scoped.project} />
                ) : (
                  scoped.mixed && <MixedChip breakdown={scoped.breakdown} />
                )}
                {saved && (
                  <Chip tone="ok">
                    <Check size={12} /> Saved
                  </Chip>
                )}
              </div>
            ) : undefined
          }
          hint="A thread can still switch harness and model from the composer."
        >
          <DefaultsForm snapshot={snapshot} value={value} onChange={change} />
        </Group>
      )}
      <div ref={harnessesRef}>
        <Group
          title="Harnesses"
          action={
            thisMachine && snapshot.harnesses.length > 4 ? (
              <MenuSearchField
                size="sm"
                value={harnessQuery}
                onChange={setHarnessQuery}
                placeholder="Filter"
                label="Filter harnesses"
                onClear={harnessQuery ? () => setHarnessQuery("") : undefined}
                className="w-44"
              />
            ) : undefined
          }
          footer={
            thisMachine
              ? "Each harness signs in on its own."
              : "A switch here turns a harness on or off on every connected machine."
          }
        >
          {thisMachine && adding && <AddHarnessPanel onClose={() => setAdding(false)} />}
          {thisMachine ? (
            <HarnessList snapshot={snapshot} query={harnessQuery} />
          ) : (
            <ScopedHarnessList targets={targets} writes={writes} />
          )}
        </Group>
      </div>
      {thisMachine && <TextGeneration />}
      {thisMachine && chosenProject && <ProjectGenerators project={chosenProject} />}
      {thisMachine && <ProjectMemory project={chosenProject} />}
    </>
  );
}

/** Dictation in the composer and the browser tools: both kept by this machine, each behind a switch. */
function VoicePage() {
  const { scope, machines } = useScope();
  const remote =
    scope.mode === "machine"
      ? machines.find((machine) => machine.host === scope.host && !machine.local)
      : undefined;
  return (
    <>
      <SettingsScopePill machineOnly />
      {remote ? (
        <Group title="Voice and computer use">
          <Row
            title={`Set these on ${remote.name} itself`}
            subtitle="Dictation, browser tools and desktop control are kept by each machine."
          />
        </Group>
      ) : (
        <SettingsSubpages
          title="Voice & computer use"
          pages={[
            { title: "Dictation", description: "Use your voice in the composer.", content: <VoiceGroup /> },
            {
              title: "Browser tools",
              description: "Give agents access to browser tools.",
              content: <ComputerUseGroup />,
            },
            {
              title: "Desktop control",
              description: "Manage access to the mouse, keyboard and screen.",
              content: <DesktopControlGroup />,
            },
          ]}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- appearance

// ---------------------------------------------------------------- the panel

/**
 * Settings in the app's own frame (docs/design.md › Settings): the sidebar keeps
 * its title row (the gear there closes Settings) and swaps its thread list for
 * this section list, and the main column swaps its view for the page. The
 * thread list and the view stay mounted underneath, hidden and inert, so Esc,
 * ⌘, or the gear put you back exactly where you were.
 */
export function SettingsNav() {
  const section = useApp((s) => s.settings) ?? "general";
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchSettings(query), [query]);
  const resultsScroll = useRef<HTMLDivElement>(null);
  const virtualResults = useVirtualizer({
    count: query.trim() ? results.length : 0,
    getScrollElement: () => resultsScroll.current,
    estimateSize: () => 48,
    overscan: 5,
  });
  useEffect(() => {
    if (query.trim()) virtualResults.scrollToIndex(active, { align: "auto" });
  }, [active, query, virtualResults]);
  // A dot on each page that needs attention: the gear's dot says something does, the nav says where.
  const attention = useSettingsAttention();
  // The list takes focus when Settings opens: keys then land in Settings, never on the
  // thread they replaced. Not its first control, so no stray ring in the search field.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.focus({ preventScroll: true });
  }, []);

  const clear = () => {
    setQuery("");
    setActive(0);
  };

  const pick = (entry: SettingEntry) => {
    openSettingAt(entry.section, entry.title);
    clear();
    field.current?.blur();
  };

  // "/" puts the cursor in the search field, unless a field already has it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      field.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ↑↓ move through the results, ⏎ picks one. The first Esc clears the search and
  // stops there; with nothing left to clear it closes Settings instead.
  const onFieldKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!results.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (i + step + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = results[active];
      if (entry) pick(entry);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) clear();
      else openSettings(null);
    }
  };

  return (
    <nav
      ref={nav}
      tabIndex={-1}
      aria-label="Settings sections"
      data-focus-area="sections"
      className="rc-in flex h-full min-h-0 flex-col gap-3 px-3 pb-3 outline-none"
    >
      <div className="gutter-stable shrink-0">
        <div className="flex h-8 items-center gap-2 rounded-lg bg-fill-subtle px-2 text-body focus-within:bg-fill">
          <Search size={16} className="shrink-0 text-fg-faint" />
          <input
            ref={field}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onFieldKey}
            placeholder="Search settings"
            aria-label="Search settings"
            {...noTextHelpers}
            className="min-w-0 flex-1 bg-transparent font-medium text-fg outline-none placeholder:text-fg-muted"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                clear();
                field.current?.focus();
              }}
              className="flex size-4 shrink-0 items-center justify-center rounded-xs text-fg-faint hover:text-fg"
            >
              <X size={12} strokeWidth={2.5} />
            </button>
          ) : (
            <Kbd>/</Kbd>
          )}
        </div>
      </div>
      <div
        ref={resultsScroll}
        className="scroll-stable fade-bottom [--rc-fade:24px] flex min-h-0 flex-1 flex-col gap-3 pb-4"
      >
        {query.trim() ? (
          results.length ? (
            <div
              role="listbox"
              aria-label="Settings results"
              className="relative shrink-0"
              style={{ height: virtualResults.getTotalSize() }}
            >
              {virtualResults.getVirtualItems().map((item) => {
                const i = item.index;
                const r = results[i]!;
                return (
                  <button
                    key={`${r.section}:${r.title}`}
                    style={{
                      position: "absolute",
                      top: item.start,
                      height: item.size,
                      width: "100%",
                    }}
                    aria-posinset={i + 1}
                    aria-setsize={results.length}
                    type="button"
                    role="option"
                    aria-selected={i === active}
                    onMouseMove={() => setActive(i)}
                    onClick={() => pick(r)}
                    className={cx(
                      "flex flex-col items-start rounded-md px-2 py-1.5 text-left",
                      i === active ? "bg-fill" : "hover:bg-fill",
                    )}
                  >
                    <span className="w-full truncate font-medium text-body">{r.title}</span>
                    <span className="text-caption text-fg-faint">{pageLabel(r.section)}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="px-2 py-1.5 text-caption text-fg-muted">Nothing matches “{query.trim()}”.</p>
          )
        ) : (
          <SettingsSectionList
            groups={NAV}
            section={section}
            attention={attention}
            onOpen={(id) => openSettings(id)}
          />
        )}
      </div>
    </nav>
  );
}

/** The open Settings page, in the main column in place of the view. */
export function SettingsPage() {
  const section = useApp((s) => s.settings) ?? "general";
  const machine = useApp((s) => s.settingsMachine);
  const current = PAGES.find((s) => s.id === section) ?? PAGES[0]!;
  const fallbackLabel = section === "machines" && machine ? "Machine settings" : current.label;
  const [pageMeta, setPageMeta] = useState<SettingsPageMeta | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLDivElement | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [metaSlot, setMetaSlot] = useState<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const displayTitle = pageMeta?.title ?? fallbackLabel;
  const pageAriaLabel = typeof displayTitle === "string" ? displayTitle : fallbackLabel;
  // The row to land on, set when a result is picked (in the nav or in ⌘K) and cleared once it is lit.
  const landing = useApp((s) => s.settingsLanding);
  // The server's warnings are read once when Settings opens, if no page has read them.
  useEffect(() => {
    if (useMachines.getState().server === null) void refreshServerService();
  }, []);

  const pageKey = `${section}:${machine ?? ""}`;
  const lastPage = useRef(pageKey);
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    if (lastPage.current !== pageKey) {
      lastPage.current = pageKey;
      main.scrollTop = 0;
      setScrolled(false);
    }
    const sync = () => {
      const heading = titleRef.current;
      if (!heading) return;
      const passed =
        heading.getBoundingClientRect().bottom <= main.getBoundingClientRect().top + HEADER_HEIGHT;
      setScrolled((prev) => (prev === passed ? prev : passed));
    };
    sync();
    main.addEventListener("scroll", sync, { passive: true });
    return () => main.removeEventListener("scroll", sync);
  }, [pageKey]);

  // The picked row lands: scroll to it once the page is on screen, then light it
  // for a moment. The class comes off in a timer of its own, so the effect can
  // clear its target at once without leaving a row lit.
  useEffect(() => {
    if (!landing || landing.section !== section) return;
    let frame = 0;
    let again = 0;
    frame = requestAnimationFrame(() => {
      again = requestAnimationFrame(() => {
        settingLanded();
        const target = mainRef.current && findSetting(mainRef.current, landing.title, true);
        if (!target) return;
        target.scrollIntoView({ block: "center" });
        target.classList.add("rc-setting-hit");
        window.setTimeout(() => target.classList.remove("rc-setting-hit"), 1200);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(again);
    };
  }, [landing, section]);

  return (
    <section aria-label="Settings" data-tab-free className="relative flex min-w-0 flex-1 flex-col bg-bg">
      <RowResets>
        <SettingsHeaderProvider
          titleSlot={titleSlot}
          headerSlot={headerSlot}
          metaSlot={metaSlot}
          setMeta={setPageMeta}
        >
          <PanelHeader
            title={displayTitle}
            back={pageMeta?.back}
            scrolled={scrolled}
            onSlotRef={setHeaderSlot}
          />
          <main
            ref={mainRef}
            aria-label={pageAriaLabel}
            data-focus-area="section"
            className="scroll-stable-both min-h-0 flex-1"
          >
            <div
              key={`${section}:${machine ?? ""}`}
              className="rc-in @container mx-auto w-full max-w-[760px] px-4 pb-24"
              style={{ paddingTop: HEADER_HEIGHT + 24 }}
            >
              <div
                ref={titleRef}
                data-setting={typeof displayTitle === "string" ? displayTitle : undefined}
                data-hidden={scrolled ? "true" : "false"}
                className="rc-settings-page-title mb-6 px-4"
              >
                {pageMeta?.back && (
                  <button
                    type="button"
                    tabIndex={scrolled ? -1 : 0}
                    onClick={pageMeta.back.onClick}
                    className="mb-1 inline-flex items-center gap-1 font-medium text-callout text-fg-muted hover:text-fg"
                  >
                    <ArrowLeft size={13} />
                    {pageMeta.back.label}
                  </button>
                )}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <h1
                      tabIndex={-1}
                      className="min-w-0 truncate font-semibold text-fg text-title tracking-tight"
                    >
                      {displayTitle}
                    </h1>
                    {pageMeta?.badge}
                    <div ref={setMetaSlot} className="flex shrink-0 items-center gap-2 empty:hidden" />
                  </div>
                  <PageActions slotRef={setTitleSlot} active={!scrolled} />
                </div>
              </div>
              <ConfigIssueNotice />
              <Suspense fallback={<Loading error={null} />}>
                {section === "general" && <GeneralPage />}
                {section === "chat" && <ChatPage />}
                {section === "permissions" && <PermissionsPage />}
                {section === "agents" && <AgentsPage />}
                {section === "orchestration" && <OrchestrationPage />}
                {section === "voice" && <VoicePage />}
                {section === "connections" && <ConnectionsPage />}
                {(section === "mcp" || section === "skills") && (
                  <CapabilitiesPage key={section} section={section} />
                )}
                {section === "remote" && <RemoteAccessPage />}
                {section === "outside" && <OutsideAgentsPage />}
                {section === "machines" &&
                  (machine ? <MachineSettingsPage id={machine} /> : <MachinesPage />)}
                {section === "appearance" && <AppearancePage />}
                {section === "keyboard" && <ShortcutsPage />}
                {section === "usage" && <UsagePage />}
                {section === "statistics" && <StatisticsPage />}
                {section === "diagnostics" && <DiagnosticsPage />}
                {section === "about" && <AboutPage />}
              </Suspense>
            </div>
          </main>
        </SettingsHeaderProvider>
      </RowResets>
    </section>
  );
}

function PageActions({ slotRef, active }: { slotRef: (el: HTMLDivElement | null) => void; active: boolean }) {
  const save = useSettingsSave();
  const resets = useRowResets();
  const statusText = save.pending
    ? "Saving…"
    : save.error
      ? `Could not save: ${save.error}`
      : save.saved
        ? "Saved"
        : "";
  return (
    <div
      aria-hidden={!active || undefined}
      inert={!active || undefined}
      className="flex shrink-0 items-center gap-2"
    >
      <span
        role={active ? "status" : undefined}
        className={statusText ? "text-caption text-fg-muted" : "sr-only"}
      >
        {statusText}
      </span>
      {resets.count > 0 && <Action onClick={() => resets.restore()}>Restore defaults</Action>}
      <div ref={slotRef} className="flex shrink-0 items-center gap-2 empty:hidden" />
    </div>
  );
}

/**
 * The Settings floating glass header — the same `.rc-header-glass` chrome as thread screens,
 * aligned with the 760px content column below. Its breadcrumb (`Settings / <page>`) and actions
 * stay hidden while the large in-page title row is in view, then glide in smoothly together once
 * the title row scrolls behind it.
 */
function PanelHeader({
  title,
  back,
  scrolled,
  onSlotRef,
}: {
  title: ReactNode;
  back?: { label: string; onClick: () => void };
  scrolled: boolean;
  onSlotRef: (el: HTMLDivElement | null) => void;
}) {
  const sidebarHidden = useApp((s) => s.sidebarHidden);
  const lightsInset = useLightsInset();
  const controlsInset = windowControlsInset(appPlatform());
  const maximizes = appPlatform() === "windows";
  return (
    <header
      data-tauri-drag-region
      onDoubleClick={maximizes ? onTitleRowDoubleClick : undefined}
      className="rc-header-glass @container absolute inset-x-0 top-0 z-10 flex items-center"
      style={{
        height: HEADER_HEIGHT,
        ...(controlsInset ? { paddingRight: controlsInset } : null),
      }}
    >
      {sidebarHidden && (
        <div className="absolute top-1/2 z-20 -translate-y-1/2" style={{ left: lightsInset }}>
          <SidebarCluster />
        </div>
      )}
      <div
        aria-hidden={!scrolled}
        inert={!scrolled || undefined}
        data-shown={scrolled ? "true" : "false"}
        data-tauri-drag-region
        className="rc-settings-header-bar mx-auto flex h-full w-full max-w-[760px] items-center gap-3 px-8"
        style={
          sidebarHidden
            ? { paddingLeft: `max(2rem, calc(${lightsInset}px + 116px - max(0px, (100cqw - 760px) / 2)))` }
            : undefined
        }
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5" data-tauri-drag-region>
          <span className="shrink-0 font-medium text-body text-fg-muted" data-tauri-drag-region>
            Settings
          </span>
          <span aria-hidden className="shrink-0 text-body text-fg-faint" data-tauri-drag-region>
            /
          </span>
          {back && (
            <>
              <button
                type="button"
                tabIndex={scrolled ? 0 : -1}
                onClick={back.onClick}
                className="shrink-0 font-medium text-body text-fg-muted hover:text-fg"
              >
                {back.label}
              </button>
              <span aria-hidden className="shrink-0 text-body text-fg-faint" data-tauri-drag-region>
                /
              </span>
            </>
          )}
          <span className="min-w-0 truncate font-semibold text-body text-fg" data-tauri-drag-region>
            {title}
          </span>
        </div>
        <PageActions slotRef={onSlotRef} active={scrolled} />
      </div>
      <div
        className="absolute top-1/2 z-20 -translate-y-1/2"
        style={{ right: controlsInset ? controlsInset + 8 : 12 }}
      >
        <ChromeButton label="Close settings" onClick={() => openSettings(null)}>
          <X size={14} />
        </ChromeButton>
      </div>
    </header>
  );
}

/**
 * The row (or group) the search index named, by its title. A few titles carry
 * live state after them (the engine's status, the app's version), so the index
 * names the part that stays and a prefix finds it.
 */
