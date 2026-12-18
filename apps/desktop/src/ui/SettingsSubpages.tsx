import { type ComponentType, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { isImeEvent } from "../lib/ime";
import { useApp } from "../state/store";
import { ResetRegion, SectionTitle } from "./settingsKit";

export interface SettingsSubpage {
  title: string;
  description?: string;
  icon?: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  summary?: ReactNode;
  badge?: ReactNode;
  headed?: boolean;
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
  const root = useRef<HTMLDivElement>(null);
  const jump = useCallback((title: string, focus = false) => {
    if (!root.current) return;
    const target = [...root.current.querySelectorAll<HTMLElement>("[data-settings-subpage]")].find(
      (el) => el.dataset.settingsSubpage === title,
    );
    if (focus) target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }, []);

  useLayoutEffect(() => {
    if (active) jump(active);
  }, [active, jump]);

  return (
    <div ref={root}>
      <ResetRegion active>
        {pages.length > 2 && pages.every((page) => page.icon) && (
          <nav aria-label="On this page" className="rc-settings-jumps">
            {pages.map(({ title, icon: Icon }) => (
              <button type="button" className="rc-icon-action" key={title} onClick={() => jump(title, true)}>
                {Icon && <Icon size={14} />}
                {title}
              </button>
            ))}
          </nav>
        )}
        {children}
        {pages.map((page) => (
          <section
            key={page.title}
            data-settings-subpage={page.title}
            tabIndex={-1}
            aria-label={page.title}
            className="scroll-mt-16"
          >
            {!page.headed && <SectionTitle title={page.title} />}
            {page.content}
          </section>
        ))}
      </ResetRegion>
    </div>
  );
}
