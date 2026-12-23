import { Dialog } from "radix-ui";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { onFileDrop, threadImage } from "../lib/native";
import { CloudUpload } from "./icons";
import { ProjectMark } from "./ProjectMark";
import { symbols } from "./ProjectSymbol";
import { cx, Pill, Tooltip } from "./primitives";
import { colors, type ProjectIcon, saveProjectIcon, useIconEditor } from "./projectIcons";

async function thumbnail(file: File | string) {
  const name = typeof file === "string" ? file : file.name;
  if (!/\.(png|svg|jpe?g|webp|ico)$/i.test(name)) throw new Error();
  if (typeof file !== "string" && file.size > 20 * 1024 * 1024) throw new Error();
  const img = new Image();
  if (typeof file === "string") {
    const { mimeType, data } = await threadImage(file, [], true);
    img.src = `data:${mimeType};base64,${data}`;
  } else img.src = URL.createObjectURL(file);
  try {
    await img.decode();
    const scale = 64 / Math.max(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    if (typeof file !== "string") URL.revokeObjectURL(img.src);
  }
}

export default function ProjectIconEditor() {
  const edit = useIconEditor((s) => s.edit);
  const input = useRef<HTMLInputElement>(null);
  const drop = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const revision = useRef(0);

  function preview(icon: ProjectIcon) {
    revision.current++;
    setLoading(false);
    setError("");
    const current = useIconEditor.getState().edit;
    if (current) useIconEditor.setState({ edit: { ...current, icon } });
  }
  async function upload(file?: File | string) {
    if (!file) return;
    const request = ++revision.current;
    setLoading(true);
    setError("");
    try {
      const image = await thumbnail(file);
      if (request === revision.current) preview({ image });
    } catch {
      if (request === revision.current) {
        setLoading(false);
        setError("Choose a readable PNG, SVG, WebP, JPG or ICO up to 20 MB.");
      }
    }
  }
  const uploadDrop = useEffectEvent(upload);
  useEffect(() => {
    const stop = onFileDrop((event) => {
      const p = event.position;
      const inside = !!p && !!drop.current?.contains(document.elementFromPoint(p.x, p.y));
      setOver(inside && event.type === "over");
      if (inside && event.type === "drop") void uploadDrop(event.paths[0]);
    });
    return () => {
      revision.current++;
      void stop.then((unlisten) => unlisten());
    };
  }, []);
  if (!edit) return null;
  const { icon, project, name } = edit;
  const glyph = icon && "symbol" in icon ? icon : null;
  const close = () => useIconEditor.setState({ edit: null });
  async function save(value: ProjectIcon | null) {
    if (!edit || loading) return;
    setLoading(true);
    const saved = await saveProjectIcon(edit.key, value);
    setLoading(false);
    if (useIconEditor.getState().edit !== edit) return;
    if (saved) close();
    else setError("Could not save this icon. Check available desktop storage.");
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
          <Dialog.Content
            data-project-icon-editor=""
            style={{ maxHeight: "90dvh" }}
            className="elevated pointer-events-auto flex w-[min(360px,calc(100vw-48px))] flex-col gap-4 overflow-y-auto p-4 text-fg"
          >
            <div className="flex items-center gap-3">
              <ProjectMark name={name} project={project} size={24} radius="rounded-lg" />
              <div className="min-w-0">
                <Dialog.Title className="font-semibold text-title3">Set project icon</Dialog.Title>
                <Dialog.Description className="truncate text-callout text-fg-muted">
                  All threads in {name}
                </Dialog.Description>
              </div>
            </div>
            <input
              ref={input}
              hidden
              type="file"
              accept=".png,.svg,.webp,.jpg,.jpeg,.ico"
              onChange={(event) => {
                void upload(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
            <button
              ref={drop}
              type="button"
              className={cx(
                "flex flex-col items-center gap-1 rounded-lg border border-dashed py-3 hover:bg-accent/12",
                over ? "border-accent bg-accent/12" : "border-border-strong",
              )}
              onClick={() => input.current?.click()}
              onDragOver={(event) => {
                event.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setOver(false);
                void upload(event.dataTransfer.files[0]);
              }}
            >
              <span className="flex items-center gap-2 font-medium text-accent text-body">
                <CloudUpload size={16} />
                Upload image
              </span>
              <span className="text-caption text-fg-muted">or drop a PNG, SVG, WebP, JPG or ICO here</span>
            </button>
            {error && (
              <div role="alert" className="text-callout text-danger">
                {error}
              </div>
            )}
            <div>
              <div className="mb-1.5 text-callout text-fg-muted">Built-in icons</div>
              <div className="grid gap-1" style={{ gridTemplateColumns: "repeat(6,1fr)" }}>
                {(Object.keys(symbols) as (keyof typeof symbols)[]).map((symbol) => {
                  const Icon = symbols[symbol];
                  const selected = glyph?.symbol === symbol;
                  return (
                    <Tooltip key={symbol} label={symbol}>
                      <button
                        type="button"
                        aria-label={symbol}
                        aria-pressed={selected}
                        onClick={() => preview({ symbol, color: glyph?.color ?? "Blue" })}
                        className={cx(
                          "flex h-9 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg",
                          selected && "ring-1",
                        )}
                        style={selected ? { color: colors[glyph.color] } : undefined}
                      >
                        <Icon size={18} />
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
            {glyph && (
              <div>
                <div className="mb-2 text-callout text-fg-muted">Color</div>
                <div className="flex gap-3 px-1">
                  {(Object.keys(colors) as (keyof typeof colors)[]).map((color) => (
                    <Tooltip key={color} label={color}>
                      <button
                        type="button"
                        aria-label={color}
                        aria-pressed={glyph.color === color}
                        className="size-5 rounded-full hover:opacity-80"
                        style={{
                          color: colors[color],
                          backgroundColor: colors[color],
                          boxShadow:
                            glyph.color === color
                              ? "0 0 0 2px var(--rc-surface-2), 0 0 0 4px currentColor"
                              : undefined,
                        }}
                        onClick={() => preview({ ...glyph, color })}
                      />
                    </Tooltip>
                  ))}
                </div>
              </div>
            )}
            <div className="flex items-center justify-end gap-1 border-border border-t pt-3">
              <Pill quiet size="sm" className="mr-auto" onClick={() => save(null)}>
                Reset to initials
              </Pill>
              <Pill quiet onClick={close}>
                Cancel
              </Pill>
              <Pill prominent disabled={!icon || loading} onClick={() => save(icon)}>
                Save
              </Pill>
            </div>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
