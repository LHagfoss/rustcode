// Transcript divider for harness handoffs and machine moves. Split out of ui/Rows.tsx.

import { effortLabel, modelName } from "../acp/types";
import { useApp } from "../state/store";
import type { TranscriptItem } from "../state/thread";
import { HarnessIcon } from "./HarnessIcon";
import { ArrowRight } from "./iconsExtra";
import { Tooltip } from "./primitives";

export type HandoffItem = Extract<TranscriptItem, { kind: "handoff" }>;

function Dot() {
  return (
    <span aria-hidden className="text-fg-faint">
      ·
    </span>
  );
}

function HarnessBadge({ id, name, current }: { id: string; name: string; current?: boolean }) {
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 ${current ? "text-fg" : ""}`}>
      <HarnessIcon id={id} size={12} />
      <span className="truncate">{name}</span>
    </span>
  );
}

/** Builds the hover tooltip with full account and transfer details omitted from the compact row. */
export function handoffTooltip(item: HandoffItem, harnessName: (id: string) => string): string {
  const detail = item.resumedNative
    ? "Resumed the native session on this machine"
    : "Context carries over with your next message";
  const sameHarness = item.from === item.to;
  const accountChanged = item.fromAccount !== item.toAccount;
  const side = (id: string, account?: string) => {
    const name = harnessName(id);
    return account ? `${name} (${account})` : name;
  };

  if (!sameHarness && (item.fromAccount || item.toAccount)) {
    return `${side(item.from, item.fromAccount)} → ${side(item.to, item.toAccount)} · ${detail}`;
  }
  if (sameHarness && accountChanged) {
    const from = item.fromAccount ?? "Default";
    const to = item.toAccount ?? "Default";
    return `${harnessName(item.from)} (${from} → ${to}) · ${detail}`;
  }
  return detail;
}

export function HandoffRow({ item }: { item: HandoffItem }) {
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const harnessName = (id: string) => harnesses?.find((h) => h.id === id)?.name ?? id;
  const movedMachine = !!(item.fromMachine && item.toMachine);
  const sameHarness = item.from === item.to;
  const accountChanged = item.fromAccount !== item.toAccount;
  const onlyAccountsSwitched = !movedMachine && sameHarness && !accountChanged;
  const showHarnessTransition = !sameHarness;
  const showAccountTransition = sameHarness && accountChanged;
  const hasModelChoice = !!item.fromModel && !!item.model;
  const fromModel = hasModelChoice && item.fromModel !== item.model ? item.fromModel : undefined;
  const modelAfter = fromModel ? item.model : undefined;
  const fromEffort =
    item.fromEffort && item.effort && item.fromEffort !== item.effort ? item.fromEffort : undefined;
  const effortAfter = fromEffort ? item.effort : undefined;

  return (
    <div className="flex min-w-0 items-center gap-3 py-1 text-caption text-fg-muted" role="separator">
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <Tooltip label={handoffTooltip(item, harnessName)}>
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap">
          {movedMachine && (
            <>
              <span className="min-w-0 truncate">{item.fromMachine}</span>
              <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              <span className="min-w-0 truncate text-fg">{item.toMachine}</span>
            </>
          )}
          {movedMachine && (showHarnessTransition || showAccountTransition) && <Dot />}
          {onlyAccountsSwitched && (
            <>
              <HarnessBadge id={item.from} name={harnessName(item.from)} />
              <span className="shrink-0">switched accounts</span>
            </>
          )}
          {showHarnessTransition && (
            <>
              <HarnessBadge id={item.from} name={harnessName(item.from)} />
              <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              <HarnessBadge id={item.to} name={harnessName(item.to)} current />
            </>
          )}
          {showAccountTransition && (
            <>
              <HarnessBadge id={item.from} name={harnessName(item.from)} />
              <Dot />
              <span className="min-w-0 truncate">{item.fromAccount ?? "Default"}</span>
              <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              <span className="min-w-0 truncate text-fg">{item.toAccount ?? "Default"}</span>
            </>
          )}
          {fromModel && modelAfter ? (
            <>
              <Dot />
              <span className="min-w-0 truncate">{modelName(fromModel)}</span>
              <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              <span className="min-w-0 truncate text-fg">{modelName(modelAfter)}</span>
            </>
          ) : (
            !hasModelChoice &&
            item.model && (
              <>
                <Dot />
                <span className="min-w-0 truncate">{modelName(item.model)}</span>
              </>
            )
          )}
          {fromEffort && effortAfter && (
            <>
              <Dot />
              <span className="shrink-0">{effortLabel(fromEffort)}</span>
              <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              <span className="shrink-0 text-fg">{effortLabel(effortAfter)}</span>
            </>
          )}
          {item.resumedNative && (
            <>
              <Dot />
              <span className="shrink-0 text-fg-faint">resumed</span>
            </>
          )}
        </span>
      </Tooltip>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}
