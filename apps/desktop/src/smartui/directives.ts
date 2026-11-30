/** Every block the Smart UI shorthand catalog recognizes. */
export const BLOCKS = new Set([
  "title",
  "head",
  "h",
  "p",
  "callout",
  "divider",
  "tab",
  "end",
  "details",
  "hero",
  "stats",
  "bars",
  "progress",
  "chart",
  "heatmap",
  "table",
  "compare",
  "list",
  "kv",
  "cards",
  "steps",
  "timeline",
  "findings",
  "files",
  "tags",
  "term",
  "code",
  "actions",
  "form",
  "sources",
]);

export const DIRECTIVE = /^\s*::\s*([a-z]+)\b\s*(.*)$/;

export const isDirective = (line: string) => BLOCKS.has(DIRECTIVE.exec(line)?.[1] ?? "");
