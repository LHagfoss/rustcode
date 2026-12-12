import type { ComponentType } from "react";
import type { SettingsSection } from "../state/appState";
import { GlideHighlight } from "./GlideHighlight";
import { cx, Tooltip } from "./primitives";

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
    <div className="relative flex flex-col gap-3">
      <GlideHighlight
        radius="rounded-md"
        hoverFill="bg-fill-subtle"
        currentFill="bg-fill"
        currentTestId="settings-nav-highlight"
      />
      {groups.map((group, index) => (
        <div
          key={group.heading ?? group.pages[0]?.id}
          className={cx("flex flex-col gap-0.5", index > 0 && "pt-1")}
        >
          {group.heading && (
            <div className="px-2 pb-1 font-medium text-caption text-fg-faint">{group.heading}</div>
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
                  onClick={() => onOpen(s.id)}
                  className={cx(
                    "group/nav relative flex h-8 items-center gap-2 rounded-md px-2 text-left text-callout",
                    current ? "font-medium text-fg" : "text-fg-muted hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden
                    className={cx(
                      "relative z-10 flex size-5 shrink-0 items-center justify-center",
                      current ? "text-fg" : "text-fg-muted group-hover/nav:text-fg",
                    )}
                  >
                    <s.icon size={16} strokeWidth={1.8} />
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
