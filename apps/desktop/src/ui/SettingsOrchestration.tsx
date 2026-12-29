import { useMemo } from "react";
import {
  activeDelegates,
  busiestThreadDelegates,
  effectivePerThreadLimit,
  MAX_DELEGATES_PER_THREAD,
  MAX_DELEGATES_TOTAL,
  MIN_DELEGATES_PER_THREAD,
  MIN_DELEGATES_TOTAL,
  WAKE_BATCH_DEFAULT_S,
  WAKE_BATCH_MAX_S,
} from "../state/orchestration";
import { serverSetting, WORKFLOW_LIMITS } from "../state/settingsRegistry";
import { useLoadScopeSettings, useProjectScope, useScopedSetting } from "../state/settingsScope";
import { SETTINGS_DEFAULTS, useApp } from "../state/store";
import { DelegatePresetsGroup } from "./DelegatePresets";
import { LimitFallbackGroup } from "./LimitFallback";
import { Switch } from "./primitives";
import { RestartToApply } from "./RestartToApply";
import { ScopedValue, SettingsScopePill, SharedScopeNotice } from "./SettingsScope";
import { SettingsSubpages } from "./SettingsSubpages";
import { Action, boolLabel, Group, Row, Slider } from "./settingsKit";
import { WorkflowBudgetRows } from "./WorkflowBudgets";

/** Threads that start and message other threads, and what their delegates and workflows may use. */
export function OrchestrationPage() {
  useLoadScopeSettings();
  const orchestration = useScopedSetting("orchestration", boolLabel);
  const orchestrationValue = Boolean(orchestration.value ?? true);
  const pending = useApp((s) => s.orchestrationPending);

  return (
    <>
      <SettingsScopePill />
      {orchestration.project?.readOnly && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-fill px-4 py-3 text-callout">
          <span>Delegation applies to all projects on the machine.</span>
          <Action onClick={() => useProjectScope.getState().setProject(null)}>Switch to all projects</Action>
        </div>
      )}
      <SharedScopeNotice value={Boolean(orchestration.project?.readOnly)}>
        <SettingsSubpages
          title="Delegation"
          pages={[
            {
              title: "Permissions & limits",
              headed: true,
              content: <OrchestrationDetailsGroup />,
            },
            {
              title: "Workflows",
              headed: true,
              content: <WorkflowsGroup />,
            },
            {
              title: "Delegate presets",
              headed: true,
              content: <DelegatePresetsGroup />,
            },
            {
              title: "Limit fallback",
              headed: true,
              content: <LimitFallbackGroup />,
            },
          ]}
        >
          <Group setting="Delegation">
            <Row
              title="Threads can start and message other threads"
              reset={
                orchestration.mixed || !orchestrationValue
                  ? () => void orchestration.set(SETTINGS_DEFAULTS.orchestration)
                  : undefined
              }
              subtitle="You approve each request unless the thread has Full access."
            >
              <ScopedValue
                mixed={orchestration.mixed}
                breakdown={orchestration.breakdown}
                project={orchestration.project}
              >
                <Switch
                  label="Threads can start and message other threads"
                  checked={orchestrationValue}
                  onChange={(value) => void orchestration.set(value)}
                />
              </ScopedValue>
            </Row>
            {pending && <RestartToApply />}
          </Group>
        </SettingsSubpages>
      </SharedScopeNotice>
    </>
  );
}

/** One workflow limit: a slider over the engine's own range, with the value in the engine's unit. */
function WorkflowLimitRow({
  setting,
  title,
  subtitle,
  unit,
}: {
  setting: keyof typeof WORKFLOW_LIMITS;
  title: string;
  subtitle: string;
  unit: string;
}) {
  const range = WORKFLOW_LIMITS[setting];
  const fallback = serverSetting(setting).default as number;
  const scoped = useScopedSetting(setting, (value) =>
    typeof value === "number" ? String(value) : String(fallback),
  );
  const value = Math.min(range.max, Math.max(range.min, Number(scoped.value ?? fallback)));
  return (
    <Row
      title={title}
      reset={scoped.mixed || value !== fallback ? () => void scoped.set(fallback) : undefined}
      subtitle={subtitle}
    >
      <ScopedValue mixed={scoped.mixed} breakdown={scoped.breakdown} project={scoped.project}>
        <Slider
          label={title}
          value={value}
          min={range.min}
          max={range.max}
          onCommit={(next) => void scoped.set(next)}
          unit={unit}
        />
      </ScopedValue>
    </Row>
  );
}

