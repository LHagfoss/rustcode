import type { HarnessDenial, PermissionOption, PermissionRequest } from "../acp/types";

/**
 * How much a thread may do without asking, chosen under the composer.
 * The app answers the harness's approval requests itself, so one setting
 * works the same on every harness.
 */
export type PermissionMode = "ask" | "edits" | "full";

export const PERMISSION_MODES: {
  id: PermissionMode;
  label: string;
  /** One line, for the composer's menu. */
  detail: string;
  /** What it means in practice, for Settings › Permissions. */
  explain: string;
}[] = [
  {
    id: "ask",
    label: "Ask",
    detail: "Ask before commands and edits",
    explain: "Reads and searches on its own. Asks before it edits a file, runs a command or starts a thread.",
  },
  {
    id: "edits",
    label: "Auto-edit",
    detail: "Edit files without asking; ask before commands",
    explain:
      "Reads and edits files on its own, and can read other threads. Asks before it runs a command or starts a thread.",
  },
  {
    id: "full",
    label: "Full access",
    detail: "Run everything without asking",
    explain:
      "Edits, runs commands, and starts and messages threads without asking. Only the cases listed under “Still asks” come to you.",
  },
];

/**
 * What reaches the user even at Full access, and why: none is a safety prompt Full access could
 * answer. Settings › Permissions lists them so a prompt under Full access is never a surprise.
 */
export const ALWAYS_ASKS: { title: string; why: string }[] = [
  {
    title: "Questions and plan reviews",
    why: "The agent asks you something or wants you to approve its plan: only you can answer.",
  },
  {
    title: "A delegate on a named account",
    why: "Starting a thread on a signed-in account spends that account's usage. Trusted across your machines by default; turn off Settings › Delegation › Let delegates use my named accounts without asking to approve each account per thread.",
  },
  {
    title: "Outside apps",
    why: "An app connected under Outside agents is not one of your threads, so a thread's access does not cover it.",
  },
];

/**
 * What a thread's access level does not control at all, so it can refuse even at Full access: no
 * card asks, and the refusal names the place to change it (`docs/permissions.md`).
 */
export const NOT_ACCESS: { title: string; why: string }[] = [
  {
    title: "The project's command rules",
    why: "A command `.rustcode/command-policy.toml` refuses is refused at every access level; the refusal names the rule. Change the rule in that file.",
  },
  {
    title: "The harness's own permission check",
    why: "Claude Code's auto mode, and other harnesses' own modes, can refuse a call without asking RustCode. The call's row says who refused it and where that is changed, such as Claude Code's settings.",
  },
];

/** The line under a tool row the harness itself refused. */
export function harnessDenialText(denial: HarnessDenial): string {
  const why = denial.reason ? `${denial.layer}: ${denial.reason}` : denial.layer;
  return `${denial.by} refused this itself (${why}). ${denial.change}.`;
}

/** Why a card asks although the thread's access would cover the work: an account to spend on. */
export const ACCOUNT_PROMPT_WHY =
  "This thread has Full access, but the new thread would spend an account this thread has not used yet.";

export function parsePermissionMode(value: unknown): PermissionMode {
  return value === "edits" || value === "full" ? value : "ask";
}

/** How much each mode allows, narrowest first. */
const RANK: Record<PermissionMode, number> = { ask: 0, edits: 1, full: 2 };

/**
 * What a delegated thread may do without asking: `requested`, never broader than
 * the thread that started it. Starting a thread hands work somewhere the agent
 * cannot see, so it may not hand out more than its own limit (`docs/orchestrator.md`).
 *
 * Only the app makes this call. A person raising a child in that child's own
 * composer (`setPermissionMode`) is the user's own choice and is not capped.
 */
export function effectiveMode(parent: PermissionMode, requested: PermissionMode): PermissionMode {
  return RANK[requested] <= RANK[parent] ? requested : parent;
}

/**
 * What a delegate runs at when its call names no access. A Full parent on the delegate's own machine
 * hands out Full: the user already approved that work. Any other gets the lower of the parent's
 * access and what a new thread in that project would have.
 */
export function delegateMode(
  parent: PermissionMode,
  projectDefault: PermissionMode,
  sameMachine: boolean,
): PermissionMode {
  return parent === "full" && sameMachine ? "full" : effectiveMode(parent, projectDefault);
}

/**
 * Whether a delegate may spend a harness login without a card of its own. Only while the user trusts
 * delegates with logins at all (Settings › Delegation): then a named account is covered everywhere,
 * and the unnamed default sign-in for a Full-access thread on the same machine.
 */
export function accountCovered(login: {
  trusted: boolean;
  named: boolean;
  mode: PermissionMode;
  sameMachine: boolean;
}): boolean {
  return login.trusted && (login.named || (login.mode === "full" && login.sameMachine));
}

/** Tool kinds "Ask" lets through: reading and searching files, as its description promises. */
const READ_KINDS = new Set(["read", "search", "think"]);

/** Tool kinds "Auto-edit" lets through: reading and editing files, not running commands. */
const EDIT_KINDS = new Set([...READ_KINDS, "edit", "move", "fetch"]);

/**
 * Whether a thread at `mode` may delegate without a prompt. Starting or messaging
 * another thread runs work somewhere else, so it needs Full access; reading one
 * (or waiting for an answer) is part of normal reading, so Auto-edit has it too.
 */
export function delegationAllowed(
  mode: PermissionMode,
  kind:
    | "read"
    | "start"
    | "message"
    | "fan_out"
    | "organize"
    | "answer"
    | "interrupt"
    | "transfer"
    | "configure"
    | "merge"
    | "cleanup"
    | "handoff"
    | "project"
    | "schedule"
    | "exec"
    | "desktop",
): boolean {
  if (kind === "desktop") return false;
  if (mode === "full") return true;
  // Answering a request grants a delegate what it asked for, so it is not part of editing either.
  return mode === "edits" && (kind === "read" || kind === "organize");
}

/** How a mode reads in a sentence: "allowed by Full access". */
export function modeLabel(mode: PermissionMode): string {
  return PERMISSION_MODES.find((m) => m.id === mode)?.label ?? "Ask";
}

/**
 * The option to answer `request` with under `mode`, or null to ask the user.
 * Questions always reach the user, and so does a plan's "switch mode" request:
 * that one is the user's review of the plan, not a safety prompt. So does a
 * secret: only the user can type its value, and an allow without one fails.
 */
export function autoAnswer(request: PermissionRequest, mode: PermissionMode): PermissionOption | null {
  if (request.question || request.secret || request.toolKind === "switch_mode") return null;
  if (mode === "ask" && !READ_KINDS.has(kindOf(request))) return null;
  if (mode === "edits" && !EDIT_KINDS.has(kindOf(request))) return null;
  return allowOption(request);
}

/** RustCode's built-in tools ask without an ACP kind; their names say it. */
const BUILTIN_KINDS: Record<string, string> = {
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_to_file: "edit",
  write_file_chunk: "edit",
  copy_file: "edit",
  move_file: "move",
  view_file: "read",
  delete_file: "delete",
  run_command: "execute",
};

function kindOf(request: PermissionRequest): string {
  if (request.toolKind && request.toolKind !== "other") return request.toolKind;
  return BUILTIN_KINDS[request.title.split(/\s/)[0] ?? ""] ?? "other";
}

export function allowOption(request: PermissionRequest): PermissionOption | null {
  return (
    request.options.find((o) => o.kind === "allow_once") ??
    request.options.find((o) => o.kind === "allow_always") ??
    null
  );
}
