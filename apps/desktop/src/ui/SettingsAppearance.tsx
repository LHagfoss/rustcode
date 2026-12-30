import { useState, useSyncExternalStore } from "react";
import { isTauri } from "../acp/transport";
import { hasMaterial } from "../lib/material";
import { revealPath } from "../lib/native";
import { dirname } from "../lib/paths";
import { appPlatform } from "../lib/platform";
import {
  currentWebSurface,
  readWebSurfacePreference,
  subscribeWebSurface,
  type WebSurface,
  writeWebSurfacePreference,
} from "../lib/pwa";
import { hasShell } from "../lib/shell";
import { BUILTIN_THEMES, cssName, ROLES, type Theme, TOKENS } from "../lib/themes";
import { TRANSPARENCY_MAX, TRANSPARENCY_MIN } from "../lib/transparency";
import { getZoom, stepZoom, subscribeZoom, ZOOM_DEFAULT, ZOOM_MAX, ZOOM_MIN, zoomLabel } from "../lib/zoom";
import { useSidebarDensity } from "../state/sidebarPrefs";
import {
  createTheme,
  SETTINGS_DEFAULTS,
  setActiveTheme,
  setAnimateStreaming,
  setFont,
  setReduceTransparency,
  setTextSize,
  setTheme,
  setWindowTransparency,
  toast,
  useApp,
} from "../state/store";
import { ChatBackgroundGroup } from "./ChatBackgroundGroup";
import { HarnessIcon } from "./HarnessIcon";
import { Check, Layers, LayoutGrid, Minus, Plus, Rows3, SunMoon } from "./icons";
import { LiveBackgroundGroup } from "./LiveBackgroundGroup";
import { cx, noTextHelpers, Switch } from "./primitives";
import { SettingsPreviewChoice } from "./SettingsPreviewChoice";
import { SettingsDisclosure, SettingsSubpages } from "./SettingsSubpages";
import { SidebarDensitySetting, SidebarToolbarSetting } from "./SidebarDensitySetting";
import { RowLayout } from "./SidebarRowLayout";
import { Action, Choice, fieldClass, Group, Row, Slider } from "./settingsKit";
import { rowTitleTint } from "./sidebarRowStyle";

/** A small picture of the app in a theme's own colours: sidebar, rows, a reply and the composer. */
function ThemePreview({ theme }: { theme: Theme }) {
  const t = theme.tokens;
  const r = theme.radius === "sharp" ? 2 : theme.radius === "round" ? 7 : 4;
  return (
    <div className="flex h-[88px] w-full overflow-hidden" style={{ background: t.bg }} aria-hidden>
      <div className="flex w-[25%] flex-col gap-1 p-1.5" style={{ background: t.sidebar }}>
        <div className="h-2.5" style={{ background: t.sidebar_selected ?? t.surface_2, borderRadius: r }} />
        <div className="h-1.5 w-4/5" style={{ background: t.text_muted, opacity: 0.5, borderRadius: 2 }} />
        <div className="h-1.5 w-3/5" style={{ background: t.text_faint, opacity: 0.5, borderRadius: 2 }} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="flex flex-col gap-1">
          <div
            className="ml-auto h-2.5 w-1/2"
            style={{ background: t.message ?? t.surface_2, borderRadius: r }}
          />
          <div className="h-1.5 w-4/5" style={{ background: t.text, opacity: 0.7, borderRadius: 2 }} />
          <div className="h-1.5 w-2/3" style={{ background: t.text_muted, opacity: 0.6, borderRadius: 2 }} />
        </div>
        <div
          className="flex h-4 items-center justify-between px-1"
          style={{
            background: t.composer_hue ?? t.surface,
            borderRadius: r + 2,
            boxShadow: `0 0 0 1px ${t.composer_border ?? t.border}`,
          }}
        >
          <div className="h-1 w-1/3 rounded-full" style={{ background: t.text_faint }} />
          <div className="size-2 rounded-full" style={{ background: t.send ?? t.accent }} />
        </div>
      </div>
    </div>
  );
}

