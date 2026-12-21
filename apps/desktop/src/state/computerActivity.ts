import { arr, num, obj, str } from "../acp/jsonrpc";
import type { ToolImage } from "../lib/toolImages";
import type { TranscriptItem } from "./thread";
import type { ToolItem } from "./threadFormat";
import { splitToolName, unwrapCallTool } from "./toolNames";

const labels = new Map(
  Object.entries({
    browser_open: "Open page",
    browser_read: "Read page",
    browser_click: "Click",
    browser_type: "Keyboard input",
    browser_screenshot: "Capture page",
    browser_navigate: "Navigate",
    computer_windows: "List windows",
    computer_snapshot: "Read controls",
    computer_wait: "Wait for element",
    computer_screenshot: "Capture window",
    computer_click: "Click",
    computer_type: "Type",
    computer_key: "Press key",
    computer_scroll: "Scroll",
    computer_drag: "Drag",
    computer_drag_end: "End drag",
    computer_batch: "Run actions",
    computer_open: "Open app or page",
  }),
);

function resultOf(output?: string) {
  if (!output || output.length > 100000) return;
  try {
    return obj(JSON.parse(output));
  } catch {
    return;
  }
}

function statusOf(item: ToolItem, result: ReturnType<typeof resultOf>) {
  if (item.status === "failed") return "Failed";
  if (item.waits?.some((wait) => wait.to === undefined)) return "Approval";
  if (item.status === "pending") return "Pending";
  if (item.status === "in_progress") return "Running";
  if (result?.ok === false) return "Blocked";
  if (result?.stopped) return "Stopped";
  if (result?.timed_out || result?.matched === false) return "Timed out";
  if (result?.outcome === "unconfirmed" || result?.loaded === false) return "Unconfirmed";
  if (result?.outcome === "text_appeared") return "Text appeared";
  return "Done";
}

export interface ComputerAction {
  id: string;
  browser: boolean;
  label: string;
  target: string;
  status: string;
  image?: ToolImage;
  point?: { x: number; y: number };
}

export function computerActivity(items: readonly TranscriptItem[]): ComputerAction[] {
  const calls: { item: ToolItem; name: string }[] = [];
  for (let i = items.length - 1; i >= 0 && calls.length < 12 && i >= items.length - 120; i--) {
    const row = items[i];
    if (row?.kind === "user" && !row.steered) break;
    if (row?.kind !== "tool") continue;
    const item = unwrapCallTool(row);
    const name = [item.title, item.toolName ?? ""]
      .map(splitToolName)
      .find((n) => (!n.server || n.server === "rustcode") && labels.has(n.tool))?.tool;
    if (name) calls.push({ item, name });
  }
  const apps = new Map<string, string>();
  const entries: ComputerAction[] = [];
  let previous: { key: string; entry: ComputerAction; width: number; height: number } | undefined;
  for (const { item, name } of calls.reverse()) {
    const browser = name.startsWith("browser_");
    const input = obj(item.input);
    const result = resultOf(item.output);
    const machine = str(input?.machine) ?? "";
    if (name === "computer_windows") {
      for (const win of arr(result?.windows)) {
        const w = obj(win);
        const app = str(w?.app);
        if (app && num(w?.pid) !== undefined) apps.set(JSON.stringify([machine, w?.pid]), app);
      }
    }
    const pid = num(input?.pid);
    const windowId = num(input?.window_id);
    const app = pid === undefined ? "Desktop" : (apps.get(JSON.stringify([machine, pid])) ?? `PID ${pid}`);
    const target = browser
      ? "Browser"
      : [machine, app, windowId === undefined ? "" : `Window ${windowId}`].filter(Boolean).join(" · ");
    const entry: ComputerAction = {
      id: item.id,
      browser,
      label: labels.get(name)!,
      target,
      status: statusOf(item, result),
      image: item.images?.at(-1),
    };
    const key = JSON.stringify([machine, pid, windowId]);
    const x = num(input?.x),
      y = num(input?.y);
    if (
      name === "computer_click" &&
      !input?.ref &&
      previous?.key === key &&
      x !== undefined &&
      y !== undefined &&
      x >= 0 &&
      x < previous.width &&
      y >= 0 &&
      y < previous.height
    ) {
      previous.entry.point = { x: (100 * x) / previous.width, y: (100 * y) / previous.height };
    }
    previous = undefined;
    if (name === "computer_screenshot" && entry.image && pid !== undefined && windowId !== undefined) {
      previous = { key, entry, width: num(result?.width) ?? 0, height: num(result?.height) ?? 0 };
    }
    entries.push(entry);
  }
  return entries.reverse();
}
