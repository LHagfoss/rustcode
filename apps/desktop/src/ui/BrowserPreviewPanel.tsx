import {
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import { observeSize } from "../lib/resize";
import {
  addRegion,
  attachAnnotations,
  type ElementRect,
  EMPTY_PREVIEW,
  editAnnotation,
  floatBrowser,
  navigateBrowserPreview,
  openBrowserPreview,
  pickBrowserElement,
  refreshBrowserPreviewState,
  scalePointerCoords,
  sendBrowserInput,
  setAnnotating,
  setBrowserAgentPaused,
  setBrowserInspectMode,
  setBrowserPreviewWide,
  setBrowserStreamActive,
  setBrowserViewport,
  useBrowserPreview,
} from "../state/browserPreview";
import { computerActivity } from "../state/computerActivity";
import { formatPortLabel, useListeningPorts } from "../state/ports";
import { useApp } from "../state/store";
import { splitThreadKey } from "../state/threadKeys";
import { BrowserCapture, cropPreview } from "./BrowserCapture";
import { BrowserDevices, BrowserFind, BrowserMenu, BrowserRecents, BrowserTabs } from "./BrowserControls";
import { Globe, RotateCw } from "./icons";
import { ArrowLeft, ArrowRight, Expand, GripVertical, Shrink, SquareMousePointer } from "./iconsExtra";
import { useCardOverHeader } from "./PanelToggle";
import { Callout, Pill, Spinner, Tooltip } from "./primitives";

function modifierMask(e: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mouseButtonName(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

/**
 * Embedded browser preview panel backed by the thread's engine Chrome screencast
 * (ADR 0012), with navigation controls, responsive device emulation, input forwarding,
 * and sanitized element picking into the composer.
 */
export function BrowserPreviewPanel({ floating = false }: { floating?: boolean }) {
  const threadId = useApp((s) => s.selectedId);
  const thread = useApp((s) => (s.selectedId ? s.threads[s.selectedId] : undefined));
  const summary = useApp((s) => (s.selectedId ? s.sessions.find((x) => x.id === s.selectedId) : undefined));
  const cwd = thread?.cwd ?? summary?.cwd;
  const isRemote = threadId ? Boolean(splitThreadKey(threadId).host) : false;
  const ports = useListeningPorts(isRemote ? undefined : cwd);

  const preview = useBrowserPreview((s) => (threadId ? s.byThread[threadId] : undefined));
  const wide = useBrowserPreview((s) => s.wide);
  const docked = useCardOverHeader();
  const [urlDraft, setUrlDraft] = useState(preview?.url ?? "");
  const address = useRef<HTMLInputElement>(null);
  const [devices, setDevices] = useState(false);
  const [fit, setFit] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [finding, setFinding] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const move = useRef<{ x: number; y: number } | null>(null);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const [region, setRegion] = useState<ElementRect | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const focusNewNote = useCallback((node: HTMLInputElement | null) => {
    if (node && document.activeElement === stageRef.current) node.focus();
  }, []);
  const lastMoveAt = useRef(0);

  useEffect(() => {
    setUrlDraft(preview?.url === "about:blank" ? "" : (preview?.url ?? ""));
  }, [preview?.url]);

  useEffect(() => {
    if (!threadId) return;
    if (!floating) floatBrowser(threadId, false);
    return () => {
      void setBrowserStreamActive(threadId, false);
    };
  }, [threadId, floating]);

  const items = thread?.items;
  const lastBrowserAction = useMemo(
    () =>
      items
        ? computerActivity(items).find((action) => action.browser && action.status === "Done")?.id
        : undefined,
    [items],
  );
  const subscribed = useRef(false);
  useEffect(() => {
    if (!threadId || (!lastBrowserAction && subscribed.current)) return;
    let cancelled = false;
    void refreshBrowserPreviewState(threadId).then(() => {
      const current = useBrowserPreview.getState().byThread[threadId];
      if (cancelled || !current?.url || current.loading) return;
      if (!subscribed.current || !current.screencastActive) {
        subscribed.current = true;
        void setBrowserStreamActive(threadId, true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [lastBrowserAction, threadId]);

  const hasFrame = !!preview?.frame && preview.url !== "about:blank";
  useEffect(() => {
    const stage = stageRef.current;
    if (!threadId || !stage || !fit || !hasFrame) return;
    const resize = () => {
      const width = Math.max(320, Math.min(2560, stage.clientWidth));
      const height = Math.max(320, Math.min(2560, stage.clientHeight));
      const current = useBrowserPreview.getState().byThread[threadId];
      if (current?.width !== width || current?.height !== height)
        void setBrowserViewport(threadId, "desktop", { width, height });
    };
    resize();
    return observeSize(stage, resize);
  }, [fit, threadId, hasFrame]);
  const draft = preview?.annotations;
  useEffect(() => {
    if (!draft) {
      anchor.current = null;
      setRegion(null);
    }
  }, [draft]);

  if (!threadId) {
    return (
      <p className="px-3 py-6 text-center text-callout text-fg-muted">
        Open a thread to preview its browser.
      </p>
    );
  }

  const state = preview ?? EMPTY_PREVIEW;
  const blank = !state.url || state.url === "about:blank";
  const frameWidth = state.frame?.width ?? state.width;
  const frameHeight = state.frame?.height ?? state.height;

  const submitUrl = (e: FormEvent) => {
    e.preventDefault();
    if (!urlDraft.trim()) return;
    const input = urlDraft.trim();
    const target =
      (/\s/.test(input) && !input.includes("://") && !input.includes(":")) ||
      (/^[a-z0-9_-]+$/i.test(input) && input.toLowerCase() !== "localhost")
        ? `https://www.google.com/search?q=${encodeURIComponent(input)}`
        : input;
    if (state.url && state.screencastActive) void navigateBrowserPreview(threadId, "goto", target);
    else void openBrowserPreview(threadId, target);
  };

  const coordsOf = (e: { clientX: number; clientY: number }) => {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return scalePointerCoords(e.clientX, e.clientY, rect, frameWidth, frameHeight);
  };

  const selection = (start: { x: number; y: number }, end: { x: number; y: number }) => ({
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x),
    height: Math.abs(start.y - end.y),
  });
  const onPointerMove = (e: PointerEvent<HTMLImageElement>) => {
    if (draft) {
      const coords = coordsOf(e);
      if (anchor.current && coords) setRegion(selection(anchor.current, coords));
      return;
    }
    const now = performance.now();
    if (now - lastMoveAt.current < 32) return;
    lastMoveAt.current = now;
    const coords = coordsOf(e);
    if (!coords) return;
    sendBrowserInput(threadId, {
      kind: "mouse",
      type: "mouseMoved",
      buttons: e.buttons,
      ...(e.buttons === 1 ? { button: "left" as const } : {}),
      x: coords.x,
      y: coords.y,
      modifiers: modifierMask(e),
    });
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    stageRef.current?.focus();
    const coords = coordsOf(e);
    if (!coords) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (draft) {
      e.preventDefault();
      anchor.current = coords;
      return;
    }
    if (state.inspectMode) {
      e.preventDefault();
      anchor.current = coords;
      return;
    }
    sendBrowserInput(threadId, {
      kind: "mouse",
      type: "mousePressed",
      x: coords.x,
      y: coords.y,
      button: mouseButtonName(e.button),
      clickCount: e.detail || 1,
      modifiers: modifierMask(e),
    });
  };

  const onPointerUp = (e: PointerEvent<HTMLImageElement>) => {
    const start = anchor.current;
    anchor.current = null;
    setRegion(null);
    const coords = coordsOf(e);
    if (!coords) return;
    if (draft || state.inspectMode || start) {
      if (!start || (!draft && !state.inspectMode)) return;
      const rect = selection(start, coords);
      if (draft && rect.width >= 5 && rect.height >= 5) {
        const crop = cropPreview(e.currentTarget, rect, frameWidth, frameHeight);
        if (crop) addRegion(threadId, rect, crop);
      } else void pickBrowserElement(threadId, coords.x, coords.y);
      return;
    }
    sendBrowserInput(threadId, {
      kind: "mouse",
      type: "mouseReleased",
      x: coords.x,
      y: coords.y,
      button: mouseButtonName(e.button),
      clickCount: e.detail || 1,
      modifiers: modifierMask(e),
    });
  };

  const onWheel = (e: WheelEvent<HTMLImageElement>) => {
    const coords = coordsOf(e);
    if (!coords) return;
    sendBrowserInput(threadId, {
      kind: "mouse",
      type: "mouseWheel",
      x: coords.x,
      y: coords.y,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      modifiers: modifierMask(e),
    });
  };

  const onStageKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (draft || state.inspectMode) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sendBrowserInput(threadId, { kind: "text", text: e.key });
      return;
    }
    e.preventDefault();
    sendBrowserInput(threadId, {
      kind: "key",
      type: "keyDown",
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      modifiers: modifierMask(e),
    });
  };

  const onStageKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (draft || state.inspectMode) return;
    sendBrowserInput(threadId, {
      kind: "key",
      type: "keyUp",
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      modifiers: modifierMask(e),
    });
  };

  return (
    <div
      className={
        floating
          ? "fixed z-40 flex h-[min(500px,80vh)] w-[min(440px,95vw)] resize flex-col gap-2 overflow-auto rounded-2xl bg-main p-3 shadow-2 ring-1 ring-border"
          : "flex min-h-0 flex-1 flex-col gap-2 p-3"
      }
      style={floating ? (position ?? { right: 18, top: 72 }) : undefined}
      onKeyDownCapture={(e) => {
        if ((e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
          const key = e.key.toLowerCase();
          if (["l", "f", "r", "t", "w", "0", "=", "+", "-"].includes(key) && !e.altKey) {
            if (key === "w" && (!state.active || (state.tabs?.length ?? 0) < 2)) return;
            if (key === "w") void navigateBrowserPreview(threadId, "close", undefined, { tab: state.active });
            if (key === "t") {
              if (state.tabs?.length)
                void navigateBrowserPreview(threadId, "new").then((ok) => {
                  if (ok) address.current?.focus();
                });
              else address.current?.focus();
            }
            if (key === "0") setZoom(1);
            if (key === "+" || key === "=") setZoom(Math.min(3, zoom + 0.25));
            if (key === "-") setZoom(Math.max(0.5, zoom - 0.25));
            e.stopPropagation();
            e.preventDefault();
            if (key === "l") {
              address.current?.focus();
              address.current?.select();
            }
            if (key === "f") setFinding(true);
            if (key === "r" && !blank)
              void navigateBrowserPreview(threadId, e.shiftKey ? "hardReload" : "reload");
            return;
          }
        }
        if (e.key === "Escape" && state.inspectMode) {
          e.preventDefault();
          e.stopPropagation();
          void setBrowserInspectMode(threadId, false);
          return;
        }
        if (e.key === "Escape" && draft && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          setAnnotating(threadId, false);
        }
      }}
    >
      <div className="flex flex-col gap-2">
        {floating && (
          <div
            className="flex cursor-move touch-none justify-center text-fg-muted"
            onPointerDown={(e) => {
              const rect = e.currentTarget.parentElement!.parentElement!.getBoundingClientRect();
              move.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (move.current)
                setPosition({
                  left: Math.max(0, Math.min(window.innerWidth - 100, e.clientX - move.current.x)),
                  top: Math.max(0, Math.min(window.innerHeight - 72, e.clientY - move.current.y)),
                });
            }}
            onLostPointerCapture={() => {
              move.current = null;
            }}
          >
            <GripVertical size={14} className="rotate-90" />
          </div>
        )}
        <BrowserTabs state={state} threadId={threadId} address={address} floating={floating} />
        <form onSubmit={submitUrl} className="flex items-center gap-1">
          <Tooltip label="Back">
            <button
              type="button"
              aria-label="Back"
              disabled={!state.canGoBack || state.loading}
              onClick={() => void navigateBrowserPreview(threadId, "back")}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              <ArrowLeft size={14} />
            </button>
          </Tooltip>
          <Tooltip label="Forward">
            <button
              type="button"
              aria-label="Forward"
              disabled={!state.canGoForward || state.loading}
              onClick={() => void navigateBrowserPreview(threadId, "forward")}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              <ArrowRight size={14} />
            </button>
          </Tooltip>
          <Tooltip label="Reload page">
            <button
              type="button"
              aria-label="Reload page"
              disabled={blank || state.loading}
              onClick={() => void navigateBrowserPreview(threadId, "reload")}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              {state.loading ? <Spinner size={12} /> : <RotateCw size={13} />}
            </button>
          </Tooltip>
          <input
            type="text"
            ref={address}
            onFocus={(e) => e.target.select()}
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="Search or enter URL"
            aria-label="Preview URL"
            spellCheck={false}
            enterKeyHint="go"
            className="h-7 min-w-0 flex-1 rounded-lg bg-fill-subtle px-2 font-mono text-caption text-fg placeholder:text-fg-muted hover:bg-fill focus:bg-fill"
          />
          <BrowserCapture threadId={threadId} image={imgRef} state={state} />
          <BrowserMenu
            threadId={threadId}
            state={state}
            find={() => setFinding(true)}
            devices={devices}
            toggle={() => setDevices(!devices)}
            zoom={zoom}
            setZoom={setZoom}
          />
          {docked && !floating && (
            <Tooltip label={wide ? "Back to the panel's width" : "Widen the preview over the chat"}>
              <button
                type="button"
                aria-label={wide ? "Narrow preview" : "Widen preview"}
                aria-pressed={wide}
                onClick={() => setBrowserPreviewWide(!wide)}
                className="flex size-7 shrink-0 rc-icon-button"
              >
                {wide ? <Shrink size={14} /> : <Expand size={14} />}
              </button>
            </Tooltip>
          )}
        </form>

        {finding && <BrowserFind threadId={threadId} close={() => setFinding(false)} />}
        {devices && (
          <BrowserDevices
            key={`${state.width}x${state.height}`}
            threadId={threadId}
            state={state}
            fit={fit}
            setFit={setFit}
          />
        )}
        {(!blank || state.agentPaused || draft) && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              className="rounded-full px-1.5 py-1 font-mono text-caption text-fg-muted hover:bg-fill"
              aria-label="Toggle device toolbar"
              aria-pressed={devices}
              onClick={() => setDevices(!devices)}
            >
              {frameWidth}×{frameHeight}
            </button>
            <span className="flex-1" />
            {state.agentPaused !== undefined && (state.url || state.agentPaused) && (
              <Tooltip
                label={
                  state.agentPaused
                    ? "Restore browser tools for this thread"
                    : "Pause this thread’s browser tools while you use the preview"
                }
              >
                <Pill
                  size="sm"
                  prominent={state.agentPaused}
                  disabled={state.changingControl}
                  onClick={() => void setBrowserAgentPaused(threadId, !state.agentPaused)}
                >
                  {state.changingControl ? "Switching…" : state.agentPaused ? "Resume agent" : "Take control"}
                </Pill>
              </Tooltip>
            )}
            {draft ? (
              <>
                <Pill
                  size="sm"
                  prominent
                  disabled={!draft.items.length || state.picking}
                  onClick={() => attachAnnotations(threadId)}
                >
                  Add to composer{draft.items.length ? ` (${draft.items.length})` : ""}
                </Pill>
                <Pill size="sm" onClick={() => setAnnotating(threadId, false)}>
                  Cancel
                </Pill>
              </>
            ) : (
              <>
                <Tooltip label="Click an element in the preview to attach its context and screenshot to the composer">
                  <Pill
                    size="sm"
                    prominent={state.inspectMode}
                    disabled={!state.frame || state.picking}
                    onClick={() => void setBrowserInspectMode(threadId, !state.inspectMode)}
                  >
                    {state.picking ? <Spinner size={12} /> : <SquareMousePointer size={12} />}
                    <span>{state.inspectMode ? "Picking…" : "Pick element"}</span>
                  </Pill>
                </Tooltip>
                <Tooltip label="Pick multiple elements and add optional notes">
                  <Pill
                    size="sm"
                    disabled={!state.frame || state.picking || state.inspectMode}
                    onClick={() => {
                      setAnnotating(threadId, true);
                      stageRef.current?.focus();
                    }}
                  >
                    Annotate
                  </Pill>
                </Tooltip>
              </>
            )}
          </div>
        )}
        {state.agentPaused && !state.changingControl && (
          <p role="status" className="text-caption text-fg-muted">
            You have control. This thread’s browser tools are paused.
          </p>
        )}
      </div>

      {draft && (
        <div className="flex max-h-64 flex-col gap-2 overflow-auto rounded-lg bg-fill-subtle p-2 text-caption">
          <p role="status" className="text-fg-muted">
            {state.picking ? "Picking…" : "Click an element or drag a region. Esc cancels all."}
          </p>
          {draft.items.map((item, index) => (
            <div key={item.id} className="flex items-center gap-2">
              {item.crop && (
                <img alt="" className="size-10 object-contain" src={`data:image/png;base64,${item.crop}`} />
              )}
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="break-words">
                  {index + 1}. {item.label}
                </span>
                <input
                  ref={focusNewNote}
                  className="rounded-md bg-surface px-2 py-1 text-body"
                  maxLength={240}
                  placeholder="Optional note"
                  value={item.note}
                  onChange={(e) => editAnnotation(threadId, item.id, e.target.value)}
                />
              </label>
              <Pill size="sm" onClick={() => editAnnotation(threadId, item.id, null)}>
                Remove
              </Pill>
            </div>
          ))}
        </div>
      )}
      {state.inspectMode && (
        <div className="rounded-md bg-fill-subtle px-2 py-1.5 text-caption text-fg-muted">
          Click any element in the preview to attach it to the composer. Press Esc to cancel.
        </div>
      )}

      {state.error && <Callout tone="danger">{state.error}</Callout>}

      {state.frame && !blank ? (
        <div
          ref={stageRef}
          tabIndex={-1}
          role="application"
          aria-label="Browser preview viewport"
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain");
            if (text && !draft && !state.inspectMode) sendBrowserInput(threadId, { kind: "text", text });
          }}
          onKeyDown={onStageKeyDown}
          onKeyUp={onStageKeyUp}
          className="flex min-h-0 flex-1 flex-col overflow-auto rounded-lg bg-fill-subtle"
          style={{ containerType: "size", alignItems: zoom > 1 ? "start" : "center" }}
        >
          <div
            className="relative min-h-0 shrink-0"
            style={{
              width: `${zoom * 100}%`,
              maxWidth: `calc(${zoom * 100}cqh * ${frameWidth / frameHeight})`,
              aspectRatio: `${frameWidth}/${frameHeight}`,
            }}
          >
            <img
              ref={imgRef}
              src={`data:image/jpeg;base64,${state.frame.data}`}
              alt={state.title || state.url || "Browser preview"}
              draggable={false}
              onPointerMove={onPointerMove}
              onPointerDown={onPointerDown}
              onPointerUp={onPointerUp}
              onWheel={onWheel}
              onPointerCancel={() => {
                anchor.current = null;
                setRegion(null);
              }}
              className="absolute inset-0 h-full w-full touch-none rounded-lg shadow-1 select-none"
              style={{ cursor: draft || state.inspectMode ? "crosshair" : "default" }}
            />
            {region && (
              <div
                className="pointer-events-none absolute rounded-sm bg-fill ring-2 ring-accent"
                style={{
                  left: `${(100 * region.x) / frameWidth}%`,
                  top: `${(100 * region.y) / frameHeight}%`,
                  width: `${(100 * region.width) / frameWidth}%`,
                  height: `${(100 * region.height) / frameHeight}%`,
                }}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-xl bg-surface p-6 text-center">
          <span className="flex size-12 items-center justify-center rounded-xl bg-surface-2 text-fg-muted">
            <Globe size={24} />
          </span>
          <div className="max-w-xs space-y-1">
            <p className="font-medium text-callout text-fg">
              {blank ? "Open a page" : "Waiting for browser…"}
            </p>
            <p className="text-caption text-fg-muted">
              Enter a local server or allowed URL above. This thread shares a headless browser with the agent.
            </p>
          </div>
          {blank && <BrowserRecents threadId={threadId} state={state} />}
          {ports.length > 0 && (
            <div className="flex flex-wrap justify-center gap-1.5">
              {ports.map((port) => (
                <Pill
                  key={`${port.pid}:${port.port}`}
                  size="sm"
                  onClick={() => void openBrowserPreview(threadId, port.url)}
                >
                  <span aria-hidden className="size-1.5 rounded-full bg-success" />
                  <span className="font-mono">{formatPortLabel(port)}</span>
                </Pill>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
