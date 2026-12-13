import { useCallback, useEffect, useState } from "react";
import type { Json, JsonObject } from "../acp/jsonrpc";
import {
  CRASH_REPORTS_DEFAULT,
  crashReportsEnabled,
  setCrashReportsEnabled,
  subscribeCrashReports,
} from "../lib/crashReport";
import { setTabMovesFocus, tabMovesFocus } from "../lib/focusModality";
import {
  HAPTIC_PROFILE_DEFAULT,
  HAPTICS_DEFAULT,
  type HapticProfile,
  haptic,
  hapticProfile,
  hapticsEnabled,
  playHapticStep,
  setHapticProfile,
  setHaptics,
} from "../lib/haptics";
import { pickFolder } from "../lib/native";
import { NOTIFY_SOUND_TONES, type NotifySoundTone, playNotificationSound } from "../lib/notifySound";
import { currentPlatform } from "../lib/platform";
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
import { DiscordPresenceCard } from "./DiscordPresenceCard";
import { Laptop, RefreshCw } from "./icons";
import { Bell, MessageSquareText, SlidersHorizontal } from "./iconsExtra";
import { Switch } from "./primitives";
import { SchemeWarning } from "./SchemeWarning";
import { STATUS_READ_MS } from "./SettingsAbout";
import { ScopedValue, SettingsScopePill } from "./SettingsScope";
import { SettingsSubpages } from "./SettingsSubpages";
import { SettleAfterSetting } from "./SidebarDensitySetting";
import { Action, boolLabel, Choice, Group, Row, Select, Slider } from "./settingsKit";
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
      {state?.preview && <DiscordPresenceCard preview={state.preview} enabled={state.enabled} />}
    </Row>
  );
}

const compactLabel = (value: Json | undefined) =>
  AUTO_COMPACT_MODES.find((mode) => mode.value === parseAutoCompactMode(value))?.label ?? "Off";
const thresholdLabel = (value: Json | undefined) =>
  typeof value === "number" ? `${Math.round(value / 1_000)}k tokens` : "150k tokens";

export function GeneralPage() {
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
  const [hapticStyle, setHapticStyleState] = useState<HapticProfile>(hapticProfile);
  const [hapticSample, setHapticSample] = useState(5);
  const [crashReports, setCrashReportsState] = useState(crashReportsEnabled);
  useEffect(() => subscribeCrashReports(() => setCrashReportsState(crashReportsEnabled())), []);

  const recoveryOn = [resumeValue, afterLimitValue, mergeWhenGreenValue].filter(Boolean).length;
  const recoverySummary = recoveryOn === 0 ? "Off" : recoveryOn === 3 ? "All on" : `${recoveryOn} of 3 on`;
  const compactSummary =
    autoCompactValue === "off"
      ? "Off"
      : `${compactLabel(autoCompactValue)} · ${Math.round(autoCompactThresholdValue / 1_000)}k`;
  const notificationsSummary = !notifications ? "Off" : notificationSound ? "Alerts & sound" : "Alerts only";
  const recapSummary = recap ? `After ${recapMinutesLabel(recapMinutes)}` : "Off";
  const computerFeatures = [
    tabFocus ? "Tab focus" : null,
    currentPlatform() === "mac" && haptics ? "Haptics" : null,
    crashReports ? "Crash reports" : null,
  ].filter(Boolean);
  const computerSummary = computerFeatures.length > 0 ? computerFeatures.join(" · ") : "Off";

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
            icon: RefreshCw,
            summary: recoverySummary,
            content: (
              <Group>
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
            ),
          },
          {
            title: "Context & cleanup",
            description: "Auto-compact and settle idle threads.",
            icon: SlidersHorizontal,
            summary: compactSummary,
            content: (
              <Group>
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
            ),
          },
          {
            title: "Notifications",
            description: "System alerts, sounds and toast placement.",
            icon: Bell,
            summary: notificationsSummary,
            content: (
              <Group>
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
            ),
          },
          {
            title: "Chat recaps",
            description: "Choose when returning to a chat shows a recap.",
            icon: MessageSquareText,
            summary: recapSummary,
            content: (
              <Group>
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
            ),
          },
          {
            title: "This computer",
            description: "Presence, keyboard focus, trackpad haptics and crash reporting.",
            icon: Laptop,
            summary: computerSummary,
            content: (
              <Group>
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
                  <>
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
                      subtitle="Subtle taps on switches, sliders, pickers, send and stop."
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
                    {haptics && (
                      <>
                        <Row
                          title="Haptic feel"
                          reset={
                            hapticStyle !== HAPTIC_PROFILE_DEFAULT
                              ? () => {
                                  setHapticProfile(HAPTIC_PROFILE_DEFAULT);
                                  setHapticStyleState(HAPTIC_PROFILE_DEFAULT);
                                }
                              : undefined
                          }
                          subtitle={
                            hapticStyle === "subtle"
                              ? "Light alignment snaps on controls; no hover taps."
                              : hapticStyle === "tactile"
                                ? "Firmer taps with a double-tap on send and copy."
                                : "Snappy detents on controls plus a light tap on Send hover."
                          }
                        >
                          <Choice
                            label="Haptic feel"
                            value={hapticStyle}
                            options={[
                              { value: "subtle", label: "Subtle" },
                              { value: "crisp", label: "Crisp" },
                              { value: "tactile", label: "Tactile" },
                            ]}
                            onChange={(v) => {
                              setHapticProfile(v);
                              setHapticStyleState(v);
                            }}
                          />
                        </Row>
                        <Row
                          title="Try patterns"
                          subtitle="Compare the three macOS trackpad patterns and a double-tap."
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Action onClick={() => haptic("alignment")}>Alignment</Action>
                            <Action onClick={() => haptic("level")}>Level</Action>
                            <Action onClick={() => haptic("generic")}>Generic</Action>
                            <Action onClick={() => playHapticStep(["alignment", 55, "generic"])}>
                              Double
                            </Action>
                          </div>
                        </Row>
                        <Row
                          title="Try slider detents"
                          subtitle="Drag to feel step ticks and endpoint snaps for the selected feel."
                        >
                          <Slider
                            label="Try slider detents"
                            value={hapticSample}
                            min={0}
                            max={10}
                            step={1}
                            unit="steps"
                            onChange={setHapticSample}
                          />
                        </Row>
                      </>
                    )}
                  </>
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
