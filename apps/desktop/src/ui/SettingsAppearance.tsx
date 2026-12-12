import { useState, useSyncExternalStore } from "react";
import { isTauri } from "../acp/transport";
import { useLiveBackdrop } from "../lib/backdrop/config";
import { useBanner } from "../lib/banner";
import { hasMaterial } from "../lib/material";
import { revealPath } from "../lib/native";
import { dirname } from "../lib/paths";
import { appPlatform } from "../lib/platform";
import {
  readWebSurfacePreference,
  subscribeWebSurface,
  type WebSurface,
  writeWebSurfacePreference,
} from "../lib/pwa";
import { hasShell } from "../lib/shell";
import { BUILTIN_THEMES, cssName, type Theme, TOKENS } from "../lib/themes";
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
import { Check, Minus, Plus, Sparkles } from "./icons";
import { Image, Palette, TextWrap } from "./iconsExtra";
import { LiveBackgroundGroup } from "./LiveBackgroundGroup";
import { cx, noTextHelpers, Switch } from "./primitives";
import { SettingsSubpages } from "./SettingsSubpages";
import { SidebarDensitySetting, SidebarToolbarSetting } from "./SidebarDensitySetting";
import { Action, Choice, fieldClass, Group, Row, SectionTitle, Slider } from "./settingsKit";

// hidden and inert, so closing Settings shows the thread exactly where it was.
// A grouped nav on the left searches every row's title and keywords
// (settingsIndex.ts) and shows one page at a time beside it; picking a result
// opens its page and lights the row. After SettingsView.swift.
// Server-backed pages (Harnesses, Connections, Capabilities, Appearance's
// themes, Usage, Statistics) read and write through `_rustcode/*` requests.
// Diagnostics (DiagnosticsPage.tsx) asks the shell about the server itself.

