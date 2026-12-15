import { moveUsageItem, type UsageItem } from "../state/usageLayout";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronDown, ChevronUp, Plus } from "./icons";
import { Action, fieldClass, IconAction } from "./settingsKit";

export interface UsageAccountControl {
  key: string;
  harness: string;
  name: string;
  detail?: string;
  hidden: boolean;
}

export function UsageControls({
  items,
  names,
  accounts,
  save,
  onToggleAccount,
  onRestoreDefaults,
  onAddAccount,
}: {
  items: UsageItem[];
  names: Map<string, string>;
  accounts: UsageAccountControl[];
  save: (items: UsageItem[]) => void;
  onToggleAccount: (accountKey: string) => void;
  onRestoreDefaults: () => void;
  onAddAccount?: () => void;
}) {
  const rows = items.filter((item) => names.has(item.harness));
  function update(id: string, patch: Partial<Pick<UsageItem, "label" | "hidden">>) {
    save(items.map((item) => (item.harness === id ? { ...item, ...patch } : item)));
  }
  return (
    <div className="mb-6 rounded-xl bg-surface px-4">
      <div className="flex flex-wrap items-center justify-between gap-2 py-3">
        <p className="text-callout text-fg-muted">Only affects Usage. Accounts and totals stay unchanged.</p>
        <div className="flex items-center gap-1.5">
          {onAddAccount && (
            <Action size="sm" quiet onClick={onAddAccount}>
              <Plus size={12} />
              Add account
            </Action>
          )}
          <Action size="sm" onClick={onRestoreDefaults}>
            Restore defaults
          </Action>
        </div>
      </div>
      {rows.map(({ harness, label, hidden }, i) => {
        const name = names.get(harness) ?? harness;
        const harnessAccounts = accounts.filter((account) => account.harness === harness);
        const move = (delta: number) => {
          const other = rows[i + delta];
          if (other) save(moveUsageItem(items, harness, other.harness));
        };
        return (
          <div key={harness} className="flex flex-col gap-2 border-t border-separator py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex w-36 items-center gap-2 text-callout font-medium wrap-anywhere">
                <HarnessIcon id={harness} name={name} size={16} />
                {name}
              </span>
              <input
                className={`${fieldClass} min-w-32 flex-1`}
                aria-label={`Display label for ${name}`}
                placeholder="Display label"
                maxLength={60}
                value={label}
                onChange={(e) => update(harness, { label: e.target.value })}
              />
              <div className="ml-auto flex items-center gap-1">
                <IconAction
                  label={`Move ${name} up`}
                  aria-disabled={!i}
                  className="aria-disabled:opacity-40"
                  onClick={() => move(-1)}
                >
                  <ChevronUp size={16} />
                </IconAction>
                <IconAction
                  label={`Move ${name} down`}
                  aria-disabled={i === rows.length - 1}
                  className="aria-disabled:opacity-40"
                  onClick={() => move(1)}
                >
                  <ChevronDown size={16} />
                </IconAction>
                <Action
                  size="sm"
                  aria-label={(hidden ? "Show " : "Hide ") + name}
                  onClick={() => update(harness, { hidden: !hidden })}
                >
                  {hidden ? "Show" : "Hide"}
                </Action>
              </div>
            </div>
            {harnessAccounts.length > 0 && (
              <div className="flex flex-col gap-1 pl-6">
                {harnessAccounts.map((account) => (
                  <div
                    key={account.key}
                    className="flex items-center justify-between gap-2 rounded-lg bg-fill-subtle px-3 py-1.5"
                  >
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate text-callout text-fg">{account.name}</span>
                      {account.detail && (
                        <span className="shrink-0 text-caption text-fg-faint">{account.detail}</span>
                      )}
                    </div>
                    <Action
                      size="sm"
                      quiet
                      aria-label={(account.hidden ? "Show " : "Hide ") + account.name}
                      onClick={() => onToggleAccount(account.key)}
                    >
                      {account.hidden ? "Show" : "Hide"}
                    </Action>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
