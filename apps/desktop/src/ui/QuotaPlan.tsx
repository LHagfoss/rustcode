import { useState } from "react";
import { Action } from "./settingsKit";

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

export function QuotaPlan({ row, close }: { row: WindowIdentity; close: () => void }) {
  const keys = quotaKeys(row);
  const [saved] = useState(() => {
    try {
      return { plan: readPlan(localStorage.getItem(keys.plan)), pool: localStorage.getItem(keys.pool) ?? "" };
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
      if (plan.some(Boolean)) localStorage.setItem(keys.plan, JSON.stringify(plan));
      else localStorage.removeItem(keys.plan);
      if (pool) localStorage.setItem(keys.pool, pool);
      else localStorage.removeItem(keys.pool);
      close();
    } catch {
      setError("Could not save all changes on this computer.");
    }
  }
  const input = "mt-1 w-full rounded-md border border-border bg-transparent px-2 py-1 text-body text-fg";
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
                type="radio"
                name="sharing"
                value={value}
                defaultChecked={saved.pool.split(":")[0] === value}
              />
              {label}
            </label>
          );
        })}
        <label>
          Pool name{" "}
          <input
            className="rounded-md border border-border bg-transparent px-2 py-1 text-body text-fg"
            name="group"
            maxLength={80}
            defaultValue={saved.pool.startsWith("shared:") ? saved.pool.slice(7) : ""}
            placeholder="Same name for shared windows"
          />
        </label>
      </fieldset>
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