function ThemeCard({ theme, active, onPick }: { theme: Theme; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onPick}
      className="rc-theme-card group flex min-w-0 flex-col gap-1.5 rounded-lg p-1.5 text-left"
    >
      <span className="relative block overflow-hidden rounded-md ring-1 ring-inset ring-fg/10">
        <ThemePreview theme={theme} />
        {active && (
          <span className="absolute top-1 right-1 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
            <Check size={10} strokeWidth={3} />
          </span>
        )}
      </span>
      <span className="flex flex-nowrap items-center gap-1.5 px-0.5">
        <span className="flex min-w-0 flex-1 items-baseline gap-1">
          <span className={cx("truncate text-callout", active ? "font-medium text-fg" : "text-fg-muted")}>
            {theme.name}
          </span>
          {(theme.source !== "builtin" || theme.name.toLowerCase() !== theme.mode.toLowerCase()) && (
            <span className="shrink-0 text-caption text-fg-muted">
              {theme.source === "builtin" ? theme.mode : theme.source}
            </span>
          )}
        </span>
        <span aria-hidden className="flex shrink-0 -space-x-0.5">
          {(["accent", "success", "warning", "danger"] as const).map((token) => (
            <span
              key={token}
              className="size-2.5 rounded-full ring-1 ring-surface"
              style={{ background: theme.tokens[token] }}
            />
          ))}
        </span>
      </span>
    </button>
  );
}

