import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../state/store";
import { ChevronRight } from "./icons";
import { Group, useSettingsPageMeta } from "./settingsKit";

interface Subpage {
  title: string;
  description: string;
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

export function SettingsSubpages({
  title,
  children,
  pages,
}: {
  title: string;
  children?: ReactNode;
  pages: Subpage[];
}) {
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<{ button: HTMLButtonElement; scrollTop: number } | null>(null);
  const landing = useApp((s) => s.settingsLanding);
  const section = useApp((s) => s.settings);

  const back = useCallback(() => setActive(null), []);
  const meta = useMemo(
    () => (active ? { title: active, back: { label: title, onClick: back } } : null),
    [active, back, title],
  );
  useSettingsPageMeta(meta);

  useLayoutEffect(() => {
    if (!landing || landing.section !== section || !root.current) return;
    const target = findSetting(root.current, landing.title);
    const page = target?.closest<HTMLElement>("[data-settings-subpage]");
    origin.current = null;
    setActive(page?.dataset.settingsSubpage ?? null);
  }, [landing, section]);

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
      <div hidden={active !== null}>
        {children}
        <Group>
          {pages.map((page) => (
            <button
              key={page.title}
              type="button"
              className="flex min-h-14 w-full items-center gap-4 px-4 py-3 text-left hover:bg-fill-subtle"
              onClick={(event) => {
                const button = event.currentTarget;
                origin.current = { button, scrollTop: button.closest("main")?.scrollTop ?? 0 };
                setActive(page.title);
              }}
            >
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-body text-fg">{page.title}</span>
                <span className="mt-1 block text-callout text-fg-muted">{page.description}</span>
              </span>
              <ChevronRight size={16} className="shrink-0 text-fg-muted" />
            </button>
          ))}
        </Group>
      </div>
      {pages.map((page) => (
        <div key={page.title} data-settings-subpage={page.title} hidden={active !== page.title}>
          {page.content}
        </div>
      ))}
    </div>
  );
}