/** Durable workflow runs (docs/workflows.md): what a run may use, read when it starts. */
function WorkflowsGroup() {
  return (
    <Group title="Workflows" collapsible>
      <WorkflowLimitRow
        setting="workflow-concurrency"
        title="Workflow workers at once"
        subtitle="Workers also count toward delegate limits."
        unit="workers"
      />
      <WorkflowLimitRow
        setting="workflow-call-budget"
        title="Workflow agent calls per run"
        subtitle="Replayed calls count only once."
        unit="calls"
      />
      <WorkflowLimitRow
        setting="workflow-timeout-minutes"
        title="Workflow run time limit"
        subtitle="Stop the run and its workers when time runs out."
        unit="minutes"
      />
      <WorkflowBudgetRows />
      <WorkflowLimitRow
        setting="workflow-kept-runs"
        title="Finished workflow runs kept"
        subtitle="Delete older finished runs and their logs per thread. Active runs stay."
        unit="runs"
      />
    </Group>
  );
}

/** Secondary delegation access toggles and slot limits (`state/host.ts`, docs/orchestrator.md). */
function OrchestrationDetailsGroup() {
  const orchestration = useScopedSetting("orchestration", boolLabel);
  const threadLimitSetting = useScopedSetting("delegates-per-thread", (value) =>
    typeof value === "number" ? String(value) : "4",
  );
  const totalLimitSetting = useScopedSetting("delegates-total", (value) =>
    typeof value === "number" ? String(value) : "8",
  );
  const wakeBatchSetting = useScopedSetting("wake-batch-seconds", (value) =>
    typeof value === "number" ? (value === 0 ? "Off" : `${value} s`) : "60 s",
  );
  const wakeBatch = Number(wakeBatchSetting.value ?? WAKE_BATCH_DEFAULT_S);
  const trustAccounts = useScopedSetting("trust-delegate-accounts", boolLabel);
  const readAcrossProjects = useScopedSetting("read-across-projects", boolLabel);
  const cliOnly = useScopedSetting("orchestration-cli-only", boolLabel);
  const orchestrationValue = Boolean(orchestration.value ?? true);
  const readAcrossValue = Boolean(readAcrossProjects.value ?? true);
  const cliOnlyValue = Boolean(cliOnly.value ?? false);
  const threadLimit = Number(threadLimitSetting.value ?? SETTINGS_DEFAULTS.threadLimit);
  const totalLimit = Number(totalLimitSetting.value ?? SETTINGS_DEFAULTS.totalLimit);
  const links = useApp((s) => s.links);
  const running = useMemo(() => activeDelegates(links), [links]);
  const busiest = useMemo(() => busiestThreadDelegates(links), [links]);
  const possible = effectivePerThreadLimit({ perThread: threadLimit, total: totalLimit });
  return (
    <>
      <Group title="Permissions" intro="What delegates can do on your behalf.">
        <Row
          title="Let delegates use my named accounts without asking"
          reset={
            trustAccounts.mixed || trustAccounts.value === false
              ? () => void trustAccounts.set(SETTINGS_DEFAULTS.trustDelegateAccounts)
              : undefined
          }
          subtitle="Turn this off to approve named accounts per thread in Ask and Auto-edit. Full access always allows named and default accounts across your machines."
        >
          <ScopedValue
            mixed={trustAccounts.mixed}
            breakdown={trustAccounts.breakdown}
            project={trustAccounts.project}
          >
            <Switch
              label="Let delegates use my named accounts without asking"
              checked={Boolean(trustAccounts.value ?? true)}
              onChange={(value) => void trustAccounts.set(value)}
            />
          </ScopedValue>
        </Row>
        <Row
          title="Let agents read threads in other projects"
          reset={
            readAcrossProjects.mixed || !readAcrossValue
              ? () => void readAcrossProjects.set(SETTINGS_DEFAULTS.readAcrossProjects)
              : undefined
          }
          subtitle="List, search and read any thread, in any project. Reading follows the rules above."
        >
          <ScopedValue
            mixed={readAcrossProjects.mixed}
            breakdown={readAcrossProjects.breakdown}
            project={readAcrossProjects.project}
          >
            <Switch
              label="Let agents read threads in other projects"
              checked={readAcrossValue}
              onChange={(value) => void readAcrossProjects.set(value)}
            />
          </ScopedValue>
        </Row>
        <Row
          title="Use rc CLI instead of MCP in threads"
          reset={cliOnly.mixed || cliOnlyValue ? () => void cliOnly.set(false) : undefined}
          subtitle="New threads use the rc command line to access RustCode tools."
        >
          <ScopedValue mixed={cliOnly.mixed} breakdown={cliOnly.breakdown} project={cliOnly.project}>
            <Switch
              label="Use rc CLI instead of MCP in threads"
              checked={cliOnlyValue}
              onChange={(value) => void cliOnly.set(value)}
            />
          </ScopedValue>
        </Row>
      </Group>
      <Group
        title="Delegate limits"
        intro="Control parallel work and how often the parent thread gets updates."
        disabled={!orchestrationValue}
        footer={
          orchestrationValue
            ? "Only running delegates count. Sending a follow-up to a running delegate uses no extra slot."
            : "These limits have no effect while “Threads can start and message other threads” is off."
        }
      >
        <Row
          title="Delegates across all threads"
          reset={
            totalLimitSetting.mixed || totalLimit !== SETTINGS_DEFAULTS.totalLimit
              ? () => void totalLimitSetting.set(SETTINGS_DEFAULTS.totalLimit)
              : undefined
          }
          subtitle="Maximum number of delegates running at the same time."
          status={
            running === 0
              ? "No delegates running now"
              : running === 1
                ? "1 running now"
                : `${running} running now`
          }
        >
          <ScopedValue
            mixed={totalLimitSetting.mixed}
            breakdown={totalLimitSetting.breakdown}
            project={totalLimitSetting.project}
          >
            <Slider
              label="Delegates across all threads"
              value={totalLimit}
              min={MIN_DELEGATES_TOTAL}
              max={MAX_DELEGATES_TOTAL}
              onCommit={(value) => void totalLimitSetting.set(value)}
              unit="delegates"
            />
          </ScopedValue>
        </Row>
        <Row
          title="Delegates one thread can run at once"
          reset={
            threadLimitSetting.mixed || threadLimit !== SETTINGS_DEFAULTS.threadLimit
              ? () => void threadLimitSetting.set(SETTINGS_DEFAULTS.threadLimit)
              : undefined
          }
          subtitle="Each thread also shares the overall limit above."
          status={
            threadLimit > totalLimit
              ? `${threadLimit} set, ${possible} possible while the total is ${totalLimit}`
              : busiest === 0
                ? "No delegates on any thread now"
                : `The busiest thread has ${busiest} now`
          }
        >
          <ScopedValue
            mixed={threadLimitSetting.mixed}
            breakdown={threadLimitSetting.breakdown}
            project={threadLimitSetting.project}
          >
            <Slider
              label="Delegates one thread can run at once"
              value={threadLimit}
              min={MIN_DELEGATES_PER_THREAD}
              max={MAX_DELEGATES_PER_THREAD}
              onCommit={(value) => void threadLimitSetting.set(value)}
              unit="delegates"
            />
          </ScopedValue>
        </Row>
        <Row
          title="Group delegate updates"
          reset={
            wakeBatchSetting.mixed || wakeBatch !== WAKE_BATCH_DEFAULT_S
              ? () => void wakeBatchSetting.set(WAKE_BATCH_DEFAULT_S)
              : undefined
          }
          subtitle="Resume the parent once for all delegates that finish or stall in this interval."
        >
          <ScopedValue
            mixed={wakeBatchSetting.mixed}
            breakdown={wakeBatchSetting.breakdown}
            project={wakeBatchSetting.project}
          >
            <Slider
              label="Group delegate updates"
              value={wakeBatch}
              min={0}
              max={WAKE_BATCH_MAX_S}
              step={15}
              onCommit={(value) => void wakeBatchSetting.set(value)}
              unit="seconds"
            />
          </ScopedValue>
        </Row>
      </Group>
    </>
  );
}
