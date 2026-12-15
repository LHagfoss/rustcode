import { Dialog } from "radix-ui";
import { useEffect, useState } from "react";
import { RpcError } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { fetchHarnessModels } from "../state/harnessActions";
import { engine, errorText, toast, useApp } from "../state/store";
import { X } from "./icons";
import { Action, Choice, Select } from "./settingsKit";

type Entry = { url: string; key: string; model: string };
const ollamaUrl = "http://localhost:11434/v1";
const presets = [
  { value: "ollama", label: "Ollama", url: ollamaUrl },
  { value: "studio", label: "LM Studio", url: "http://localhost:1234/v1" },
  { value: "custom", label: "Custom URL", url: "" },
];
const field =
  "w-full rounded-lg bg-fill px-3 py-2 font-mono text-callout text-fg outline-none placeholder:text-fg-faint focus:bg-fill-strong";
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
  const [entry, setEntry] = useState<Entry>({ url: ollamaUrl, key: "", model: "" });
  const [preset, setPreset] = useState("ollama");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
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
  function reset(item?: Entry) {
    edit(item);
    setConfirm(false);
    setError("");
    setModels([]);
    setEntry(item ?? { url: ollamaUrl, key: "", model: "" });
    setPreset(item ? (presets.find((p) => p.url === item.url)?.value ?? "custom") : "ollama");
  }
  function patch(change: Partial<Entry>) {
    setEntry({ ...entry, ...change });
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
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content className="elevated fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100vh-32px)] w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl p-5 text-fg">
          <div className="flex items-center justify-between">
            <Dialog.Title className="text-title font-semibold">
              {previous ? "Edit model" : "Add model"}
            </Dialog.Title>
            <Action quiet disabled={!!busy} aria-label="Close" onClick={onClose}>
              <X size={16} />
            </Action>
          </div>
          <Dialog.Description className="mb-4 text-callout text-fg-muted">
            Connect this machine to an OpenAI-compatible API.
          </Dialog.Description>
          <fieldset disabled={!!busy} className="flex min-w-0 flex-col gap-4 text-callout">
            <div className="flex items-center justify-between">
              Harness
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
              <p className="text-caption text-fg-muted">
                Set up and enable {harness?.name} in Settings before using this model.
              </p>
            )}
            <Choice
              label="Provider"
              value={preset}
              options={presets}
              onChange={(v) => {
                setPreset(v);
                patch({ url: presets.find((p) => p.value === v)?.url ?? "", key: "", model: "" });
              }}
            />
            <label className="grid gap-1">
              Base URL
              <input
                className={field}
                placeholder="https://example.com/v1"
                value={entry.url}
                onChange={(e) => {
                  setPreset("custom");
                  patch({ url: e.target.value });
                }}
              />
            </label>
            <label className="grid gap-1">
              API key variable (optional)
              <input
                className={field}
                placeholder="MY_API_KEY"
                autoComplete="off"
                value={entry.key}
                onChange={(e) => patch({ key: e.target.value })}
              />
              <span className="text-caption text-fg-muted">
                Use a name ending in _API_KEY. Leave blank for local servers without authentication.
              </span>
            </label>
            <div className="flex items-end gap-2">
              {models.length > 0 ? (
                <div className="grid min-w-0 flex-1 gap-1">
                  Model ID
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
                  />
                </div>
              ) : (
                <label className="grid min-w-0 flex-1 gap-1">
                  Model ID
                  <input
                    className={field}
                    placeholder="e.g. qwen3:8b"
                    value={entry.model}
                    onChange={(e) => patch({ model: e.target.value })}
                  />
                </label>
              )}{" "}
              <Action disabled={!entry.url.trim()} onClick={() => void run("discover")}>
                {busy === "discover" ? "Checking…" : "Find models"}
              </Action>
            </div>
            {error && (
              <p role="alert" className="text-warning break-words">
                {error}
              </p>
            )}
            <div className="flex items-center gap-2">
              {previous && (
                <Action danger onClick={() => (confirm ? void run("remove") : setConfirm(true))}>
                  {confirm ? "Confirm removal" : "Remove"}
                </Action>
              )}
              <div className="flex-1" />
              <Action quiet onClick={() => (previous ? reset() : onClose())}>
                Cancel
              </Action>
              <Action
                prominent
                disabled={!entry.url.trim() || !entry.model.trim()}
                onClick={() => void run("save")}
              >
                {previous ? "Save changes" : "Save model"}
              </Action>
            </div>
            {entries.length > 0 && (
              <div className="rule-t pt-3">
                <p className="mb-1 text-caption text-fg-muted">Custom models in {harness?.name}</p>
                {entries.map((item) => (
                  <div key={item.model} className="flex items-center justify-between gap-2">
                    <span className="truncate">{item.model}</span>
                    <Action quiet onClick={() => reset(item)}>
                      Edit
                    </Action>
                  </div>
                ))}
              </div>
            )}
          </fieldset>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
