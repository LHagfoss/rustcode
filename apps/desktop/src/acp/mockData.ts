/**
 * Mock data-store and usage RPC handlers (`_rustcode/data/*`, `_rustcode/usage/*`).
 * Split out of `acp/mock.ts`.
 */

import { arr, type Json, type JsonObject, num, obj, str } from "./jsonrpc";
import type { MockOptions } from "./mockFixtures";
import { type MockThread, receiptKey } from "./mockSeeds";
import { mockAntigravityPlan, mockSharedPlans, mockUsage, spendOf } from "./mockUsage";

export interface MockDataHost {
  readonly options: MockOptions;
  threads(): MockThread[];
}

const redeemed = new WeakSet<MockOptions>();

const DATA_METHODS = new Set([
  "_rustcode/usage/reset",
  "_rustcode/data/usage",
  "_rustcode/data/query",
  "_rustcode/data/activity",
  "_rustcode/data/links/load",
  "_rustcode/data/links/save",
  "_rustcode/data/receipts/get",
  "_rustcode/data/receipts/put",
  "_rustcode/usage/shared",
  "_rustcode/usage/plans",
  "_rustcode/usage/limits",
]);

export function isMockDataMethod(method: string): boolean {
  return DATA_METHODS.has(method);
}

export function handleMockData(method: string, params: JsonObject, host: MockDataHost): Json {
  const receipts = (): JsonObject => {
    host.options.receipts ??= {};
    return host.options.receipts;
  };
  switch (method) {
    case "_rustcode/data/usage": {
      // The same shape engine/src/acp/data.rs answers with.
      const ask = params as { groupBy?: string; since?: string; sections?: string[] } | undefined;
      const answer = mockUsage(host.threads(), ask?.groupBy ?? "harness", ask?.since);
      if (
        ask?.groupBy &&
        ["model_effort", "account", "project", "machine"].includes(ask.groupBy) &&
        ask.sections?.includes("tokens")
      ) {
        answer.tokens = {
          pricing: { source: "Example catalog", as_of: "2026-01-01" },
          rows: arr(answer.rows).map((value) => {
            const row = obj(value);
            const turns = num(row?.turns) ?? 0;
            return {
              account: row?.account ?? null,
              project: row?.project ?? null,
              machine: row?.machine ?? null,
              harness: row?.harness ?? null,
              model: row?.model ?? null,
              effort: row?.effort ?? null,
              estimated_api_equivalent_usd: turns * 0.02,
              priced_turns: turns,
              unknown: { uncached_input: 0, cached_read: 0, cache_write: 0, output: 0 },
            };
          }),
        };
      }
      return answer;
    }
    case "_rustcode/data/query":
      if (String(obj(params)?.sql ?? "").includes("requested_service_tier")) {
        const sql = String(obj(params)?.sql);
        const index = host.threads().findIndex((t) => sql.includes(`thread_id = '${t.id}'`));
        const thread = host.threads()[index];
        if (!thread) return { columns: [], rows: [], truncated: false };
        const spend = spendOf(thread, index);
        const part = (n: number | null) => (n === null ? null : Math.round(n / spend.turns));
        const rows = Array.from({ length: spend.turns }, (_, i) => ({
          started_at: new Date(Date.UTC(2026, 11, 15, 12, -i * 10)).toISOString(),
          model: thread.model,
          harness: thread.harness,
          effort: thread.effort ?? null,
          requested_service_tier: thread.harness === "codex" ? "default" : null,
          status: "completed",
          duration_ms: 97000,
          tool_calls: i + 1,
          session_total_tokens: thread.harness === "codex" ? (spend.turns - i) * 60000 : null,
          session_reasoning_tokens: thread.harness === "codex" ? (spend.turns - i) * 400 : null,
          observed_http_retries: i === 1 ? 2 : 0,
          observed_stream_retries: i === 1 ? 1 : 0,
          observed_compactions: i === 2 ? 1 : 0,
          input_tokens: part(spend.input),
          cached_tokens: part(spend.cached),
          output_tokens: part(spend.output),
          cost_usd: spend.cost === null ? null : spend.cost / spend.turns,
          cost_usd_source: spend.cost === null ? null : "usage_update",
          observed_cost_currency: spend.cost === null ? null : "USD",
          observed_cost_amount:
            spend.cost === null ? null : Number(((spend.cost * (spend.turns - i)) / spend.turns).toFixed(4)),
        })).filter(
          (row) =>
            !sql.includes("started_at <") ||
            row.started_at < (sql.split("started_at < '")[1]?.split("'")[0] ?? ""),
        );
        return { columns: Object.keys(rows[0] ?? {}), rows: rows.slice(0, 5), truncated: rows.length > 5 };
      }
      if (String(obj(params)?.sql ?? "").includes("SELECT DISTINCT tag FROM task_tags")) {
        return { columns: ["tag"], rows: [{ tag: "optimization" }, { tag: "refactor" }], truncated: false };
      }
      if (String(obj(params)?.sql ?? "").includes("thread_delivery")) {
        const rows = [
          {
            harness: "codex",
            model: "gpt-6-luna",
            effort: "high",
            decided: 7,
            merged: 6,
            interruptions: 1,
            missing_costs: 10,
            input_tokens: 140800,
            output_tokens: 23000,
            turn_ms: 540000,
            reported_cost_usd: null,
            reported_usd_per_merge: null,
          },
          {
            harness: "claude",
            model: "claude-opus-5",
            effort: "medium",
            decided: 5,
            merged: 4,
            interruptions: 0,
            missing_costs: 0,
            input_tokens: 98000,
            output_tokens: 11200,
            turn_ms: 340000,
            reported_cost_usd: 11,
            reported_usd_per_merge: 2.75,
          },
        ];
        const sql = String(obj(params)?.sql ?? "");
        const selected = sql.includes("tag = 'optimization'")
          ? rows.slice(1)
          : sql.includes("tag = 'refactor'")
            ? rows.slice(0, 1)
            : rows;
        return { columns: Object.keys(rows[0] ?? {}), rows: selected, truncated: false };
      }
      if (String(obj(params)?.sql ?? "").includes("quota_intervals")) {
        const now = Math.floor(Date.now() / 1000);
        const row = {
          id: 3,
          recorded_at: new Date((now - 620) * 1000).toISOString(),
          interval_start: new Date((now - 7200) * 1000).toISOString(),
          harness: "codex",
          account: "work",
          plan: "Plus",
          window_label: "Weekly",
          used_percent: 71,
          previous_used: 55,
          window_minutes: 10080,
          resets_at: now + 86400,
          increase_points: 16,
          threads_starting_turns: 2,
        };
        return { columns: Object.keys(row), rows: [row], truncated: false };
      }
      if (String(obj(params)?.sql ?? "").includes("quota_observations")) {
        const now = Math.floor(Date.now() / 1000);
        const history = {
          columns: [
            "id",
            "recorded_at",
            "source_as_of",
            "harness",
            "account",
            "plan",
            "window_label",
            "used_percent",
            "window_minutes",
            "resets_at",
          ],
          rows: [
            {
              id: 3,
              recorded_at: new Date((now - 600) * 1000).toISOString(),
              source_as_of: now - 620,
              harness: "codex",
              account: "work",
              plan: "Plus",
              window_label: "Weekly",
              used_percent: 71,
              window_minutes: 10080,
              resets_at: now + 86400,
            },
            {
              id: 2,
              recorded_at: new Date((now - 3600) * 1000).toISOString(),
              source_as_of: null,
              harness: "codex",
              account: "personal",
              plan: null,
              window_label: "5-hour",
              used_percent: 0,
              window_minutes: 300,
              resets_at: now + 7200,
            },
            {
              id: 1,
              recorded_at: new Date((now - 7200) * 1000).toISOString(),
              source_as_of: null,
              harness: "codex",
              account: "work",
              plan: "Plus",
              window_label: "Weekly",
              used_percent: 55,
              window_minutes: 10080,
              resets_at: now + 86400,
            },
          ],
          truncated: false,
        };
        if (String(obj(params)?.sql).includes("peak_percent"))
          return {
            ...history,
            columns: [...history.columns, "peak_percent"],
            rows: history.rows.slice(0, 2).map((row) => ({ ...row, peak_percent: row.id === 3 ? 87 : 0 })),
          };
        return history;
      }
      if (String(obj(params)?.sql ?? "").includes("operational_events")) {
        const at = (ago: number) => new Date(Date.now() - ago).toISOString();
        return {
          columns: ["at", "event_type", "thread_id", "fields_json"],
          rows: [
            {
              at: at(40_000),
              event_type: "turn.summary",
              thread_id: "t-login",
              fields_json: '{"rounds":6,"tool_calls":11}',
            },
            {
              at: at(95_000),
              event_type: "tools.batch.finish",
              thread_id: "t-login",
              fields_json: '{"calls":3,"failed":1}',
            },
            {
              at: at(120_000),
              event_type: "turn.start",
              thread_id: "t-login",
              fields_json: '{"wakeup":false}',
            },
          ],
          truncated: false,
        };
      }
      if (/count\(/i.test(String(obj(params)?.sql ?? "")))
        return {
          columns: ["calls"],
          rows: [{ calls: 1200 + (Math.floor(Date.now() / 1000) % 600) }],
          truncated: false,
        };
      return {
        columns: ["tool_name", "failures", "calls"],
        rows: [
          { tool_name: "run_command", failures: 19, calls: 240 },
          { tool_name: "replace_file_content", failures: 6, calls: 310 },
        ],
        truncated: false,
      };
    case "_rustcode/data/activity": {
      // The same shape engine/src/acp/data.rs answers with: summaries only.
      const at = new Date(Date.now() - 60_000).toISOString();
      const items: JsonObject[] = [
        { source: "event", at, type: "turn.start", fields: { tool_rounds: 0 } },
        {
          source: "provider_request",
          at,
          provider: "openai",
          model: "gpt-6-luna",
          status_code: 429,
          error_kind: "rate_limit",
          latency_ms: 412,
          input_tokens: 1200,
          output_tokens: 80,
          attempt: 1,
        },
      ];
      if (params.order === "newest") items.reverse();
      return {
        session_id: str(params.sessionId) ?? "",
        items,
        next: null,
        has_more: false,
        last_provider_error: { at, status_code: 429, error_kind: "rate_limit" },
      };
    }
    case "_rustcode/data/links/load":
      // The same shape `_rustcode/data/links/load` answers with (engine/src/acp/data.rs).
      return {
        stored: host.options.links !== undefined,
        book: host.options.links ?? { links: [], grants: {}, counters: {}, fanOuts: [] },
      };
    case "_rustcode/data/receipts/get": {
      // The same shape engine/src/acp/data.rs answers with.
      const key = receiptKey(params);
      const stored = obj(receipts()[key]);
      if (!stored) return { state: "none" };
      if (stored.action !== str(obj(params)?.action) || stored.argsHash !== str(obj(params)?.argsHash)) {
        return { state: "conflict" };
      }
      return { state: "replayed", result: stored.result ?? {}, created_at: stored.createdAt ?? "" };
    }
    case "_rustcode/data/receipts/put": {
      const key = receiptKey(params);
      const result = obj(obj(params)?.result);
      if (!result) throw Object.assign(new Error("result must be a JSON object"), { code: -32602 });
      // The first receipt under a key stays, as the store keeps it.
      receipts()[key] ??= {
        action: str(obj(params)?.action) ?? "",
        argsHash: str(obj(params)?.argsHash) ?? "",
        result,
        createdAt: new Date().toISOString(),
      };
      return { saved: true };
    }
    case "_rustcode/data/links/save": {
      const book = obj(params)?.book;
      if (!book || typeof book !== "object" || Array.isArray(book)) {
        throw Object.assign(new Error("book is required"), { code: -32602 });
      }
      host.options.links = book as JsonObject;
      return { saved: true };
    }
    case "_rustcode/usage/shared":
      return mockSharedPlans();
    case "_rustcode/usage/reset": {
      if (obj(params)?.fingerprint !== "mock-codex" || redeemed.has(host.options))
        return { status: "unavailable" };
      if (obj(params)?.confirm === "mock-credit") {
        redeemed.add(host.options);
        return { status: "reset" };
      }
      return { count: 1, kind: "codexRateLimits", key: "mock-credit" };
    }
    case "_rustcode/usage/plans": {
      const at = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;
      const p = params as
        | {
            antigravity?: boolean;
            claude?: boolean;
            claudeAccounts?: boolean;
            claudeAccount?: string;
            force?: boolean;
          }
        | undefined;
      // `?claudeUsage=expired|refused|denied` stages a sign-in RustCode could
      // not read, so Settings › Usage's expired and denied rows can be seen
      // (and its Refresh tried) without a Keychain. A forced read answers the
      // same: the real engine re-reads and only then knows it is still broken.
      const failure = host.options.claudeUsage;
      // A lapsed access token that RustCode answered with the numbers it last
      // read for the login: the row draws them, marked with when.
      const recorded: JsonObject =
        failure === "recorded" ? { asOf: Math.floor(Date.now() / 1000) - 3 * 3600 } : {};
      const failed = (reason: Exclude<NonNullable<MockOptions["claudeUsage"]>, "recorded">) => ({
        id: "claude",
        name: "Claude",
        via: "Claude Code",
        status: "unavailable",
        reason,
        error:
          reason === "expired"
            ? "Run a Claude Code thread on this account to refresh its usage."
            : reason === "refused"
              ? "Claude Code's sign-in was refused. Sign in again in Claude Code, then Refresh."
              : reason === "forbidden"
                ? "Anthropic does not allow this sign-in to read plan usage. Press Refresh to try once more."
                : "macOS did not allow reading Claude Code's sign-in from the Keychain.",
        windows: [],
      });
      // One row per login, as the engine answers it: the default login when
      // asked for, and each account the client names (all of them on an
      // explicit look in Settings › Usage, else the one the app asks for).
      // Naming an account is independent of `claude`, so a background read of
      // one account leaves the default login unread (engine `acp/usage.rs`).
      const accounts = [
        {
          id: "paral-2",
          name: "Paral 2",
          windows: [
            { label: "5-hour", usedPercent: 4, windowMinutes: 300, resetsAt: at(4) },
            { label: "Weekly", usedPercent: 12, windowMinutes: 10080, resetsAt: at(90) },
          ],
        },
      ].filter((a) => (p?.claude && p?.claudeAccounts) || a.id === p?.claudeAccount);
      return {
        plans: [
          p?.claude
            ? failure && failure !== "recorded"
              ? failed(failure)
              : {
                  id: "claude",
                  name: "Claude",
                  via: "Claude Code",
                  status: "ok",
                  plan: "max",
                  ...recorded,
                  windows: [
                    { label: "5-hour", usedPercent: 18, windowMinutes: 300, resetsAt: at(3) },
                    { label: "Weekly", usedPercent: 46, windowMinutes: 10080, resetsAt: at(80) },
                    { label: "Weekly · Opus", usedPercent: 83, windowMinutes: 10080, resetsAt: at(80) },
                  ],
                }
            : { id: "claude", name: "Claude", via: "Claude Code", status: "notAsked", windows: [] },
          ...accounts.map((a) => ({
            id: `claude:${a.id}`,
            name: a.name,
            via: "Claude Code",
            harness: "claude-code",
            account: a.id,
            status: "ok",
            plan: "max",
            ...recorded,
            windows: a.windows,
          })),
          {
            id: "codex",
            name: "ChatGPT",
            fingerprint: "mock-codex",
            via: "Codex CLI",
            status: "ok",
            windows: [
              {
                label: "5-hour",
                usedPercent: redeemed.has(host.options) ? 0 : 42,
                windowMinutes: 300,
                resetsAt: at(2),
              },
              {
                label: "Weekly",
                usedPercent: redeemed.has(host.options) ? 0 : 71,
                windowMinutes: 10080,
                resetsAt: at(72),
              },
            ],
          },
          ...(p?.antigravity ? [mockAntigravityPlan(at)] : []),
        ],
      };
    }
    case "_rustcode/usage/limits": {
      // A thread's own windows, as the engine answers them: Claude Code's are
      // null (only its sign-in's plan read has them), so the composer meter
      // reads the account's row from `_rustcode/usage/plans`.
      const sessionId = str(obj(params)?.sessionId);
      const thread = host.threads().find((t) => t.id === sessionId);
      if (thread?.harness === "claude-code") return null;
      return {
        source: "codex",
        primary: { usedPercent: 42, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
        secondary: {
          usedPercent: 71,
          windowMinutes: 10080,
          resetsAt: Math.floor(Date.now() / 1000) + 3 * 86400,
        },
      };
    }
    default:
      throw Object.assign(new Error("Method not found"), { code: -32601 });
  }
}
