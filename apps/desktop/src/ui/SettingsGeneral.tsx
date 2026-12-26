import { useCallback, useEffect, useState } from "react";
import type { Json, JsonObject } from "../acp/jsonrpc";
import {
  CRASH_REPORTS_DEFAULT,
  crashReportsEnabled,
  setCrashReportsEnabled,
  subscribeCrashReports,
} from "../lib/crashReport";
import { setTabMovesFocus, tabMovesFocus } from "../lib/focusModality";
import { pickFolder } from "../lib/native";
import { NOTIFY_SOUND_TONES, type NotifySoundTone, playNotificationSound } from "../lib/notifySound";
import {
  AUTO_COMPACT_DEFAULT_THRESHOLD,
  AUTO_COMPACT_MODES,
  parseAutoCompactMode,
} from "../state/autoCompact";
import { type PresenceStatus, parsePresenceStatus } from "../state/discordPresence";
import { RECAP_MINUTE_OPTIONS, recapMinutesLabel } from "../state/recap";
import { useLoadScopeSettings, useScopedSetting } from "../state/settingsScope";
import {
  errorText,
  request,
  SETTINGS_DEFAULTS,
  setChatRecaps,
  setDefaultCwd,
  setNotificationSound,
  setNotificationSoundTone,
  setNotificationSoundVolume,
  setNotificationsBackgroundOnly,
  setRecapMinutes,
  setSystemNotifications,
  useApp,
} from "../state/store";
import { TOAST_POSITIONS, useToastPosition } from "../state/toastPosition";
import { DiscordPresenceCard } from "./DiscordPresenceCard";
import { AlarmClock, Folder, Laptop, Layers, MessageSquare, RefreshCw } from "./icons";
import { Bell } from "./iconsExtra";
import { Switch } from "./primitives";
import { SchemeWarning } from "./SchemeWarning";
import { STATUS_READ_MS } from "./SettingsAbout";
import { ScopedValue, SettingsScopePill } from "./SettingsScope";
import { SettingsSubpages } from "./SettingsSubpages";
import { SettleAfterSetting } from "./SidebarDensitySetting";
import { Action, boolLabel, Choice, Group, Row, Select, SettingsSummary, Slider } from "./settingsKit";
import { ToastPositionSetting } from "./ToastPositionSetting";

/** How often Settings rereads presence: the user shows up once the engine reaches Discord. */
const PRESENCE_REFRESH_MS = 10_000;

/**
 * Discord Rich Presence (docs/discord-rich-presence.md): the engine publishes the open project's
 * folder name and whether a turn runs; the card shows how that looks on the user's profile.
 */
