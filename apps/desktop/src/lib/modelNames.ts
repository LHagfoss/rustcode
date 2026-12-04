export const CLAUDE_OPUS_MODEL = "claude-opus-5-5";

/**
 * The model a short name stands for: Claude Code records its `opus`, `sonnet`, `fable` and `haiku`
 * aliases, and Pi and the built-in harness write some ids their own way. Pricing reads the model
 * these name, and labels show it.
 */
export const MODEL_ALIASES: Record<string, string> = {
  opus: CLAUDE_OPUS_MODEL,
  sonnet: "claude-sonnet-5",
  fable: "claude-fable-5-2",
  haiku: "claude-haiku-5-5",
  "claude-sonnet-5.5": "claude-sonnet-5-5",
  "deepseek/flash": "deepseek/deepseek-v4.1-flash",
  "chatgpt/gpt-6-luna": "gpt-6-luna",
};

const FAMILIES = new Set(["opus", "sonnet", "haiku", "fable"]);

/**
 * A model as people read it: a Claude id or alias as `Opus 5.5` (`claude-opus-5-5`, `opus`,
 * `claude-sonnet-5.5`, `claude-opus-4-8-20260101`), with a `[1m]` context suffix kept as
 * ` 1M`. Known GPT, Gemini and DeepSeek ids use their family casing and a readable version.
 * Unknown ids and catalog names keep their spelling.
 */
export function modelTitle(model: string): string {
  const gpt = /^gpt[- ](\d+(?:\.\d+)?)(?:[- ]([a-z]+(?:[- ][a-z]+)*))?$/i.exec(model);
  if (gpt) {
    const suffix = gpt[2] ? ` ${gpt[2].split(/[- ]+/).map(titleWord).join(" ")}` : "";
    return `GPT ${gpt[1]}${suffix}`;
  }

  const gemini = /^gemini[- ](\d+(?:\.\d+)?)[- ]([a-z]+(?:[- ][a-z]+)*)$/i.exec(model);
  if (gemini?.[2]) {
    const variant = gemini[2]
      .split(/[- ]+/)
      .map(titleWord)
      .join(" ")
      .replace(/\bFlash Lite\b/g, "Flash-Lite");
    return `Gemini ${gemini[1]} ${variant}`;
  }

  const deepseek = /^deepseek[- ](?:v(\d+(?:\.\d+)?)(?:[- ]|$))?([a-z]+(?:[- ][a-z]+)*)?$/i.exec(model);
  if (deepseek && (deepseek[1] || deepseek[2])) {
    const version = deepseek[1] ? ` V${deepseek[1]}` : "";
    const variant = deepseek[2] ? ` ${deepseek[2].split(/[- ]+/).map(titleWord).join(" ")}` : "";
    return `DeepSeek${version}${variant}`;
  }

  const context = /\[(\d+)m\]$/i.exec(model);
  const bare = context ? model.slice(0, context.index) : model;
  const id = MODEL_ALIASES[bare.toLowerCase()] ?? bare;
  const match = /^(?:claude-)?([a-z]+)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?(?:-(thinking))?$/i.exec(id);
  const family = match?.[1]?.toLowerCase();
  if (!match || !family || !FAMILIES.has(family)) return model;
  const version = match[3] ? `${match[2]}.${match[3]}` : match[2];
  const suffix = match[4] ? ` ${titleWord(match[4])}` : "";
  const name = `${titleWord(family)} ${version}${suffix}`;
  return context ? `${name} ${context[1]}M` : name;
}

/**
 * A model name without the provider the catalog writes into it: `DeepSeek V4.1 Flash Ultra (Lithos)`
 * is `lithosai/deepseek-ai/DeepSeek-V4.1-Flash-ultra`, and the id already says which provider the
 * model comes through, so the tag only spends room in a pill. Pi also writes the provider in front
 * (`colab-a100/Inkling 2 Mini`), which `withoutProviderPath` drops. A parenthetical the id does not
 * name (`(Colab G4)`, `(recommended)`) stays: it is the catalog's own word about the model.
 */
export function withoutProviderTag(name: string, id: string | undefined): string {
  const providers = (id ?? "").toLowerCase().split("/").slice(0, -1);
  if (!providers.length) return name;
  const bare = withoutProviderPath(name, providers);
  const tagged = /^(.*\S)\s+\(([^()]+)\)$/.exec(bare);
  if (!tagged?.[2]) return bare;
  const words = tagged[2]
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const named = providers.map((part) => part.replace(/[^a-z0-9]/g, ""));
  const fromProvider = words.length > 0 && words.every((word) => named.some((part) => part.includes(word)));
  return fromProvider ? tagged[1]! : bare;
}

/**
 * The name without the `provider/` path the id repeats: `colab-a100/Inkling 2 Mini abliterated` is
 * `colab-a100/inkling-2-mini-abliterated`. Only a leading path naming the id's own provider comes
 * off, so a name that merely holds a slash keeps it.
 */
function withoutProviderPath(name: string, providers: string[]): string {
  const named = new Set(providers.map((part) => part.replace(/[^a-z0-9]/g, "")));
  let rest = name;
  for (let at = rest.indexOf("/"); at > 0; at = rest.indexOf("/")) {
    const segment = rest
      .slice(0, at)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    if (!named.has(segment)) return rest;
    rest = rest.slice(at + 1);
  }
  return rest;
}

/** An id without the `provider/` path in front of it: `colab-a100/inkling-2-mini` is `inkling-2-mini`. */
export function bareModelId(id: string): string {
  return id.replace(/^(?:[\w.-]+\/)+(?=\S)/, "");
}

/**
 * A model id formatted for display using its harness catalog entry when available, else `modelTitle`
 * on the bare id (without any `provider/` prefix). Legacy `"default"` catalog entries are ignored so
 * `"Default (recommended)"` never replaces a concrete model name.
 */
export function catalogModelTitle(
  model: string | undefined,
  harness?: { id: string; models: readonly { id: string; name: string }[] },
): string | undefined {
  if (!model) return undefined;
  const normalized = harness ? (usageModelId(harness.id, model) ?? model) : model;
  const entry = harness?.models.find(
    (item) =>
      item.id !== "default" &&
      (item.id === model ||
        (harness.id === "claude-code" && usageModelId(harness.id, item.id) === normalized)),
  );
  const catalogName = entry?.name?.trim().replace(/\s+/g, " ");
  if (catalogName && entry && catalogName !== entry.id)
    return modelTitle(withoutProviderTag(catalogName, entry.id));
  const bare = normalized.split("/").pop();
  return bare ? modelTitle(bare) : bare;
}

function titleWord(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/** Model families with a bundled brand mark in the picker. */
export function modelIconHarness(model: string): string | undefined {
  const id = model.split("/").pop()?.toLowerCase() ?? "";
  if (/^gpt[- ]/.test(id)) return "codex";
  if (/^gemini[- ]/.test(id)) return "gemini";
  if (id.startsWith("claude-") || FAMILIES.has(id)) return "claude-code";
  return undefined;
}

/** The model a Claude Code usage row recorded, including its older shorthand. */
export function usageModelId(harness: string, model: string | undefined): string | undefined {
  if (harness !== "claude-code" || !model) return model;
  const id = model.toLowerCase();
  return MODEL_ALIASES[id === "default" ? "opus" : id] ?? model;
}
