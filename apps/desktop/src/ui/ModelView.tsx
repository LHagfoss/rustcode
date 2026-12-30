import { useEffect, useMemo, useState } from "react";
import { binary, modelMesh, modelRef } from "../lib/modelMesh";
import { hasShell, shellCall } from "../lib/shell";
import { splitReply } from "../smartui/splitReply";
import { appendToComposer } from "../state/composerInsert";
import { changeModel, initialModel, modelEvent, useModels } from "../state/models";
import { machineRequest } from "../state/settingsScope";
import {
  connectionForThread,
  errorText,
  openSettings,
  sendFromView,
  setPanel,
  showPanel,
  useApp,
} from "../state/store";
import { isRunning, type TranscriptItem } from "../state/thread";
import { LOCAL_HOST, splitThreadKey } from "../state/threadKeys";
import { ArrowUp, Box, Download, PanelRight, X } from "./icons";
import { SlidersHorizontal } from "./iconsExtra";
import { Orbit } from "./ModelOrbit";
import { ChromeButton, cx, Pill } from "./primitives";
import { Select } from "./Select";

type Preview = {
  title: string;
  data: string;
  versions: { number: number }[];
  version: {
    number: number;
    size_mm: number[];
    schema: Record<string, { min: number; max: number; step: number; label: string }>;
    sizes: Record<string, number>;
  };
};
async function save(name: string, data: string) {
  if (hasShell()) return shellCall("model_save", { name, data });
  const url = URL.createObjectURL(new Blob([binary(data)]));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function lastModel(items?: TranscriptItem[], currentTurn = false) {
  if (!items) return;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (currentTurn && item.kind === "user") return;
    if (item.kind !== "assistant" || !item.text.includes("rustcode-3d")) continue;
    for (const entry of splitReply(item.text).reverse()) {
      if (entry.kind === "model" && entry.complete && modelRef(entry.source)) return entry.source.trim();
    }
  }
}

function ThreadPrompt({ id, source }: { id: string; source?: string }) {
  const [text, edit] = useState("");
  const running = useApp((s) => isRunning(s.threads[id]));
  const [error, fail] = useState("");
  return (
    <form
      className="shrink-0 rounded-2xl bg-fill p-3 flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim()) return;
        if (
          useApp.getState().selectedId !== id ||
          !connectionForThread(id) ||
          !useApp.getState().threads[id]
        ) {
          fail("Open this thread and reconnect to send.");
          return;
        }
        const model = source && modelRef(source);
        sendFromView(
          id,
          (model ? `Edit 3D design ${model.design} from version ${model.version}. ` : "Use 3D Design. ") +
            "Keep the live panel updated. " +
            text.trim(),
        );
        edit("");
        fail("");
      }}
    >
      <input
        className="w-full bg-transparent text-body outline-none"
        placeholder={source ? "Describe a change…" : "What should we build?"}
        aria-label="Message about this 3D design"
        value={text}
        onChange={(e) => edit(e.target.value)}
      />
      <div className="flex items-center justify-between gap-2 text-caption text-fg-muted">
        <span>{error || (running ? "Queues in this thread" : "Send to this thread")}</span>
        <Pill
          size="icon"
          prominent
          type="submit"
          disabled={!text.trim()}
          aria-label={running ? "Queue design prompt" : "Send design prompt"}
        >
          <ArrowUp size={16} />
        </Pill>
      </div>
    </form>
  );
}

function LiveView({ id, panel }: { id: string; panel: boolean }) {
  const state = useModels((s) => s.threads.get(id) ?? initialModel);
  const items = useApp((s) => s.threads[id]?.items);
  const history = useMemo(() => (state.source ? undefined : lastModel(items)), [state.source, items]);
  const completed = useMemo(() => !panel && lastModel(items, true), [items, panel]);
  const source = state.source ?? history;
  if (completed && completed === source) return null;
  const status =
    state.status === "building"
      ? "Building the next version…"
      : state.status === "unavailable"
        ? "No new version was saved. Check the thread for details."
        : null;
  return (
    <div
      className={cx(
        "flex min-w-0 flex-col gap-2",
        panel ? "flex-1 min-h-0 p-3" : "mx-auto w-full max-w-[var(--rc-chat-content-max-width)] pt-3",
      )}
    >
      <div className={cx("flex flex-col", panel && "min-h-0 flex-1 overflow-y-auto")}>
        {source ? (
          <Viewer source={source} id={id} live panel={panel} />
        ) : (
          <div className="flex flex-1 min-h-52 flex-col items-center justify-center gap-2 text-center px-4 rounded-xl border border-border">
            <Box size={24} className="text-fg-muted" />
            <strong className="font-medium">3D Design</strong>
            <span className="text-callout text-fg-muted">
              {status ?? "Waiting for the first model. Each saved version will appear here."}
            </span>
            <Pill size="sm" onClick={() => openSettings("plugins")}>
              Plugin settings
            </Pill>
            {!panel && (
              <Pill size="sm" onClick={() => changeModel(id, { inline: false })}>
                Dismiss
              </Pill>
            )}
          </div>
        )}
      </div>
      {source && status && (
        <span className="text-caption text-fg-muted" role="status">
          {status}
        </span>
      )}
      {panel && <ThreadPrompt id={id} source={source} />}
    </div>
  );
}

