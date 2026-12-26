import type { ComponentType } from "react";
import { KEYBOARD_NAV } from "../lib/focusModality";
import type { SettingsSection } from "../state/appState";
import { GlideHighlight } from "./GlideHighlight";
import { cx, Tooltip } from "./primitives";

export function moveSettingsFocus(event: KeyboardEvent, nav: HTMLElement) {
  const { key, target } = event;
  if (event.defaultPrevented || !["ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
  if (!(target instanceof HTMLElement) || !nav.contains(target)) return;
  const rows = [...nav.querySelectorAll<HTMLElement>("button[data-section]")];
  const current = rows.indexOf(target);
  if (!rows.length || (target !== nav && current < 0)) return;
  event.preventDefault();
  let next = current + (key === "ArrowDown" ? 1 : -1);
  if (key === "Home") next = 0;
  else if (key === "End") next = rows.length - 1;
  else if (current < 0) next = rows.findIndex((row) => row.ariaCurrent === "page");
  document.documentElement.setAttribute(KEYBOARD_NAV, "");
  rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
}

export interface SettingsNavPage {
  id: SettingsSection;
  label: string;
  description: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
}

export interface SettingsNavGroup {
  heading?: string;
  pages: SettingsNavPage[];
}

/**
 * The Settings pages, grouped under their headings. The hovered and the active page's fills
 * glide between rows as the sidebar's do (`GlideHighlight`).
 */
export function SettingsSectionList({
  groups,
  section,
  attention,
  onOpen,
}: {
  groups: SettingsNavGroup[];
  section: SettingsSection;
  attention: Partial<Record<SettingsSection, string>>;
  onOpen: (id: SettingsSection) => void;
}) {
  return (
    <div className="relative flex flex-col gap-2">
      <GlideHighlight
        radius="rounded-md"
        hoverFill="bg-fill-subtle"
        currentFill="bg-fill"
        currentTestId="settings-nav-highlight"
      />
      {groups.map((group) => (
        <div key={group.heading ?? group.pages[0]?.id} className="flex flex-col gap-0.5">
          {group.heading && (
            <div className="px-3 py-1 font-medium text-caption text-fg-muted">{group.heading}</div>
          )}
          {group.pages.map((s) => {
            const current = s.id === section;
            return (
              <Tooltip key={s.id} label={attention[s.id]} side="right">
                <button
                  type="button"
                  data-section={s.id}
                  data-glide-row=""
                  data-glide-current={current ? "" : undefined}
                  aria-current={current ? "page" : undefined}
                  aria-description={attention[s.id]}
                  onClick={(event) => {
                    onOpen(s.id);
                    if (event.detail === 0) document.documentElement.setAttribute(KEYBOARD_NAV, "");
                  }}
                  className={cx(
                    "rc-nav-item group/nav relative flex min-h-9 items-center gap-2 rounded-md px-3 text-left text-callout",
                    current ? "font-semibold text-fg" : "text-fg-muted hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden
                    className={cx(
                      "relative z-10 flex size-4 shrink-0 items-center justify-center",
                      current ? "text-fg" : "text-fg-muted group-hover/nav:text-fg",
                    )}
                  >
                    <s.icon size={16} />
                  </span>
                  <span className="relative z-10 min-w-0 flex-1 truncate">{s.label}</span>
                  {attention[s.id] && (
                    <span
                      data-testid={`settings-attention-${s.id}`}
                      aria-hidden
                      className="relative z-10 size-1.5 shrink-0 rounded-full bg-warning"
                    />
                  )}
                </button>
              </Tooltip>
            );
          })}
        </div>
      ))}
    </div>
  );
}
