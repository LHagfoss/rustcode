// What a tool row says: MCP tools come named `mcp__server__tool` (or
// `server.tool`), which is neither readable nor sortable for the reader. This
// turns one into a row title, its server, and the line that tells two calls of
// the same tool apart. Pure, so the rows, the live label and the tests share
// it.

import type { Json } from "../acp/jsonrpc";
import type { ToolStatus } from "../acp/types";
import { clip } from "../lib/clip";

/** The tools RustCode's own MCP server offers to a thread orchestrating others. */
export const ORCHESTRATION_TOOLS = [
  "start_session",
  "message_session",
  "read_session",
  "wait_session",
  "list_sessions",
  "fan_out",
  "list_harnesses",
  "search_sessions",
  "list_worktrees",
  "update_session",
  "interrupt_session",
  "configure_session",
  "transfer_session",
  "list_pending_requests",
  "answer_request",
  "organize_threads",
  "list_projects",
  "list_machines",
  "run_machine_command",
  "list_pull_requests",
  "manage_queue",
  "thread_status",
  "merge_when_green",
  "cleanup_worktree",
  "worktree_status",
  "handoff_worktree",
  "compact_session",
  "read_project",
  "create_project",
  "clone_project",
  "update_project",
  "remove_project",
  "schedule_task",
  "create_loop",
  "update_loop",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "run_workflow",
  "workflow_status",
  "stop_workflow",
] as const;

// Normalize MCP names to the keys used by the transcript and ACP handlers.
const THREAD_TOOLS = new Map([
  ["list_threads", "list_sessions"],
  ["search_threads", "search_sessions"],
  ["read_thread", "read_session"],
  ["start_thread", "start_session"],
  ["message_thread", "message_session"],
  ["wait_thread", "wait_session"],
  ["compact_thread", "compact_session"],
  ["update_thread", "update_session"],
  ["configure_thread", "configure_session"],
  ["transfer_thread", "transfer_session"],
  ["interrupt_thread", "interrupt_session"],
  ["list_jobs", "list_scheduled_tasks"],
  ["create_job", "create_loop"],
  ["update_job", "update_loop"],
  ["delete_job", "delete_scheduled_task"],
  ["run_job", "run_scheduled_task_now"],
  ["list_loops", "list_scheduled_tasks"],
  ["delete_loop", "delete_scheduled_task"],
  ["run_loop", "run_scheduled_task_now"],
]);

/** `mcp__server__tool`, `mcp_server_tool`, `server__tool`, `server.tool`, `server/tool`, `server:tool`. */
const MCP_PREFIX = /^mcp__/;
const MCP_FLAT_PREFIX = /^mcp_([A-Za-z][A-Za-z0-9-]*)_([A-Za-z][A-Za-z0-9_-]*)$/;
const RUN_TOOL_PREFIX = /^Run\s+([A-Za-z][A-Za-z0-9_.:/-]*)$/;
const WEB_SEARCH_TITLE = /^"([\s\S]+)"\s+on\s+Web$/;
const IDENT = /^[A-Za-z][A-Za-z0-9_-]*$/;
/**
 * The servers whose dotted (or slashed, or colon-separated) spelling is a tool call.
 * Only RustCode's own is known here: the other MCP servers come from the
 * engine at runtime, and guessing turned titles like `bin/run_tests` into MCP
 * calls.
 */
const KNOWN_SERVERS = new Set(["rustcode"]);

/** An object input, for the tools whose title comes from their arguments. */
const objectOf = (input: Json | undefined): Record<string, Json> =>
  input && typeof input === "object" && !Array.isArray(input) ? input : {};

const text = (value: Json | undefined) => (typeof value === "string" ? value.trim() : "");

/** Unwraps Antigravity's `Run <tool_name>` title prefix when it wraps a single identifier. */
export function runToolIdent(name: string): string | undefined {
  return RUN_TOOL_PREFIX.exec(name.trim())?.[1];
}

