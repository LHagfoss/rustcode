import { beforeEach, describe, expect, test } from "bun:test";
import { MockTransport } from "../acp/mock";
import {
  addRegion,
  attachAnnotations,
  attachPickedElementToComposer,
  editAnnotation,
  formatPickedElementChipLabel,
  formatPickedElementMarkdown,
  navigateBrowserPreview,
  normalizePreviewUrl,
  onBrowserFrameNotification,
  openBrowserPreview,
  type PickedElement,
  pickBrowserElement,
  pickedElementAttachments,
  refreshBrowserPreviewState,
  removeRecent,
  resetBrowserPreviewForTests,
  scalePointerCoords,
  setAnnotating,
  setBrowserAgentPaused,
  setBrowserStreamActive,
  setBrowserViewport,
  useBrowserPreview,
} from "./browserPreview";
import { connect, resetForTests, useApp } from "./store";

beforeEach(() => {
  resetForTests();
  resetBrowserPreviewForTests();
});

describe("browserPreview helpers", () => {
  test("normalizes URLs and rejects unsafe schemes or credentials", () => {
    expect(normalizePreviewUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizePreviewUrl("127.0.0.1:3000/login")).toBe("http://127.0.0.1:3000/login");
    expect(normalizePreviewUrl("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizePreviewUrl("javascript:alert(1)")).toBeNull();
    expect(normalizePreviewUrl("file:///etc/passwd")).toBeNull();
    expect(normalizePreviewUrl("http://user:secret@localhost:3000")).toBeNull();
    expect(normalizePreviewUrl("   ")).toBeNull();
  });

  test("scales pointer coordinates cleanly into viewport dimensions", () => {
    const rect = { left: 100, top: 50, width: 400, height: 250 };
    expect(scalePointerCoords(300, 175, rect, 1280, 800)).toEqual({ x: 640, y: 400 });
    expect(scalePointerCoords(0, 0, rect, 1280, 800)).toEqual({ x: 0, y: 0 });
    expect(scalePointerCoords(900, 900, rect, 1280, 800)).toEqual({ x: 1280, y: 800 });
  });

  test("formats picked element bundle and composer attachments", () => {
    const el: PickedElement = {
      tagName: "button",
      selector: 'button[data-testid="submit"]',
      accessibleName: "Submit order",
      role: "button",
      reactComponents: ["CheckoutButton", "CartFooter"],
      textSnippet: "Submit order",
      attributes: { "data-testid": "submit", "aria-label": "[redacted]" },
      computedStyles: { display: "flex", borderRadius: "8px" },
      rect: { x: 12, y: 24, width: 120, height: 36 },
      url: "http://localhost:5173/cart",
      title: "Cart",
      screenshotPng: "iVBORw0KGgo=",
    };

    expect(formatPickedElementChipLabel(el)).toBe('CheckoutButton <button> "Submit order"');
    const md = formatPickedElementMarkdown(el);
    expect(md).toContain("React stack: CheckoutButton < CartFooter");
    expect(md).toContain('role="button"');
    expect(md).toContain('aria-label="[redacted]"');
    expect(md).toContain("borderRadius: 8px");

    const attachments = pickedElementAttachments(el);
    expect(attachments).toHaveLength(2);
    expect(attachments[0]?.kind).toBe("file");
    expect(attachments[1]?.kind).toBe("image");

    attachPickedElementToComposer("t-1", el);
    expect(useApp.getState().extras["t-1"]?.attachments).toHaveLength(2);
  });

  test("routes inbound frame notifications for both local and remote threads", () => {
    onBrowserFrameNotification({
      sessionId: "local-1",
      frame: { data: "abc", width: 1280, height: 800, deviceScaleFactor: 1, timestampMs: 10 },
    });
    expect(useBrowserPreview.getState().byThread["local-1"]?.frame?.data).toBe("abc");

    onBrowserFrameNotification(
      {
        sessionId: "remote-1",
        frame: { data: "xyz", width: 390, height: 844, deviceScaleFactor: 2, timestampMs: 20 },
      },
      "studio",
    );
    expect(useBrowserPreview.getState().byThread["studio/remote-1"]?.frame?.data).toBe("xyz");
    expect(useBrowserPreview.getState().byThread["studio/remote-1"]?.width).toBe(390);
  });
});

describe("browserPreview ACP flow", () => {
  test("hands control back without navigating or changing another thread", async () => {
    await connect(new MockTransport());
    await openBrowserPreview("manual", "localhost:5173/form");
    await openBrowserPreview("other", "localhost:5173");
    for (const paused of [true, false]) {
      await setBrowserAgentPaused("manual", paused);
      const { manual, other } = useBrowserPreview.getState().byThread;
      expect(manual?.agentPaused).toBe(paused);
      expect(manual?.url).toBe("http://localhost:5173/form");
      expect(other?.agentPaused).toBeFalsy();
    }
  });

  test("keeps delayed picks, edits and existing attachments in the originating thread", async () => {
    await connect(new MockTransport());
    const id = "feedback";
    await openBrowserPreview(id, "localhost:5173/?token=secret");
    await pickBrowserElement(id, 1, 1);
    setAnnotating(id, true);
    const pending = pickBrowserElement(id, 2, 2);
    useApp.setState({ selectedId: "other" });
    await pending;
    const items = () => useBrowserPreview.getState().byThread[id]?.annotations?.items;
    editAnnotation(id, items()![0]!.id, "Increase contrast");
    await pickBrowserElement(id, 3, 3);
    editAnnotation(id, items()![1]!.id, null);
    await pickBrowserElement(id, 4, 4);
    expect(useApp.getState().extras[id]?.attachments).toHaveLength(2);
    attachAnnotations("other");
    expect(useApp.getState().extras.other?.attachments ?? []).toHaveLength(0);
    useApp.setState({ selectedId: id });
    attachAnnotations(id);
    const files = useApp.getState().extras[id]?.attachments.slice(2);
    expect(files).toHaveLength(4);
    for (const [index, file] of [files?.[0], files?.[2]].entries()) {
      if (file?.kind !== "file") throw new Error("Missing browser context");
      const note = index === 0 ? "Increase contrast\n" : "";
      expect(file.text).toStartWith(
        `${index + 1}. CheckoutButton <button> "Submit order"\n${note}Picked element`,
      );
      expect(file.text).toContain('button[data-testid="checkout-submit"]');
      expect(file.text).toContain("CheckoutButton < OrderSummary");
      expect(file.text).toContain("http://localhost:5173/");
      expect(file.text).not.toContain("token=secret");
    }
    expect(items()).toBeUndefined();
    setAnnotating(id, true);
    const cancelled = pickBrowserElement(id, 5, 5);
    setAnnotating(id, false);
    setAnnotating(id, true);
    await cancelled;
    expect(items()).toEqual([]);
  });

  test("switches real tab IDs, restores history and resumes the shared viewport", async () => {
    await connect(new MockTransport());
    const id = "tabs";
    const state = () => useBrowserPreview.getState().byThread[id];
    await openBrowserPreview(id, "localhost:3000/cart");
    await navigateBrowserPreview(id, "goto", "localhost:3000/pay");
    await navigateBrowserPreview(id, "new");
    expect(state()).toMatchObject({ active: 2, tabs: [1, 2], url: "about:blank", canGoBack: false });
    await navigateBrowserPreview(id, "goto", "localhost:4173/app");
    await navigateBrowserPreview(id, "switch", undefined, { tab: 1 });
    await navigateBrowserPreview(id, "back");
    expect(state()?.url).toBe("http://localhost:3000/cart");
    await navigateBrowserPreview(id, "close", undefined, { tab: 1 });
    expect(state()).toMatchObject({ active: 2, tabs: [2], url: "http://localhost:4173/app" });
    await setBrowserViewport(id, "mobile", { width: 844, height: 390 });
    await setBrowserStreamActive(id, false);
    await refreshBrowserPreviewState(id);
    expect(state()?.screencastActive).toBe(false);
    await setBrowserStreamActive(id, true);
    expect(state()).toMatchObject({ width: 844, height: 390, screencastActive: true });
  });

  test("captures region geometry and a cleaned URL before the next navigation", async () => {
    await connect(new MockTransport());
    const id = "region";
    await openBrowserPreview(id, "localhost:3000/cart?token=secret#section");
    expect(useBrowserPreview.getState().byThread[id]?.recent).toEqual(["http://localhost:3000/cart"]);
    removeRecent(id, "http://localhost:3000/cart");
    expect(useBrowserPreview.getState().byThread[id]?.recent).toEqual([]);
    setAnnotating(id, true);
    addRegion(id, { x: 10, y: 15, width: 120, height: 60 }, "png");
    await navigateBrowserPreview(id, "goto", "localhost:3000/pay");
    attachAnnotations(id);
    const files = useApp.getState().extras[id]?.attachments;
    expect(files?.[0]).toMatchObject({
      name: "1. Region 120×60",
      text: "1. Region 120×60\nPage http://localhost:3000/cart · Viewport 1280×800 · Top left (10, 15)",
    });
    expect(files?.[1]).toMatchObject({ kind: "image", data: "png" });
  });

  test("opens preview, switches viewport, and picks an element into the composer", async () => {
    await connect(new MockTransport());
    const ok = await openBrowserPreview("t-preview", "localhost:5173");
    expect(ok).toBe(true);
    expect(useApp.getState().panel).toBe("preview");
    expect(useBrowserPreview.getState().byThread["t-preview"]?.url).toBe("http://localhost:5173/");
    expect(useBrowserPreview.getState().byThread["t-preview"]?.frame?.data).toBeTruthy();

    await setBrowserViewport("t-preview", "mobile");
    expect(useBrowserPreview.getState().byThread["t-preview"]?.viewport).toBe("mobile");
    expect(useBrowserPreview.getState().byThread["t-preview"]?.width).toBe(390);

    const picked = await pickBrowserElement("t-preview", 120, 80);
    expect(picked?.tagName).toBe("button");
    expect(picked?.reactComponents).toContain("CheckoutButton");
    expect(useApp.getState().extras["t-preview"]?.attachments.length).toBe(2);
  });
});
