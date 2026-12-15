import { Dialog } from "radix-ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import { RpcError } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { fetchHarnessModels } from "../state/harnessActions";
import { engine, errorText, toast, useApp } from "../state/store";
import { HarnessIcon } from "./HarnessIcon";
import { Info, X } from "./icons";
import { cx, inputClass, noTextHelpers, Pill, Segments, Spinner } from "./primitives";
import { Select } from "./Select";

type Entry = { url: string; key: string; model: string };
type Category = "local" | "cloud" | "custom";
type ProviderPreset = {
  value: string;
  label: string;
  category: Category;
  url: string;
  key: string;
  placeholder: string;
};

const PROVIDERS: ProviderPreset[] = [
  {
    value: "ollama",
    label: "Ollama",
    category: "local",
    url: "http://localhost:11434/v1",
    key: "",
    placeholder: "qwen3:8b",
  },
  {
    value: "lmstudio",
    label: "LM Studio",
    category: "local",
    url: "http://localhost:1234/v1",
    key: "",
    placeholder: "qwen/qwen3-8b",
  },
  {
    value: "llamacpp",
    label: "llama.cpp",
    category: "local",
    url: "http://localhost:8080/v1",
    key: "",
    placeholder: "local-model",
  },
  {
    value: "vllm",
    label: "vLLM",
    category: "local",
    url: "http://localhost:8000/v1",
    key: "",
    placeholder: "Qwen/Qwen3-8B",
  },
  {
    value: "jan",
    label: "Jan",
    category: "local",
    url: "http://localhost:1337/v1",
    key: "",
    placeholder: "llama3.2",
  },
  {
    value: "openrouter",
    label: "OpenRouter",
    category: "cloud",
    url: "https://openrouter.ai/api/v1",
    key: "OPENROUTER_API_KEY",
    placeholder: "anthropic/claude-sonnet-4",
  },
  {
    value: "openai",
    label: "OpenAI",
    category: "cloud",
    url: "https://api.openai.com/v1",
    key: "OPENAI_API_KEY",
    placeholder: "gpt-4.1",
  },
  {
    value: "groq",
    label: "Groq",
    category: "cloud",
    url: "https://api.groq.com/openai/v1",
    key: "GROQ_API_KEY",
    placeholder: "llama-3.3-70b-versatile",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    category: "cloud",
    url: "https://api.deepseek.com/v1",
    key: "DEEPSEEK_API_KEY",
    placeholder: "deepseek-chat",
  },
  {
    value: "together",
    label: "Together",
    category: "cloud",
    url: "https://api.together.xyz/v1",
    key: "TOGETHER_API_KEY",
    placeholder: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  },
  {
    value: "xai",
    label: "xAI",
    category: "cloud",
    url: "https://api.x.ai/v1",
    key: "XAI_API_KEY",
    placeholder: "grok-3",
  },
  {
    value: "mistral",
    label: "Mistral",
    category: "cloud",
    url: "https://api.mistral.ai/v1",
    key: "MISTRAL_API_KEY",
    placeholder: "mistral-large-latest",
  },
  {
    value: "fireworks",
    label: "Fireworks",
    category: "cloud",
    url: "https://api.fireworks.ai/inference/v1",
    key: "FIREWORKS_API_KEY",
    placeholder: "accounts/fireworks/models/deepseek-v3",
  },
  {
    value: "cerebras",
    label: "Cerebras",
    category: "cloud",
    url: "https://api.cerebras.ai/v1",
    key: "CEREBRAS_API_KEY",
    placeholder: "llama-3.3-70b",
  },
  {
    value: "gemini",
    label: "Gemini",
    category: "cloud",
    url: "https://generativelanguage.googleapis.com/v1beta/openai",
    key: "GEMINI_API_KEY",
    placeholder: "gemini-2.5-pro",
  },
  {
    value: "custom",
    label: "Custom URL",
    category: "custom",
    url: "",
    key: "",
    placeholder: "my-model",
  },
];

const CATEGORIES: { value: Category; label: string }[] = [
  { value: "local", label: "Local" },
  { value: "cloud", label: "Cloud" },
  { value: "custom", label: "Custom" },
];

const DEFAULT_PRESET = PROVIDERS[0]!;
const CUSTOM_PRESET = PROVIDERS[PROVIDERS.length - 1]!;

function findPresetByUrl(url: string): ProviderPreset {
  const normalized = url.trim().replace(/\/+$/, "");
  return PROVIDERS.find((p) => p.url && p.url === normalized) ?? CUSTOM_PRESET;
}

