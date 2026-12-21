import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { paintAppearance } from "../lib/appearance";
import { applyTheme, cssName, ROLES, resolveTheme, type Theme, TOKENS } from "../lib/themes";
import { openSettings, setActiveTheme, toast, useApp } from "../state/store";
import { cx, noTextHelpers } from "./primitives";
import { Action, fieldClass } from "./settingsKit";
import { type ColorKey, type Draft, editTheme, inspectColor, textContrast } from "./themeEditing";
import "./ThemeEditor.css";

const keys = [...TOKENS, ...ROLES];
const label = (key: ColorKey) => (key === "bg" ? "background" : key.replaceAll("_", " "));
const initial: Draft = { tokens: {} };

export function openThemeEditor() {
  const existing = document.getElementById("theme-editor");
  if (existing) {
    openSettings(null);
    existing.focus();
    return;
  }
  const state = useApp.getState();
  const mode = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  const base = resolveTheme(state.themes, state.themeActive, mode);
  const host = document.createElement("div");
  host.id = "theme-editor";
  host.tabIndex = -1;
  for (const token of [
    "bg",
    "surface",
    "text",
    "text_muted",
    "border_strong",
    "accent",
    "accent_text",
  ] as const) {
    host.style.setProperty(cssName(token), base.tokens[token]);
  }
  host.style.setProperty("--color-fg", base.tokens.text);
  host.style.setProperty("--color-fg-muted", base.tokens.text_muted);
  host.style.setProperty("--color-accent", base.tokens.accent);
  host.style.setProperty("--color-accent-fg", base.tokens.accent_text);
  document.body.append(host);
  const root = createRoot(host);
  openSettings(null);
  root.render(
    <ThemeEditor
      base={base}
      close={() => {
        root.unmount();
        host.remove();
        paintAppearance();
        openSettings("appearance");
      }}
    />,
  );
}

