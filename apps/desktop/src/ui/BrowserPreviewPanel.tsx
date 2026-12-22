import {
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import {
  attachAnnotations,
  editAnnotation,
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
  VIEWPORT_PRESETS,
  type ViewportPreset,
} from "../state/browserPreview";
import { formatPortLabel, useListeningPorts } from "../state/ports";
import { useApp } from "../state/store";
import { splitThreadKey } from "../state/threadKeys";
import { Globe, Monitor, RotateCw, Smartphone } from "./icons";
import { ArrowLeft, ArrowRight, Expand, Shrink, SquareMousePointer, Tablet } from "./iconsExtra";
import { useCardOverHeader } from "./PanelToggle";
import { Callout, cx, Pill, Segments, Spinner, Tooltip } from "./primitives";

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
export function BrowserPreviewPanel() {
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
  const imgRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const focusNewNote = useCallback((node: HTMLInputElement | null) => {
    if (node && document.activeElement === stageRef.current) node.focus();
  }, []);
  const lastMoveAt = useRef(0);

  useEffect(() => {
    setUrlDraft(preview?.url ?? "");
  }, [preview?.url]);

  useEffect(() => {
    if (!threadId) return;
    void refreshBrowserPreviewState(threadId);
    return () => {
      void setBrowserStreamActive(threadId, false);
    };
  }, [threadId]);

  if (!threadId) {
    return (
      <p className="px-3 py-6 text-center text-callout text-fg-muted">
        Open a thread to preview its browser.
      </p>
    );
  }

  const state = preview ?? {
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    viewport: "desktop" as ViewportPreset,
    width: VIEWPORT_PRESETS.desktop.width,
    height: VIEWPORT_PRESETS.desktop.height,
    agentPaused: undefined,
    changingControl: false,
    inspectMode: false,
    screencastActive: false,
    frame: null,
    loading: false,
    picking: false,
    error: null,
  };

  const draft = preview?.annotations;
  const frameWidth = state.frame?.width ?? state.width;
  const frameHeight = state.frame?.height ?? state.height;

  const submitUrl = (e: FormEvent) => {
    e.preventDefault();
    if (!urlDraft.trim()) return;
    if (state.url) void navigateBrowserPreview(threadId, "goto", urlDraft);
    else void openBrowserPreview(threadId, urlDraft);
  };

  const coordsOf = (e: { clientX: number; clientY: number }) => {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return scalePointerCoords(e.clientX, e.clientY, rect, frameWidth, frameHeight);
  };

  const onPointerMove = (e: PointerEvent<HTMLImageElement>) => {
    const now = performance.now();
    if (now - lastMoveAt.current < 32) return;
    lastMoveAt.current = now;
    const coords = coordsOf(e);
    if (!coords) return;
    sendBrowserInput(threadId, {
      kind: "mouse",
      type: "mouseMoved",
      x: coords.x,
      y: coords.y,
      modifiers: modifierMask(e),
    });
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    stageRef.current?.focus();
    const coords = coordsOf(e);
    if (!coords) return;
    if (draft || state.inspectMode) {
      e.preventDefault();
      void pickBrowserElement(threadId, coords.x, coords.y);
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
    if (draft || state.inspectMode) return;
    const coords = coordsOf(e);
    if (!coords) return;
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
    if (e.key === "Escape" && state.inspectMode) {
      e.preventDefault();
      e.stopPropagation();
      void setBrowserInspectMode(threadId, false);
      return;
    }
    if (draft || state.inspectMode) return;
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
      className="flex min-h-0 flex-1 flex-col gap-3 p-4"
      onKeyDownCapture={(e) => {
        if (e.key === "Escape" && draft && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          setAnnotating(threadId, false);
        }
      }}
    >
      <div className="flex flex-col gap-3">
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
              disabled={!state.url || state.loading}
              onClick={() => void navigateBrowserPreview(threadId, "reload")}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              {state.loading ? <Spinner size={12} /> : <RotateCw size={13} />}
            </button>
          </Tooltip>
          <input
            type="text"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="http://localhost:5173"
            aria-label="Preview URL"
            spellCheck={false}
            enterKeyHint="go"
            className="h-7 min-w-0 flex-1 rounded-lg bg-fill-subtle px-2 font-mono text-caption text-fg placeholder:text-fg-muted hover:bg-fill focus:bg-fill"
          />
          {docked && (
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

        <div className="@container flex flex-wrap items-center gap-2">
          <Segments
            label="Viewport size"
            value={state.viewport}
            onChange={(preset) => void setBrowserViewport(threadId, preset)}
            options={[
              { value: "desktop" as const, label: "Desktop", icon: <Monitor size={12} /> },
              { value: "tablet" as const, label: "Tablet", icon: <Tablet size={12} /> },
              { value: "mobile" as const, label: "Mobile", icon: <Smartphone size={12} /> },
            ]}
          />
          <span className="hidden font-mono text-caption text-fg-muted tabular @min-[22rem]:inline">
            {frameWidth}×{frameHeight}
          </span>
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
        {state.agentPaused && !state.changingControl && (
          <p role="status" className="text-caption text-fg-muted">
            You have control. This thread’s browser tools are paused.
          </p>
        )}
      </div>

      {draft && (
        <div className="flex max-h-[35%] flex-col gap-2 overflow-auto rounded-lg bg-fill-subtle p-2 text-caption">
          <p role="status" className="text-fg-muted">
            {state.picking ? "Picking…" : "Click elements to add notes. Esc cancels all."}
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

      {state.frame ? (
        <div
          ref={stageRef}
          tabIndex={-1}
          role="application"
          aria-label="Browser preview viewport"
          onKeyDown={onStageKeyDown}
          onKeyUp={onStageKeyUp}
          className="flex min-h-0 flex-1 flex-col items-center overflow-auto rounded-lg"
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
            className={cx(
              "max-h-full max-w-full rounded-lg object-contain shadow-1 select-none",
              draft || state.inspectMode ? "cursor-crosshair" : "cursor-default",
            )}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-xl bg-surface p-6 text-center">
          <span className="flex size-12 items-center justify-center rounded-xl bg-surface-2 text-fg-muted">
            <Globe size={24} />
          </span>
          <div className="max-w-xs space-y-1">
            <p className="font-medium text-callout text-fg">Browser preview</p>
            <p className="text-caption text-fg-muted">
              Open a local dev server or allowed URL to stream this thread&apos;s shared Chrome session and
              pick UI elements into the composer.
            </p>
          </div>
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
