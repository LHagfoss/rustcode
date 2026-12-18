import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { prerender } from "react-dom/static";
import { CHANGEABLE_COMMANDS } from "../lib/keys";
import { type SettingsSection, useApp } from "../state/store";
import { SettingsNav, SettingsPage } from "./Settings";
import { SETTINGS_INDEX, settingTarget } from "./settingsIndex";

/** Pages whose rows are the server's answers: until it answers, a landing there lights the page title. */
const SERVER_PAGES = new Set<SettingsSection>([
  "agents",
  "connections",
  "outside",
  "mcp",
  "skills",
  "usage",
  "statistics",
]);

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

const decodeAttr = (text: string) =>
  text.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#x27;", "'");

function visibleRows(html: string): string[] {
  const rows: string[] = [];
  let hiddenDepth = 0;
  for (const tag of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, attrs = "", selfClosing] = tag;
    if (closing) {
      if (hiddenDepth > 0) hiddenDepth -= 1;
      continue;
    }
    if (VOID.has(name!.toLowerCase()) || selfClosing) continue;
    const streamed = /\sid="S:/.test(attrs);
    if (hiddenDepth > 0 || (!streamed && /\shidden(=""|\s|$)/.test(attrs))) {
      hiddenDepth += 1;
      continue;
    }
    const setting = /data-setting="([^"]*)"/.exec(attrs)?.[1];
    if (setting !== undefined) rows.push(decodeAttr(setting));
    const subpage = /data-settings-subpage="([^"]*)"/.exec(attrs)?.[1];
    if (subpage !== undefined) rows.push(`subpage:${decodeAttr(subpage)}`);
  }
  return rows;
}

async function pageHtml(section: SettingsSection, subpage?: string): Promise<string> {
  Object.assign(useApp.getInitialState(), {
    settings: section,
    settingsSubpage: subpage ? { section, title: subpage } : null,
  });
  const { prelude } = await prerender(
    <Tooltip.Provider>
      <SettingsPage />
    </Tooltip.Provider>,
  );
  return await new Response(prelude).text();
}

async function rowsOn(section: SettingsSection, subpage?: string): Promise<string[]> {
  return visibleRows(await pageHtml(section, subpage));
}

const lands = (rows: string[], title: string) => rows.some((row) => row === title || row.startsWith(title));

const globals = globalThis as Record<string, unknown>;
const stubbed = ["window", "document", "getComputedStyle"] as const;
const initial = { ...useApp.getInitialState() };

beforeAll(() => {
  globals.window = { devicePixelRatio: 2, innerWidth: 1512, innerHeight: 945 };
  globals.document = { documentElement: { dataset: {} }, createElement: () => ({ getContext: () => null }) };
  globals.getComputedStyle = () => ({ getPropertyValue: () => "" });
});

afterAll(() => {
  for (const name of stubbed) delete globals[name];
  Object.assign(useApp.getInitialState(), initial);
});

describe("settings search landings", () => {
  test("every entry lands on a row its page or subpage draws, or on its declared fallback", async () => {
    const missing: string[] = [];
    for (const entry of SETTINGS_INDEX) {
      if (SERVER_PAGES.has(entry.section)) continue;
      const rows = await rowsOn(entry.section, entry.subpage);
      const inSubpage = !entry.subpage || rows.includes(`subpage:${entry.subpage}`);
      if (!(inSubpage && lands(rows, entry.title)) && !(entry.landOn && lands(rows, entry.landOn))) {
        missing.push(
          `${entry.section}: ${entry.title}${inSubpage ? "" : ` (no subpage "${entry.subpage}")`}`,
        );
      }
    }
    expect(missing).toEqual([]);
  });

  test("Settings › Keyboard lists every changeable command with a key to change", async () => {
    const rows = await rowsOn("keyboard");
    const html = await pageHtml("keyboard");
    const missing = CHANGEABLE_COMMANDS.filter((command) => !rows.includes(command.label));
    expect(missing.map((command) => command.id)).toEqual([]);
    const cannotChange = CHANGEABLE_COMMANDS.filter(
      (command) => !html.includes(`aria-label="${command.label}: `),
    );
    expect(cannotChange.map((command) => command.id)).toEqual([]);
  });

  test("the composer's changeable shortcuts are rows, not search fallbacks", async () => {
    const rows = await rowsOn("keyboard");
    const composer = CHANGEABLE_COMMANDS.filter((command) => command.group === "Composer");
    expect(composer.map((command) => command.id)).toEqual(["toggle-model-picker", "dictate"]);
    for (const command of composer) expect(rows).toContain(command.label);
    expect(SETTINGS_INDEX.filter((entry) => entry.section === "keyboard" && entry.landOn)).toEqual([]);
  });

  test("a page that waits for the server still draws its title to land on", async () => {
    for (const section of SERVER_PAGES) {
      const rows = await rowsOn(section);
      expect(rows.length).toBeGreaterThan(0);
    }
  });

  test("a row in a subpage opens that subpage first", () => {
    expect(settingTarget("general", "Sound tone")).toEqual({
      subpage: "Notifications",
      title: "Sound tone",
      fallback: "Notification sound",
    });
    expect(settingTarget("general", "Default project folder")).toEqual({ title: "Default project folder" });
  });

  test("navigation shows everyday pages and expands the group of a direct destination", async () => {
    const nav = async (settings: SettingsSection) => {
      Object.assign(useApp.getInitialState(), { settings });
      const { prelude } = await prerender(
        <Tooltip.Provider>
          <SettingsNav />
        </Tooltip.Provider>,
      );
      return await new Response(prelude).text();
    };
    const general = await nav("general");
    expect(general).toContain('data-section="appearance"');
    expect(general).not.toContain('data-section="diagnostics"');
    const diagnostics = await nav("diagnostics");
    expect(diagnostics).toContain('data-section="diagnostics"');
    expect(diagnostics).toContain('data-section="about"');
    expect(diagnostics).not.toContain('data-section="machines"');
  });

  test("General puts notifications first and keeps advanced rows inside disclosures", async () => {
    const html = await pageHtml("general");
    const start = html.indexOf('<details data-settings-subpage="Thread recovery');
    expect(start).toBeGreaterThan(html.indexOf('data-setting="System notifications"'));
    const end = html.indexOf("</details>", start);
    expect(html.slice(start, end)).toContain('data-setting="Merge pull requests when checks pass"');
  });

  test("keeps the page heading ahead of the first setting", async () => {
    const html = await pageHtml("general");
    expect(html).toContain(">General</h1>");
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf('data-setting="Default project folder"'));
  });
});