/**
 * The server and tool a call's name holds, when it names one: `mcp__mail__send`,
 * `Run mcp_rustcode_list_threads` and `rustcode.start_session` all give `{ server, tool }`.
 * A plain tool name stays whole (`bash`), and so does a title that only looks like a server and a
 * tool (`bin/run_tests`, `foo.barBaz`): those are not MCP calls.
 */
export function splitToolName(name: string): { server?: string; tool: string } {
  const raw = name.trim();
  const trimmed = runToolIdent(raw) ?? raw;
  // The `mcp__` prefix is the MCP convention itself, so it always names a server.
  if (MCP_PREFIX.test(trimmed)) {
    const rest = trimmed.replace(MCP_PREFIX, "");
    const at = rest.indexOf("__");
    if (at > 0 && IDENT.test(rest.slice(0, at)) && IDENT.test(rest.slice(at + 2))) {
      return { server: rest.slice(0, at), tool: rest.slice(at + 2) };
    }
    if (IDENT.test(rest)) return { server: rest, tool: rest };
    return { tool: trimmed };
  }
  const flat = MCP_FLAT_PREFIX.exec(trimmed);
  if (flat) return { server: flat[1]!, tool: flat[2]! };
  // The other spellings are only a call when the server is one we know.
  const at = trimmed.search(/[./:]/);
  if (at > 0) {
    const server = trimmed.slice(0, at);
    const tool = trimmed.slice(at + 1).trimStart();
    if (KNOWN_SERVERS.has(server) && IDENT.test(tool)) return { server, tool };
  }
  const sep = trimmed.indexOf("__");
  if (sep > 0) {
    const server = trimmed.slice(0, sep);
    const tool = trimmed.slice(sep + 2);
    if (KNOWN_SERVERS.has(server) && IDENT.test(tool)) return { server, tool };
  }
  return { tool: trimmed };
}

/**
 * The RustCode orchestration tool a call names, when it names one: a bare
 * `start_session`, or one from RustCode's own server. Another MCP server's
 * `start_session` is its own tool, not ours.
 */
export function orchestrationTool(name: string): string | undefined {
  const { server, tool } = splitToolName(name);
  if (server && server !== "rustcode") return undefined;
  const internal = THREAD_TOOLS.get(tool) ?? tool;
  return (ORCHESTRATION_TOOLS as readonly string[]).includes(internal) ? internal : undefined;
}

/**
 * A harness that lists every MCP schema with each request gets RustCode's
 * tools deferred: it runs most of them through `call_tool`, naming the tool and
 * its arguments. The call reads as that tool everywhere (its row, nesting,
 * waits), so it is unwrapped where the transcript keeps it. Anything else, and
 * a `call_tool` of another server, comes back as it was.
 */
export function isCallTool(title: string): boolean {
  const { server, tool } = splitToolName(title);
  return tool === "call_tool" && (!server || server === "rustcode");
}

/** The title an update leaves a row with: a repeated `call_tool` title without its input keeps the unwrapped one. */
export function keptTitle(next: string | undefined, nextInput: Json | undefined, before: string): string {
  if (next === undefined) return before;
  return nextInput === undefined && isCallTool(next) && !isCallTool(before) ? before : next;
}

export function unwrapCallTool<T extends { title: string; input?: Json }>(item: T): T {
  if (!isCallTool(item.title)) return item;
  const args = objectOf(item.input);
  const inner = args.name;
  if (typeof inner !== "string" || !IDENT.test(inner)) return item;
  const rest = Object.keys(args).filter((key) => key !== "name" && key !== "arguments");
  if (rest.length) return item;
  const input =
    args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
      ? args.arguments
      : {};
  return { ...item, title: `mcp__rustcode__${inner}`, input };
}

/** `start_session` reads `Start session`: underscores become spaces, the first letter goes up. */
export const humanizeTool = (tool: string) =>
  tool
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

