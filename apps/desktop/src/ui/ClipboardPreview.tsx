import { useEffect, useRef, useState } from "react";
import { isTauri } from "../acp/isTauri";
import { clipboardImage, downloadImage, type ImageFile, recentDownloads } from "../lib/native";
import { activeTransport } from "../lib/shell";
import type { Attachment } from "../state/compose";
import { toast } from "../state/store";
import { localId } from "../state/thread";
import { CardMenuItem, useCardPopoverClose } from "./cardPopover";
import { Check, ChevronLeft, ChevronRight, Download } from "./icons";
import { Pill, Tooltip } from "./primitives";

function animateAttachment(id: string, from: DOMRect) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  requestAnimationFrame((start) => {
    const target = document.querySelector<HTMLElement>(`[data-thumbnail="${CSS.escape(id)}"]`);
    const image = target?.querySelector("img");
    if (!target || !image || !from.width) return;
    const flyer = image.cloneNode() as HTMLImageElement;
    flyer.setAttribute("aria-hidden", "true");
    flyer.className =
      "pointer-events-none fixed top-0 left-0 z-50 origin-top-left rounded-lg object-cover shadow-1";
    flyer.style.width = flyer.style.height = `${from.width}px`;
    document.body.append(flyer);
    const duration = 300;
    target.animate([{ opacity: 0 }, { opacity: 0, offset: 0.85 }, { opacity: 1 }], duration);
    const frame = (now: number) => {
      const elapsed = (now - start) / duration;
      if (elapsed >= 1 || !image.isConnected) {
        flyer.remove();
        return;
      }
      const to = image.getBoundingClientRect();
      const mix = (a: number, b: number) => b + (a - b) * (1 - elapsed) ** 3;
      const x = mix(from.left, to.left);
      const y = mix(from.top, to.top) - 16 * Math.sin(Math.PI * elapsed);
      flyer.style.transform = `translate(${x}px, ${y}px) scale(${mix(1, to.width / from.width)})`;
      requestAnimationFrame(frame);
    };
    frame(start);
  });
}

type Paste = (attachments: Attachment[]) => void;

function attachImage(image: ImageFile, source: HTMLElement, onPaste: Paste) {
  const from = source.getBoundingClientRect();
  const id = localId("image");
  onPaste([{ id, kind: "image", ...image }]);
  animateAttachment(id, from);
}

