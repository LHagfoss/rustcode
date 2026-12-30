import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { paintModel } from "../lib/modelMesh";
import { Maximize2 } from "./iconsExtra";
import { ChromeButton, cx, Pill } from "./primitives";
import { Select } from "./Select";

const home = { yaw: -0.57, pitch: 0.72, zoom: 1.26, x: 0, y: 0 };
type Camera = typeof home;
const cameras = create<{ views: Map<string, Camera> }>(() => ({ views: new Map() }));

export function Orbit({
  points,
  identity,
  panel,
  grid,
}: {
  points: Float32Array;
  identity: string;
  panel: boolean;
  grid: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [limited, limit] = useState(false);
  const view = cameras((s) => s.views.get(identity) ?? home);
  const move = (fn: (v: Camera) => Camera) =>
    cameras.setState(({ views }) => {
      const next = new Map(views);
      next.delete(identity);
      next.set(identity, fn(views.get(identity) ?? home));
      if (next.size > 64) next.delete(next.keys().next().value!);
      return { views: next };
    });
  const zoom = (factor: number) => move((v) => ({ ...v, zoom: Math.min(4, Math.max(0.3, v.zoom * factor)) }));
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let frame = 0;
    const draw = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const ratio = Math.min(1.5, window.devicePixelRatio);
        const w = Math.round(canvas.clientWidth * ratio),
          h = Math.round(canvas.clientHeight * ratio);
        if (!w || !h) return;
        canvas.width = w;
        canvas.height = h;
        limit(
          paintModel(
            canvas,
            points,
            view.yaw,
            view.pitch,
            view.zoom,
            view.x * ratio,
            (view.y - 10) * ratio,
          ) === false,
        );
      });
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [points, view]);
  const drag = useRef<{ x: number; y: number } | null>(null);
  return (
    <div
      className={cx("relative overflow-hidden", panel ? "flex-1 min-h-72" : "h-64")}
      style={
        grid
          ? {
              backgroundImage: "radial-gradient(var(--rc-border) 0.8px, transparent 1px)",
              backgroundSize: "16px 16px",
            }
          : undefined
      }
    >
      <canvas
        ref={ref}
        aria-label="3D model. Drag to rotate or Shift-drag to pan."
        className="absolute inset-0 w-full h-full touch-none cursor-grab active:cursor-grabbing text-accent"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY };
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onPointerMove={(e) => {
          if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const dx = e.clientX - drag.current.x,
            dy = e.clientY - drag.current.y,
            pan = e.shiftKey;
          drag.current = { x: e.clientX, y: e.clientY };
          move((v) =>
            pan
              ? { ...v, x: v.x + dx, y: v.y + dy }
              : { ...v, yaw: v.yaw + dx / 100, pitch: v.pitch + dy / 100 },
          );
        }}
      />
      {limited && (
        <span className="absolute inset-6 text-fg-muted pointer-events-none">
          Too complex at this zoom. Zoom out or save the STL.
        </span>
      )}
      <div className="absolute inset-x-2 bottom-2 flex items-center justify-between gap-1">
        <Select
          size="sm"
          label="Camera angle"
          value={
            view.yaw === 0 && view.pitch === 0
              ? "Front"
              : view.pitch === Math.PI / 2 && view.yaw === 0
                ? "Top"
                : view.pitch === home.pitch && view.yaw === home.yaw
                  ? "3D"
                  : "Orbit"
          }
          className="bg-main rounded-lg text-caption py-1 px-2 text-fg-muted"
          onChange={(angle) => {
            move(() =>
              angle === "3D" ? home : { ...home, yaw: 0, pitch: angle === "Top" ? Math.PI / 2 : 0 },
            );
          }}
          options={["Orbit", "3D", "Top", "Front"].map((value) => ({
            value,
            label: value,
            disabled: value === "Orbit",
          }))}
        />
        <div className="flex items-center rounded-full bg-main border border-border">
          <Pill size="sm" quiet aria-label="Zoom out" onClick={() => zoom(0.8)}>
            −
          </Pill>
          <Pill size="sm" quiet aria-label="Zoom in" onClick={() => zoom(1.25)}>
            +
          </Pill>
          <ChromeButton label="Reset camera" onClick={() => move(() => home)}>
            <Maximize2 size={13} />
          </ChromeButton>
        </div>
      </div>
    </div>
  );
}
