import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePlans, type UsagePlan } from "../acp/rustcode";
import type { MergedUsagePlan } from "../state/fleetUsage";
import { ProviderLimits, visiblePlanWindows } from "./UsagePage";

describe("usage plans", () => {
  test("reads each plan and its windows", () => {
    const plans = parsePlans({
      plans: [
        {
          id: "claude",
          name: "Claude",
          via: "Claude Code",
          status: "ok",
          plan: "max",
          windows: [{ label: "5-hour", usedPercent: 18, windowMinutes: 300, resetsAt: 1000 }],
        },
        { id: "codex", name: "ChatGPT", status: "signedOut", windows: [] },
        {
          id: "claude:work",
          name: "Work",
          harness: "claude-code",
          account: "work",
          status: "unavailable",
          reason: "expired",
          error: "Run a Claude Code thread on this account to refresh its usage.",
          windows: [],
        },
        // Numbers RustCode recorded before the login's token lapsed say when
        // they were read, in seconds on the wire and ms in the app.
        {
          id: "claude:personal",
          name: "Personal 1",
          harness: "claude-code",
          account: "personal",
          status: "ok",
          plan: "pro",
          asOf: 1_762_500_000,
          windows: [{ label: "5-hour", usedPercent: 41.5, windowMinutes: 300 }],
        },
        // A reason this app does not know is no reason at all, never a crash.
        { id: "claude:home", name: "Home", status: "unavailable", reason: "brand-new", windows: [] },
        { id: "claude:office", name: "Office", status: "unavailable", reason: "forbidden", windows: [] },
        { status: "ok" },
      ],
    });
    expect(plans.map((p) => p.id)).toEqual([
      "claude",
      "codex",
      "claude:work",
      "claude:personal",
      "claude:home",
      "claude:office",
    ]);
    expect(plans[0]!.windows[0]).toEqual({
      label: "5-hour",
      usedPercent: 18,
      minutes: 300,
      resetsAt: 1_000_000,
    });
    expect(plans[1]!.status).toBe("signedOut");
    expect(plans[2]).toMatchObject({ status: "unavailable", reason: "expired", account: "work" });
    expect(plans[3]).toMatchObject({ status: "ok", asOf: 1_762_500_000_000 });
    expect(plans[3]!.windows[0]!.usedPercent).toBe(41.5);
    expect(plans[4]!.reason).toBeUndefined();
    expect(plans[5]!.reason).toBe("forbidden");
    // A row read now carries no as-of, so it is drawn as this minute's.
    expect(plans[0]!.asOf).toBeUndefined();
  });
});

test("show matching limits independently for each login", () => {
  const login = (key: string, windows: UsagePlan["windows"]): MergedUsagePlan => ({
    key,
    winnerHost: "",
    winnerMachine: "This computer",
    sources: [],
    plan: { id: key, name: key, status: "ok", windows },
  });
  const plans = ["work", "personal"].map((name, i) =>
    login(name, [
      { label: "5-hour", minutes: 300, usedPercent: i ? 73 : 2 },
      { label: "Weekly", minutes: 10080, usedPercent: i ? 47 : 34 },
    ]),
  );
  const html = renderToStaticMarkup(
    createElement(ProviderLimits, { harness: "claude-code", plans, showProvenance: false }),
  );
  expect(
    [...html.matchAll(/aria-label="([^"]+ left)" aria-valuenow="(\d+)"/g)].map((m) => m.slice(1)),
  ).toEqual([
    ["Work 5-hour left", "98"],
    ["Work Weekly left", "66"],
    ["Personal 5-hour left", "27"],
    ["Personal Weekly left", "53"],
  ]);
  expect(html.match(/\d+%<\/span>/g)).toEqual(["98%</span>", "66%</span>", "27%</span>", "53%</span>"]);
});

test("formats slug account names into readable titles in ProviderLimits", () => {
  const plans: MergedUsagePlan[] = ["test-test-1", "codex-personal-1"].map((name) => ({
    key: `local:${name}`,
    winnerHost: "",
    winnerMachine: "This computer",
    sources: [],
    plan: {
      id: `codex:${name}`,
      harness: "codex",
      name,
      via: "Codex CLI",
      status: "ok",
      windows: [{ label: "5-hour", minutes: 300, usedPercent: 25 }],
    },
  }));
  const html = renderToStaticMarkup(
    createElement(ProviderLimits, { harness: "codex", plans, showProvenance: false }),
  );
  expect(html).toContain(">Test Test 1<");
  expect(html).toContain(">Codex Personal 1<");
  expect(html).not.toContain("test-test-1");
  expect(html).not.toContain("codex-personal-1");
});

test("draws projected-usage overlay bars when pace forecast is available", () => {
  const now = Date.now();
  const plans: MergedUsagePlan[] = [
    {
      key: "local:codex",
      winnerHost: "",
      winnerMachine: "This computer",
      sources: [],
      plan: {
        id: "codex",
        harness: "codex",
        name: "Codex Personal 1",
        via: "Codex CLI",
        status: "ok",
        windows: [
          { label: "5-hour", minutes: 300, usedPercent: 25, resetsAt: now + 150 * 60_000 },
          { label: "Weekly", minutes: 10_080, usedPercent: 75, resetsAt: now + 5_040 * 60_000 },
        ],
      },
    },
  ];
  const html = renderToStaticMarkup(
    createElement(ProviderLimits, { harness: "codex", plans, showProvenance: false }),
  );
  expect(html.match(/data-pace-spend/g)).toHaveLength(2);
  expect(html.match(/data-pace-end/g)).toHaveLength(1);
});

import { resetMessage } from "./UsageReset";

test("only confirmed redemption reports success", () => {
  expect(resetMessage("reset")).toBe("Reset applied.");
  for (const status of ["unknown", "changed", "cooldown", "nothing", "unavailable", undefined]) {
    expect(resetMessage(status)).not.toBe("Reset applied.");
  }
});

test("antigravity hides Claude and GPT model quota rows when Gemini rows exist", () => {
  const windows = [
    { label: "Gemini Models · Weekly", minutes: 10_080, usedPercent: 58 },
    { label: "Gemini Models · 5-hour", minutes: 300, usedPercent: 76 },
    { label: "Claude and GPT models · Weekly", minutes: 10_080, usedPercent: 0 },
    { label: "Claude and GPT models · 5-hour", minutes: 300, usedPercent: 0 },
  ];
  expect(visiblePlanWindows("antigravity", windows).map((w) => w.label)).toEqual([
    "Gemini Models · 5-hour",
    "Gemini Models · Weekly",
  ]);
  expect(visiblePlanWindows("codex", windows)).toHaveLength(4);

  const html = renderToStaticMarkup(
    createElement(ProviderLimits, {
      harness: "antigravity",
      plans: [
        {
          key: "local:antigravity:0",
          winnerHost: "",
          winnerMachine: "This computer",
          sources: [],
          plan: { id: "antigravity", harness: "antigravity", name: "Model quotas", status: "ok", windows },
        },
      ],
      showProvenance: false,
    }),
  );
  expect(html).toContain("Gemini Models · Weekly");
  expect(html).toContain("Gemini Models · 5-hour");
  expect(html).not.toContain("Claude and GPT models");
});
