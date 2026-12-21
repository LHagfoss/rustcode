import type { Json } from "../acp/jsonrpc";

/** RustCode's `html_render` tool under the names harnesses give it; another server's tool of that name is not ours. */
const RENDER_TITLE =
  /^(?:Run\s+)?(?:(?:mcp__?)?rustcode(?:__|[_./:]\s*))?html_render(?:\s+\(rustcode\b[^)]*\))?$/;

/** The page a finished `html_render` call shows, or undefined for a call that shows none. */
export function htmlRenderOf(item: {
  kind: string;
  title?: string;
  status?: string;
  input?: Json;
  output?: string;
}): string | undefined {
  if (item.kind !== "tool" || item.status !== "completed" || !item.title) return undefined;
  if (!item.title.includes("html_render") || !RENDER_TITLE.test(item.title.trim())) return undefined;
  const input = item.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  if (typeof input.html !== "string" || !input.html.trim()) return undefined;
  if (item.output?.trimStart().startsWith("error:")) return undefined;
  return titled(input.html, typeof input.title === "string" ? input.title.trim() : "");
}

/** The page with the call's title as its own, when it has none. */
function titled(html: string, title: string): string {
  if (!title || /<title[\s>]/i.test(html)) return html;
  const text = title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const tag = `<title>${text}</title>`;
  if (/<head(?:\s[^>]*)?>/i.test(html)) return html.replace(/<head(?:\s[^>]*)?>/i, (head) => head + tag);
  return /^\s*<(?:!doctype|html)\b/i.test(html) ? html : `${tag}\n${html}`;
}