/** A summary that says something: a lone fence marker or blank space is not a summary. */
export function usefulSummary(summary: string | undefined): string | undefined {
  const text = summary?.replace(/[`~\s]+/g, "").trim() ?? "";
  return text ? summary?.trim() : undefined;
}

/** A summary at most `max` long, its "…" never inside an emoji or an accented letter. */
const cut = (text: string, max: number) => (text.length > max ? `${clip(text, max - 1).trimEnd()}…` : text);

/** The newest call is still running, so a title may speak in the present tense. */
const running = (status: ToolStatus | undefined) => status === "pending" || status === "in_progress";

export interface ToolLabel {
  /** The row's title: `Read session`, `Started thread`. */
  title: string;
  /** The MCP server it comes from (`rustcode`, `mail`); the call is an MCP one when set. */
  source?: string;
  /** The line that tells two calls of one tool apart: a thread's title, a prompt's first line. */
  summary?: string;
}

/**
 * A call's row label. MCP names lose their server prefix and gain a readable
 * title; RustCode's orchestration tools say what they did (and to what), since
 * `mcp__rustcode__start_session` tells the reader nothing. Anything else keeps
 * its title as it came.
 */
export function displayTool(name: string, input?: Json, status?: ToolStatus): ToolLabel {
  const { server, tool } = splitToolName(name);
  const args = objectOf(input);
  const called = orchestrationTool(name);
  if (called) {
    const special = orchestrationLabel(called, args, status);
    if (special) return { ...special, source: server ?? "rustcode" };
    if (server) return { title: humanizeTool(tool), source: server };
  }
  if (server === "rustcode") {
    const helper = rustcodeUtilityLabel(tool, args);
    if (helper) return { ...helper, source: server };
  }
  const webSearch = WEB_SEARCH_TITLE.exec(name.trim());
  if (webSearch) {
    return { title: "Searched web", summary: usefulSummary(text(args.query) || webSearch[1]) };
  }
  if (!server) {
    const wrapped = runToolIdent(name);
    if (wrapped && IDENT.test(wrapped)) {
      return {
        title: humanizeTool(wrapped),
        summary: usefulSummary(text(args.toolSummary) || text(args.summary) || undefined),
      };
    }
    return { title: name.trim(), summary: usefulSummary(text(args.summary) || undefined) };
  }
  return {
    title: humanizeTool(tool),
    source: server,
    summary: usefulSummary(
      text(args.toolSummary) || text(args.summary) || text(args.description) || text(args.query) || undefined,
    ),
  };
}

/** Non-orchestration RustCode MCP helpers, phrased like the orchestration tools. */
function rustcodeUtilityLabel(
  tool: string,
  args: Record<string, Json>,
): { title: string; summary?: string } | undefined {
  switch (tool) {
    case "smart_ui_check":
      return { title: "Checked Smart UI" };
    case "html_render":
      return { title: "Rendered a page", summary: text(args.title) || undefined };
    case "query_data":
      return { title: "Queried data" };
    case "read_activity":
      return { title: "Read activity" };
    case "manage_pull_links": {
      const action = text(args.action);
      const num = typeof args.number === "number" ? `#${args.number}` : "";
      const title =
        action === "unlink"
          ? "Unlinked pull request"
          : action === "list"
            ? "Listed pull links"
            : "Linked pull request";
      return { title, summary: num || undefined };
    }
    case "tool_search":
      return { title: "Searched tools", summary: text(args.query) || undefined };
    case "ask_user_question":
      return { title: "Asked a question" };
    case "request_secret":
      return { title: "Requested secret", summary: text(args.name) || undefined };
    default:
      return undefined;
  }
}

