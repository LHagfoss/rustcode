export interface NewThreadTitle {
  readonly before: string;
  readonly after: string;
  readonly withoutProject: string;
}

export const NEW_THREAD_TITLES: readonly [NewThreadTitle, ...NewThreadTitle[]] = [
  {
    before: "What should we build in ",
    after: "?",
    withoutProject: "What should we build?",
  },
  {
    before: "What's on the agenda for ",
    after: "?",
    withoutProject: "What's on the agenda today?",
  },
  {
    before: "Where should we start in ",
    after: "?",
    withoutProject: "Where should we start?",
  },
  {
    before: "What are we shipping in ",
    after: "?",
    withoutProject: "What are we shipping today?",
  },
  {
    before: "What's next in ",
    after: "?",
    withoutProject: "What's next?",
  },
  {
    before: "Ready to dive into ",
    after: "?",
    withoutProject: "Ready to dive in?",
  },
  {
    before: "What shall we tackle in ",
    after: "?",
    withoutProject: "What shall we tackle?",
  },
  {
    before: "What are we working on in ",
    after: "?",
    withoutProject: "What are we working on today?",
  },
];

export type StarterPromptIcon =
  | "chart"
  | "gauge"
  | "clock"
  | "diff"
  | "pr"
  | "layers"
  | "zap"
  | "branch"
  | "search"
  | "code"
  | "wrench"
  | "checks";

export interface StarterPrompt {
  readonly id: string;
  readonly icon: StarterPromptIcon;
  readonly label: string;
  readonly prompt: string;
  readonly needsProject?: boolean;
}

export const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    id: "usage-stats",
    icon: "chart",
    label: "Query my RustCode usage and thread stats",
    prompt:
      "Query my RustCode data store and usage history for the past 30 days, then display a visual breakdown of my tokens, cost, top projects, and busiest harnesses.",
  },
  {
    id: "plan-limits",
    icon: "gauge",
    label: "Check live plan limits and spending forecast",
    prompt:
      "Check my current usage limits across harnesses, show how much headroom is left in each window, and forecast my spend for the rest of the week.",
  },
  {
    id: "weekly-recap",
    icon: "clock",
    label: "Recap what I worked on this week across threads",
    prompt:
      "Look through my RustCode threads from the past 7 days and summarize what shipped, what is still in progress, and any loose ends to pick back up.",
  },
  {
    id: "heavy-threads",
    icon: "zap",
    label: "Find my slowest or most expensive threads",
    prompt:
      "Query the RustCode data store for my highest-token and longest-running threads, and visualize which tool calls or turns took the most time.",
  },
  {
    id: "review-diff",
    icon: "diff",
    label: "Review my uncommitted changes for bugs",
    prompt:
      "Inspect my current git diff, flag potential bugs, edge cases, or missing tests, and suggest targeted improvements before I commit.",
    needsProject: true,
  },
  {
    id: "open-prs",
    icon: "pr",
    label: "Check open pull requests and failing CI",
    prompt:
      "List the open pull requests in this repository with their review and CI status, and summarize what is blocking any failing checks.",
    needsProject: true,
  },
  {
    id: "project-architecture",
    icon: "layers",
    label: "Map out this project's architecture",
    prompt:
      "Explore this repository and give me a concise visual overview of its architecture, key modules, data flow, and where to make changes.",
    needsProject: true,
  },
  {
    id: "plan-feature",
    icon: "branch",
    label: "Plan a new feature step by step",
    prompt:
      "Help me plan a new feature in this codebase: inspect the relevant files first, propose a clean implementation plan, and call out edge cases before editing.",
    needsProject: true,
  },
  {
    id: "scan-todos",
    icon: "search",
    label: "Scan the repo for risky patterns and TODOs",
    prompt:
      "Search this repository for TODOs, FIXMEs, and fragile error handling, then rank the highest-impact cleanups worth tackling next.",
    needsProject: true,
  },
  {
    id: "recent-commits",
    icon: "code",
    label: "Summarize recent commits and hot files",
    prompt:
      "Analyze the last 30 git commits in this repository and visualize the most frequently changed areas, recent themes, and any churn hotspots.",
    needsProject: true,
  },
  {
    id: "diagnose-failure",
    icon: "wrench",
    label: "Diagnose a failing test or build error",
    prompt:
      "Help me diagnose a failing test or build error in this project — check the current branch status and recent changes, and walk me through the root cause.",
    needsProject: true,
  },
  {
    id: "triage-issues",
    icon: "checks",
    label: "Triage open issues and suggest quick wins",
    prompt:
      "Fetch the open GitHub issues for this repository, group them by area, and highlight a few quick wins we could knock out today.",
    needsProject: true,
  },
];

export const NEW_THREAD_PROMPT_COUNT = 3;

function boundedIndex(length: number, rng: () => number): number {
  const sample = rng();
  const clamped = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999999999999) : 0;
  return Math.floor(clamped * length);
}

/** Picks one randomized heading for a new thread. */
export function pickNewThreadTitle(rng: () => number = Math.random): NewThreadTitle {
  return NEW_THREAD_TITLES[boundedIndex(NEW_THREAD_TITLES.length, rng)] ?? NEW_THREAD_TITLES[0];
}

/** Picks up to `count` distinct starter prompts, filtering out repo-only ones when no folder is open. */
export function pickStarterPrompts(
  count: number = NEW_THREAD_PROMPT_COUNT,
  options: { hasProject?: boolean; rng?: () => number } = {},
): StarterPrompt[] {
  const { hasProject = true, rng = Math.random } = options;
  const pool = hasProject ? [...STARTER_PROMPTS] : STARTER_PROMPTS.filter((item) => !item.needsProject);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = boundedIndex(i + 1, rng);
    const current = pool[i];
    const swap = pool[j];
    if (current && swap) {
      pool[i] = swap;
      pool[j] = current;
    }
  }
  return pool.slice(0, Math.max(0, count));
}
