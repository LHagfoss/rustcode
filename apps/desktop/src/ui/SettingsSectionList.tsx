import { type ComponentType, useState } from "react";
import type { SettingsSection } from "../state/appState";
import { GlideHighlight } from "./GlideHighlight";
import { ChevronRight } from "./icons";
import { cx, Tooltip } from "./primitives";

export interface SettingsNavPage {
  id: SettingsSection;
  label: string;
  description: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
}

export interface SettingsNavGroup {
  heading?: string;
  preview?: string;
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
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [previous, setPrevious] = useState(section);
  if (previous !== section) {
    setPrevious(section);
    setExpanded({});
  }
  return (
    <div className="relative flex shrink-0 flex-col gap-2">
      <GlideHighlight
        radius="rounded-md"
        hoverFill="bg-fill-subtle"
        currentFill="bg-fill-strong"
        currentTestId="settings-nav-highlight"
      />
      {groups.map(({ heading, preview, pages }) => {
        const selected = pages.find((page) => page.id === section);
        const open = !heading || (expanded[heading] ?? Boolean(selected));
        const alerts = pages.filter((page) => attention[page.id]).map((page) => page.label);
        return (
          <div key={heading ?? pages[0]?.id} className="flex flex-col">
            {heading && (
              <button
                type="button"
                aria-expanded={open}
                aria-label={heading}
                aria-description={
                  !open && alerts.length ? `Needs attention: ${alerts.join(", ")}` : undefined
                }
                onClick={() => setExpanded({ ...expanded, [heading]: !open })}
                className="flex items-center gap-2 rounded-md px-3 py-2 text-left hover:bg-fill-subtle"
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold text-body">{heading}</span>
                  {!open && (
                    <span className="block text-callout text-fg-muted">{selected?.label ?? preview}</span>
                  )}
                </span>
                {!open && alerts.length > 0 && (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                )}
                <ChevronRight
                  size={14}
                  className={cx(
                    "shrink-0 text-fg-muted motion-safe:transition-transform",
                    open && "rotate-90",
                  )}
                />
              </button>
            )}
            {open &&
              pages.map((s) => {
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
                      onClick={() => onOpen(s.id)}
                      className={cx(
                        "group/nav relative flex h-9 items-center gap-3 rounded-md px-3 text-left text-body",
                        current ? "font-semibold text-fg" : "text-fg/90 hover:text-fg",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cx(
                          "relative z-10 flex size-5 shrink-0 items-center justify-center",
                          current ? "text-fg" : "text-fg-muted group-hover/nav:text-fg",
                        )}
                      >
                        <s.icon size={18} strokeWidth={1.8} />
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
        );
      })}
    </div>
  );
}
