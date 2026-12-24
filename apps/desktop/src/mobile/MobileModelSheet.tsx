import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { effortLabel, modelName } from "../acp/types";
import { bareModelId } from "../lib/modelNames";
import { concreteModels, defaultEffort, selectOption, unavailableReason } from "../state/harness";
import {
  ensureHarnessModels,
  harnessesOn,
  loadMachineHarnesses,
  newThreadChoice,
  pickNewThreadChoice,
  setConfigOption,
  switchThreadHarness,
  threadHarness,
  useApp,
} from "../state/store";
import { isRunning, type ThreadState } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { HarnessIcon } from "../ui/HarnessIcon";
import { Check, Search, X } from "../ui/icons";
import { clampEffort, modelDisplayName, orderEfforts } from "../ui/ModelPicker";
import { cx, Pill } from "../ui/primitives";
import { MobileSheet } from "./MobileSheet";

/** Touch-friendly harness, model, and effort picker sheet for both live and new threads. */
export function MobileModelSheet({
  open,
  thread,
  onClose,
}: {
  open: boolean;
  thread?: ThreadState;
  onClose: () => void;
}) {
  const newChoice = useApp(useShallow((s) => newThreadChoice(s)));
  const newHost = useApp((s) => s.newThreadHost);
  const host = thread ? splitThreadKey(thread.id).host : newHost;
  const snapshot = useApp((s) => harnessesOn(s, host));
  const activeHarness = threadHarness(thread);
  const running = Boolean(thread && isRunning(thread));

  const currentHarnessId = thread?.harness?.id ?? activeHarness?.id ?? newChoice?.harness ?? "rustcode";
  const [browsedHarnessId, setBrowsedHarnessId] = useState(currentHarnessId);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    setBrowsedHarnessId(currentHarnessId);
    setQuery("");
  }, [open, currentHarnessId]);

  useEffect(() => {
    if (!open) return;
    if (host && !snapshot) void loadMachineHarnesses(host);
    if (browsedHarnessId) void ensureHarnessModels(browsedHarnessId, host);
  }, [open, browsedHarnessId, host, snapshot]);

  const harnesses = useMemo(() => {
    const list = snapshot?.harnesses ?? [];
    return list.filter((h) => h.enabled !== false);
  }, [snapshot]);

  const modelOption = thread ? selectOption(thread.configOptions, "model") : undefined;
  const effortOption = thread ? selectOption(thread.configOptions, "reasoning_effort") : undefined;

  const browsedHarness = harnesses.find((h) => h.id === browsedHarnessId) ?? harnesses[0];
  const browsedModels = useMemo(() => {
    const raw = browsedHarness
      ? concreteModels(browsedHarness.id, browsedHarness.models)
      : (modelOption?.choices ?? []).map((choice) => ({ id: choice.value, name: choice.name }));
    const needle = query.trim().toLowerCase();
    if (!needle) return raw;
    return raw.filter(
      (model) => model.name.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle),
    );
  }, [browsedHarness, modelOption, query]);

  const activeModelId = thread ? modelOption?.current : (newChoice?.model ?? undefined);
  const activeEffort = thread ? effortOption?.current : (newChoice?.effort ?? undefined);

  const selectedModelMeta = browsedHarness?.models.find((m) => m.id === activeModelId);
  const effortList = useMemo(() => {
    if (thread && browsedHarness?.id === currentHarnessId && effortOption?.choices?.length) {
      return orderEfforts(effortOption.choices.map((o) => o.value));
    }
    if (selectedModelMeta?.efforts?.length) {
      return orderEfforts(selectedModelMeta.efforts);
    }
    return [];
  }, [thread, browsedHarness, currentHarnessId, effortOption, selectedModelMeta]);

  const pickModel = async (modelId: string) => {
    const targetHarness = browsedHarness?.id ?? currentHarnessId;
    const modelMeta = browsedHarness?.models.find((m) => m.id === modelId);
    const nextEfforts = modelMeta?.efforts ? orderEfforts(modelMeta.efforts) : [];
    const nextEffort = nextEfforts.length ? clampEffort(modelMeta, nextEfforts, activeEffort) : null;

    if (!thread) {
      pickNewThreadChoice(
        {
          harness: targetHarness,
          model: modelId,
          effort: nextEffort,
        },
        host,
      );
      onClose();
      return;
    }

    if (targetHarness !== currentHarnessId) {
      await switchThreadHarness(thread.id, targetHarness, undefined, {
        model: modelId,
        effort: nextEffort ?? undefined,
      });
      onClose();
      return;
    }

    await setConfigOption(thread.id, "model", modelId, { remember: true });
    if (nextEffort && nextEffort !== activeEffort) {
      await setConfigOption(thread.id, "reasoning_effort", nextEffort, { remember: true });
    }
    onClose();
  };

  const pickEffort = async (effort: string) => {
    const targetHarness = browsedHarness?.id ?? currentHarnessId;
    if (!thread) {
      const modelId = activeModelId ?? browsedHarness?.last?.model ?? browsedHarness?.models[0]?.id ?? null;
      pickNewThreadChoice(
        {
          harness: targetHarness,
          model: modelId,
          effort,
        },
        host,
      );
      return;
    }
    await setConfigOption(thread.id, "reasoning_effort", effort, { remember: true });
  };

  const activeModelTitle = activeModelId
    ? (shownModelName(activeHarness, activeModelId) ?? modelName(activeModelId))
    : undefined;
  const blockedReason = browsedHarness ? unavailableReason(browsedHarness) : null;
  const switchDisabled = Boolean(thread && running && browsedHarness?.id !== currentHarnessId);

  return (
    <MobileSheet
      open={open}
      title="Model & Harness"
      subtitle={activeModelTitle ?? activeHarness?.name}
      tall
      onClose={onClose}
    >
      <div className="flex flex-col gap-4 px-4 py-3">
        {harnesses.length > 0 && (
          <div className="flex flex-wrap gap-2" role="tablist" aria-label="Harness">
            {harnesses.map((harness) => {
              const selected = harness.id === browsedHarness?.id;
              return (
                <Pill
                  key={harness.id}
                  prominent={selected}
                  size="lg"
                  onClick={() => setBrowsedHarnessId(harness.id)}
                  className="h-9 px-3"
                >
                  <HarnessIcon id={harness.id} name={harness.name} size={14} />
                  <span>{harness.name}</span>
                </Pill>
              );
            })}
          </div>
        )}

        {effortList.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="font-medium text-sub text-fg-muted">Reasoning effort</span>
            {selectedModelMeta?.efforts_unknown && (
              <span className="text-caption text-fg-muted">
                Model and provider decide which levels apply.
              </span>
            )}
            <div className="flex flex-wrap gap-2">
              {effortList.map((level) => {
                const picked = (activeEffort ?? defaultEffort(selectedModelMeta, effortList)) === level;
                return (
                  <Pill
                    key={level}
                    prominent={picked}
                    size="md"
                    disabled={switchDisabled}
                    onClick={() => void pickEffort(level)}
                  >
                    {effortLabel(level)}
                  </Pill>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex h-11 items-center gap-2 rounded-xl bg-surface-2 px-3">
          <Search size={14} className="shrink-0 text-fg-faint" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter models"
            aria-label="Filter models"
            className="min-w-0 flex-1 bg-transparent text-body text-fg outline-none placeholder:text-fg-faint"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
              className="rc-m-tap flex size-7 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {(blockedReason || switchDisabled) && (
          <p className="rounded-xl bg-surface-2 px-3 py-2 text-caption text-fg-muted">
            {switchDisabled ? "Stop the running turn before switching to another harness." : blockedReason}
          </p>
        )}

        <div className="flex flex-col gap-1">
          {browsedModels.length === 0 ? (
            <p className="py-6 text-center text-callout text-fg-muted">
              No models listed for {browsedHarness?.name ?? "this harness"}.
            </p>
          ) : (
            browsedModels.map((model) => {
              const current = browsedHarness?.id === currentHarnessId && activeModelId === model.id;
              const name = shownModelName(browsedHarness, model.id) ?? model.name;
              return (
                <button
                  key={model.id}
                  type="button"
                  disabled={Boolean(blockedReason) || switchDisabled}
                  onClick={() => void pickModel(model.id)}
                  className={cx(
                    "rc-m-tap rc-m-row flex min-h-12 w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left disabled:opacity-40",
                    current && "bg-surface-2",
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium text-body text-fg">{name}</span>
                    {name !== model.id && (
                      <span className="truncate font-mono text-caption text-fg-faint">
                        {bareModelId(model.id)}
                      </span>
                    )}
                  </span>
                  {current && <Check size={16} className="shrink-0 text-accent" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    </MobileSheet>
  );
}

/** A listed model as people read it, without the provider the catalog writes into its name. */
export function shownModelName(
  harness: { models: { id: string; name: string }[] } | undefined,
  id: string,
): string | undefined {
  const listed = harness?.models.find((m) => m.id === id);
  return listed ? modelDisplayName({ value: listed.id, name: listed.name }) : undefined;
}
