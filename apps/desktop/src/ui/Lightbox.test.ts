import { describe, expect, test } from "bun:test";
import {
  clampPan,
  collectPictures,
  computeLightboxFlip,
  isRectVisible,
  parseOpacity,
  picturesAttr,
  resolveOriginElement,
  zoomAt,
} from "./Lightbox";
import { galleryLayout } from "./MessageGallery";

describe("lightbox zoom", () => {
  test("keeps the point under the pointer still", () => {
    const v = zoomAt({ zoom: 1, x: 0, y: 0 }, 2, 100, 50);
    expect(v.x + (100 / 1) * 0 + ((100 - v.x) / v.zoom) * v.zoom).toBe(100);
    expect(v).toEqual({ zoom: 2, x: -100, y: -50 });
  });
  test("clamps and recentres at 1×", () => {
    expect(zoomAt({ zoom: 2, x: -100, y: -50 }, 0.5, 0, 0)).toEqual({ zoom: 1, x: 0, y: 0 });
    expect(zoomAt({ zoom: 4, x: 0, y: 0 }, 100, 0, 0).zoom).toBe(8);
  });
});

describe("lightbox pan bounds", () => {
  const bounds = { stageWidth: 1000, stageHeight: 800, imageWidth: 1000, imageHeight: 600 };

  test("clamps pan to the scaled picture edges", () => {
    expect(clampPan({ zoom: 2, x: 900, y: -500 }, bounds)).toEqual({ zoom: 2, x: 500, y: -200 });
    expect(clampPan({ zoom: 2, x: -900, y: 500 }, bounds)).toEqual({ zoom: 2, x: -500, y: 200 });
    expect(clampPan({ zoom: 2, x: 120, y: -80 }, bounds)).toEqual({ zoom: 2, x: 120, y: -80 });
  });

  test("keeps axes centred when the scaled picture still fits inside the stage", () => {
    expect(
      clampPan(
        { zoom: 2, x: 300, y: -150 },
        { stageWidth: 1000, stageHeight: 800, imageWidth: 1000, imageHeight: 200 },
      ),
    ).toEqual({ zoom: 2, x: 300, y: 0 });
    expect(
      clampPan(
        { zoom: 2, x: -50, y: 50 },
        { stageWidth: 1000, stageHeight: 800, imageWidth: 200, imageHeight: 200 },
      ),
    ).toEqual({ zoom: 2, x: 0, y: 0 });
  });

  test("recentres at 1× and avoids negative zero", () => {
    expect(clampPan({ zoom: 1, x: 100, y: -100 }, bounds)).toEqual({ zoom: 1, x: 0, y: 0 });
    const clamped = clampPan(
      { zoom: 2, x: -10, y: -10 },
      { stageWidth: 1000, stageHeight: 800, imageWidth: 200, imageHeight: 200 },
    );
    expect(Object.is(clamped.x, 0)).toBe(true);
    expect(Object.is(clamped.y, 0)).toBe(true);
  });
});

describe("chat pictures", () => {
  const holder = (images: unknown) => {
    const attrs = picturesAttr(images as never);
    return { getAttribute: (name: string) => attrs[name] ?? null } as unknown as Element;
  };
  test("collects every marked picture in order and finds where the clicked message starts", () => {
    const first = holder([{ src: "a", alt: "A" }]);
    const own = holder([
      { src: "b", alt: "B" },
      { src: "c", alt: "C" },
    ]);
    const last = holder([{ src: "d", alt: "D" }]);
    const root = { querySelectorAll: () => [first, own, last] } as unknown as ParentNode;
    const { images, start } = collectPictures(root, own);
    expect(images.map((i) => i.src)).toEqual(["a", "b", "c", "d"]);
    expect(start).toBe(1);
  });
  test("skips malformed entries and reports a message outside the chat", () => {
    const bad = holder([{ src: 1 }, { src: "ok", alt: "" }]);
    const root = { querySelectorAll: () => [bad] } as unknown as ParentNode;
    expect(collectPictures(root, null)).toEqual({ images: [{ src: "ok", alt: "" }], start: -1 });
  });
});