/** RustCode's orchestration tools, with what they did. */
function orchestrationLabel(
  tool: string,
  args: Record<string, Json>,
  status: ToolStatus | undefined,
): { title: string; summary?: string } | undefined {
  const links = Array.isArray(args.link_ids) ? args.link_ids.length : 0;
  switch (tool) {
    case "start_session": {
      const prompt = text(args.prompt).split("\n")[0] ?? "";
      const named = text(args.title) || prompt;
      // What it was told to run on, in the order the approval card names them.
      const harness = [text(args.harness), text(args.account), text(args.model)].filter(Boolean).join(" ");
      // Where it runs, when not this computer: the row says it as the sidebar does.
      const where = text(args.machine) ? `on ${text(args.machine)}` : "";
      const summary = [named ? cut(named, 60) : "", harness, where].filter(Boolean).join(" · ");
      return {
        title: running(status)
          ? "Starting thread"
          : status === "failed"
            ? "Thread launch failed"
            : "Started thread",
        summary: summary || undefined,
      };
    }
    case "message_session": {
      const files = Array.isArray(args.attachments) ? args.attachments.length : 0;
      return {
        title: "Messaged thread",
        summary: files ? `${files} file${files === 1 ? "" : "s"}` : undefined,
      };
    }
    case "manage_queue": {
      const what = text(args.action);
      const title =
        what === "list"
          ? "Listed queued messages"
          : what === "edit"
            ? "Changed a queued message"
            : what === "cancel"
              ? "Dropped a queued message"
              : what === "steer"
                ? "Sent a queued message now"
                : "Queued messages";
      return { title };
    }
    case "wait_session": {
      const n = links || 1;
      return { title: `${running(status) ? "Waiting" : "Waited"} for ${n} thread${n === 1 ? "" : "s"}` };
    }
    case "read_session":
      return { title: "Read thread" };
    case "list_sessions":
      return { title: "Listed threads" };
    case "list_harnesses":
      return { title: "Listed harnesses" };
    case "search_sessions":
      return { title: "Searched threads", summary: text(args.query) || undefined };
    case "list_worktrees":
      return { title: "Listed worktrees" };
    case "transfer_session":
      return { title: "Moved thread", summary: text(args.harness) || undefined };
    case "list_pending_requests":
      return { title: "Listed waiting requests" };
    case "answer_request":
      return { title: "Answered a request", summary: text(args.choice) || text(args.answer) || undefined };
    case "organize_threads": {
      const targets = args.thread_ids ?? args.session_ids;
      const ids = Array.isArray(targets) ? targets.length : 0;
      return {
        title: args.show_on
          ? `Showed ${ids || 1} thread${ids === 1 ? "" : "s"}`
          : args.hide_on
            ? `Hid ${ids || 1} thread${ids === 1 ? "" : "s"}`
            : `Organized ${ids || 1} thread${ids === 1 ? "" : "s"}`,
        summary: text(args.title) || text(args.show_on) || text(args.hide_on) || undefined,
      };
    }
    case "list_projects":
      return { title: "Listed projects", summary: text(args.machine) || undefined };
    case "list_machines":
      return { title: args.probe === true ? "Tested machine routes" : "Listed machines" };
    case "run_machine_command": {
      const cmd = text(args.command).split("\n")[0] ?? "";
      const where = text(args.machine) ? `on ${text(args.machine)}` : "";
      const summary = [cmd ? cut(cmd, 60) : "", where].filter(Boolean).join(" · ");
      return {
        title: running(status) ? "Running machine command" : "Ran machine command",
        summary: summary || undefined,
      };
    }
    case "list_pull_requests": {
      const state = text(args.state) || "open";
      return { title: "Listed pull requests", summary: state };
    }
    case "compact_session":
      return { title: running(status) ? "Requesting compaction" : "Requested compaction" };
    case "thread_status":
      return { title: "Checked delegate pull requests" };
    case "merge_when_green":
      return { title: running(status) ? "Merging pull request" : "Merged pull request" };
    case "cleanup_worktree":
      return { title: "Cleaned up a worktree" };
    case "worktree_status":
      return { title: "Checked worktrees" };
    case "handoff_worktree":
      return text(args.to) === "worktree"
        ? { title: "Moved thread to a worktree" }
        : { title: "Moved work to the checkout" };
    case "read_project":
      return { title: "Read project", summary: text(args.path) || undefined };
    case "create_project":
      return { title: "Registered project", summary: text(args.path) || undefined };
    case "clone_project":
      return { title: "Cloned project", summary: text(args.url) || undefined };
    case "update_project":
      return { title: "Updated project", summary: text(args.name) || text(args.path) || undefined };
    case "remove_project":
      return { title: "Removed project", summary: text(args.path) || undefined };
    case "create_loop":
      return { title: "Created a loop", summary: text(args.name) || undefined };
    case "update_loop":
      return {
        title:
          args.paused === true
            ? "Paused a loop"
            : args.paused === false
              ? "Resumed a loop"
              : "Updated a loop",
        summary: text(args.name) || text(args.id) || undefined,
      };
    case "schedule_task":
      return { title: "Scheduled a task", summary: text(args.name) || text(args.prompt) || undefined };
    case "list_scheduled_tasks":
      return { title: "Listed loops" };
    case "delete_scheduled_task":
      return { title: "Deleted a loop", summary: text(args.id) || undefined };
    case "run_scheduled_task_now":
      return { title: "Ran a loop", summary: text(args.id) || undefined };
    case "update_session":
      return { title: "Updated thread", summary: text(args.title) || text(args.status) || undefined };
    case "interrupt_session":
      return { title: "Stopped thread" };
    case "configure_session": {
      const change = [text(args.model), text(args.effort)].filter(Boolean).join(" · ");
      return change ? { title: "Changed thread model", summary: change } : { title: "Read thread settings" };
    }
    case "run_workflow":
      return {
        title: running(status) ? "Starting workflow" : "Started workflow",
        summary: text(args.name) || undefined,
      };
    case "workflow_status":
      return { title: running(status) ? "Waiting for workflow" : "Read workflow" };
    case "stop_workflow":
      return { title: "Stopped workflow" };
    case "fan_out": {
      const n = Array.isArray(args.harnesses) ? args.harnesses.length : 0;
      return { title: `Fanned out to ${n || 2} harnesses` };
    }
    default:
      return undefined;
  }
}