export default function ClipboardPreview({
  onPaste,
  gallery,
  setGallery,
}: {
  onPaste: Paste;
  gallery: boolean;
  setGallery: (open: boolean) => void;
}) {
  const [image, setImage] = useState<ImageFile | null>(null);
  const preview = useRef<HTMLImageElement>(null);
  useEffect(() => {
    let live = true;
    void clipboardImage()
      .then((result) => {
        if (live) setImage(result);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  if (gallery) return <Gallery onPaste={onPaste} back={() => setGallery(false)} />;
  return (
    <>
      {(isTauri() || activeTransport()?.name === "mock") && (
        <CardMenuItem close={false} onSelect={() => setGallery(true)}>
          <Download className="text-fg-muted" />
          <span className="flex-1">Recent images</span>
          <ChevronRight size={14} className="text-fg-faint" />
        </CardMenuItem>
      )}
      {image && (
        <CardMenuItem
          aria-label="Attach clipboard image"
          onSelect={() => {
            if (preview.current) attachImage(image, preview.current, onPaste);
          }}
        >
          <img
            ref={preview}
            alt=""
            src={`data:${image.mimeType};base64,${image.data}`}
            className="size-12 shrink-0 rounded-lg bg-code-bg object-cover ring-1 ring-border"
          />
          <span className="min-w-0">
            <span className="block font-medium">Clipboard image</span>
            <span className="block text-caption text-fg-muted">Click to attach</span>
          </span>
        </CardMenuItem>
      )}
    </>
  );
}

async function thumbnail(file: ImageFile) {
  const image = new Image();
  image.src = `data:${file.mimeType};base64,${file.data}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  const scale = 160 / Math.max(image.naturalWidth, image.naturalHeight);
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error();
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}

function Gallery({ onPaste, back }: { onPaste: Paste; back: () => void }) {
  const close = useCardPopoverClose();
  const grid = useRef<HTMLDivElement>(null);
  const [names, setNames] = useState<string[]>([]);
  const [message, setMessage] = useState("Loading images…");
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [added, setAdded] = useState<string[]>([]);
  const [pending, setPending] = useState<string[]>([]);
  useEffect(() => {
    grid.current
      ?.closest("[role=menu]")
      ?.querySelector<HTMLButtonElement>("button")
      ?.focus({ preventScroll: true });
    let live = true;
    void recentDownloads()
      .then((items) => {
        if (!live) return;
        setNames(items);
        setMessage(items.length ? "" : "No recent images in Downloads");
      })
      .catch(() => {
        if (live) setMessage("Couldn’t open Downloads");
      });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    const root = grid.current;
    if (!root || !names.length) return;
    let live = true;
    let queue = Promise.resolve();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          const name = entry.target.getAttribute("data-file");
          if (!name) continue;
          queue = queue.then(async () => {
            if (!live) return;
            if (!entry.target.isConnected) return;
            const src = await downloadImage(name)
              .then(thumbnail)
              .catch(() => "");
            if (live) setPreviews((prev) => ({ ...prev, [name]: src }));
          });
        }
      },
      { root },
    );
    for (const child of root.children) observer.observe(child);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [names]);
  const pick = async (name: string, button: HTMLButtonElement) => {
    setPending((list) => [...list, name]);
    try {
      const file = await downloadImage(name);
      if ((await thumbnail(file)) !== previews[name]) throw new Error();
      if (!button.isConnected) return;
      attachImage(file, button, onPaste);
      setAdded((list) => [...list, name]);
    } catch {
      if (button.isConnected)
        toast("Image changed or unavailable. Reopen Recent images to refresh.", "error");
    } finally {
      setPending((list) => list.filter((item) => item !== name));
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <CardMenuItem
        close={false}
        disabled={pending.length > 0}
        aria-label="Back to attach menu"
        onSelect={back}
      >
        <ChevronLeft className="text-fg-muted" />
        <span className="flex-1 font-medium">Downloads</span>
        <span className="text-caption text-fg-muted">{names.length || ""}</span>
      </CardMenuItem>
      {message && (
        <div role="status" className="px-2 py-6 text-center text-caption text-fg-muted">
          {message}
        </div>
      )}
      <div ref={grid} className="grid max-h-56 grid-cols-3 gap-1 overflow-y-auto overscroll-contain p-1">
        {names.map((name) => {
          const src = previews[name];
          const selected = added.includes(name);
          const blocked = !src || selected || pending.includes(name);
          return (
            <Tooltip key={name} label={name}>
              <button
                type="button"
                role="menuitem"
                data-menu-row=""
                data-file={name}
                aria-label={selected ? `Attached ${name}` : `Attach ${name}`}
                aria-disabled={blocked}
                onClick={(event) => {
                  if (!blocked) void pick(name, event.currentTarget);
                }}
                className="aspect-square min-w-0 cursor-pointer hover:opacity-80 focus-visible:ring-2 focus-visible:ring-accent aria-disabled:cursor-default"
              >
                <span className="relative grid size-full place-items-center overflow-hidden rounded-lg bg-fill">
                  {src ? (
                    <img alt="" src={src} className="size-full object-cover" />
                  ) : src === "" ? (
                    <span className="text-caption text-fg-muted">Missing</span>
                  ) : null}
                  {selected && (
                    <span className="absolute inset-0 grid place-items-center bg-bg/60">
                      <Check size={18} />
                    </span>
                  )}
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      <div className="flex items-center justify-between px-2 py-1 text-caption text-fg-muted">
        <span role="status">{added.length ? `${added.length} attached` : "Newest first"}</span>
        <Pill size="sm" role="menuitem" data-menu-row="" disabled={pending.length > 0} onClick={close}>
          Done
        </Pill>
      </div>
    </div>
  );
}
