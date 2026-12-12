const KNOWN_NAMES: Record<string, string> = {
  rustcode: "RustCode",
  github: "GitHub",
  gitlab: "GitLab",
  linear: "Linear",
  slack: "Slack",
  notion: "Notion",
  figma: "Figma",
  sentry: "Sentry",
  playwright: "Playwright",
  context7: "Context7",
  cloudflare: "Cloudflare",
  supabase: "Supabase",
  stripe: "Stripe",
  vercel: "Vercel",
  socraticode: "SocratiCode",
};

/** An MCP server's name as a row shows it: `github` is GitHub, `google_drive` is Google Drive. */
export function mcpServerLabel(server: string): string {
  const raw = server.trim();
  const known = KNOWN_NAMES[raw.toLowerCase()];
  if (known) return known;
  const clean = raw.replace(/^claude_ai_/i, "");
  const words = clean.split(/[_\-\s]+/).filter(Boolean);
  if (!words.length) return raw;
  return words.map((w) => (w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
}
