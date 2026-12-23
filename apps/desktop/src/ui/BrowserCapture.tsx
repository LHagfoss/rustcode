import { type RefObject, useEffect, useRef, useState } from "react";
import { type ElementRect, pageAddress, type ThreadBrowserPreview } from "../state/browserPreview";
import { setExtras, toast } from "../state/store";
import { localId } from "../state/thread";
import { Image, SquareStop } from "./iconsExtra";
import { Tooltip } from "./primitives";

export function cropPreview(image: HTMLImageElement, rect: ElementRect, width: number, height: number) {
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1024 / Math.max(rect.width, rect.height));
  canvas.width = Math.max(1, Math.round(rect.width * scale));
  canvas.height = Math.max(1, Math.round(rect.height * scale));
  const x = image.naturalWidth / width,
    y = image.naturalHeight / height;
  const ctx = canvas.getContext("2d");
  if (!ctx || !image.naturalWidth) return null;
  ctx.drawImage(
    image,
    rect.x * x,
    rect.y * y,
    rect.width * x,
    rect.height * y,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas.toDataURL("image/png").split(",")[1];
}

function record(image: HTMLImageElement, done: (blob: Blob) => void) {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !canvas.width || !canvas.captureStream || typeof MediaRecorder === "undefined")
    throw new Error();
  const stream = canvas.captureStream(15);
  const recorder = new MediaRecorder(stream, { videoBitsPerSecond: 2_000_000 });
  const chunks: Blob[] = [];
  const draw = () => {
    if (image.naturalWidth) ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  };
  recorder.ondataavailable = (event) => chunks.push(event.data);
  recorder.start();
  image.addEventListener("load", draw);
  draw();
  const stop = () => {
    image.removeEventListener("load", draw);
    if (recorder.state !== "inactive") recorder.stop();
    for (const track of stream.getTracks()) track.stop();
  };
  const timeout = setTimeout(stop, 60000);
  recorder.onstop = () => {
    clearTimeout(timeout);
    stop();
    done(new Blob(chunks, { type: recorder.mimeType }));
  };
  return stop;
}

export function BrowserCapture({
  threadId,
  state,
  image,
}: {
  threadId: string;
  state: ThreadBrowserPreview;
  image: RefObject<HTMLImageElement | null>;
}) {
  const stop = useRef<null | (() => void)>(null);
  const [active, setActive] = useState(false);
  useEffect(
    () => () => {
      stop.current?.();
    },
    [],
  );
  const tab = state.active;
  useEffect(() => {
    if (tab !== undefined) stop.current?.();
  }, [tab]);
  const label = active ? "Stop recording" : "Capture screenshot";
  return (
    <Tooltip label={active ? label : "Attach screenshot · Shift-click to record up to 60 seconds"}>
      <button
        type="button"
        className="flex size-7 shrink-0 rc-icon-button"
        aria-label={label}
        disabled={(!state.frame || state.url === "about:blank") && !active}
        onClick={(e) => {
          if (stop.current) {
            stop.current();
            return;
          }
          const img = image.current;
          if (!img?.naturalWidth || !state.frame) return;
          if (e.shiftKey) {
            try {
              stop.current = record(img, (blob) => {
                stop.current = null;
                setActive(false);
                if (!blob.size) {
                  toast("Recording failed.", "error");
                  return;
                }
                const link = document.createElement("a");
                link.href = URL.createObjectURL(blob);
                link.download = `preview-${Date.now()}.${blob.type.includes("mp4") ? "mp4" : "webm"}`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 30000);
              });
              setActive(true);
            } catch {
              toast("This window can’t record video.", "error");
            }
            return;
          }
          const frame = state.frame;
          setExtras(threadId, (extras) => ({
            ...extras,
            attachments: [
              ...extras.attachments,
              {
                kind: "file",
                id: localId("page"),
                name: "Browser screenshot",
                text: `${pageAddress(state.url)} · ${frame.width}×${frame.height}`,
              },
              {
                kind: "image",
                id: localId("shot"),
                name: "preview.jpg",
                mimeType: "image/jpeg",
                data: frame.data,
              },
            ],
          }));
          toast("Screenshot added to composer", "success");
        }}
      >
        {active ? <SquareStop size={14} className="text-danger" /> : <Image size={14} />}
      </button>
    </Tooltip>
  );
}
