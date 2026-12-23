import { useState } from "react";
import { Action, fieldClass } from "./settingsKit";

interface WindowIdentity {
  harness: string;
  account: string;
  plan?: string;
  window: string;
  minutes?: number;
}

export function quotaKeys(row: WindowIdentity) {
  const account = JSON.stringify([row.harness, row.account, row.plan]);
  return {
    plan: `rustcode.quota.plan.${account}`,
    pool: `rustcode.quota.pool.${JSON.stringify([account, row.window, row.minutes])}`,
  };
}

const fields = ["Plan name", "Billing period", "Price", "Currency"] as const;

export function readPlan(raw: string | null): string[] {
  try {
    const values: unknown = JSON.parse(raw ?? "null");
    if (
      Array.isArray(values) &&
      values.length === fields.length &&
      values.every((v) => typeof v === "string")
    )
      return values;
  } catch {}
  return fields.map(() => "");
}

type Revision = { savedAt: string | null; value: string };

export function revisions(raw: string | null): Revision[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    if (
      Array.isArray(data?.changes) &&
      data.changes.every(
        (item: Revision) =>
          typeof item?.value === "string" && (item.savedAt === null || typeof item.savedAt === "string"),
      )
    )
      return data.changes;
  } catch {}
  return [{ savedAt: null, value: raw }];
}

export function recordChange(raw: string | null, value: string, savedAt: string) {
  if (!value) return null;
  const changes = revisions(raw);
  if (changes[0]?.value === value) return raw;
  return JSON.stringify({ changes: [{ savedAt, value }, ...changes] });
}

function History({ title, entries, plan = false }: { title: string; entries: Revision[]; plan?: boolean }) {
  if (!entries.length) return null;
  return (
    <details className="mt-3">
      <summary className="cursor-pointer">
        {title} · {entries.length}
      </summary>
      <ul className="max-h-32 overflow-auto">
        {entries.map(({ savedAt, value }, index) => (
          <li key={JSON.stringify([savedAt, index])} className="mt-1">
            {savedAt ? new Date(savedAt).toLocaleString() : "Save date unknown"} ·{" "}
            {plan
              ? readPlan(value)
                  .map((field, i) => field && `${fields[i]} ${field}`)
                  .filter(Boolean)
                  .join(" · ")
              : value.replace(/^shared:/, "Shared · ")}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function QuotaPlan({ row, close }: { row: WindowIdentity; close: () => void }) {
  const keys = quotaKeys(row);
  const [saved] = useState(() => {
    try {
      const plans = revisions(localStorage.getItem(keys.plan));
      const pools = revisions(localStorage.getItem(keys.pool));
      return { plans, pools, plan: readPlan(plans[0]?.value ?? null), pool: pools[0]?.value ?? "" };
    } catch {
      return null;
    }
  });
  const [error, setError] = useState("");
  if (!saved)
    return (
      <div className="p-4">
        Local storage unavailable. <Action onClick={close}>Close</Action>
      </div>
    );
  function write(plan: string[], pool: string) {
    try {
      const now = new Date().toISOString();
      for (const [key, value] of [
        [keys.plan, plan.some(Boolean) ? JSON.stringify(plan) : ""],
        [keys.pool, pool],
      ] as const) {
        const raw = localStorage.getItem(key);
        const next = recordChange(raw, value, now);
        if (next === raw) continue;
        if (next === null) localStorage.removeItem(key);
        else localStorage.setItem(key, next);
      }
      close();
    } catch {
      setError("Could not save all changes on this computer.");
    }
  }
  const input = `${fieldClass} mt-1 w-full keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40`;
  return (
    <form
      ref={(node) => {
        node?.scrollIntoView({ block: "nearest" });
      }}
      className="border-border border-b p-4 text-caption text-fg-muted"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const get = (name: string) => String(data.get(name) ?? "").trim();
        const plan = fields.map(get);
        if (Boolean(plan[2]) !== Boolean(plan[3]))
          return setError("Enter both price and currency, or leave both blank.");
        plan[3] = get("Currency").toUpperCase();
        const pool = get("sharing");
        if (pool === "shared" && !get("group")) return setError("Name the shared pool.");
        write(plan, pool === "shared" ? `shared:${get("group")}` : pool);
      }}
    >
      <div className="font-medium text-body text-fg">
        Current plan · {row.harness} · {row.account || "Default login"}
        {row.plan && ` · ${row.plan}`}
      </div>
      Manual details stay on this computer. They describe the current login label and do not establish past
      charges.
      <div className="mt-3 mb-3 flex flex-wrap gap-3">
        {fields.map((name, i) => (
          <label key={name} className="min-w-32 flex-1">
            {name}
            <input
              className={input}
              name={name}
              defaultValue={saved.plan[i]}
              maxLength={i === 3 ? 3 : 80}
              pattern={i === 2 ? "[0-9]+([.][0-9]+)?" : i === 3 ? "[A-Za-z]{3}" : undefined}
              placeholder={["Unknown", "e.g. Monthly", "Unknown", "e.g. USD"][i]}
            />
          </label>
        ))}
      </div>
      <fieldset className="flex flex-wrap items-center gap-3">
        <legend className="mb-1">{row.window} allowance</legend>
        {["Unknown", "Independent", "Shared"].map((label) => {
          const value = label === "Unknown" ? "" : label.toLowerCase();
          return (
            <label key={label} className="flex items-center gap-1">
              <input
                style={{ accentColor: "var(--rc-accent)" }}
                className="keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40"
                type="radio"
                name="sharing"
                value={value}
                defaultChecked={saved.pool.split(":")[0] === value}
              />
              {label}
            </label>
          );
        })}
        <label className="min-w-0 w-full">
          Pool name{" "}
          <input
            className={input}
            name="group"
            maxLength={80}
            defaultValue={saved.pool.startsWith("shared:") ? saved.pool.slice(7) : ""}
            placeholder="Same name for shared windows"
          />
        </label>
      </fieldset>
      <History title="Plan saves" entries={saved.plans} plan />
      <History title={`${row.window} allowance saves`} entries={saved.pools} />
      {(saved.plans.length > 0 || saved.pools.length > 0) && (
        <p className="mt-3">
          Dates show when you saved edits. Clearing all plan fields or choosing Unknown deletes the
          corresponding history on save.
        </p>
      )}
      {error && (
        <p role="alert" className="text-warning">
          {error}
        </p>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <Action onClick={close}>Cancel</Action>
        <Action type="submit" prominent>
          Save details
        </Action>
      </div>
    </form>
  );
}
