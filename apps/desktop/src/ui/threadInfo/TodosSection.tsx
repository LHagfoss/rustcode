import { useNow } from "../../lib/useNow";
import { planClock, stepElapsed } from "../../state/steer";
import { runPrompt } from "../../state/store";
import { formatDuration } from "../../state/thread";
import { setTodos, todosText, toggled } from "../../state/todos";
import { CopyButton } from "../CopyButton";
import { X } from "../icons";
import { PlanStepIcon } from "../PlanStepIcon";
import { cx, Pill, Tooltip } from "../primitives";
import { PanelScroll, Section } from "../ThreadDetails";
import { TextAction } from "./parts";
import type { SectionProps } from "./ThreadInfoBody";

/**
 * A thread's to-dos, the one place the app lists them: each step with its state and clock, ticked or
 * removed by hand, and the message that starts what is left while the thread waits on you.
 */
export function TodosSection({ info, folded, onToggle }: SectionProps) {
  const { id, plan, running } = info;
  const done = plan.filter((p) => p.status === "completed").length;
  const complete = done === plan.length;
  const now = useNow(running && plan.some((p) => p.status === "in_progress"));
  return (
    <Section
      id="todos"
      title="To-dos"
      action={
        <>
          <CopyButton text={todosText(plan)} iconOnly label="Copy to-dos" />
          <TextAction label="Clear" onClick={() => void setTodos(id, [])} />
          <span className={cx("pr-1 text-caption tabular", complete ? "text-success" : "text-fg-muted")}>
            {done} of {plan.length}
          </span>
        </>
      }
      folded={folded}
      onToggle={onToggle}
    >
      <div className="flex min-h-0 flex-col px-2">
        <div
          role="progressbar"
          aria-label="Completed to-dos"
          aria-valuenow={done}
          aria-valuemax={plan.length}
          className="mt-1 mb-2 h-1.5 shrink-0 overflow-hidden rounded-full bg-fill"
        >
          <div
            className={cx(
              "h-full rounded-full transition-[width,background-color] duration-200 ease-snappy",
              complete ? "bg-success" : "bg-accent",
            )}
            style={{ width: `${(done / plan.length) * 100}%` }}
          />
        </div>
        <PanelScroll label="To-do list">
          <ul className="flex flex-col gap-1">
            {plan.map((entry, i) => {
              const finished = entry.status === "completed";
              const elapsed = stepElapsed(entry, planClock(info.planClocks, entry.content), now, running);
              const tick = finished ? "Mark as not done" : "Mark as done";
              return (
                <li
                  key={`${i}-${entry.content}`}
                  className="group/todo flex items-start gap-2 text-callout leading-5"
                >
                  <Tooltip label={tick}>
                    <button
                      type="button"
                      aria-label={`${tick}: ${entry.content}`}
                      onClick={() => void setTodos(id, toggled(plan, i))}
                      className="mt-0.5 shrink-0 rounded-full"
                    >
                      <PlanStepIcon status={entry.status} live={running} />
                    </button>
                  </Tooltip>
                  <span className="min-w-0 flex-1 break-words">
                    <span className={cx("block", finished ? "text-fg-muted" : "text-fg")}>
                      {entry.content}
                    </span>
                    {entry.status === "blocked" && entry.blockedReason && (
                      <span className="block text-caption text-fg-muted">{entry.blockedReason}</span>
                    )}
                  </span>
                  {elapsed !== undefined && (
                    <Tooltip label={finished ? "How long this step took" : "This step so far"}>
                      <span className="shrink-0 text-caption text-fg-faint tabular">
                        {formatDuration(elapsed)}
                      </span>
                    </Tooltip>
                  )}
                  <Tooltip label="Remove">
                    <button
                      type="button"
                      aria-label={`Remove: ${entry.content}`}
                      onClick={() =>
                        void setTodos(
                          id,
                          plan.filter((_, other) => other !== i),
                        )
                      }
                      className="flex size-5 shrink-0 items-center justify-center rounded-full text-fg-muted opacity-0 hover:bg-fill hover:text-fg focus-visible:opacity-100 group-hover/todo:opacity-100"
                    >
                      <X size={12} />
                    </button>
                  </Tooltip>
                </li>
              );
            })}
          </ul>
        </PanelScroll>
        {!running && !complete && (
          <div className="mt-2 flex shrink-0">
            <Pill
              prominent
              size="sm"
              onClick={() =>
                void runPrompt(id, done ? "Continue with the remaining to-dos." : "Implement the plan.")
              }
            >
              {done ? "Continue" : "Implement"}
            </Pill>
          </div>
        )}
      </div>
    </Section>
  );
}
