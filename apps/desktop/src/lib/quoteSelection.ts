export const QUOTE_MAX_CHARS = 4000;

const CODE_LANGS: Readonly<Record<string, string>> = {
  ts: "ts",
  tsx: "tsx",
  mts: "ts",
  cts: "ts",
  js: "js",
  jsx: "jsx",
  mjs: "js",
  cjs: "js",
  rs: "rust",
  py: "python",
  rb: "ruby",
  go: "go",
  swift: "swift",
  kt: "kotlin",
  java: "java",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  sh: "sh",
  bash: "bash",
  zsh: "zsh",
  css: "css",
  scss: "scss",
  html: "html",
  xml: "xml",
  svg: "xml",
  json: "json",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  md: "markdown",
  mdx: "mdx",
  dockerfile: "dockerfile",
};

function codeLangForPath(filePath: string): string {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return CODE_LANGS[base.slice(dot + 1)] ?? "";
}

function fenceFor(code: string): string {
  let maxRun = 2;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

/**
 * Marked text as a Markdown block quote for the composer: each line behind `> `, outer blank
 * lines dropped and runs of blank lines kept as one, cut at `QUOTE_MAX_CHARS` with an ellipsis.
 * Empty when nothing but whitespace was marked.
 */
export function quoteMarkdown(selected: string): string {
  const trimmed = selected
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .trim();
  if (!trimmed) return "";
  const cut = trimmed.length > QUOTE_MAX_CHARS ? `${trimmed.slice(0, QUOTE_MAX_CHARS).trimEnd()}…` : trimmed;
  return cut
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line, i, lines) => line !== "" || lines[i - 1] !== "")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Marked code from a file or diff as a path-labelled fenced block for the composer, preserving
 * line indentation while trimming outer blank lines. Empty when nothing but whitespace was marked.
 */
export function quoteFileSelection(selected: string, filePath: string): string {
  const normalized = selected.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  const lines = normalized.split("\n").map((line) => line.trimEnd());
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length) return "";
  const joined = lines.join("\n");
  const cut = joined.length > QUOTE_MAX_CHARS ? `${joined.slice(0, QUOTE_MAX_CHARS).trimEnd()}…` : joined;
  const lang = codeLangForPath(filePath);
  const fence = fenceFor(cut);
  return `\`${filePath}\`:\n${fence}${lang}\n${cut}\n${fence}`;
}
