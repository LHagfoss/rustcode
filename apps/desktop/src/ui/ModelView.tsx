import { useEffect, useMemo, useRef, useState } from "react";
import { binary, modelMesh, modelRef, paintModel } from "../lib/modelMesh";
import { hasShell, shellCall } from "../lib/shell";
import { machineRequest } from "../state/settingsScope";
import { errorText } from "../state/store";
import { LOCAL_HOST, splitThreadKey } from "../state/threadKeys";
import { Pill } from "./primitives";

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
const home = { yaw: -0.6, pitch: 0.5, zoom: 1.04, x: 0, y: 0 };
function Orbit({ points }: { points: Float32Array }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [limited, limit] = useState(false);
  const [view, set] = useState(home);
  const zoom = (factor: number) => set((v) => ({ ...v, zoom: Math.min(4, Math.max(0.3, v.zoom * factor)) }));
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const ratio = Math.min(1.5, window.devicePixelRatio);
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      limit(
        paintModel(canvas, points, view.yaw, view.pitch, view.zoom, view.x * ratio, view.y * ratio) === false,
      );
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [points, view]);
  return (
    <>
      <canvas
        ref={ref}
        aria-label="3D model"
        className="w-full h-72 touch-none cursor-grab active:cursor-grabbing text-accent"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const dx = e.movementX,
            dy = e.movementY,
            pan = e.shiftKey;
          set((v) =>
            pan
              ? { ...v, x: v.x + dx, y: v.y + dy }
              : { ...v, yaw: v.yaw + dx / 100, pitch: v.pitch + dy / 100 },
          );
        }}
      />
      <div className="flex items-center gap-2 text-caption text-fg-muted">
        <span className="flex-1">
          {limited
            ? "Too complex at this zoom. Zoom out or save the STL."
            : "Drag to rotate · Shift-drag to pan"}
        </span>
        <Pill size="sm" aria-label="Zoom out" onClick={() => zoom(0.8)}>
          −
        </Pill>
        <Pill size="sm" aria-label="Zoom in" onClick={() => zoom(1.25)}>
          +
        </Pill>
        <Pill size="sm" onClick={() => set(home)}>
          Reset
        </Pill>
      </div>
    </>
  );
}

async function save(name: string, data: string) {
  if (hasShell()) return shellCall("model_save", { name, data });
  const url = URL.createObjectURL(new Blob([binary(data)]));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function ModelView({ source, threadId }: { source: string; threadId?: string }) {
  const model = useMemo(() => modelRef(source), [source]);
  const host = threadId ? splitThreadKey(threadId).host : LOCAL_HOST;
  const [version, choose] = useState(model?.version ?? 1);
  const [item, show] = useState<{ preview: Preview; points: Float32Array }>();
  const [sizes, edit] = useState<Record<string, number>>({});
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!model) return;
    let active = true;
    show(undefined);
    fail("");
    machineRequest<Preview>(host, "_rustcode/capabilities/plugin", {
      action: "preview",
      name: "3d-design",
      design: model.design,
      version,
    })
      .then((preview) => {
        if (!active) return;
        const points = modelMesh(binary(preview.data));
        edit(preview.version.sizes);
        show({ preview, points });
      })
      .catch((e) => {
        if (active) fail(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [model, version, host]);
  if (!model) return <code>{source}</code>;
  if (!item) return <span className="text-fg-muted">{error || "Loading model…"}</span>;
  const { preview, points } = item;
  const meta = preview.version;
  const run = async (format: string) => {
    setBusy(true);
    fail("");
    try {
      const params = { name: "3d-design", design: model.design, version };
      if (format === "resize") {
        const result = await machineRequest<{ version: number }>(
          host,
          "_rustcode/capabilities/plugin",
          { ...params, action: "resize", sizes },
          320000,
        );
        if (!result.version) throw new Error("Open Maker did not return a version.");
        choose(result.version);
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
        await save(model.design.slice(0, 70) + "-v" + version + "." + format, data);
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const versions = preview.versions.map((v) => v.number);
  const last = versions.at(-1);
  return (
    <div className="rounded-xl border border-border p-3 text-body flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap gap-2 items-center">
        <strong className="flex-1">{preview.title}</strong>
        <span className="text-fg-muted">{meta.size_mm.join(" × ")} mm</span>
      </div>
      <Orbit points={points} />
      <div className="flex flex-wrap gap-2 items-center">
        <Pill
          size="sm"
          aria-label="Previous version"
          disabled={busy || version === versions[0]}
          onClick={() => choose(versions[versions.indexOf(version) - 1]!)}
        >
          ‹
        </Pill>
        Version {version}
        <Pill
          size="sm"
          aria-label="Next version"
          disabled={busy || version === last}
          onClick={() => choose(versions[versions.indexOf(version) + 1]!)}
        >
          ›
        </Pill>
        <span className="flex-1" />
        {["stl", "step", "3mf"].map((f) => (
          <Pill size="sm" key={f} disabled={busy} onClick={() => void run(f)}>
            Save {f.toUpperCase()}
          </Pill>
        ))}
      </div>
      {version === last && Object.keys(meta.schema).length > 0 && (
        <details>
          <summary className="cursor-pointer">Adjust dimensions</summary>
          <form
            className="mt-2 flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void run("resize");
            }}
          >
            {Object.entries(meta.schema).map(([id, p]) => (
              <label key={id} className="flex flex-col gap-1">
                {p.label}
                <input
                  className="w-24 rounded-md border border-border p-1"
                  type="number"
                  required
                  min={p.min}
                  max={p.max}
                  step={p.step}
                  value={Number.isFinite(sizes[id]) ? sizes[id] : ""}
                  onChange={(e) => edit({ ...sizes, [id]: e.target.valueAsNumber })}
                />
              </label>
            ))}
            <Pill type="submit" disabled={busy}>
              Save new version
            </Pill>
          </form>
        </details>
      )}
      {busy && <span>Working…</span>}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
