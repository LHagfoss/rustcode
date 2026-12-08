// Transcript divider for harness handoffs and machine moves. Split out of ui/Rows.tsx.

import { modelName } from "../acp/types";
import { useApp } from "../state/store";
import type { TranscriptItem } from "../state/thread";
import { HarnessIcon } from "./HarnessIcon";
import { ArrowRight } from "./iconsExtra";
import { Tooltip } from "./primitives";

type HandoffItem = Extract<TranscriptItem, { kind: "handoff" }>;

function Side({
  machine,
  harness,
  name,
  account,
  current,
}: {
  machine?: string;
  harness?: string;
  name?: string;
  account?: string;
  current?: boolean;
}) {
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 ${current ? "text-fg" : ""}`}>
      {machine && <span>{machine}</span>}
      {harness && (
        <>
          <HarnessIcon id={harness} size={12} />
          <span>{account ? `${name} (${account})` : name}</span>
        </>
      )}
    </span>
  );
}

export function HandoffRow({ item }: { item: HandoffItem }) {
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const harnessName = (id: string) => harnesses?.find((h) => h.id === id)?.name ?? id;
  const movedMachine = !!(item.fromMachine && item.toMachine);
  const sameHarness = item.from === item.to;
  const accountChanged = item.fromAccount !== item.toAccount;
  const showHarness = !movedMachine || !sameHarness || accountChanged;
  const fromAccount = accountChanged ? (item.fromAccount ?? "Default account") : item.fromAccount;
  const toAccount = accountChanged ? (item.toAccount ?? "Default account") : item.toAccount;
  const onlyAccountsSwitched = !movedMachine && sameHarness && !accountChanged;

  return (
    <div className="flex justify-center py-1 text-caption text-fg-muted">
      <div className="flex max-w-full flex-wrap items-center justify-center gap-x-1.5 rounded-full bg-fill-subtle px-3 py-1 text-center [overflow-wrap:anywhere]">
        {onlyAccountsSwitched ? (
          <>
            <Side harness={item.from} name={harnessName(item.from)} account={item.fromAccount} />
            <span>switched accounts</span>
          </>
        ) : (
          <>
            <Side
              machine={item.fromMachine}
              harness={showHarness ? item.from : undefined}
              name={harnessName(item.from)}
              account={fromAccount}
            />
            <ArrowRight size={12} className="text-fg-faint" />
            <Side
              machine={item.toMachine}
              harness={showHarness ? item.to : undefined}
              name={harnessName(item.to)}
              account={toAccount}
              current
            />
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