function ThemeEditor({ base, close }: { base: Theme; close: () => void }) {
  const [history, setHistory] = useState<Draft[]>([initial]);
  const draft = history.at(-1) ?? initial;
  const [name, setName] = useState("");
  const [key, select] = useState<ColorKey>("bg");
  const [query, search] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [inspect, setInspect] = useState(false);
  const [left, setLeft] = useState(false);
  const [hover, setHover] = useState<ColorKey>();
  const [hex, setHex] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const source = draft.generated ?? base;
  const tokens = { ...source.tokens, ...draft.tokens };
  const ratio = textContrast(tokens.text, tokens.bg);
  const visible = keys.filter((k) => label(k).includes(query.trim().toLowerCase().replaceAll("_", " ")));
  const valid = /^#[a-f0-9]{6}$/i.test(hex);
  const invalid = !valid && (!!hex || !!tokens[key]);
  const validName = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);
  function push(next: Draft) {
    setError("");
    setHistory((old) => [...old.slice(-99), next]);
  }
  function change(value: string) {
    setHex(value);
    if (/^#[a-f0-9]{6}$/i.test(value)) push({ ...draft, tokens: { ...draft.tokens, [key]: value } });
  }
  useLayoutEffect(() => {
    const source = draft.generated ?? base;
    applyTheme({ ...source, tokens: { ...source.tokens, ...draft.tokens } }, document.documentElement, false);
    document.documentElement.dataset.theme = source.mode;
    const value = draft.tokens[key] ?? source.tokens[key];
    setHex(value?.slice(0, 7) ?? "");
  }, [draft, base, key]);

  useEffect(() => {
    if (!inspect) return;
    const mark = document.createElement("div");
    mark.className = "rc-inspect-color";
    document.body.append(mark);
    const target = (event: Event) =>
      event.target instanceof Element && !panel.current?.contains(event.target) ? event.target : null;
    const point = (event: PointerEvent) => {
      const el = target(event);
      mark.hidden = !el;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      Object.assign(mark.style, {
        top: rect.top + "px",
        left: rect.left + "px",
        width: rect.width + "px",
        height: rect.height + "px",
      });
      setHover(inspectColor(el));
    };
    const pick = (event: Event) => {
      const el = target(event);
      if (!el) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "click") {
        const role = inspectColor(el);
        select(role);
        search(label(role));
        setInspect(false);
      }
    };
    const leaveInspection = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setInspect(false);
      }
    };
    window.addEventListener("pointermove", point, true);
    window.addEventListener("pointerdown", pick, true);
    window.addEventListener("click", pick, true);
    window.addEventListener("keydown", leaveInspection, true);
    return () => {
      mark.remove();
      window.removeEventListener("pointermove", point, true);
      window.removeEventListener("pointerdown", pick, true);
      window.removeEventListener("click", pick, true);
      window.removeEventListener("keydown", leaveInspection, true);
    };
  }, [inspect]);

  async function submit(save: boolean) {
    setBusy(true);
    setError("");
    setInspect(false);
    try {
      if (save) {
        const saved = await editTheme(base.name, draft, name);
        await setActiveTheme(saved.name);
        toast(`Saved ${saved.name}`, "success");
        close();
      } else {
        const palette = { bg: tokens.bg, accent: tokens.accent };
        const generated = await editTheme(base.name, { palette, tokens: {} });
        push({ palette, generated, tokens: {} });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      ref={panel}
      role="dialog"
      aria-label="Theme editor"
      className="rc-theme-editor"
      style={left ? { left: 16, right: "auto" } : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <strong className="truncate text-body">Theme editor</strong>
        <Action size="sm" onClick={() => setLeft(!left)}>
          Move {left ? "right" : "left"}
        </Action>
        <Action
          size="sm"
          aria-pressed={inspect}
          prominent={inspect}
          onClick={() => {
            setHover(undefined);
            setInspect(!inspect);
          }}
        >
          {inspect ? "Stop" : "Inspect"}
        </Action>
      </div>
      <div className="flex items-center justify-between gap-2 text-caption text-fg-muted">
        <span className="truncate">{inspect ? (hover ? label(hover) : "Pick an element") : base.name}</span>
        <span className={cx("shrink-0 tabular", ratio < 4.5 && "text-warning")}>
          Text contrast {ratio.toFixed(2)}:1
        </span>
      </div>
      <input
        type="search"
        aria-label="Find color"
        placeholder="Find a color"
        value={query}
        onChange={(e) => search(e.target.value)}
        className={fieldClass}
        {...noTextHelpers}
      />
      <div className="rc-color-list">
        {visible.map((k) => (
          <button type="button" key={k} aria-pressed={k === key} onClick={() => select(k)}>
            <span
              className="size-4 shrink-0 rounded-xs ring-1 ring-fg/10"
              style={{ background: tokens[k] ?? `var(${cssName(k)},transparent)` }}
            />
            <span className="flex-1 truncate text-left">{label(k)}</span>
            <span className="font-mono text-caption text-fg-muted">{tokens[k] ?? "Auto"}</span>
          </button>
        ))}
        {!visible.length && <span className="text-caption text-fg-muted">No colors match</span>}
      </div>
      <div className="flex items-center justify-between gap-2">
        <strong className="truncate text-callout capitalize">{label(key)}</strong>
        <Action
          size="sm"
          disabled={busy || !draft.tokens[key]}
          onClick={() => {
            const next = { ...draft.tokens };
            delete next[key];
            push({ ...draft, tokens: next });
          }}
        >
          Reset
        </Action>
      </div>
      <div className="flex items-center gap-2">
        <input
          aria-label="Pick color"
          type="color"
          disabled={busy}
          value={valid ? hex : tokens.surface.slice(0, 7)}
          onChange={(e) => change(e.target.value)}
          className="h-7 w-10 cursor-pointer"
        />
        <input
          aria-label="Hex color"
          onFocus={(e) => e.target.select()}
          disabled={busy}
          {...noTextHelpers}
          placeholder="Auto"
          value={hex}
          maxLength={7}
          aria-invalid={invalid}
          onChange={(e) => change(e.target.value)}
          className={cx(fieldClass, "min-w-0 flex-1 font-mono")}
        />
        <Action
          size="sm"
          disabled={busy || history.length < 2}
          onClick={() => setHistory((old) => old.slice(0, -1))}
        >
          Undo
        </Action>
      </div>
      <Action disabled={busy || invalid} onClick={() => void submit(false)}>
        Generate from background and accent
      </Action>
      <p className="m-0 text-caption text-fg-muted">
        Generate a new OKLCH palette with automatic contrast. Undo restores your edits.
      </p>
      <input
        aria-label="New theme name"
        {...noTextHelpers}
        placeholder="Name your copy"
        aria-invalid={!!name && !validName}
        className={fieldClass}
        value={name}
        onChange={(e) => setName(e.target.value.toLowerCase())}
      />
      {name && !validName && (
        <span className="text-caption text-warning">
          Use up to 64 letters, digits, dashes or underscores. Start with a letter or digit.
        </span>
      )}
      {error && (
        <div role="alert" className="text-caption text-danger">
          {error}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Action onClick={close} disabled={busy}>
          Cancel
        </Action>
        <Action prominent disabled={busy || !validName || invalid} onClick={() => void submit(true)}>
          Save copy
        </Action>
      </div>
    </div>
  );
}
