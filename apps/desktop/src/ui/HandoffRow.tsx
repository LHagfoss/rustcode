// Transcript divider for harness handoffs and machine moves. Split out of ui/Rows.tsx.

import { modelName } from "../acp/types";
import { useApp } from "../state/store";
import type { TranscriptItem } from "../state/thread";
import { HarnessIcon } from "./HarnessIcon";
import { ArrowRight } from "./icons";
import { Tooltip } from "./primitives";

type HandoffItem = Extract<TranscriptItem, { kind: "handoff" }>;

export function HandoffRow({ item }: { item: HandoffItem }) {
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const label = (id: string, account?: string) => {
    const name = harnesses?.find((h) => h.id === id)?.name ?? id;
    return account ? `${name} · ${account}` : name;
  };
  const movedMachine = !!(item.fromMachine && item.toMachine);
  const sameHarness = item.from === item.to;
  const accountChanged = item.fromAccount !== item.toAccount;
  const showHarness = !movedMachine || !sameHarness || accountChanged;

  return (
    <div className="flex justify-center py-1 text-caption text-fg-muted">
      <div className="flex max-w-full flex-wrap items-center justify-center gap-x-1.5 rounded-full bg-fill-subtle px-3 py-1 text-center [overflow-wrap:anywhere]">
        {item.fromMachine && <span>{item.fromMachine}</span>}
        {showHarness && (
          <span className="inline-flex min-w-0 items-center gap-1">
            <HarnessIcon id={item.from} size={12} />
            <span>{label(item.from, !movedMachine && sameHarness ? undefined : item.fromAccount)}</span>
          </span>
        )}
        {!movedMachine && sameHarness ? (
          accountChanged ? (
            <>
              <span>{item.fromAccount ?? "Default account"}</span>
              <ArrowRight size={12} className="text-fg-faint" />
              <span className="text-fg">{item.toAccount ?? "Default account"}</span>
            </>
          ) : (
            <span>switched accounts</span>
          )
        ) : (
          <>
            <ArrowRight size={12} className="text-fg-faint" />
            {item.toMachine && <span className="text-fg">{item.toMachine}</span>}
            {showHarness && (
              <span className="inline-flex min-w-0 items-center gap-1 text-fg">
                <HarnessIcon id={item.to} size={12} />
                <span>{label(item.to, item.toAccount)}</span>
              </span>
            )}
          </>
        )}
        {item.model && <span>· {modelName(item.model)}</span>}
        <Tooltip
          label={
            item.resumedNative
              ? "Resumed the native session on this machine"
              : "The conversation so far carries over with your next message"
          }
        >
          <span>· {item.resumedNative ? "resumed session" : "context handed over"}</span>
        </Tooltip>
      </div>
    </div>
  );
}
