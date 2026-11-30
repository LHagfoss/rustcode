// What Settings can be searched by: one line per row of every page, with the
// words people look for but that the row does not say. Pure (no React, no
// store at runtime), so the nav's search is testable on its own.
//
// A few pages have no rows of their own — Harnesses lists cards, Connections,
// Advanced and Diagnostics render the server's answers — so their groups are
// listed here; a group title is a landing target too (settingsKit.tsx).

import { APP_COMMANDS, commandHint } from "../lib/keys";
import type { SettingsSection } from "../state/store";

export interface SettingEntry {
  section: SettingsSection;
  title: string;
  /** Extra words it is found by. */
  keywords?: string;
}

export const SETTINGS_INDEX: SettingEntry[] = [
  // ------------------------------------------------------------ General
  {
    section: "general",
    title: "Default project folder",
    keywords: "directory cwd project path choose",
  },
  {
    section: "general",
    title: "Access",
    keywords: "permission mode approval full access default",
  },
  {
    section: "general",
    title: "Harness and model",
    keywords: "new thread default harness model effort claude codex agents start on",
  },
  // ------------------------------------------------------------ Permissions
  {
    section: "permissions",
    title: "Default access",
    keywords: "permission mode approval full access auto-edit ask supervised shield prompt",
  },
  {
    section: "permissions",
    title: "Projects",
    keywords: "permission access per project override folder default",
  },
  {
    section: "permissions",
    title: "Threads with their own access",
    keywords: "permission access thread override reset use default",
  },
  {
    section: "permissions",
    title: "Remembered approvals",
    keywords: "allow always hour thread grant revoke trusted approvals",
  },
  {
    section: "permissions",
    title: "Still asks at Full access",
    keywords: "why prompt approval full access account outside question plan",
  },
  {
    section: "permissions",
    title: "Not controlled by access",
    keywords: "refused denied command guard policy rule claude code auto mode classifier harness",
  },
  {
    section: "general",
    title: "Continue threads after a restart",
    keywords: "resume quit update server engine restart cut short",
  },
  {
    section: "general",
    title: "Continue threads on their own",
    keywords:
      "resume 5-hour weekly rate limit plan overloaded 529 503 network internet offline automatically auto start",
  },
  {
    section: "general",
    title: "Merge pull requests when checks pass",
    keywords: "merge auto-merge automerge green ci checks pull request pr squash settle worktree ship",
  },
  {
    section: "general",
    title: "Auto-compact",
    keywords: "compact compaction context tokens threshold cache prompt cache idle claude codex",
  },
  {
    section: "general",
    title: "Auto-compact threshold",
    keywords: "compact compaction context tokens size limit threshold",
  },
  {
    section: "general",
    title: "System notifications",
    keywords: "notify notification alert badge dock attention approval question finished system",
  },
  {
    section: "general",
    title: "Only when RustCode is in the background",
    keywords: "notify notification background window focused in front quiet",
  },
  {
    section: "general",
    title: "Notification sound",
    keywords: "notify notification sound audio chime ping alert mute bell finished approval",
  },
  {
    section: "general",
    title: "Sound tone",
    keywords: "notify notification sound tone chime glass soft double preview audio",
  },
  {
    section: "general",
    title: "Sound volume",
    keywords: "notify notification sound volume loud quiet level mute audio",
  },
  {
    section: "general",
    title: "Chat recaps",
    keywords: "recap summary summaries away while you were away idle returned chat thread dismissed",
  },
  {
    section: "general",
    title: "Recap after",
    keywords: "recap summary away minutes hours idle unseen threshold",
  },
  {
    section: "general",
    title: "Discord Rich Presence",
    keywords: "rich presence status shared project",
  },
  {
    section: "general",
    title: "Tab moves focus between controls",
    keywords: "keyboard navigation accessibility focus",
  },
  { section: "general", title: "Trackpad haptics", keywords: "haptic tap feedback force touch" },
  {
    section: "general",
    title: "Send crash reports",
    keywords: "crash error report sentry panic telemetry privacy opt out",
  },

  // ------------------------------------------------------------ Chat
  {
    section: "chat",
    title: "Chat width",
    keywords: "lane transcript composer measure column wide full comfortable narrow",
  },
  {
    section: "chat",
    title: "Smart UI",
    keywords: "interactive view chart table sandbox html agent answer",
  },
  {
    section: "chat",
    title: "Show tool calls",
    keywords: "tools calls commands reads edits steps work activity hide quiet worked for transcript",
  },
  { section: "chat", title: "Link previews", keywords: "links chips title icon page" },
  {
    section: "chat",
    title: "Suggested next prompt",
    keywords: "suggestion follow-up next prompt ghost text composer tab autocomplete",
  },
  {
    section: "chat",
    title: "Thread header buttons",
    keywords:
      "header buttons show hide reorder drag arrange customize toolbar status plan pull requests terminal details changes",
  },

  // ------------------------------------------------------------ Harnesses
  {
    section: "agents",
    title: "New threads start on",
    keywords: "default harness model effort agent",
  },
  {
    section: "agents",
    title: "Harnesses",
    keywords:
      "agent harness install sign in check check all detect add harness custom acp command path executable argument environment variables cursor advanced enable disable local remove",
  },
  {
    section: "agents",
    title: "Claude accounts",
    keywords:
      "claude login account accounts separate second config dir claude_config_dir sign in plan limits",
  },
  {
    section: "agents",
    title: "An account's sign-in command",
    keywords: "claude auth login copy command terminal mkdir config dir claude_config_dir",
  },
  {
    section: "agents",
    title: "Text generation",
    keywords: "titles commit message git drafts generator openai anthropic custom endpoint model key",
  },
  {
    section: "agents",
    title: "Global memory",
    keywords: "remember recall forget facts project memory global saved conventions",
  },

  // --------------------------------------------------------------- Delegation
  {
    section: "orchestration",
    title: "Let delegates use my named accounts without asking",
    keywords: "trust local named login accounts approval delegates",
  },
  {
    section: "orchestration",
    title: "Threads can start and message other threads",
    keywords: "delegation orchestration subagents spawn compare message agents",
  },
  {
    section: "orchestration",
    title: "Delegation",
    keywords: "delegation orchestration delegates delegate slots limit concurrent children total",
  },
  {
    section: "orchestration",
    title: "Delegates across all threads",
    keywords: "delegation orchestration total machine wide global slots limit concurrent running at once",
  },
  {
    section: "orchestration",
    title: "Delegates one thread can run at once",
    keywords: "delegation orchestration per thread parallel slots limit concurrent children",
  },
  {
    section: "orchestration",
    title: "Merge delegate wakes within",
    keywords: "delegation orchestration wake batch window finished stalled orchestrator turn cost seconds",
  },
  {
    section: "orchestration",
    title: "Let agents read threads in other projects",
    keywords: "delegation orchestration read search across all projects privacy agents",
  },
  {
    section: "orchestration",
    title: "Use rc CLI instead of MCP in threads",
    keywords: "cli only rc mcp tools context schemas bridge orchestration threads",
  },
  {
    section: "orchestration",
    title: "Workflows",
    keywords:
      "workflow run workers concurrency agent calls budget time limit timeout minutes durable script kept runs retention history token cost usd spend dollars",
  },
  {
    section: "orchestration",
    title: "Delegate presets",
    keywords: "preset delegate harness model instructions start_session fan_out saved",
  },
  {
    section: "orchestration",
    title: "Switch a delegate at a limit",
    keywords:
      "limit fallback usage limit rate limit another provider model claude codex switch continue reset",
  },

  // ------------------------------------------------------------ Voice & computer use
  {
    section: "voice",
    title: "Voice",
    keywords:
      "dictation dictate microphone mic speech transcribe transcription whisper talk clean up cleanup punctuation filler",
  },
  {
    section: "voice",
    title: "Computer use",
    keywords: "browser tools chrome chromium allowlist allowed domains approval headless",
  },
  {
    section: "voice",
    title: "Desktop control",
    keywords:
      "computer use desktop apps cursor mouse keyboard click type screenshot accessibility screen recording permissions",
  },

  // ------------------------------------------------------------ Connections
  {
    section: "connections",
    title: "GitHub",
    keywords: "command line pull requests account host login token",
  },
  {
    section: "connections",
    title: "Model accounts",
    keywords: "provider accounts sign in auth switch account token models",
  },
  {
    section: "connections",
    title: "GitHub CLI not installed",
    keywords: "install sign in command line auth",
  },
  { section: "connections", title: "Not signed in", keywords: "auth login account token" },
  { section: "connections", title: "No accounts", keywords: "provider sign in auth login" },
  {
    section: "connections",
    title: "Apps",
    keywords:
      "connectors plugins integrations apps gallery linear notion jira confluence sentry vercel cloudflare zapier canva mcp oauth connect",
  },

  // ------------------------------------------------------------ Capabilities
  {
    section: "capabilities",
    title: "MCP servers",
    keywords: "mcp server tools config add remove connect scope headers",
  },
  {
    section: "capabilities",
    title: "Skills",
    keywords: "skill agents shared project user edit folder create",
  },

  // ------------------------------------------------------------ Remote access
  {
    section: "remote",
    title: "Share this computer's threads with a phone",
    keywords:
      "remote access phone device mobile share paired pair gateway on off switch every thread harness",
  },
  {
    section: "remote",
    title: "Gateway address",
    keywords: "address ip host port lan netbird remote gateway network copy connected",
  },
  {
    section: "remote",
    title: "RustCode server",
    keywords:
      "server background service launchd systemd login install reachable app closed closing quits installed running",
  },
  {
    section: "remote",
    title: "Pair a device",
    keywords: "pair pairing qr code scan phone device mobile address eight digit two minutes",
  },
  {
    section: "remote",
    title: "Paired devices",
    keywords: "devices paired attachments attached phone revoke revoke device count",
  },
  {
    section: "remote",
    title: "Open threads",
    keywords: "threads shared open list share attached harness",
  },
  {
    section: "remote",
    title: "Held back threads",
    keywords: "not shared held back refused limit 32 most recently used why",
  },
  // ------------------------------------------------------ Outside agents
  {
    section: "outside",
    title: "Connected apps",
    keywords:
      "outside agents mcp claude desktop cursor codex connect token revoke access scope read-only delegate manage last used",
  },
  {
    section: "outside",
    title: "Connect an app",
    keywords:
      "outside agent mcp config snippet json toml token copy paste claude desktop cursor codex platform",
  },
  {
    section: "outside",
    title: "Waiting for you",
    keywords: "approve approval allow decline ask outside agent change start message",
  },
  {
    section: "outside",
    title: "Recent activity",
    keywords: "audit log outside agent calls tools denied declined history",
  },

  // ------------------------------------------------------------ Machines
  {
    section: "machines",
    title: "Machines",
    keywords:
      "machines machine computers environments other computer add machine pair pairing connect code ssh address tailscale netbird zerotier vpn bonjour discover found nearby network run on this computer this mac this pc local server runs here install background service route lan unencrypted encrypted online offline connecting reconnect retrying expired revoked last seen threads rename remove forget pair again version update",
  },
  {
    section: "machines",
    title: "No other machines yet",
    keywords: "add machine environment computer remote other pair empty",
  },

  // ------------------------------------------------------------ Appearance
  { section: "appearance", title: "Light or dark", keywords: "mode theme system" },
  { section: "appearance", title: "Sidebar rows", keywords: "sidebar density compact detailed one line" },
  {
    section: "appearance",
    title: "Sidebar toolbar",
    keywords: "sidebar search filter sort new thread button header",
  },
  {
    section: "general",
    title: "Settle idle threads",
    keywords: "sidebar settled shelf auto archive idle days never",
  },
  {
    section: "appearance",
    title: "Font",
    keywords: "font inter system rounded sf pro typeface typography",
  },
  { section: "appearance", title: "UI scale", keywords: "zoom interface size percentage 100%" },
  {
    section: "appearance",
    title: "Text size",
    keywords: "text size bigger larger smaller readability",
  },
  {
    section: "appearance",
    title: "Animate streaming text",
    keywords: "animation reveal fade motion streaming words",
  },
  {
    section: "appearance",
    title: "Reduce transparency",
    keywords: "glass blur frosted translucent solid mica acrylic vibrancy accessibility contrast",
  },
  {
    section: "general",
    title: "Toast position",
    keywords: "notification notice toast corner top bottom left right center placement",
  },
  {
    section: "appearance",
    title: "Transparency",
    keywords: "opacity see through translucent sidebar window alpha",
  },
  {
    section: "appearance",
    title: "Theme",
    keywords: "colors colours palette theme files editor tokens create",
  },
  {
    section: "appearance",
    title: "Chat background",
    keywords: "banner picture image photo wallpaper background new thread choose remove",
  },
  {
    section: "appearance",
    title: "Effect",
    keywords: "background banner picture ascii text dither halftone scanlines haze retro print style",
  },
  {
    section: "appearance",
    title: "Darken",
    keywords: "banner background picture image dim overlay dark",
  },
  {
    section: "appearance",
    title: "Blur",
    keywords: "banner background picture image soften frosted",
  },
  {
    section: "appearance",
    title: "Show on",
    keywords: "banner background picture image all threads open chat behind transcript",
  },
  {
    section: "appearance",
    title: "Visibility",
    keywords: "banner background picture image opacity strength fade threads transcript",
  },

  // ------------------------------------------------------------ Keyboard
  // One line per command in the table (lib/keys.ts), so a renamed shortcut or a
  // new one is searchable without editing this list.
  ...APP_COMMANDS.map((command) => ({
    section: "keyboard" as const,
    title: command.label,
    keywords: `shortcut keyboard keys ${commandHint(command.binding, command)}`.toLowerCase(),
  })),

  // ------------------------------------------------------------ Usage
  {
    section: "usage",
    title: "Each account's plan",
    keywords: "claude account login plan usage windows separate limits",
  },

  // ------------------------------------------------------------ Statistics
  {
    section: "statistics",
    title: "Totals",
    keywords:
      "tokens cost turns active days period today 7 days 30 days all time change delta sparkline recorded usage cached cache write reported usd spend",
  },
  {
    section: "statistics",
    title: "Daily activity",
    keywords: "per day chart daily turns tokens cost peak graph bar",
  },
  {
    section: "statistics",
    title: "Cost by harness and model",
    keywords: "tokens per harness model cost reported breakdown share stacked legend",
  },
  {
    section: "statistics",
    title: "Usage limits",
    keywords: "plan limits windows reset left used percentage subscription rate limit",
  },
  {
    section: "statistics",
    title: "Threads",
    keywords: "per thread totals delegates subagents children cost tokens",
  },

  {
    section: "diagnostics",
    title: "Record request bodies",
    keywords: "capture payload telemetry privacy redact clip query_data store request body response",
  },
  {
    section: "diagnostics",
    title: "Provider requests (built-in harness)",
    keywords: "capture payload provider request body response redact privacy built-in",
  },
  {
    section: "diagnostics",
    title: "Harness messages",
    keywords: "capture payload harness acp jsonrpc protocol message redact privacy",
  },
  {
    section: "diagnostics",
    title: "Agent setup",
    keywords: "setup onboarding install sign in harness start over run again",
  },

  // ------------------------------------------------------------ Diagnostics
  {
    section: "diagnostics",
    title: "Debug report",
    keywords: "copy debug report github issue bug redact paste save",
  },
  {
    section: "diagnostics",
    title: "Server",
    keywords:
      "engine status restart running stopped crashed starting pid process version binary uptime config folder exit code signal acp transport logs folder",
  },
  {
    section: "diagnostics",
    title: "Server log",
    keywords: "engine log stderr debug errors warnings level filter search pause follow copy save",
  },
  {
    section: "diagnostics",
    title: "System",
    keywords:
      "os version linux windows macos arch webview webview2 webkitgtk wkwebview gpu display scale platform",
  },
  {
    section: "diagnostics",
    title: "Harnesses",
    keywords: "harness binary path version sign-in error codex claude gemini",
  },
  {
    section: "diagnostics",
    title: "Open thread log",
    keywords: "thread debug.log turn logs",
  },

  // ------------------------------------------------------------ About
  {
    section: "about",
    title: "RustCode",
    keywords: "version update check upgrade download what's new about licences licenses open source",
  },
  {
    section: "about",
    title: "Update channel",
    keywords: "beta stable prerelease channel release updates early",
  },
  {
    section: "about",
    title: "Install updates automatically",
    keywords: "auto update upgrade install background restart relaunch idle",
  },
  {
    section: "about",
    title: "System setup",
    keywords:
      "path quarantine launcher desktop entry git long paths webview server background service run again setup post-install",
  },
];

/** How many results the nav shows at once. */
export const SETTINGS_RESULTS = 12;

/**
 * Every word of the query appears in the row's title or its keywords, in any
 * order and case. No query, nothing: the nav shows the pages then.
 */
export function searchSettings(query: string): SettingEntry[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SETTINGS_INDEX.filter((entry) => {
    const hay = `${entry.title} ${entry.keywords ?? ""}`.toLowerCase();
    return words.every((word) => hay.includes(word));
  }).slice(0, SETTINGS_RESULTS);
}
