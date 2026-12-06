import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isImeEvent } from "../lib/ime";
import { useApp } from "../state/store";
import { ChevronRight } from "./icons";
import { cx } from "./primitives";
import { Group, useSettingsPageMeta } from "./settingsKit";

export interface SettingsSubpage {
  title: string;
  description: string;
  icon?: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  summary?: ReactNode;
  badge?: ReactNode;
  content: ReactNode;
}

export function findSetting(root: ParentNode, title: string, visibleOnly = false): HTMLElement | undefined {
  const nodes = [...root.querySelectorAll<HTMLElement>("[data-setting]")].filter(
    (node) => !visibleOnly || !node.closest("[hidden]"),
  );
  return (
    nodes.find((node) => node.dataset.setting === title) ??
    nodes.find((node) => node.dataset.setting?.startsWith(title))
  );
}

/** Shared back-shortcut handler for Settings detail pages (Esc, ⌘[, Alt+←). */
export function useSettingsBackShortcut(active: boolean, onBack: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeEvent(event)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const isEsc = event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey;
      const isBack =
        (event.altKey && !event.metaKey && !event.ctrlKey && event.key === "ArrowLeft") ||
        (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "[");
      if (!isEsc && !isBack) return;
      event.preventDefault();
      onBack();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, onBack]);
}

export function SettingsSubpages({
  title,
  groupTitle,
  children,
  pages,
}: {
  title: string;
  groupTitle?: string;
  children?: ReactNode;
  pages: SettingsSubpage[];
}) {
  const [active, setActive] = useState<string | null>(null);
  const [motion, setMotion] = useState<"none" | "in" | "back">("none");
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<{ button: HTMLButtonElement; scrollTop: number } | null>(null);
  const landing = useApp((s) => s.settingsLanding);
  const section = useApp((s) => s.settings);
  const navTick = useApp((s) => s.settingsNavTick);
  const lastTick = useRef(navTick);

  const back = useCallback(() => {
    setMotion("back");
    setActive(null);
  }, []);

  useSettingsBackShortcut(active !== null, back);

  const meta = useMemo(
    () => (active ? { title: active, back: { label: title, onClick: back } } : null),
    [active, back, title],
  );
  useSettingsPageMeta(meta);

  useLayoutEffect(() => {
    if (landing && landing.section === section && root.current) {
      lastTick.current = navTick;
      const target = findSetting(root.current, landing.title);
      const page = target?.closest<HTMLElement>("[data-settings-subpage]");
      origin.current = null;
      setMotion("none");
      setActive(page?.dataset.settingsSubpage ?? null);
      return;
    }
    if (navTick !== lastTick.current) {
      lastTick.current = navTick;
      origin.current = null;
      setMotion((prev) => (active ? "back" : prev));
      setActive(null);
    }
  }, [landing, section, navTick, active]);

  useLayoutEffect(() => {
    const main = root.current?.closest("main");
    if (!main) return;
    if (active) {
      main.scrollTop = 0;
      if (origin.current) main.querySelector("h1")?.focus({ preventScroll: true });
    } else if (origin.current) {
      main.scrollTop = origin.current.scrollTop;
      origin.current.button.focus({ preventScroll: true });
      origin.current = null;
    }
  }, [active]);

  return (
    <div ref={root}>
      <div hidden={active !== null} className={cx(active === null && motion === "back" && "rc-subpage-back")}>
        {children}
        {pages.length > 0 && (
          <Group title={groupTitle}>
            {pages.map((page) => {
              const Icon = page.icon;
              return (
                <button
                  key={page.title}
                  type="button"
                  className="group/sub flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-fill-subtle active:bg-fill"
                  onClick={(event) => {
                    const button = event.currentTarget;
                    origin.current = { button, scrollTop: button.closest("main")?.scrollTop ?? 0 };
                    setMotion("in");
                    setActive(page.title);
                  }}
                >
                  {Icon && (
                    <span
                      aria-hidden
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill-subtle text-fg-muted group-hover/sub:bg-fill group-hover/sub:text-fg"
                    >
                      <Icon size={16} strokeWidth={1.75} />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-body text-fg">{page.title}</span>
                    <span className="mt-0.5 block text-callout text-fg-muted leading-normal">
                      {page.description}
                    </span>
                  </span>
                  {page.badge}
                  {page.summary !== undefined && page.summary !== null && page.summary !== "" && (
                    <span className="max-w-44 shrink-0 truncate text-callout text-fg-muted">
                      {page.summary}
                    </span>
                  )}
                  <ChevronRight
                    size={16}
                    className="shrink-0 text-fg-faint group-hover/sub:text-fg motion-safe:transition-transform motion-safe:duration-150 motion-safe:group-hover/sub:translate-x-0.5"
                  />
                </button>
              );
            })}
          </Group>
        )}
      </div>
      {pages.map((page) => (
        <div
          key={page.title}
          data-settings-subpage={page.title}
          hidden={active !== page.title}
          className={cx(active === page.title && motion === "in" && "rc-subpage-in")}
        >
          {page.content}
        </div>
      ))}
    </div>
  );
}
