import { useEffect, useRef, useState } from "react";
import { composerField } from "../lib/composerField";
import { setShowNewThreadPrompts } from "../state/settingsActions";
import { toast } from "../state/store";
import { prefillNewThread } from "../state/threadOpen";
import {
  ArrowUpRight,
  ChartColumn,
  Clock,
  Code,
  FileDiff,
  Gauge,
  GitBranch,
  GitPullRequest,
  Layers,
  ListChecks,
  type LucideIcon,
  Search,
  Wrench,
  Zap,
} from "./icons";
import { NEW_THREAD_PROMPT_COUNT, pickStarterPrompts, type StarterPromptIcon } from "./newThreadPrompts";
import { cx } from "./primitives";

const PROMPT_ICONS: Record<StarterPromptIcon, LucideIcon> = {
  chart: ChartColumn,
  gauge: Gauge,
  clock: Clock,
  diff: FileDiff,
  pr: GitPullRequest,
  layers: Layers,
  zap: Zap,
  branch: GitBranch,
  search: Search,
  code: Code,
  wrench: Wrench,
  checks: ListChecks,
};

function applyStarterPrompt(prompt: string) {
  if (!prefillNewThread(prompt)) return;
  requestAnimationFrame(() => {
    const field = composerField();
    if (!field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
}

/** Hides starter prompts and offers an undoable toast pointing to Settings. */
export function hideNewThreadPrompts() {
  setShowNewThreadPrompts(false);
  toast("Prompt suggestions hidden. Turn them back on in Settings › Chat.", "info", {
    action: { label: "Undo", run: () => setShowNewThreadPrompts(true) },
  });
}

/** Clickable starter prompts under the new-thread composer. */
export function NewThreadSuggestions({ project, banner }: { project: string | null; banner: boolean }) {
  const hasProject = Boolean(project);
  const [prompts, setPrompts] = useState(() => pickStarterPrompts(NEW_THREAD_PROMPT_COUNT, { hasProject }));
  const prevHasProject = useRef(hasProject);

  useEffect(() => {
    if (prevHasProject.current === hasProject) return;
    prevHasProject.current = hasProject;
    setPrompts(pickStarterPrompts(NEW_THREAD_PROMPT_COUNT, { hasProject }));
  }, [hasProject]);

  if (prompts.length === 0) return null;

  return (
    <section
      aria-label="Prompt suggestions"
      className={cx(
        "@container flex w-full flex-col items-center gap-2 pt-3",
        banner && "rc-heading-over-image",
      )}
    >
      <div className="grid w-full grid-cols-1 gap-2 @lg:grid-cols-3">
        {prompts.map((item) => {
          const Icon = PROMPT_ICONS[item.icon];
          return (
            <button
              type="button"
              key={item.id}
              onClick={() => applyStarterPrompt(item.prompt)}
              className={cx(
                "rc-icon-action rc-prompt-card group relative flex min-w-0 items-center gap-2 rounded-xl border border-border px-3 py-3 text-left text-callout font-medium hover:border-border-strong @lg:flex-col @lg:items-start",
                banner
                  ? "rc-text-over-image-small bg-surface/75 text-fg enabled:hover:bg-surface/90"
                  : "bg-surface/75 text-fg-muted hover:bg-surface hover:text-fg",
              )}
            >
              <Icon size={18} className={cx("shrink-0", banner ? "text-fg" : "text-accent")} />
              <ArrowUpRight
                aria-hidden
                size={16}
                className="rc-prompt-arrow absolute right-3 top-3 hidden opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 @lg:block"
              />
              <span className="leading-5">{item.label}</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={hideNewThreadPrompts}
        className={cx(
          "rounded-full px-2 py-0.5 text-caption",
          banner
            ? "rc-text-over-image-small text-fg/80 hover:bg-surface/60 hover:text-fg"
            : "text-fg-faint hover:bg-fill-subtle hover:text-fg-muted",
        )}
      >
        Don't show again
      </button>
    </section>
  );
}
