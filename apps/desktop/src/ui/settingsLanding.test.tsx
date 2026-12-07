import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { prerender } from "react-dom/static";
import { type SettingsSection, useApp } from "../state/store";
import { SettingsPage } from "./Settings";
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

async function rowsOn(section: SettingsSection, subpage?: string): Promise<string[]> {
  Object.assign(useApp.getInitialState(), {
    settings: section,
    settingsSubpage: subpage ? { section, title: subpage } : null,
  });
  const { prelude } = await prerender(
    <Tooltip.Provider>
      <SettingsPage />
    </Tooltip.Provider>,
  );
  return visibleRows(await new Response(prelude).text());
}

const lands = (rows: string[], title: string) => rows.some((row) => row === title || row.startsWith(title));

const globals = globalThis as Record<string, unknown>;
const stubbed = ["window", "document", "getComputedStyle"] as const;
const initial = { ...useApp.getInitialState() };

beforeAll(() => {
  globals.window = {
    devicePixelRatio: 2,
    innerWidth: 1512,
    innerHeight: 945,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globals.document = {
    documentElement: { dataset: {} },
    createElement: () => ({ getContext: () => null }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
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
});
