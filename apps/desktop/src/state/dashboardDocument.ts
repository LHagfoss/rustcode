import { readStorage, writeStorage } from "../lib/storage";
import {
  DEFAULT_LAYOUT,
  getWidgetLayout,
  parseLayout,
  sameLayout,
  setWidgetLayout,
  WIDGET_IDS,
  type WidgetSlot,
} from "./widgetLayout";

const HISTORY_KEY = "rc-dashboard-versions";
const HISTORY_LIMIT = 10;

export interface DashboardVersion {
  at: number;
  layout: WidgetSlot[];
}

export function dashboardVersions(): DashboardVersion[] {
  try {
    const stored: unknown = JSON.parse(readStorage(HISTORY_KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored
      .slice(0, HISTORY_LIMIT)
      .flatMap((entry) =>
        Number.isFinite(entry?.at) && Array.isArray(entry.layout)
          ? [{ at: entry.at, layout: parseLayout(JSON.stringify(entry.layout)) }]
          : [],
      );
  } catch {
    return [];
  }
}

export function saveDashboardVersion(): void {
  const layout = getWidgetLayout();
  const versions = dashboardVersions();
  const latest = versions[0];
  if (latest && sameLayout(layout, latest.layout)) return;
  writeStorage(
    HISTORY_KEY,
    JSON.stringify([{ at: Date.now(), layout }, ...versions].slice(0, HISTORY_LIMIT)),
  );
}

export function applyDashboardLayout(layout: readonly WidgetSlot[]): void {
  if (sameLayout(layout, getWidgetLayout())) return;
  saveDashboardVersion();
  setWidgetLayout(layout);
}

export function resetDashboardLayout(): void {
  applyDashboardLayout(DEFAULT_LAYOUT);
}

export function dashboardDocument(layout: readonly WidgetSlot[]): string {
  return JSON.stringify({ version: 1, cards: layout }, null, 2);
}

export function dashboardAgentPrompt(layout: readonly WidgetSlot[]): string {
  return [
    "Help me edit my RustCode dashboard. First ask what I want to change, then return a complete JSON document I can paste into Dashboard → Customize → Layout & versions.",
    "Keep version at 1. The cards array is in layout order. Each card has a unique id and dimensions w and h (1 or 2). Omit cards to hide them. Built-in ids: " +
      WIDGET_IDS.join(", ") +
      ". A built-in card can have a stack array of otherwise unused built-in ids.",
    'Add up to 12 text cards using unique lowercase ids like "note-focus" and a note object with title (1–80 characters) and text (up to 2000 characters). Text cards cannot be stacked. The four figures above the grid are fixed.',
    dashboardDocument(layout),
  ].join("\n\n");
}

export function parseDashboardDocument(raw: string): WidgetSlot[] {
  if (raw.length > 65536) throw new Error("Layout exceeds 64 KB.");
  const document = JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1"));
  if (document?.version !== 1 || !Array.isArray(document.cards)) {
    throw new Error("Use a dashboard JSON document with version 1 and a cards array.");
  }
  const layout = parseLayout(JSON.stringify(document.cards));
  if (
    layout.length !== document.cards.length ||
    layout.some((slot, index) => {
      const input = document.cards[index];
      return (
        slot.id !== input.id ||
        slot.w !== input.w ||
        slot.h !== input.h ||
        (input.stack !== undefined &&
          (!Array.isArray(input.stack) ||
            input.stack.some((id: unknown, at: number) => id !== slot.stack?.[at]) ||
            (slot.stack ?? []).length !== input.stack.length)) ||
        (input.note !== undefined &&
          (!slot.note || slot.note.title !== input.note?.title || slot.note.text !== input.note?.text))
      );
    })
  ) {
    throw new Error("Check card IDs, duplicates, dimensions, stacks, and note limits.");
  }
  return layout;
}