function PresenceRow() {
  const projectCwd = useApp((s) => s.projectCwd || s.defaultCwd);
  const status = useApp((s) => s.engine.phase);
  const [state, setState] = useState<PresenceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const params: JsonObject = {};
      if (projectCwd) params.cwd = projectCwd;
      setState(parsePresenceStatus(await request("_rustcode/presence", params, STATUS_READ_MS)));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [projectCwd]);
  useEffect(() => {
    if (status !== "ready") return;
    void load();
    const id = window.setInterval(() => void load(), PRESENCE_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [status, load]);
  const setEnabled = (enabled: boolean) => {
    const params: JsonObject = { enabled };
    if (projectCwd) params.cwd = projectCwd;
    void request("_rustcode/presence/set", params).then(
      (value) => {
        setState(parsePresenceStatus(value));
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
  const reset = state?.enabled ? () => setEnabled(false) : undefined;
  return (
    <Row
      title="Discord Rich Presence"
      subtitle={subtitle}
      reset={reset}
      stacked={!!state?.preview}
      badge={state && <Switch label="Discord Rich Presence" checked={state.enabled} onChange={setEnabled} />}
    >
      {state?.preview && (
        <details className="w-full">
          <SettingsSummary className="text-callout text-fg-muted hover:text-fg">
            Preview on Discord
          </SettingsSummary>
          <div className="rc-expand pt-2">
            <DiscordPresenceCard preview={state.preview} enabled={state.enabled} />
          </div>
        </details>
      )}
    </Row>
  );
}

const compactLabel = (value: Json | undefined) =>
  AUTO_COMPACT_MODES.find((mode) => mode.value === parseAutoCompactMode(value))?.label ?? "Off";
const thresholdLabel = (value: Json | undefined) =>
  typeof value === "number" ? `${Math.round(value / 1_000)}k tokens` : "150k tokens";

export function GeneralPage() {
  const [position] = useToastPosition();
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
            title: "Notifications",
            icon: AlarmClock,
            headed: true,
            content: (
              <Group title="Notifications">
                <Row
                  title="System notifications"
                  subtitle="Get notified about approvals, questions, limits and finished turns."
                  reset={
                    notifications
                      ? undefined
                      : () => setSystemNotifications(SETTINGS_DEFAULTS.systemNotifications)
                  }
                >
                  <Switch
                    label="System notifications"
                    checked={notifications}
                    onChange={setSystemNotifications}
                  />
                </Row>
                {notifications && (
                  <Row
                    title="Only when RustCode is in the background"
                    reset={
                      backgroundOnly
                        ? undefined
                        : () => setNotificationsBackgroundOnly(SETTINGS_DEFAULTS.notificationsBackgroundOnly)
                    }
                  >
                    <Switch
                      label="Only when RustCode is in the background"
                      checked={backgroundOnly}
                      onChange={setNotificationsBackgroundOnly}
                    />
                  </Row>
                )}
                <Row
                  title="Notification sound"
                  reset={
                    notificationSound !== SETTINGS_DEFAULTS.notificationSound
                      ? () => setNotificationSound(SETTINGS_DEFAULTS.notificationSound)
                      : undefined
                  }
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
              </Group>
            ),
          },
          {
            title: "Chat recaps",
            icon: MessageSquare,
            headed: true,
            content: (
              <Group title="Chat recaps">
                <Row
                  title="Show recaps when returning to chat"
                  subtitle="Catch up with a local summary after time away."
                  reset={recap ? undefined : () => setChatRecaps(SETTINGS_DEFAULTS.chatRecaps)}
                >
                  <Switch
                    label="Show recaps when returning to chat"
                    checked={recap}
                    onChange={setChatRecaps}
                  />
                </Row>
                {recap && (
                  <Row
                    title="Recap after"
                    reset={
                      recapMinutes !== SETTINGS_DEFAULTS.recapMinutes
                        ? () => setRecapMinutes(SETTINGS_DEFAULTS.recapMinutes)
                        : undefined
                    }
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
                )}
              </Group>
            ),
          },
          {
            title: "New threads",
            icon: Folder,
            headed: true,
            content: (
              <Group title="New threads">
                <Row title="Default project folder" status={defaultCwd || "None chosen"}>
                  <Action onClick={() => void pickFolder(defaultCwd).then((p) => p && setDefaultCwd(p))}>
                    {defaultCwd ? "Change folder" : "Choose folder"}
                  </Action>
                </Row>
              </Group>
            ),
          },
          {
            title: "In-app notices",
            icon: Bell,
            preview: TOAST_POSITIONS.find((item) => item.id === position)?.label,
            content: (
              <Group>
                <ToastPositionSetting />
              </Group>
            ),
          },
          {
            title: "Thread recovery & automation",
            icon: RefreshCw,
            preview: "Resume interrupted work, retry failed connections, and merge pull requests",
            content: (
              <Group>
                <Row
                  title="Continue threads after a restart"
                  reset={
                    resume.mixed || !resumeValue
                      ? () => void resume.set(SETTINGS_DEFAULTS.resumeAfterRestart)
                      : undefined
                  }
                  subtitle="Resume work interrupted when RustCode closed."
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
                  subtitle="Retry after a usage limit, server overload, or lost connection."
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
                  subtitle="Squash and merge the pull request, then settle its thread."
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
            ),
          },
          {
            title: "Context & cleanup",
            icon: Layers,
            preview: autoCompactMode.mixed
              ? "Auto-compact varies by scope"
              : `Auto-compact · ${compactLabel(autoCompactValue)}`,
            content: (
              <Group>
                <Row
                  title="Auto-compact"
                  reset={
                    autoCompactMode.mixed || autoCompactValue !== SETTINGS_DEFAULTS.autoCompact.mode
                      ? () => void autoCompactMode.set(SETTINGS_DEFAULTS.autoCompact.mode)
                      : undefined
                  }
                  subtitle="Summarize earlier messages at the token limit you set."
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
            ),
          },
          {
            title: "This computer",
            icon: Laptop,
            preview: "Discord presence, keyboard focus, and crash reports",
            content: (
              <Group>
                <PresenceRow />
                <Row
                  title="Tab moves focus between controls"
                  hint="Use Shift+Tab to move backward."
                  reset={
                    tabFocus
                      ? () => {
                          setTabMovesFocus(false);
                          setTabFocus(false);
                        }
                      : undefined
                  }
                >
                  <Switch
                    label="Tab moves focus between controls"
                    checked={tabFocus}
                    onChange={(value) => {
                      setTabMovesFocus(value);
                      setTabFocus(value);
                    }}
                  />
                </Row>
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
                  subtitle="Stack traces and OS only. Never prompts, code, or secrets."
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
            ),
          },
        ]}
      />
    </>
  );
}