/** A small picture of the app in a theme's own colours: sidebar, rows, a reply and the composer. */
function ThemePreview({ theme }: { theme: Theme }) {
  const t = theme.tokens;
  const r = theme.radius === "sharp" ? 2 : theme.radius === "round" ? 7 : 4;
  return (
    <div className="flex h-[88px] w-full overflow-hidden" style={{ background: t.bg }} aria-hidden>
      <div className="flex w-[25%] flex-col gap-1 p-1.5" style={{ background: t.sidebar }}>
        <div className="h-2.5" style={{ background: t.surface_2, borderRadius: r }} />
        <div className="h-1.5 w-4/5" style={{ background: t.text_muted, opacity: 0.5, borderRadius: 2 }} />
        <div className="h-1.5 w-3/5" style={{ background: t.text_faint, opacity: 0.5, borderRadius: 2 }} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="flex flex-col gap-1">
          <div className="ml-auto h-2.5 w-1/2" style={{ background: t.surface_2, borderRadius: r }} />
          <div className="h-1.5 w-4/5" style={{ background: t.text, opacity: 0.7, borderRadius: 2 }} />
          <div className="h-1.5 w-2/3" style={{ background: t.text_muted, opacity: 0.6, borderRadius: 2 }} />
        </div>
        <div
          className="flex h-4 items-center justify-between px-1"
          style={{ background: t.surface, borderRadius: r + 2, boxShadow: `0 0 0 1px ${t.border}` }}
        >
          <div className="h-1 w-1/3 rounded-full" style={{ background: t.text_faint }} />
          <div className="size-2 rounded-full" style={{ background: t.accent }} />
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
      className="group flex min-w-0 flex-col gap-1.5 text-left"
    >
      <span
        className={cx(
          "relative block overflow-hidden rounded-lg ring-1 ring-inset ring-fg/10",
          active && "outline-2 outline-offset-2 outline-fg",
        )}
      >
        <ThemePreview theme={theme} />
        {active && (
          <span className="absolute top-1 right-1 flex size-4 items-center justify-center rounded-full bg-fg text-bg">
            <Check size={10} strokeWidth={3} />
          </span>
        )}
      </span>
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-0.5">
        <span className={cx("truncate text-callout", active ? "font-medium text-fg" : "text-fg-muted")}>
          {theme.name}
        </span>
        <span className="shrink-0 text-caption text-fg-muted">
          {theme.source === "builtin" ? theme.mode : theme.source}
        </span>
        <span aria-hidden className="ml-auto flex -space-x-0.5">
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
      subtitle="Resizes the whole interface, including text, panels, and controls."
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
  const liveBackdrop = useLiveBackdrop();
  const banner = useBanner();
  const themes = snapshot?.themes.length ? snapshot.themes : BUILTIN_THEMES;
  const userPath = themes.find((t) => t.source === "user" && t.path)?.path;
  const userDir = userPath
    ? dirname(userPath)
    : appPlatform() === "windows"
      ? "%APPDATA%\\rustcode\\themes"
      : "~/.config/rustcode/themes";
  const fontLabel = font === "inter" ? "Inter" : font === "system" ? "System" : "Rounded";
  const sizeLabel = textSize === "small" ? "Default" : textSize === "medium" ? "Large" : "Larger";
  const effectsSummary = `${reduceTransparency ? "Solid" : "Frosted"} · ${sidebarDensity === "compact" ? "Compact" : "Detailed"}`;
  const backgroundSummary = banner.name
    ? "Custom image"
    : liveBackdrop.amount > 0 || liveBackdrop.threadAmount > 0
      ? "Live backdrop"
      : "None";
  return (
    <SettingsSubpages
      title="Appearance"
      pages={[
        {
          title: "Themes",
          description: "Choose a theme, create one or inspect its colors.",
          icon: Palette,
          summary: active,
          content: (
            <>
              <Group
                title="Theme"
                action={
                  <div className="flex items-center gap-2">
                    {hasShell() && (
                      <Action size="sm" onClick={() => revealPath(userDir)}>
                        Open folder
                      </Action>
                    )}
                    <Action size="sm" onClick={() => setCreating(!creating)} aria-expanded={creating}>
                      New theme
                    </Action>
                  </div>
                }
                footer={
                  supported === false
                    ? "This server has no theme files yet. Update RustCode to add your own."
                    : `Theme files live in ${userDir}; edits apply live. See docs/themes.md.`
                }
              >
                <div
                  role="radiogroup"
                  aria-label="Theme"
                  className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-4 p-4"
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
              <TokenList />
            </>
          ),
        },
        {
          title: "Text & scale",
          description: "Font, interface scale and text size.",
          icon: TextWrap,
          summary: `${fontLabel} · ${sizeLabel}`,
          content: (
            <Group>
              <Row
                title="Font"
                reset={font !== SETTINGS_DEFAULTS.font ? () => setFont(SETTINGS_DEFAULTS.font) : undefined}
                subtitle="For the interface and chat. Code stays monospaced."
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
                subtitle="Applies to chat and the sidebar."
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
                  <span className="rounded-xl bg-fill px-3 py-2">Where is the app icon?</span>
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
          description: "Transparency, streaming text and sidebar layout.",
          icon: Sparkles,
          summary: effectsSummary,
          content: (
            <Group>
              <Row
                title="Animate streaming text"
                reset={
                  animateStreaming ? undefined : () => setAnimateStreaming(SETTINGS_DEFAULTS.animateStreaming)
                }
                subtitle="New words fade in as the model writes them."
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
                subtitle="Window surfaces turn solid. Your system can also enable this."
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
                  subtitle="How much of the desktop shows through panes, cards and menus."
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
                <div className="w-full max-w-72 rounded-lg bg-fill px-3 py-2">
                  {sidebarDensity === "detailed" && (
                    <div className="mb-1 flex justify-between text-sub text-fg-muted">
                      <span>rustcode</span>
                      <span>Local</span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 text-callout">
                    <span className="truncate">Update the app icon</span>
                    <span className="text-sub text-fg-muted">2m</span>
                  </div>
                </div>
              </div>
              <SidebarToolbarSetting />
              {!isTauri() && <WebLayoutSetting />}
            </Group>
          ),
        },
        {
          title: "Backgrounds",
          description: "Live background and chat background.",
          icon: Image,
          summary: backgroundSummary,
          content: (
            <>
              <LiveBackgroundGroup />
              <ChatBackgroundGroup />
            </>
          ),
        },
      ]}
    >
      <Group title="Mode">
        <Row
          title="Light or dark"
          reset={mode !== SETTINGS_DEFAULTS.theme ? () => setTheme(SETTINGS_DEFAULTS.theme) : undefined}
          subtitle="System follows your operating system."
        >
          <Choice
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
  };
  return (
    <Row
      title="Web layout"
      reset={pref !== "auto" ? () => writeWebSurfacePreference(null) : undefined}
      subtitle="Automatic uses the touch-first mobile view on phones and the full workspace on wider screens."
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
function TokenList() {
  const [open, setOpen] = useState(false);
  return (
    <section className="mb-6">
      <SectionTitle
        title="Tokens"
        action={
          <Action size="sm" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide" : "Show"}
          </Action>
        }
      />
      {open && (
        <div className="rc-expand grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2 rounded-xl bg-surface p-3">
          {TOKENS.map((t) => (
            <div key={t} className="flex items-center gap-2 rounded-lg bg-surface-2 px-2 py-1.5">
              <span
                className="size-4 shrink-0 rounded-xs ring-1 ring-inset ring-fg/10"
                style={{ background: `var(${cssName(t)})` }}
              />
              <span className="truncate font-mono text-caption text-fg-muted">{t}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