function providerSubtitle(url: string): string {
  const matched = PROVIDERS.find((p) => p.url && p.url === url.trim().replace(/\/+$/, ""));
  if (matched) return matched.label;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const message = (e: unknown) => (e instanceof RpcError && typeof e.data === "string" ? e.data : errorText(e));

async function call(harness: string, action: string, entry?: Entry, previous?: Entry) {
  return (await engine().request(Method.customModels, {
    harness,
    action,
    entry: entry ?? null,
    previous: previous ?? null,
  })) as { entries?: Entry[]; models?: string[] };
}

export function CustomModels({ initial, onClose }: { initial?: string; onClose: () => void }) {
  const urlId = useId();
  const keyId = useId();
  const modelId = useId();
  const choices =
    useApp((s) => s.harnesses)?.harnesses.filter((h) => ["pi", "opencode", "rustcode"].includes(h.id)) ?? [];
  const [id, setId] = useState(
    () =>
      choices.find((h) => h.id === initial)?.id ??
      choices.find((h) => h.enabled && h.installed)?.id ??
      "rustcode",
  );
  const harness = choices.find((h) => h.id === id);
  const [previous, edit] = useState<Entry>();
  const [entry, setEntry] = useState<Entry>({
    url: DEFAULT_PRESET.url,
    key: DEFAULT_PRESET.key,
    model: "",
  });
  const [category, setCategory] = useState<Category>("local");
  const [preset, setPreset] = useState(DEFAULT_PRESET.value);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);

  const activePreset = PROVIDERS.find((p) => p.value === preset) ?? CUSTOM_PRESET;
  const visiblePresets = PROVIDERS.filter((p) => p.category === category);
  const canSave = Boolean(entry.url.trim() && entry.model.trim() && !busy);

  useEffect(() => {
    let active = true;
    setEntries([]);
    setError("");
    call(id, "list")
      .then((r) => {
        if (active) setEntries(r.entries ?? []);
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [id]);

  function selectPreset(next: ProviderPreset) {
    setCategory(next.category);
    setPreset(next.value);
    setConfirm(false);
    setError("");
    setModels([]);
    setEntry({ url: next.url, key: next.key, model: "" });
  }

  function reset(item?: Entry) {
    edit(item);
    setConfirm(false);
    setError("");
    setModels([]);
    if (item) {
      const matched = findPresetByUrl(item.url);
      setCategory(matched.category);
      setPreset(matched.value);
      setEntry(item);
    } else {
      setCategory(DEFAULT_PRESET.category);
      setPreset(DEFAULT_PRESET.value);
      setEntry({ url: DEFAULT_PRESET.url, key: DEFAULT_PRESET.key, model: "" });
    }
  }

  function patch(change: Partial<Entry>) {
    setEntry((prev) => ({ ...prev, ...change }));
    setConfirm(false);
    setError("");
    if (change.url !== undefined || change.key !== undefined) setModels([]);
  }

  async function run(action: "discover" | "save" | "remove") {
    setBusy(action);
    setError("");
    try {
      const clean = {
        url: entry.url.trim().replace(/\/+$/, ""),
        key: entry.key.trim(),
        model: entry.model.trim(),
      };
      if (action === "discover") {
        const result = await call(id, action, clean);
        const ids = [...new Set(result.models ?? [])];
        setModels(ids);
        if (!ids.length) setError("No models found. Enter a model ID manually.");
        else if (!ids.includes(clean.model)) setEntry({ ...clean, model: ids[0] ?? "" });
        return;
      }
      await call(id, action, action === "save" ? clean : undefined, previous);
      const label = action === "save" ? "Model saved" : "Model removed";
      onClose();
      if (!harness?.enabled || !harness.installed) {
        toast(`${label}. Set up and enable ${harness?.name} in Settings to use it.`);
        return;
      }
      try {
        await fetchHarnessModels(id, true);
        toast(`${label} in ${harness.name}`);
      } catch (e) {
        toast(`${label}. Refresh failed. ${message(e)}`);
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy("");
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (canSave) void run("save");
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Content className="elevated pointer-events-auto flex max-h-[calc(100vh-32px)] w-[min(520px,calc(100vw-32px))] flex-col gap-4 overflow-y-auto rounded-xl p-5 text-fg">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <Dialog.Title className="font-semibold text-title3 text-fg">
                  {previous ? "Edit model" : "Add model"}
                </Dialog.Title>
                <Dialog.Description className="m-0 pt-1 text-callout text-fg-muted">
                  Connect an OpenAI-compatible provider directly to a harness on this machine.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <Pill quiet size="sm" aria-label="Close" disabled={!!busy}>
                  <X size={13} />
                </Pill>
              </Dialog.Close>
            </div>

            <form onSubmit={onSubmit} className="flex min-w-0 flex-col gap-4 text-callout">
              <fieldset disabled={!!busy} className="flex min-w-0 flex-col gap-4">
                <div className="flex items-center justify-between gap-3 rounded-lg bg-surface px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <HarnessIcon id={id} name={harness?.name} size={14} />
                    <span className="font-medium text-callout text-fg">Harness</span>
                  </div>
                  <Select
                    label="Harness"
                    value={id}
                    options={choices.map((h) => ({ value: h.id, label: h.name }))}
                    onChange={(v) => {
                      setId(v);
                      reset();
                    }}
                    disabled={!!busy}
                  />
                </div>

                {(!harness?.installed || !harness.enabled) && (
                  <div className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2 text-caption text-fg-muted">
                    <Info size={14} className="shrink-0 text-fg-faint" />
                    <span>Set up and enable {harness?.name} in Settings before using this model.</span>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium text-callout text-fg">Provider</span>
                    <Segments
                      label="Provider type"
                      value={category}
                      options={CATEGORIES}
                      onChange={(next) => {
                        const first = PROVIDERS.find((p) => p.category === next) ?? CUSTOM_PRESET;
                        selectPreset(first);
                      }}
                    />
                  </div>
                  {category !== "custom" && (
                    <div className="flex flex-wrap gap-2">
                      {visiblePresets.map((item) => (
                        <Pill
                          key={item.value}
                          type="button"
                          size="sm"
                          prominent={preset === item.value}
                          aria-pressed={preset === item.value}
                          onClick={() => selectPreset(item)}
                        >
                          {item.label}
                        </Pill>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-3 rounded-xl bg-surface p-4">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={urlId} className="font-medium text-callout text-fg">
                      Base URL
                    </label>
                    <input
                      id={urlId}
                      {...noTextHelpers}
                      className={cx(inputClass, "font-mono")}
                      placeholder="https://example.com/v1"
                      value={entry.url}
                      onChange={(e) => {
                        const matched = findPresetByUrl(e.target.value);
                        setPreset(matched.value);
                        if (matched.value !== "custom") setCategory(matched.category);
                        patch({ url: e.target.value });
                      }}
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor={keyId} className="font-medium text-callout text-fg">
                        API key variable
                      </label>
                      <span className="text-caption text-fg-faint">
                        {category === "cloud" ? "Env var" : "Optional"}
                      </span>
                    </div>
                    <input
                      id={keyId}
                      {...noTextHelpers}
                      className={cx(inputClass, "font-mono")}
                      placeholder={activePreset.key || "MY_API_KEY"}
                      value={entry.key}
                      onChange={(e) => patch({ key: e.target.value })}
                    />
                    <p className="text-caption text-fg-muted">
                      Environment variable ending in _API_KEY. Leave blank for local servers without
                      authentication.
                    </p>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor={modelId} className="font-medium text-callout text-fg">
                        Model ID
                      </label>
                      {models.length > 0 && (
                        <span className="text-caption text-fg-muted">
                          {models.length} {models.length === 1 ? "model" : "models"} found
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {models.length > 0 ? (
                        <div className="min-w-0 flex-1">
                          <Select
                            label="Discovered models"
                            value={entry.model}
                            options={[
                              ...models.map((value) => ({ value, label: value })),
                              { value: "", label: "Enter manually…" },
                            ]}
                            onChange={(model) => {
                              if (!model) setModels([]);
                              patch({ model });
                            }}
                            disabled={!!busy}
                            className="w-full max-w-none justify-between"
                          />
                        </div>
                      ) : (
                        <input
                          id={modelId}
                          {...noTextHelpers}
                          className={cx(inputClass, "min-w-0 flex-1 font-mono")}
                          placeholder={`e.g. ${activePreset.placeholder}`}
                          value={entry.model}
                          onChange={(e) => patch({ model: e.target.value })}
                        />
                      )}
                      <Pill
                        type="button"
                        disabled={!entry.url.trim() || !!busy}
                        onClick={() => void run("discover")}
                      >
                        {busy === "discover" ? <Spinner /> : null}
                        {busy === "discover" ? "Checking…" : "Find models"}
                      </Pill>
                    </div>
                  </div>
                </div>

                {error && (
                  <p role="alert" className="text-callout text-danger break-words">
                    {error}
                  </p>
                )}

                <div className="flex items-center gap-2">
                  {previous && (
                    <Pill
                      type="button"
                      danger
                      onClick={() => (confirm ? void run("remove") : setConfirm(true))}
                    >
                      {busy === "remove" ? <Spinner /> : null}
                      {confirm ? "Confirm removal" : "Remove"}
                    </Pill>
                  )}
                  <div className="flex-1" />
                  <Pill type="button" quiet onClick={() => (previous ? reset() : onClose())}>
                    Cancel
                  </Pill>
                  <Pill type="submit" prominent disabled={!canSave}>
                    {busy === "save" ? <Spinner /> : null}
                    {previous ? "Save changes" : "Save model"}
                  </Pill>
                </div>

                {entries.length > 0 && (
                  <div className="rule-t flex flex-col gap-2 pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-caption text-fg-muted">Saved in {harness?.name}</span>
                      <span className="text-caption text-fg-faint">{entries.length}</span>
                    </div>
                    <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg bg-surface">
                      {entries.map((item) => {
                        const editing = previous?.model === item.model;
                        return (
                          <div key={item.model} className="flex items-center justify-between gap-3 px-3 py-2">
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-mono text-callout text-fg">{item.model}</div>
                              <div className="truncate text-caption text-fg-muted">
                                {providerSubtitle(item.url)}
                              </div>
                            </div>
                            <Pill type="button" quiet size="sm" onClick={() => reset(item)}>
                              {editing ? "Editing" : "Edit"}
                            </Pill>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </fieldset>
            </form>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
