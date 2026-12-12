import { useState } from "react";
import {
  type CatalogAgent,
  catalogAdded,
  catalogForm,
  HARNESS_CATALOG,
  searchCatalog,
} from "../state/harnessCatalog";
import { useApp } from "../state/store";
import { AddHarnessForm } from "./AddHarness";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronRight, Plus, X } from "./icons";
import { MenuSearchField } from "./primitives";
import { Action, Chip } from "./settingsKit";

type Picked = { kind: "agent"; agent: CatalogAgent } | { kind: "custom" };

/**
 * "Add harness": a searchable list of coding agents that speak ACP, each a click from a
 * filled-in form, and a custom command for anything else.
 */
export function AddHarnessPanel({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (name: string) => void;
}) {
  const harnesses = useApp((s) => s.harnesses?.harnesses ?? []);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);
  const finish = (name: string) => {
    setPicked(null);
    setQuery("");
    onAdded(name);
  };
  if (picked?.kind === "custom") return <AddHarnessForm onAdded={finish} onClose={() => setPicked(null)} />;
  if (picked?.kind === "agent")
    return (
      <AddHarnessForm
        onAdded={finish}
        key={picked.agent.id}
        agent={picked.agent}
        initial={catalogForm(picked.agent)}
        onClose={() => setPicked(null)}
      />
    );
  const shown = searchCatalog(HARNESS_CATALOG, query);
  return (
    <div className="rule-b flex flex-col gap-2 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-body">Add a harness</div>
          <p className="text-caption text-fg-muted">
            Coding agents that speak ACP. RustCode starts each one and lists its models before adding it.
          </p>
        </div>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="flex size-6 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
        >
          <X size={12} />
        </button>
      </div>
      <MenuSearchField
        value={query}
        onChange={setQuery}
        placeholder="Search agents"
        label="Search agents"
        onClear={query ? () => setQuery("") : undefined}
        onKeyDown={(event) => {
          const first = shown[0];
          if (event.key === "Enter" && first && !catalogAdded(first, harnesses)) {
            event.preventDefault();
            setPicked({ kind: "agent", agent: first });
          }
          if (event.key === "Escape") onClose();
        }}
      />
      <ul aria-label="Agents" className="-mx-2 flex max-h-[360px] flex-col overflow-y-auto">
        {shown.map((agent) => {
          const added = catalogAdded(agent, harnesses);
          return (
            <li key={agent.id} className="flex">
              <button
                type="button"
                disabled={added}
                onClick={() => setPicked({ kind: "agent", agent })}
                className="group flex flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left enabled:hover:bg-fill"
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-fill">
                  <HarnessIcon id={agent.id} name={agent.name} size={14} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-body">
                    {agent.name} <span className="text-caption text-fg-muted">{agent.maker}</span>
                  </span>
                  <code className="truncate font-mono text-caption text-fg-faint">
                    {agent.command.join(" ")}
                  </code>
                </span>
                {added ? (
                  <Chip tone="ok">Added</Chip>
                ) : (
                  <ChevronRight size={13} className="shrink-0 text-fg-faint group-hover:text-fg-muted" />
                )}
              </button>
            </li>
          );
        })}
        {shown.length === 0 && (
          <li className="px-2 py-2 text-callout text-fg-muted">
            No agent matches “{query}”. Add it as a custom command.
          </li>
        )}
      </ul>
      <Action quiet className="self-start" onClick={() => setPicked({ kind: "custom" })}>
        <Plus size={12} />
        Custom ACP command
      </Action>
    </div>
  );
}