/** The thread ID a call answered with, for the row that opens the thread it started. */
export function sessionIdOf(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /"(?:thread_id|session_id)"\s*:\s*"([^"]+)"/.exec(output);
  return match?.[1];
}

/** The `fan_out_id` a `fan_out` call answered with, for the row that opens its comparison. */
export function fanOutIdOf(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /"fan_out_id"\s*:\s*"([^"]+)"/.exec(output);
  return match?.[1];
}

/** The `link_id` a `message_session` (or `start_session`) call answered with: the link its card shows. */
export function linkIdOf(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /"link_id"\s*:\s*"([^"]+)"/.exec(output);
  return match?.[1];
}

/** The `run_id` a `run_workflow` call answered with, for the card that follows the run. */
export function runIdOf(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /"run_id"\s*:\s*"(wf-[a-z0-9-]+)"/.exec(output);
  return match?.[1];
}

/** The `<tool_use_error>` tags a harness wraps a failed call's text in: the reader never needs them. */
const TOOL_ERROR_TAG = /<\/?tool_use_error>/g;

/** What a harness printed for a call, with its error wrapper taken off. */
export function unwrapToolError(output: string | undefined): string | undefined {
  if (output === undefined) return undefined;
  return output.replace(TOOL_ERROR_TAG, "").trim();
}

export function printedExitCode(output: string | undefined): number | undefined {
  const match = /^\s*Exit code (-?\d+)\b/.exec(unwrapToolError(output) ?? "");
  return match ? Number(match[1]) : undefined;
}

/**
 * The words of an error a tool answered as JSON (`{"error":{"code":"not_found","message":"…"}}`),
 * so the row reads the message instead of the object around it.
 */
function jsonErrorMessage(line: string): string | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    const record = (v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    const top = record(parsed);
    const error = top?.error;
    const message = typeof error === "string" ? error : (record(error)?.message ?? top?.message);
    return typeof message === "string" && message.trim() ? message.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why a call failed, as one line for its row: the first line of what it printed, unwrapped. A harness
 * says `Error calling tool (name):` and nothing after it when the tool gave it no reason; that is
 * said plainly instead of leaving the row's reason empty.
 */
export function failureReason(output: string | undefined, max = 120): string {
  const first = (unwrapToolError(output) ?? "").split("\n").find((line) => line.trim()) ?? "";
  const line = jsonErrorMessage(first.trim()) ?? first.trim();
  if (!line) return "";
  const bare = /^Error calling tool(?: \([^)]*\))?:?$/i.test(line);
  return bare ? "The tool gave no reason" : clip(line, max);
}
