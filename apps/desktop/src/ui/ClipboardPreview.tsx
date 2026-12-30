import { useEffect, useRef, useState } from "react";
import { clipboardImage, type ImageFile } from "../lib/native";
import type { Attachment } from "../state/compose";
import { localId } from "../state/thread";
import { CardMenuItem } from "./cardPopover";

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

export default function ClipboardPreview({ onPaste }: { onPaste: (attachments: Attachment[]) => void }) {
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
  if (!image) return null;
  return (
    <CardMenuItem
      aria-label="Attach clipboard image"
      onSelect={() => {
        if (!preview.current) return;
        const from = preview.current.getBoundingClientRect();
        const id = localId("image");
        onPaste([{ id, kind: "image", ...image }]);
        animateAttachment(id, from);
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
  );
}
