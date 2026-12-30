import { useSyncExternalStore } from "react";

export interface LightboxImage {
  src: string;
  alt: string;
}

export interface LightboxState {
  images: LightboxImage[];
  index: number;
  initialIndex: number;
  origin: Element | null;
  root: ParentNode | null;
  closing: boolean;
  session: number;
}

let state: LightboxState | null = null;
let sessionCounter = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function subscribeLightbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getLightboxState(): LightboxState | null {
  return state;
}

export function setLightboxState(next: LightboxState | null): void {
  state = next;
  emit();
}

export function useLightboxOpen(): boolean {
  return useSyncExternalStore(
    subscribeLightbox,
    () => state !== null,
    () => false,
  );
}

export function openLightbox(
  images: LightboxImage[],
  index = 0,
  origin: Element | null = null,
  root: ParentNode | null = null,
) {
  if (!images.length) return;
  const clamped = Math.max(0, Math.min(index, images.length - 1));
  sessionCounter += 1;
  state = {
    images,
    index: clamped,
    initialIndex: clamped,
    origin,
    root,
    closing: false,
    session: sessionCounter,
  };
  emit();
}

/** Marks an element as holding these pictures, so a chat-wide lightbox can find them in order. */
export const PICTURES_ATTR = "data-rc-pictures";

export function picturesAttr(images: readonly LightboxImage[]): Record<string, string> {
  return { [PICTURES_ATTR]: JSON.stringify(images) };
}

export function readPictures(el: Element): LightboxImage[] {
  try {
    const parsed: unknown = JSON.parse(el.getAttribute(PICTURES_ATTR) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((p): p is LightboxImage => typeof p?.src === "string" && typeof p?.alt === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Every picture marked with `PICTURES_ATTR` under `root`, in reading order, and where the pictures of
 * `own` start among them (-1 when `own` is not under `root`).
 */
export function collectPictures(
  root: ParentNode,
  own: Element | null,
): { images: LightboxImage[]; start: number } {
  const images: LightboxImage[] = [];
  let start = -1;
  for (const el of root.querySelectorAll(`[${PICTURES_ATTR}]`)) {
    if (el === own) start = images.length;
    images.push(...readPictures(el));
  }
  return { images, start };
}

/**
 * Opens `images[index]` among every picture of the chat `from` sits in, so ←→ go on past its own
 * message. Outside a chat it opens just `images`.
 */
export function openChatLightbox(from: Element, images: LightboxImage[], index = 0) {
  const own = from.closest(`[${PICTURES_ATTR}]`);
  const chat = from.closest('[role="log"]');
  if (!own || !chat) return openLightbox(images, index, from);
  const all = collectPictures(chat, own);
  if (all.start < 0 || all.images.length <= images.length) return openLightbox(images, index, from, chat);
  openLightbox(all.images, all.start + index, from, chat);
}
