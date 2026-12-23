/**
 * Curated loop templates and interactive Orbit empty state for 1-click loop creation.
 */

import { useState } from "react";
import { projectName } from "../acp/types";
import {
  activeTemplate,
  LOOP_PRIORITIES,
  type Loop,
  type LoopDraft,
  type LoopPriority,
  saveLoopResult,
} from "../state/loops";
import { askConfirm } from "../state/store";
import { Folder, Plus } from "./icons";
import { Play } from "./iconsExtra";
import { LoopGroupDivider, OrbitDial, PriorityDot } from "./LoopOrbit";
import { cardSurface, cx, interactiveCardSurface, Pill, Spinner } from "./primitives";
import { Select } from "./Select";

export interface ReadyLoopTemplate {
  id: string;
  name: string;
  description: string;
  priority: LoopPriority;
  cadence: string;
  cron: string;
  prompt: string;
  script?: string;
  director?: boolean;
  readOnly: boolean;
  starter?: boolean;
}

export const READY_LOOP_TEMPLATES: readonly ReadyLoopTemplate[] = [
  {
    id: "ci-watch",
    name: "CI watch",
    description: "Checks main branch CI runs and wakes you only when a job breaks.",
    priority: 1,
    cadence: "Every 4 hours",
    cron: "0 */4 * * *",
    prompt:
      "Check CI on main. Tell me only if something broke, with the failing job and its first error. Start with 'Nothing to report' if all checks are green.",
    script: "gh run list --branch main --status failure --limit 5",
    readOnly: true,
    starter: true,
  },
  {
    id: "bug-hunt",
    name: "Bug hunt",
    description: "Scans recent commits for regressions, race conditions, and silent failures.",
    priority: 1,
    cadence: "Daily at 09:00",
    cron: "0 9 * * *",
    prompt:
      "Review the last 24 hours of commits on main for real bugs, regressions, or unhandled edge cases. Start with 'Nothing to report' if nothing serious is found.",
    readOnly: true,
    starter: true,
  },
  {
    id: "simplify-sweep",
    name: "Simplify sweep",
    description: "Finds dead code, duplicated helpers, and overly complex modules worth cleaning up.",
    priority: 2,
    cadence: "Weekdays at 10:00",
    cron: "0 10 * * 1-5",
    prompt:
      "Inspect recently touched files for dead code or unnecessary complexity. Report the single highest-value cleanup with exact file paths, or start with 'Nothing to report'.",
    readOnly: true,
    starter: true,
  },
  {
    id: "security-sweep",
    name: "Security sweep",
    description: "Audits recent changes for auth gaps, injection risks, and leaked secrets.",
    priority: 1,
    cadence: "Weekly on Monday",
    cron: "0 8 * * 1",
    prompt:
      "Audit recent commits and dependency changes for security issues, credential leaks, or unsafe shell/SQL handling. Report only concrete findings, else start with 'Nothing to report'.",
    readOnly: true,
  },
  {
    id: "pr-digest",
    name: "Open PR digest",
    description: "Summarizes stale or failing pull requests that need a review or rebase.",
    priority: 2,
    cadence: "Weekdays at 09:00",
    cron: "0 9 * * 1-5",
    prompt:
      "List open pull requests with failing checks or waiting on review for more than 24 hours. Start with 'Nothing to report' if the queue is clear.",
    readOnly: true,
  },
  {
    id: "director",
    name: "Director",
    description: "Checks stopped project threads and nudges stalled work forward automatically.",
    priority: 2,
    cadence: "Every 30 minutes",
    cron: "*/30 * * * *",
    prompt: "Check the stopped thread and continue it if there is a clear next step.",
    director: true,
    readOnly: false,
  },
];

function templateDraft(template: ReadyLoopTemplate, workspace: string): LoopDraft {
  return {
    name: template.name,
    workspace,
    prompt: template.prompt,
    cron: template.cron,
    readOnly: template.readOnly,
    script: template.script,
    director: template.director,
    priority: template.priority,
  };
}

