import { useEffect, useRef, useState } from "react";
import { composerField } from "../lib/composerField";
import { setDraft } from "../state/store";
import {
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
  setDraft("new", prompt);
  requestAnimationFrame(() => {
    const field = composerField();
    if (!field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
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
      className={cx("flex flex-col gap-0.5 pt-2", banner && "rc-heading-over-image")}
    >
      {prompts.map((item) => {
        const Icon = PROMPT_ICONS[item.icon];
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => applyStarterPrompt(item.prompt)}
            className={cx(
              "group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-callout",
              banner
                ? "rc-text-over-image-small text-fg hover:bg-fill"
                : "text-fg-muted hover:bg-fill hover:text-fg",
            )}
          >
            <Icon
              size={16}
              className={cx("shrink-0", banner ? "text-fg" : "text-fg-muted group-hover:text-fg")}
            />
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </section>
  );
}
