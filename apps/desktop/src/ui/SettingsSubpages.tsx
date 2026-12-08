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
import { setSettingsSubpage, useApp } from "../state/store";
import { ChevronRight } from "./icons";
import { cx } from "./primitives";
import { Group, ResetRegion, useSettingsPageMeta } from "./settingsKit";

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

/** How many frames a search landing waits for its row to draw before it lands on the page title. */
export const LANDING_FRAMES = 30;

const FOCUSABLE =
  "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])";

/** Puts the keyboard on a landed row: its first control, or the row itself when it has none. */
export function focusSetting(target: HTMLElement) {
  const control = target.matches(FOCUSABLE) ? target : target.querySelector<HTMLElement>(FOCUSABLE);
  if (control) {
    control.focus({ preventScroll: true });
    return;
  }
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/**
 * ⌘[ or Alt+← steps back out of a Settings detail page. Esc is not one of them:
 * it closes Settings from any depth (App.tsx), so one press is always enough.
 */
export function isSettingsBackKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">) {
  return (
    (event.altKey && !event.metaKey && !event.ctrlKey && event.key === "ArrowLeft") ||
    (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "[")
  );
}

/** Shared back-shortcut handler for Settings detail pages (⌘[, Alt+←). */
export function useSettingsBackShortcut(active: boolean, onBack: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeEvent(event)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (!isSettingsBackKey(event)) return;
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
  const section = useApp((s) => s.settings);
  const open = useApp((s) => s.settingsSubpage);
  const active =
    open && open.section === section && pages.some((page) => page.title === open.title) ? open.title : null;
  const [motion, setMotion] = useState<"none" | "in" | "back">("none");
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set(active ? [active] : []));
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<{ button: HTMLButtonElement; scrollTop: number } | null>(null);
  const shown = useRef(active);

  if (active && !visited.has(active)) setVisited(new Set([...visited, active]));

  const back = useCallback(() => setSettingsSubpage(null), []);

  useSettingsBackShortcut(active !== null, back);

  const activePage = active ? pages.find((page) => page.title === active) : undefined;
  const activeDescription = activePage?.description;
  const activeIcon = activePage?.icon;
  const meta = useMemo(
    () =>
      active
        ? {
            title: active,
            description: activeDescription,
            icon: activeIcon,
            back: { label: title, onClick: back },
          }
        : null,
    [active, activeDescription, activeIcon, back, title],
  );
  useSettingsPageMeta(meta);

  useLayoutEffect(() => {
    if (shown.current === active) return;
    const left = shown.current;
    const leaving = left !== null && active === null;
    shown.current = active;
    setMotion(leaving ? "back" : origin.current && active ? "in" : "none");
    const main = root.current?.closest("main");
    if (!main) return;
    if (active) {
      main.scrollTop = 0;
      if (origin.current) main.querySelector("h1")?.focus({ preventScroll: true });
    } else if (origin.current) {
      main.scrollTop = origin.current.scrollTop;
      origin.current.button.focus({ preventScroll: true });
      origin.current = null;
    } else if (left) {
      const link = [...(root.current?.querySelectorAll<HTMLButtonElement>("[data-subpage-link]") ?? [])].find(
        (button) => button.dataset.subpageLink === left,
      );
      link?.scrollIntoView({ block: "nearest" });
      link?.focus({ preventScroll: true });
    }
  }, [active]);

  return (
    <div ref={root}>
      <div hidden={active !== null} className={cx(active === null && motion === "back" && "rc-subpage-back")}>
        <ResetRegion active={active === null}>{children}</ResetRegion>
        {pages.length > 0 && (
          <Group title={groupTitle}>
            {pages.map((page) => {
              const Icon = page.icon;
              return (
                <button
                  key={page.title}
                  type="button"
                  data-subpage-link={page.title}
                  className="group/sub flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-fill-subtle active:bg-fill"
                  onClick={(event) => {
                    const button = event.currentTarget;
                    origin.current = { button, scrollTop: button.closest("main")?.scrollTop ?? 0 };
                    setSettingsSubpage(page.title);
                  }}
                >
                  {Icon && (
                    <span
                      aria-hidden
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg-muted shadow-1 group-hover/sub:text-fg"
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
      {pages
        .filter((page) => visited.has(page.title))
        .map((page) => (
          <div
            key={page.title}
            data-settings-subpage={page.title}
            hidden={active !== page.title}
            className={cx(active === page.title && motion === "in" && "rc-subpage-in")}
          >
            <ResetRegion active={active === page.title}>{page.content}</ResetRegion>
          </div>
        ))}
    </div>
  );
}