function TemplateCard({
  template,
  workspace,
  host,
  active = false,
  highlight = false,
  onCreated,
  onError,
}: {
  template: ReadyLoopTemplate;
  workspace: string;
  host: string;
  active?: boolean;
  highlight?: boolean;
  onCreated: (name: string) => void;
  onError: (error: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);

  const turnOn = async () => {
    if (!workspace || busy) return;
    setBusy(true);
    try {
      await saveLoopResult(templateDraft(template, workspace), host);
      onCreated(template.name);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cx("flex min-w-0 flex-col gap-3 px-4 pt-4 pb-3", interactiveCardSurface)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-semibold text-title3 text-fg">{template.name}</h3>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-fill-subtle px-1.5 py-0.5 font-mono text-caption text-fg-muted">
              <PriorityDot priority={template.priority} />P{template.priority}
            </span>
          </div>
          <p className="mt-1.5 line-clamp-2 text-callout text-fg-muted">{template.description}</p>
        </div>
        <Pill
          size="sm"
          prominent={highlight}
          disabled={!workspace || busy}
          onClick={() =>
            active
              ? askConfirm({
                  title: "Create another autopilot?",
                  message: `${template.name} is already on in ${workspace}. Both will run independently.`,
                  action: "Create another",
                  run: turnOn,
                })
              : void turnOn()
          }
        >
          {busy ? <Spinner size={12} /> : <Play size={12} />}
          {busy ? "Starting…" : active ? "Add another" : "Turn on"}
        </Pill>
      </div>
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-border pt-3 text-caption text-fg-muted">
        <span>{template.cadence}</span>
        <span className="flex items-center gap-1">
          {template.readOnly ? "Read-only" : "Full access"}
          {template.script ? " · Pre-check script" : ""}
        </span>
      </div>
    </div>
  );
}

function projectOptions(projects: readonly string[]) {
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const path of projects) {
    const name = projectName(path);
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  return projects.map((value) => {
    const name = projectName(value);
    return { value, label: name && !repeated.has(name) ? name : value };
  });
}

export function LoopTemplatesView({
  loops,
  projects,
  host,
  onCreated,
  onError,
}: {
  loops: readonly Loop[];
  projects: readonly string[];
  host: string;
  onCreated: (name: string) => void;
  onError: (error: unknown) => void;
}) {
  const [selected, setSelected] = useState(projects[0] ?? "");
  const workspace = projects.includes(selected) ? selected : (projects[0] ?? "");

  return (
    <div className="flex flex-col gap-5">
      <div className={cx("flex flex-wrap items-center justify-between gap-3 px-4 py-3", cardSurface)}>
        <div className="flex items-center gap-2 text-callout text-fg-muted">
          <Folder size={14} className="text-fg-muted" />
          <span>Turn on a ready-made autopilot for</span>
        </div>
        {projects.length > 0 ? (
          <Select
            label="Project"
            value={workspace}
            options={projectOptions(projects)}
            onChange={setSelected}
          />
        ) : (
          <span className="text-caption text-fg-muted">Open a project first to turn on templates.</span>
        )}
      </div>
      {LOOP_PRIORITIES.map((priority) => {
        const items = READY_LOOP_TEMPLATES.filter((t) => t.priority === priority);
        if (!items.length) return null;
        return (
          <section key={priority} aria-label={`P${priority} templates`} className="flex flex-col gap-2">
            <LoopGroupDivider
              label={`P${priority}`}
              count={items.length}
              tone={priority === 1 ? "danger" : priority === 2 ? "warning" : "accent"}
            />
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {items.map((template) => (
                <TemplateCard
                  key={template.id}
                  template={template}
                  active={activeTemplate(loops, host, workspace, template.name)}
                  workspace={workspace}
                  host={host}
                  highlight={template.starter}
                  onCreated={onCreated}
                  onError={onError}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function EmptyLoopsOverview({
  projects,
  host,
  onCreated,
  onError,
  onNewChat,
  onNewManual,
}: {
  projects: readonly string[];
  host: string;
  onCreated: (name: string) => void;
  onError: (error: unknown) => void;
  onNewChat: () => void;
  onNewManual: () => void;
}) {
  const [selected, setSelected] = useState(projects[0] ?? "");
  const workspace = projects.includes(selected) ? selected : (projects[0] ?? "");
  const starters = READY_LOOP_TEMPLATES.filter((t) => t.starter);

  return (
    <div className="flex flex-col gap-5">
      <section className={cx("flex flex-col items-center gap-6 px-6 py-6 sm:flex-row", cardSurface)}>
        <OrbitDial rings={[]} runsPerDay={0} dormant />
        <div className="flex min-w-0 flex-1 flex-col gap-2 text-center sm:text-left">
          <h2 className="font-semibold text-title2 text-fg">Put your repo on autopilot</h2>
          <p className="max-w-lg text-callout text-fg-muted">
            Autopilots run agents on a schedule or webhook in the background and surface only what needs you
            in Review. Turn on a starter below or describe your own in chat.
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2 sm:justify-start">
            <Pill prominent onClick={onNewChat}>
              <Plus size={13} />
              Describe an autopilot in chat
            </Pill>
            <Pill quiet onClick={onNewManual}>
              Configure manually
            </Pill>
            {projects.length > 1 && (
              <Select
                label="Project"
                value={workspace}
                options={projectOptions(projects)}
                onChange={setSelected}
              />
            )}
          </div>
        </div>
      </section>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {starters.map((template, index) => (
          <TemplateCard
            key={template.id}
            template={template}
            workspace={workspace}
            host={host}
            highlight={index === 0}
            onCreated={onCreated}
            onError={onError}
          />
        ))}
      </div>
    </div>
  );
}
