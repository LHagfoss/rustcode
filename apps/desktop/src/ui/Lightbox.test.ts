import { describe, expect, test } from "bun:test";
import { clampPan, collectPictures, picturesAttr, zoomAt } from "./Lightbox";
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