describe("message gallery", () => {
  test("shows up to three tiles and counts the rest on the last", () => {
    expect(galleryLayout(1)).toEqual({ tiles: 1, more: 0 });
    expect(galleryLayout(3)).toEqual({ tiles: 3, more: 0 });
    expect(galleryLayout(7)).toEqual({ tiles: 3, more: 4 });
  });
});

describe("lightbox transition geometry", () => {
  test("computes thumbnail-to-viewer translation and clamped uniform scale", () => {
    const target = { left: 200, top: 100, width: 800, height: 600 };
    const origin = { left: 840, top: 580, width: 120, height: 120 };
    expect(computeLightboxFlip(target, origin)).toEqual({
      dx: 300,
      dy: 240,
      scale: 0.15,
    });
  });

  test("rejects empty rects and clamps scale to [0.05, 1]", () => {
    const target = { left: 100, top: 100, width: 400, height: 400 };
    expect(computeLightboxFlip(target, { left: 0, top: 0, width: 0, height: 100 })).toBeNull();
    expect(computeLightboxFlip(target, { left: 0, top: 0, width: 500, height: 500 })?.scale).toBe(1);
    expect(computeLightboxFlip(target, { left: 0, top: 0, width: 4, height: 4 })?.scale).toBe(0.05);
  });

  test("detects visible and scrolled-away thumbnail rects", () => {
    const viewport = { left: 0, top: 0, width: 1280, height: 800 };
    expect(isRectVisible({ left: 100, top: 100, width: 120, height: 120 }, viewport)).toBe(true);
    expect(isRectVisible({ left: 100, top: -120, width: 120, height: 120 }, viewport)).toBe(false);
    expect(isRectVisible({ left: 100, top: 800, width: 120, height: 120 }, viewport)).toBe(false);
    expect(isRectVisible({ left: 100, top: 100, width: 0, height: 120 }, viewport)).toBe(false);
  });

  test("preserves 0 opacity on mid-open close without coercing to 1", () => {
    expect(parseOpacity("0")).toBe(0);
    expect(parseOpacity("0.35")).toBe(0.35);
    expect(parseOpacity("")).toBe(1);
    expect(parseOpacity(undefined, 0.8)).toBe(0.8);
    expect(parseOpacity("not-a-number")).toBe(1);
  });

  test("verifies image identity and falls back to null when virtualized DOM drops the source", () => {
    const makeImg = (src: string, connected = true) =>
      ({
        tagName: "IMG",
        isConnected: connected,
        src,
        getAttribute: (name: string) => (name === "src" ? src : null),
      }) as unknown as Element;
    const makeContainer = (images: { src: string; alt: string }[], imgs: Element[]) => {
      const attrs = picturesAttr(images);
      return {
        tagName: "DIV",
        isConnected: true,
        getAttribute: (name: string) => attrs[name] ?? null,
        querySelectorAll: () => imgs,
      } as unknown as Element;
    };

    const imgA = makeImg("a.png");
    const imgB = makeImg("b.png");
    const imgC = makeImg("c.png");
    const allImages = [
      { src: "a.png", alt: "A" },
      { src: "b.png", alt: "B" },
      { src: "c.png", alt: "C" },
    ];

    const virtualizedRoot = {
      querySelectorAll: () => [makeContainer([{ src: "c.png", alt: "C" }], [imgC])],
    } as unknown as ParentNode;

    expect(
      resolveOriginElement({
        images: allImages,
        index: 0,
        initialIndex: 1,
        origin: imgB,
        root: virtualizedRoot,
      }),
    ).toBeNull();

    expect(
      resolveOriginElement({
        images: allImages,
        index: 2,
        initialIndex: 1,
        origin: imgB,
        root: virtualizedRoot,
      }),
    ).toBe(imgC);

    expect(
      resolveOriginElement({
        images: allImages,
        index: 0,
        initialIndex: 0,
        origin: imgB,
        root: virtualizedRoot,
      }),
    ).toBeNull();

    expect(
      resolveOriginElement({
        images: allImages,
        index: 0,
        initialIndex: 0,
        origin: imgA,
        root: virtualizedRoot,
      }),
    ).toBe(imgA);
  });
});