function NewTheme({ base, onDone }: { base: string; onDone: () => void }) {
  const [name, setName] = useState("");
  const [cli, setCli] = useState<string | null>(null);
  const valid = /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
  const create = async () => {
    try {
      const path = await createTheme(name, base);
      if (path === null) {
        setCli(`rc theme new ${name} --from ${base}`);
        return;
      }
      await setActiveTheme(name);
      toast(path ? `Created ${path}` : "Theme created", "success");
      onDone();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  return (
    <div className="rc-expand rule-t flex flex-col gap-2 px-4 py-3">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={name}
          onChange={(e) => {
            setName(e.target.value.toLowerCase());
            setCli(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && valid && void create()}
          placeholder="theme-name"
          aria-label="Theme name"
          aria-invalid={name.length > 0 && !valid}
          {...noTextHelpers}
          className={cx(fieldClass, "flex-1 font-mono")}
        />
        <Action onClick={onDone}>Cancel</Action>
        <Action prominent disabled={!valid} onClick={() => void create()}>
          Create
        </Action>
      </div>
      {name.length > 0 && !valid ? (
        <p className="m-0 text-caption text-warning">
          A theme name is lowercase letters, digits and dashes, up to 64, starting with a letter or digit.
        </p>
      ) : cli ? (
        <p className="m-0 text-caption text-fg-muted">
          This server cannot create themes from the app. In a terminal:{" "}
          <code className="selectable rounded-xs bg-fill px-1 py-px font-mono text-fg">{cli}</code>
        </p>
      ) : (
        <p className="m-0 text-caption text-fg-muted">A copy of {base} in your themes folder, to edit.</p>
      )}
    </div>
  );
}

function UIScaleSetting() {
  const scale = useSyncExternalStore(subscribeZoom, getZoom, getZoom);
  const change = (direction: -1 | 0 | 1) => {
    void stepZoom(direction).catch(() => toast("Could not change UI scale", "error"));
  };
  return (
    <Row
      title="UI scale"
      subtitle="Resize text, panels, and controls together."
      reset={scale === ZOOM_DEFAULT ? undefined : () => change(0)}
    >
      <div role="group" aria-label="UI scale" className="flex items-center gap-2">
        <Action aria-label="Decrease UI scale" disabled={scale === ZOOM_MIN} onClick={() => change(-1)}>
          <Minus size={14} />
        </Action>
        <output className="w-10 text-center font-medium text-callout text-fg tabular">
          {zoomLabel(scale)}
        </output>
        <Action aria-label="Increase UI scale" disabled={scale === ZOOM_MAX} onClick={() => change(1)}>
          <Plus size={14} />
        </Action>
      </div>
    </Row>
  );
}

export function AppearancePage() {
  const mode = useApp((s) => s.theme);
  const font = useApp((s) => s.font);
  const textSize = useApp((s) => s.textSize);
  const animateStreaming = useApp((s) => s.animateStreaming);
  const reduceTransparency = useApp((s) => s.reduceTransparency);
  const windowTransparency = useApp((s) => s.windowTransparency);
  const active = useApp((s) => s.themeActive);
  const snapshot = useApp((s) => s.themes);
  const supported = useApp((s) => s.features.themes);
  const [creating, setCreating] = useState(false);
  const [sidebarDensity] = useSidebarDensity();
  const themes = snapshot?.themes.length ? snapshot.themes : BUILTIN_THEMES;
  const userPath = themes.find((t) => t.source === "user" && t.path)?.path;
  const userDir = userPath
    ? dirname(userPath)
    : appPlatform() === "windows"
      ? "%APPDATA%\\rustcode\\themes"
      : "~/.config/rustcode/themes";
  return (
    <SettingsSubpages
      title="Appearance"
      pages={[
        {
          title: "Themes",
          icon: SunMoon,
          headed: true,
          content: (
            <>
              <Group
                title="Theme"
                intro="Select a palette or make your own."
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    {hasShell() && (
                      <Action size="sm" onClick={() => revealPath(userDir)}>
                        Open folder
                      </Action>
                    )}
                    <Action
                      size="sm"
                      disabled={!supported}
                      onClick={async () => {
                        const { openThemeEditor } = await import("./ThemeEditor");
                        openThemeEditor();
                      }}
                    >
                      Edit colors
                    </Action>
                    <Action size="sm" onClick={() => setCreating(!creating)} aria-expanded={creating}>
                      New theme
                    </Action>
                  </div>
                }
                footer={
                  supported === false
                    ? "Update RustCode to add custom themes."
                    : `Stored in ${userDir}. Edits apply live.`
                }
              >
                <div
                  role="radiogroup"
                  aria-label="Theme"
                  className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-3 p-3"
                >
                  {themes.map((t) => (
                    <ThemeCard
                      key={`${t.source}/${t.name}`}
                      theme={t}
                      active={t.name === active && (mode === "system" ? true : t.mode === mode)}
                      onPick={() => void setActiveTheme(t.name)}
                    />
                  ))}
                </div>
                {creating && <NewTheme base={active} onDone={() => setCreating(false)} />}
              </Group>
              <TokenList theme={themes.find((theme) => theme.name === active)} />
            </>
          ),
        },
        {
          title: "Text & scale",
          icon: Rows3,
          headed: true,
          content: (
            <Group title="Text & scale" intro="See how messages look as you adjust the text.">
              <Row
                title="Font"
                reset={font !== SETTINGS_DEFAULTS.font ? () => setFont(SETTINGS_DEFAULTS.font) : undefined}
              >
                <Choice
                  label="Font"
                  value={font}
                  onChange={setFont}
                  options={[
                    { value: "inter", label: "Inter" },
                    { value: "system", label: "System" },
                    { value: "rounded", label: "Rounded" },
                  ]}
                />
              </Row>
              <UIScaleSetting />
              <Row
                title="Text size"
                reset={
                  textSize !== SETTINGS_DEFAULTS.textSize
                    ? () => setTextSize(SETTINGS_DEFAULTS.textSize)
                    : undefined
                }
              >
                <Choice
                  label="Text size"
                  value={textSize}
                  onChange={setTextSize}
                  options={[
                    { value: "small", label: "Default" },
                    { value: "medium", label: "Large" },
                    { value: "large", label: "Larger" },
                  ]}
                />
              </Row>
              <div aria-hidden="true" className="px-4 py-3 text-body">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sub text-fg-muted">Chat preview</span>
                  <span className="rounded-xl bg-message px-3 py-2">Where is the app icon?</span>
                </div>
                <div className="mt-3">
                  The icon lives in <code className="rounded-xs bg-fill px-1 font-mono">assets/icon.svg</code>
                  . It scales with the window.
                </div>
              </div>
            </Group>
          ),
        },
        {
          title: "Effects & layout",
          icon: LayoutGrid,
          preview: "Streaming text, transparency, and layout",
          content: (
            <Group>
              <Row
                title="Animate streaming text"
                reset={
                  animateStreaming ? undefined : () => setAnimateStreaming(SETTINGS_DEFAULTS.animateStreaming)
                }
              >
                <Switch
                  label="Animate streaming text"
                  checked={animateStreaming}
                  onChange={setAnimateStreaming}
                />
              </Row>
              <Row
                title="Reduce transparency"
                reset={
                  reduceTransparency !== SETTINGS_DEFAULTS.reduceTransparency
                    ? () => setReduceTransparency(SETTINGS_DEFAULTS.reduceTransparency)
                    : undefined
                }
                subtitle="Use solid window surfaces."
              >
                <Switch
                  label="Reduce transparency"
                  checked={reduceTransparency}
                  onChange={setReduceTransparency}
                />
              </Row>
              {hasMaterial() && !reduceTransparency && (
                <Row
                  title="Window transparency"
                  reset={
                    windowTransparency !== SETTINGS_DEFAULTS.windowTransparency
                      ? () => setWindowTransparency(SETTINGS_DEFAULTS.windowTransparency)
                      : undefined
                  }
                >
                  <Slider
                    label="Window transparency"
                    value={windowTransparency}
                    min={TRANSPARENCY_MIN}
                    max={TRANSPARENCY_MAX}
                    step={2}
                    unit="%"
                    onChange={setWindowTransparency}
                  />
                </Row>
              )}
              <SidebarDensitySetting />
              <div aria-hidden="true" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <span className="text-sub text-fg-muted">Sidebar preview</span>
                <div className="w-full max-w-72 rounded-lg bg-fill">
                  <RowLayout
                    variant={sidebarDensity === "compact" ? "slim" : "card"}
                    compact={sidebarDensity === "compact"}
                    project="rustcode"
                    title={
                      <span
                        className={rowTitleTint({ recedes: false, compact: sidebarDensity === "compact" })}
                      >
                        Update the app icon
                      </span>
                    }
                    status="2m"
                    branch="feat/app-icon"
                    model={<HarnessIcon id="codex" size={14} />}
                  />
                </div>
              </div>
              <SidebarToolbarSetting />
              {!isTauri() && <WebLayoutSetting />}
            </Group>
          ),
        },
        {
          title: "Backgrounds",
          icon: Layers,
          headed: true,
          preview: "Live and chat backgrounds",
          content: (
            <div>
              <LiveBackgroundGroup />
              <ChatBackgroundGroup />
            </div>
          ),
        },
      ]}
    >
      <Group title="Mode" intro="System follows your computer’s light or dark setting.">
        <Row
          stacked
          title="Light or dark"
          reset={mode !== SETTINGS_DEFAULTS.theme ? () => setTheme(SETTINGS_DEFAULTS.theme) : undefined}
        >
          <SettingsPreviewChoice
            label="Appearance"
            value={mode}
            onChange={setTheme}
            options={[
              { value: "system", label: "System" },
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
            ]}
          />
        </Row>
      </Group>
    </SettingsSubpages>
  );
}

/** Lets browser users switch between automatic viewport detection, the mobile PWA, and the desktop web layout. */
function WebLayoutSetting() {
  const pref = useSyncExternalStore<"auto" | WebSurface>(
    subscribeWebSurface,
    () => readWebSurfacePreference() ?? "auto",
    () => "auto",
  );
  const pick = (value: "auto" | WebSurface) => {
    writeWebSurfacePreference(value === "auto" ? null : value);
    if (currentWebSurface() === "mobile") useApp.setState({ settings: null });
  };
  return (
    <Row
      title="Web layout"
      reset={pref !== "auto" ? () => pick("auto") : undefined}
      subtitle="Automatic shows the mobile view on phones and the full workspace on wider screens."
    >
      <Choice
        label="Web layout"
        value={pref}
        onChange={pick}
        options={[
          { value: "auto", label: "Auto" },
          { value: "mobile", label: "Mobile" },
          { value: "desktop", label: "Desktop" },
        ]}
      />
    </Row>
  );
}

/** The live tokens, for theme authors: what each variable resolves to now. */
function TokenList({ theme }: { theme: Theme | undefined }) {
  const visible = [...TOKENS, ...ROLES.filter((role) => theme?.tokens[role])];
  return (
    <SettingsDisclosure title="Tokens">
      <Group>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2 p-3">
          {visible.map((t) => (
            <div key={t} className="flex items-center gap-2 rounded-lg bg-surface-2 px-2 py-1.5">
              <span
                className="size-4 shrink-0 rounded-xs ring-1 ring-inset ring-fg/10"
                style={{ background: `var(${cssName(t)})` }}
              />
              <span className="truncate font-mono text-caption text-fg-muted">{t}</span>
            </div>
          ))}
        </div>
      </Group>
    </SettingsDisclosure>
  );
}
