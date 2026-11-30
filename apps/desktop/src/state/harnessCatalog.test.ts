import { describe, expect, test } from "bun:test";
import type { Harness } from "../acp/types";
import { catalogAdded, catalogForm, HARNESS_CATALOG, harnessMatches, searchCatalog } from "./harnessCatalog";
import { buildHarnessRequest, hasFormErrors, validateHarnessForm } from "./harnessForm";

const harness = (patch: Partial<Harness>): Harness =>
  ({ id: "x", name: "X", command: ["x"], ...patch }) as Harness;

describe("harness catalog", () => {
  test("every entry fills in a valid form with a unique id and name", () => {
    const ids = new Set(HARNESS_CATALOG.map((a) => a.id));
    const names = new Set(HARNESS_CATALOG.map((a) => a.name.toLowerCase()));
    expect(ids.size).toBe(HARNESS_CATALOG.length);
    expect(names.size).toBe(HARNESS_CATALOG.length);
    for (const agent of HARNESS_CATALOG) {
      expect(hasFormErrors(validateHarnessForm(catalogForm(agent)))).toBe(false);
      expect(agent.docs).toMatch(/^https:\/\//);
    }
  });

  test("a picked entry runs its command exactly, with its variables", () => {
    const kilo = HARNESS_CATALOG.find((a) => a.id === "kilo");
    if (!kilo) throw new Error("kilo missing");
    const request = buildHarnessRequest(catalogForm(kilo), []);
    expect(request.command).toEqual(["kilo", "acp"]);
    expect(request.env).toEqual({ KILO_DISABLE_AUTOUPDATE: "true" });
  });

  test("search matches every word across name, maker, command and keywords", () => {
    expect(searchCatalog(HARNESS_CATALOG, "").length).toBe(HARNESS_CATALOG.length);
    expect(searchCatalog(HARNESS_CATALOG, "xai").map((a) => a.id)).toEqual(["grok"]);
    expect(searchCatalog(HARNESS_CATALOG, "GitHub copilot").map((a) => a.id)).toEqual(["github-copilot"]);
    expect(searchCatalog(HARNESS_CATALOG, "moonshot").map((a) => a.id)).toEqual(["kimi"]);
    expect(searchCatalog(HARNESS_CATALOG, "nothing-like-this")).toEqual([]);
  });

  test("an entry reads as added by its command or its name", () => {
    const [devin] = searchCatalog(HARNESS_CATALOG, "devin");
    if (!devin) throw new Error("devin missing");
    expect(catalogAdded(devin, [harness({ command: ["devin", "acp"] })])).toBe(true);
    expect(catalogAdded(devin, [harness({ name: " devin cli " })])).toBe(true);
    expect(catalogAdded(devin, [harness({ command: ["devin"] })])).toBe(false);
  });

  test("the harness list filters by name, id or command", () => {
    const claude = harness({ id: "claude-code", name: "Claude Code", command: ["npx", "claude-agent-acp"] });
    expect(harnessMatches(claude, "")).toBe(true);
    expect(harnessMatches(claude, "claude")).toBe(true);
    expect(harnessMatches(claude, "npx")).toBe(true);
    expect(harnessMatches(claude, "codex")).toBe(false);
  });
});