export function ModelPanel({ threadId }: { threadId?: string }) {
  if (!threadId) return <div className="m-auto text-fg-muted">Select a thread to open a model.</div>;
  return <LiveView id={threadId} panel />;
}
export function InlineModel({ threadId }: { threadId: string }) {
  return <LiveView id={threadId} panel={false} />;
}

export default function ModelView({ source, threadId }: { source: string; threadId?: string }) {
  const inPanel = useApp((s) => s.panel === "model" && s.selectedId === threadId);
  const selected = useModels((s) => (threadId ? s.threads.get(threadId) : undefined));
  const model = modelRef(source);
  if (!model) return <code>{source}</code>;
  if (inPanel && (selected?.source === source.trim() || selected?.origin === source.trim())) {
    return (
      <Pill size="sm" className="self-start" onClick={() => setPanel(null)}>
        <Box size={14} />
        3D Design · Return to chat
      </Pill>
    );
  }
  const restored =
    selected?.origin === source.trim() &&
    selected.source &&
    modelRef(selected.source)?.design === model.design
      ? selected.source
      : undefined;
  return <Viewer key={source} source={source.trim()} restored={restored} id={threadId} />;
}

function Viewer({
  source,
  id,
  restored,
  live = false,
  panel = false,
}: {
  source: string;
  id?: string;
  restored?: string;
  live?: boolean;
  panel?: boolean;
}) {
  const host = id ? splitThreadKey(id).host : LOCAL_HOST;
  const [chosen, pick] = useState(restored ?? source);
  const current = live ? source : chosen;
  const model = modelRef(current)!;
  const { design, version } = model;
  const [item, show] = useState<{ source: string; preview: Preview; points: Float32Array }>();
  const [sizes, edit] = useState<Record<string, number>>({});
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [adjust, settings] = useState(false);
  const [grid, toggleGrid] = useState(true);
  const [exporting, toggleExport] = useState(false);
  const [retry, reload] = useState(0);
  const selected = useApp((s) => !!id && s.selectedId === id);
  const state = useModels((s) => (id ? (s.threads.get(id) ?? initialModel) : initialModel));
  const identity = JSON.stringify([id, design]);
  useEffect(() => {
    let active = true;
    fail("");
    machineRequest<Preview>(host, "_rustcode/capabilities/plugin", {
      action: "preview",
      name: "3d-design",
      design,
      version,
    })
      .then((preview) => {
        if (!active) return;
        const points = modelMesh(binary(preview.data));
        edit(preview.version.sizes);
        show({ source: current, preview, points });
      })
      .catch((e) => {
        if (active) fail((retry ? "Could not reload. " : "") + errorText(e));
      });
    return () => {
      active = false;
    };
  }, [current, host, design, version, retry]);
  const available = item?.source === current;
  const choose = (n: number, follow = false) => {
    const next = `${design} ${n}`;
    if (live && id) changeModel(id, { source: next, follow });
    else pick(next);
  };
  const open = () => {
    if (!id || !selected) return;
    changeModel(id, { source: current, origin: source, inline: false, follow: true, latest: current });
    showPanel("model");
  };
  if (!item || !available)
    return (
      <div className="p-3 text-callout text-fg-muted">
        {error || "Loading model…"}{" "}
        {error && (
          <Pill size="sm" onClick={() => reload(retry + 1)}>
            Retry
          </Pill>
        )}
      </div>
    );
  const { preview, points } = item,
    meta = preview.version;
  const versions = preview.versions.map((v) => v.number);
  const last = versions.at(-1) ?? version;
  const newer = state.latest && modelRef(state.latest);
  const latest = newer && newer.design === design ? Math.max(last, newer.version) : last;
  const run = async (format: string) => {
    setBusy(true);
    fail("");
    try {
      const params = { name: "3d-design", design, version };
      if (format === "resize") {
        const result = await machineRequest<{ version: number }>(
          host,
          "_rustcode/capabilities/plugin",
          { ...params, action: "resize", sizes },
          320000,
        );
        if (!result.version) throw new Error("Open Maker did not return a version.");
        if (id)
          modelEvent(
            { sessionId: id, event: "saved", source: `${design} ${result.version}` },
            null,
            () => {},
          );
        choose(result.version, true);
      } else {
        const data =
          format === "stl"
            ? preview.data
            : (
                await machineRequest<{ data: string }>(
                  host,
                  "_rustcode/capabilities/plugin",
                  { ...params, action: "export", format },
                  200000,
                )
              ).data;
        await save(`${design.slice(0, 70)}-v${version}.${format}`, data);
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className={cx(
        "text-body flex min-w-0 flex-col",
        panel ? "flex-1" : "rounded-xl border border-border overflow-hidden",
      )}
    >
      <div className="flex items-center flex-wrap gap-2 px-3 py-2">
        <strong className="flex-1 min-w-20 truncate font-medium">{preview.title}</strong>
        <Select
          size="sm"
          label="Model version"
          value={String(version)}
          disabled={busy}
          onChange={(value) => choose(Number(value))}
          options={Array.from(new Set([...versions, version, latest]))
            .sort((a, b) => a - b)
            .map((n) => ({ label: `v${n}`, value: String(n) }))}
        />
        {live && id && (
          <Pill
            size="sm"
            quiet
            aria-pressed={state.follow}
            aria-label={state.follow ? "Pause updates" : "Follow latest version"}
            onClick={() => {
              if (state.follow) changeModel(id, { follow: false });
              else
                changeModel(id, {
                  source: newer && newer.design !== design ? state.latest : `${design} ${latest}`,
                  follow: true,
                });
            }}
          >
            <span className={cx("size-1.5 rounded-full", state.follow ? "bg-accent" : "bg-fg-muted")} />
            {state.follow ? "Live" : "Follow"}
          </Pill>
        )}
        {selected && (
          <ChromeButton
            label={panel ? "Close 3D panel" : "Open in 3D panel"}
            onClick={panel ? () => setPanel(null) : open}
          >
            {panel ? <X size={16} /> : <PanelRight size={16} />}
          </ChromeButton>
        )}
      </div>
      <Orbit points={points} identity={identity} panel={panel} grid={grid} />
      <div className="flex flex-wrap items-center gap-1 border-t border-border px-2 py-2">
        <span className="flex-1 pl-1 text-caption text-fg-muted whitespace-nowrap">
          {meta.size_mm.join(" × ")} mm
        </span>
        {!panel && selected && (
          <Pill
            size="sm"
            quiet
            onClick={() => appendToComposer(`Edit 3D design ${design} from version ${version}. `)}
          >
            Ask
          </Pill>
        )}
        <Pill size="sm" quiet aria-expanded={adjust} onClick={() => settings(!adjust)}>
          <SlidersHorizontal size={14} />
          Adjust
        </Pill>
        <ChromeButton label="Export model" aria-expanded={exporting} onClick={() => toggleExport(!exporting)}>
          <Download size={16} />
        </ChromeButton>
      </div>
      {exporting && (
        <div className="flex flex-wrap gap-2 px-3 pb-3">
          {["stl", "step", "3mf"].map((f) => (
            <Pill key={f} size="sm" disabled={busy} onClick={() => void run(f)}>
              Save {f.toUpperCase()}
            </Pill>
          ))}
        </div>
      )}
      {adjust && (
        <form
          className="flex flex-col gap-3 text-callout px-3 pb-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run("resize");
          }}
        >
          <div className="flex flex-wrap gap-2 items-center justify-between text-caption text-fg-muted">
            <span>Drag to rotate · Shift-drag to pan</span>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={grid} onChange={(e) => toggleGrid(e.target.checked)} /> Grid
            </label>
          </div>
          {version !== latest ? (
            <Pill className="self-start" size="sm" onClick={() => choose(latest, true)}>
              Edit latest version
            </Pill>
          ) : (
            Object.keys(meta.schema).length > 0 && (
              <>
                {Object.entries(meta.schema).map(([key, p]) => {
                  const update = (value: number) => {
                    if (live && id && state.follow) changeModel(id, { follow: false });
                    edit((prev) => ({ ...prev, [key]: value }));
                  };
                  return (
                    <div key={key} className="flex items-center gap-2">
                      <span className="w-1/3 break-words">{p.label}</span>
                      <input
                        className="flex-1 min-w-0 accent-accent"
                        type="range"
                        aria-label={`${p.label} slider`}
                        min={p.min}
                        max={p.max}
                        step={p.step}
                        value={Number.isFinite(sizes[key]) ? sizes[key] : p.min}
                        disabled={busy}
                        onChange={(e) => update(e.target.valueAsNumber)}
                      />
                      <input
                        className="w-20 rounded-lg border border-border p-1"
                        type="number"
                        aria-label={p.label}
                        required
                        min={p.min}
                        max={p.max}
                        step={p.step}
                        value={Number.isFinite(sizes[key]) ? sizes[key] : ""}
                        disabled={busy}
                        onChange={(e) => update(e.target.valueAsNumber)}
                      />
                    </div>
                  );
                })}
                <Pill
                  className="self-end"
                  size="sm"
                  type="submit"
                  disabled={busy || !Object.entries(sizes).some(([k, v]) => v !== meta.sizes[k])}
                >
                  Save new version
                </Pill>
              </>
            )
          )}
        </form>
      )}
      {busy && <span className="px-3 text-fg-muted">Working…</span>}
      {error && (
        <span role="alert" className="px-3 break-words">
          {error}
        </span>
      )}
    </div>
  );
}
