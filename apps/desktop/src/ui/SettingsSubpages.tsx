import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { fieldFade } from "../lib/fade";
import { isImeEvent } from "../lib/ime";
import { useApp } from "../state/store";
import { ResetRegion, SectionTitle, SettingsSummary } from "./settingsKit";

export interface SettingsSubpage {
  title: string;
  icon?: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  preview?: string;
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
  const control = target.matches(FOCUSABLE)
    ? target
    : (target.querySelector<HTMLElement>(`:is(${FOCUSABLE}):not([data-setting-hint])`) ??
      target.querySelector<HTMLElement>("[data-setting-hint]"));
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

export function handleSettingsBack(event: KeyboardEvent, onBack: () => void) {
  if (event.defaultPrevented || isImeEvent(event)) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
  if (!isSettingsBackKey(event)) return;
  event.preventDefault();
  event.stopPropagation();
  onBack();
}

/** Shared back-shortcut handler for Settings detail pages (⌘[, Alt+←). */
export function useSettingsBackShortcut(active: boolean, onBack: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => handleSettingsBack(event, onBack);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, onBack]);
}

export function jumpFade({
  scrollLeft,
  scrollWidth,
  clientWidth,
}: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth">) {
  return { none: "", top: "fade-left", bottom: "fade-right", both: "fade-x" }[
    fieldFade(scrollLeft, scrollWidth, clientWidth)
  ];
}

export function handleJumpWheel(
  el: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth">,
  event: Pick<WheelEvent, "ctrlKey" | "deltaMode" | "deltaX" | "deltaY" | "preventDefault">,
) {
  const { deltaMode, deltaX, deltaY } = event;
  if (event.ctrlKey || Math.abs(deltaX) >= Math.abs(deltaY)) return;
  const edges = fieldFade(el.scrollLeft, el.scrollWidth, el.clientWidth);
  if (edges !== "both" && edges !== (deltaY > 0 ? "bottom" : "top")) return;
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? el.clientWidth : 1;
  el.scrollLeft += deltaY * unit;
  event.preventDefault();
}

function SettingsJumps({ children }: { children: ReactNode }) {
  const nav = useRef<HTMLElement>(null);
  const [fade, setFade] = useState("");
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    const sync = () => setFade(jumpFade(el));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    const onWheel = (event: WheelEvent) => handleJumpWheel(el, event);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      observer.disconnect();
    };
  }, []);

  return (
    <nav
      ref={nav}
      aria-label="On this page"
      className={`rc-settings-jumps ${fade}`}
      onScroll={(event) => setFade(jumpFade(event.currentTarget))}
      onFocus={({ target }) => {
        if (target.matches(":focus-visible")) {
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }}
    >
      <div className="flex w-max gap-1.5 p-1">{children}</div>
    </nav>
  );
}

export function SettingsSubpages({
  children,
  pages,
}: {
  title: string;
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
    const disclosure = target instanceof HTMLDetailsElement;
    if (disclosure) target.open = true;
    if (focus) (disclosure ? target.querySelector("summary") : target)?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }, []);

  useLayoutEffect(() => {
    if (active) jump(active);
  }, [active, jump]);

  return (
    <div ref={root}>
      <ResetRegion active>
        {pages.length > 2 && pages.every((page) => page.icon) && (
          <SettingsJumps>
            {pages.map(({ title, icon: Icon }) => (
              <button type="button" key={title} onClick={() => jump(title, true)}>
                {Icon && <Icon size={14} />}
                {title}
              </button>
            ))}
          </SettingsJumps>
        )}
        {children}
        {pages.map((page) =>
          page.preview ? (
            <SettingsDisclosure key={page.title} title={page.title} preview={page.preview}>
              {page.content}
            </SettingsDisclosure>
          ) : (
            <section
              key={page.title}
              data-settings-subpage={page.title}
              tabIndex={-1}
              aria-label={page.title}
            >
              {!page.headed && <SectionTitle title={page.title} />}
              {page.content}
            </section>
          ),
        )}
      </ResetRegion>
    </div>
  );
}

export function SettingsDisclosure({
  title,
  preview,
  children,
}: {
  title: string;
  preview?: string;
  children: ReactNode;
}) {
  return (
    <details
      data-settings-subpage={preview ? title : undefined}
      data-setting={preview ? undefined : title}
      className="rc-settings-disclosure"
    >
      <SettingsSummary className="gap-3 px-4 py-3 hover:bg-fill-subtle">
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <span className="block font-medium text-body text-fg">{title}</span>
          {preview && <span className="block text-callout text-fg-muted">{preview}</span>}
        </span>
      </SettingsSummary>
      {children}
    </details>
  );
}
