// A Smart UI block in the transcript: the agent's HTML in a sandboxed frame
// with Enlarge and a menu above it. Copy, Save as HTML, Show source
// and Stop/Run stay outside the page's hit area. See
// docs/smart-ui.md for the format, limits and security model.

import inter from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?inline";
import { Dialog, DropdownMenu } from "radix-ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { JsonObject } from "../acp/jsonrpc";
import { isTauri } from "../acp/transport";
import nunito from "../assets/nunito/nunito-latin-wght-normal.woff2?inline";
import { KEYBOARD_NAV, TAB_FOCUS_EVENT, tabMovesFocus } from "../lib/focusModality";
import { REPORT_EXPAND } from "../lib/followEnd";
import { openExternal, saveText } from "../lib/native";
import { shellCall } from "../lib/shell";
import { cssVar, isDark, onAppThemeChange } from "../lib/theme";
import { chartSource } from "../smartui/chart";
import {
  AutoRun,
  claimLive,
  clearHalt,
  frameToken,
  frameUrl,
  HoverSize,
  haltOf,
  haltView,
  releaseLive,
  rememberedHeight,
  rememberHeight,
  SendGate,
  StreamPump,
  Watchdog,
} from "../smartui/host";
import { LiveFeed, type LiveRequest } from "../smartui/live";
import {
  buildPage,
  buildStreamPage,
  pageTheme,
  previewable,
  usesChart,
  varsCss,
  viewFileName,
} from "../smartui/page";
import {
  blockProblem,
  blockTitle,
  clampHeight,
  closeOpenTags,
  MAX_ELEMENTS,
  MIN_HEIGHT,
  viewMessage,
} from "../smartui/parse";
import { joinSelection } from "../smartui/selection";
import { expandShorthand } from "../smartui/shorthand";
import { appendToComposer } from "../state/composerInsert";
import { sendFromView, setSmartUi, toast, useApp } from "../state/store";
import { connectionForThread } from "../state/threadMachines";
import { Code, Copy, Ellipsis, Minus, Plus, Square, X } from "./icons";
import { Download, Maximize2, Play } from "./iconsExtra";
import { type LightboxImage, openLightbox } from "./Lightbox";
import { CodeBlock } from "./Markdown";
import { copyText, cx, MenuContent, menuItem, Pill, Tooltip } from "./primitives";

const LOAD_TIMEOUT = 5000;
const BUSY_TIMEOUT = 3500;
const WATCH_EVERY = 500;
const HIDDEN_TIMEOUT = 120_000;
/** A view starts this far before it scrolls into sight, so it is drawn when it arrives. */
const SEEN_MARGIN = "200px";

function isLightboxImageSrc(src: unknown): src is string {
  if (typeof src !== "string") return false;
  if (/^https?:\/\//i.test(src)) return true;
  if (!/^data:/i.test(src)) return false;
  const end = src.search(/[;,]/);
  if (end < 0) return false;
  const mime = src.slice(5, end).trim().toLowerCase();
  return mime.startsWith("image/") || mime === "";
}

function parseOpenImages(data: Record<string, unknown>): { images: LightboxImage[]; index: number } | null {
  if (!isLightboxImageSrc(data.src)) return null;
  const clicked: LightboxImage = {
    src: data.src,
    alt: typeof data.alt === "string" ? data.alt.trim().slice(0, 200) || "Image" : "Image",
  };
  const gallery: LightboxImage[] = [];
  let at = -1;
  if (Array.isArray(data.images)) {
    data.images.forEach((entry, position) => {
      if (!entry || typeof entry !== "object") return;
      const item = entry as Record<string, unknown>;
      if (!isLightboxImageSrc(item.src)) return;
      if (position === data.index) at = gallery.length;
      gallery.push({
        src: item.src,
        alt: typeof item.alt === "string" ? item.alt.trim().slice(0, 200) || "Image" : "Image",
      });
    });
  }
  return at >= 0 && gallery[at]?.src === clicked.src
    ? { images: gallery, index: at }
    : { images: [clicked], index: 0 };
}

function currentTheme(embed = true) {
  // The app's fonts on every platform, macOS included: a theme that sets one is
  // the theme the view's text follows (issue 3304).
  const sans = cssVar("--font-sans");
  const theme = pageTheme(isDark() ? "dark" : "light", cssVar, {
    sans,
    mono: cssVar("--font-mono"),
  });
  if (embed && sans.startsWith('"Inter Variable"')) theme.face = { family: "Inter Variable", url: inter };
  if (embed && sans.startsWith('"Nunito Variable"')) theme.face = { family: "Nunito Variable", url: nunito };
  return theme;
}

const LIVE_TICK = 250;
const LIVE_TIMEOUT = 10_000;
const LIVE_REFUSED =
  "Live data reads every project, so it needs “Let agents read threads in other projects” in Settings › Delegation";

/** A live source's read, on the engine of the computer the view's thread runs on. */
function fetchLive(threadId: string, request: LiveRequest) {
  const conn = connectionForThread(threadId);
  if (!conn) return Promise.reject(new Error("the thread's computer is not connected"));
  return conn.request(request.method, request.params as JsonObject, LIVE_TIMEOUT);
}

/** Whether the app's window is shown, so a view polls only while someone can look at it. */
function useWindowShown() {
  const [shown, setShown] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setShown(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return shown;
}

/** The scroller around a view: an observer's margin only applies to its own root. */
function scrollParent(el: Element): Element | null {
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    if (overflow === "auto" || overflow === "scroll") return parent;
  }
  return null;
}

export function SmartUIView({
  source,
  complete,
  streaming,
  threadId,
  dialogActions,
  onTitleShown,
  onUnhandledEscape,
}: {
  source: string;
  complete: boolean;
  /** The reply is streaming in front of the reader now. */
  streaming: boolean;
  threadId?: string;
  /** Drawn in the wide dialog: its own height and stop state, and no Enlarge button. */
  dialogActions?: HTMLDivElement | null;
  onTitleShown?: (shown: boolean) => void;
  /** Called when the user presses Escape inside the frame and the page does not consume it. */
  onUnhandledEscape?: () => void;
}) {
  const enabled = useApp((s) => s.smartUi);
  // The dialog lays the view out wider, so it keeps a height of its own.
  const enlarged = dialogActions !== undefined;
  const heightKey = enlarged ? `\u0000wide\n${source}` : source;
  const [height, setHeight] = useState(() => rememberedHeight(heightKey) ?? MIN_HEIGHT);
  const expansion = useRef<number | null>(null);
  const [heading, setHeading] = useState(false);
  const [large, setLarge] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [page, setPage] = useState<{
    token: string;
    src?: string;
    srcdoc?: string;
    /** The fragment is still arriving: this page takes `stream` messages and runs no script. */
    stream?: boolean;
  } | null>(null);
  const [inView, setInView] = useState(false);
  // The frame's own colour scheme, so its native pieces (a scrollbar, a control) and
  // a canvas fall back to the mode the app is in, not the system's.
  const [mode, setMode] = useState<"light" | "dark">(() => (isDark() ? "dark" : "light"));
  const [, haltChanged] = useReducer((n: number) => n + 1, 0);
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // The height the frame is drawn at, with the hover hold (`HoverSize`).
  const sizes = useRef<HoverSize | null>(null);
  const sizeGate = useCallback(
    () => (sizes.current ??= new HoverSize(rememberedHeight(heightKey) ?? MIN_HEIGHT)),
    [heightKey],
  );

  const syncFrameFocusModality = useCallback(() => {
    if (!page) return;
    frame.current?.contentWindow?.postMessage(
      {
        rc: page.token,
        type: "focus-modality",
        keyboard: document.documentElement.hasAttribute(KEYBOARD_NAV),
        tabFocus: enlarged || tabMovesFocus(),
      },
      "*",
    );
  }, [page, enlarged]);

  useEffect(() => {
    if (!page) return;
    // The iframe is a separate document: mirror parent modality changes across the boundary.
    const observer = new MutationObserver(syncFrameFocusModality);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [KEYBOARD_NAV],
    });
    window.addEventListener(TAB_FOCUS_EVENT, syncFrameFocusModality);
    syncFrameFocusModality();
    return () => {
      observer.disconnect();
      window.removeEventListener(TAB_FOCUS_EVENT, syncFrameFocusModality);
    };
  }, [page, syncFrameFocusModality]);
  const autoRun = useRef(new AutoRun());
  const liveFeed = useRef<LiveFeed | null>(null);
  const threadOpen = useApp((s) => s.selectedId === threadId);
  const windowShown = useWindowShown();
  const liveActive = inView && threadOpen && windowShown;
  const liveActiveNow = useRef(liveActive);
  liveActiveNow.current = liveActive;
  // Each start or stop outdates a start still waiting on Chart.js or the shell.
  const attempt = useRef(0);
  const starting = useRef(false);
  const instance = useRef(frameToken());
  const problem = useMemo(() => (complete ? blockProblem(source) : null), [complete, source]);
  const title = useMemo(() => blockTitle(source), [source]);
  const haltKey = `${enlarged ? "wide\n" : ""}${threadId ?? ""}\n${source}`;
  const halt = complete ? haltOf(haltKey) : undefined;
  const runnable = enabled && complete && !problem;
  const canPreview = useMemo(() => previewable(source), [source]);
  const streamable = enabled && !complete && streaming && source.trim().length > 0 && canPreview;
  const latest = useRef(source);
  const pump = useRef<StreamPump | null>(null);
  // A preview that could not start waits for the finished view instead of retrying on every byte.
  const streamFailed = useRef(false);

  const tearDown = useCallback(() => {
    attempt.current++;
    starting.current = false;
    pump.current = null;
    releaseLive(instance.current);
    setPage(null);
    setHeading(false);
  }, []);

  /** Stop and failure stay after the row unmounts: only pressing Run brings the view back. */
  const haltWith = useCallback(
    (reason?: string) => {
      haltView(haltKey, reason ? { kind: "failed", reason } : { kind: "stopped" });
      haltChanged();
      tearDown();
    },
    [haltKey, tearDown],
  );

  const run = useCallback(async () => {
    if (!threadId) return;
    const mine = ++attempt.current;
    starting.current = true;
    const show = (next: NonNullable<typeof page>) => {
      starting.current = false;
      setPage(next);
    };
    const token = frameToken();
    let chart: string | undefined;
    if (usesChart(source)) {
      try {
        chart = await chartSource();
      } catch (error) {
        // Without the library every canvas stays blank with no reason on screen.
        if (mine === attempt.current)
          haltWith(
            `The chart library could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
          );
        return;
      }
    }
    if (mine !== attempt.current) return;
    const html = buildPage(source, token, currentTheme(), chart);
    claimLive(
      instance.current,
      () => {
        autoRun.current.evicted();
        tearDown();
      },
      () => autoRun.current.inView,
    );
    const remembered = rememberedHeight(heightKey);
    if (remembered !== undefined) {
      sizeGate().set(remembered);
      setHeight(remembered);
    }
    if (isTauri()) {
      try {
        const id = await shellCall<string>("smartui_page", { html });
        if (mine === attempt.current) show({ token, src: frameUrl(id) });
      } catch (error) {
        if (mine === attempt.current)
          haltWith(`The view could not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      show({ token, srcdoc: html });
    }
  }, [source, heightKey, threadId, tearDown, haltWith, sizeGate]);

  const pressRun = () => {
    clearHalt(haltKey);
    haltChanged();
    void run();
  };

  /** The page a still-streaming block is drawn in; the fragment arrives over `stream` messages. */
  const startStream = useCallback(async () => {
    if (!threadId || streamFailed.current) return;
    const mine = ++attempt.current;
    starting.current = true;
    const token = frameToken();
    const html = buildStreamPage(token, currentTheme());
    const start = (next: NonNullable<typeof page>) => {
      starting.current = false;
      pump.current = new StreamPump((fragment) => {
        frame.current?.contentWindow?.postMessage({ rc: token, type: "stream", html: fragment }, "*");
      });
      setPage(next);
    };
    claimLive(
      instance.current,
      () => {
        autoRun.current.evicted();
        tearDown();
      },
      () => autoRun.current.inView,
    );
    try {
      if (isTauri()) {
        const id = await shellCall<string>("smartui_page", { html });
        if (mine === attempt.current) start({ token, src: frameUrl(id), stream: true });
      } else {
        start({ token, srcdoc: html, stream: true });
      }
    } catch {
      // The finished view still lands normally; drawing nothing until then beats halting.
      streamFailed.current = true;
      starting.current = false;
      releaseLive(instance.current);
    }
  }, [threadId, tearDown]);

  // What is in sight, for the whole life of the block, running or not.
  useEffect(() => {
    const el = box.current;
    if (!(runnable || streamable) || !el) return;
    const gate = autoRun.current;
    const observer = new IntersectionObserver(
      (entries) => {
        const seen = entries.at(-1)?.isIntersecting ?? false;
        gate.see(seen);
        setInView(seen);
      },
      { root: scrollParent(el), rootMargin: SEEN_MARGIN },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      gate.see(false);
      setInView(false);
    };
  }, [runnable, streamable]);

  // In sight it runs by itself, unless stopped, failed or just evicted (`AutoRun`).
  useEffect(() => {
    if (runnable && inView && !halt && !page && !starting.current && autoRun.current.ready) void run();
  }, [runnable, inView, halt, page, run]);

  // A block still streaming in front of the reader is drawn as it arrives.
  useEffect(() => {
    if (streamable && inView && !page && !starting.current && autoRun.current.ready) void startStream();
  }, [streamable, inView, page, startStream]);

  // Each new fragment goes to the streaming frame, the last one winning (throttled by `StreamPump`).
  useEffect(() => {
    latest.current = source;
    if (page?.stream) pump.current?.push(closeOpenTags(expandShorthand(source)));
  }, [source, page]);

  useEffect(() => {
    if (!page?.stream || (!complete && streaming)) return;
    latest.current = source;
    pump.current = null;
    if (runnable && inView && !halt) void run();
    else tearDown();
  }, [complete, streaming, page, source, runnable, inView, halt, run, tearDown]);

  // Smart UI turned off: nothing draws the frame, so its watchdog must not call it a failure.
  useEffect(() => {
    if (!enabled && page) tearDown();
  }, [enabled, page, tearDown]);

  useEffect(
    () => () => {
      attempt.current++;
      releaseLive(instance.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (expansion.current === height) {
      frame.current?.dispatchEvent(new Event(REPORT_EXPAND, { bubbles: true }));
    }
    expansion.current = null;
  }, [height]);

  useLayoutEffect(() => {
    if (!page) return;
    const gate = new SendGate();
    const links = new SendGate(1000);
    const watchdog = new Watchdog(Date.now(), LOAD_TIMEOUT, BUSY_TIMEOUT, WATCH_EVERY);
    // The reply's selection runs on into this view and out of it (smartui/selection.ts).
    const target = frame.current;
    const selection = target
      ? joinSelection(target, (part) =>
          target.contentWindow?.postMessage({ rc: page.token, type: "selection", ...part }, "*"),
        )
      : null;
    const feed =
      page.stream || !threadId
        ? null
        : new LiveFeed(
            (request) => fetchLive(threadId, request),
            (answer) => frame.current?.contentWindow?.postMessage({ rc: page.token, ...answer }, "*"),
            () => (useApp.getState().readAcrossProjects ? null : LIVE_REFUSED),
          );
    liveFeed.current = feed;
    feed?.setActive(liveActiveNow.current, Date.now());
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { rc?: string; type?: string; [k: string]: unknown } | null;
      if (!frame.current || event.source !== frame.current.contentWindow || data?.rc !== page.token) return;
      watchdog.sign(Date.now());
      switch (data.type) {
        case "live-watch":
        case "live-stop":
        case "live-read":
          feed?.receive(data, Date.now());
          break;
        case "stream-ready":
          // The preview frame can take the fragment now, including the part it was built after.
          pump.current?.push(closeOpenTags(expandShorthand(latest.current)));
          break;
        case "hover": {
          // Track whether measurements should be ignored while the pointer is inside.
          const next = sizeGate().hover(data.over === true);
          if (next !== null) {
            rememberHeight(heightKey, next);
            setHeight(next);
          }
          break;
        }
        case "size": {
          if (!page.stream) {
            setHeading(data.heading === true);
            onTitleShown?.(data.titled === true);
          }
          const elements = Number(data.elements);
          const measured = clampHeight(Number(data.height) || MIN_HEIGHT);
          if (page.stream) {
            // Never shrink while streaming, so the chat does not jump as the fragment grows.
            const next = Math.max(sizeGate().value, measured);
            sizeGate().set(next);
            setHeight(next);
          } else if (elements > MAX_ELEMENTS)
            haltWith(`The view built more than ${MAX_ELEMENTS.toLocaleString()} elements.`);
          else {
            // A hover overlay may have moved the content; a click or key may open a panel.
            // The page says when it was pressed: an arrow key on a tab grants the app no activation.
            const interacted = data.interacted === true || (navigator.userActivation?.isActive ?? false);
            const sizes = sizeGate();
            const growing = measured > sizes.value;
            const next = sizes.measure(measured, interacted);
            if (next !== null) {
              if (growing && data.interacted === true && document.activeElement === frame.current) {
                expansion.current = next;
              }
              rememberHeight(heightKey, next);
              setHeight(next);
            }
          }
          break;
        }
        case "draft":
        case "send": {
          // A message only from a real click or key press: the page checked its own activation;
          // here the app checks the gesture reached it too (activation propagates to the app's
          // frame) and that focus is in this view.
          const gesture =
            (navigator.userActivation ? navigator.userActivation.isActive : true) &&
            document.activeElement === frame.current;
          const text = viewMessage(data.text);
          if (!gesture || !text || !threadId) return;
          if (data.type === "draft") {
            if (useApp.getState().selectedId === threadId) appendToComposer(text);
            return;
          }
          if (!gate.allow()) {
            toast("The view can send one message every 2 seconds", "info");
            return;
          }
          sendFromView(threadId, text);
          break;
        }
        case "open": {
          // A link in the view (a source, a reference) opens in the browser: only a web or
          // mail address, only from a real click on this view, at most one a second.
          const gesture =
            (navigator.userActivation ? navigator.userActivation.isActive : true) &&
            document.activeElement === frame.current;
          const url = typeof data.url === "string" ? data.url.trim() : "";
          if (!gesture || !/^(https?:\/\/|mailto:)/i.test(url) || !links.allow()) return;
          openExternal(url);
          break;
        }
        case "copy":
          if (typeof data.text === "string" && navigator.userActivation?.isActive !== false) {
            void copyText(data.text);
          }
          break;
        case "selection-text":
          selection?.text(data.text);
          break;
        case "selection-press":
          selection?.press();
          break;
        case "drag-out":
          selection?.dragOut(Number(data.x), Number(data.y));
          break;
        case "drag-over":
          selection?.dragOver(Number(data.x), Number(data.y));
          break;
        case "selection-copy": {
          // The page's own copy has the page's text only: the reply's selection around it joins it.
          const text = selection?.copied();
          if (text) void copyText(text);
          break;
        }
        case "open-image": {
          const gesture =
            (navigator.userActivation ? navigator.userActivation.isActive : true) &&
            document.activeElement === frame.current;
          if (!gesture) return;
          const parsed = parseOpenImages(data);
          if (parsed) openLightbox(parsed.images, parsed.index);
          break;
        }
        case "escape": {
          if (document.activeElement === frame.current) onUnhandledEscape?.();
          break;
        }
        case "focus-modality":
          document.documentElement.toggleAttribute(KEYBOARD_NAV, data.keyboard === true);
          break;
        case "error": {
          // A page that threw used to be left on screen, blank where its content should be.
          const reason =
            typeof data.message === "string" && data.message ? data.message : "its script failed";
          haltWith(`The view's script failed: ${reason}`);
          break;
        }
      }
    };
    window.addEventListener("message", onMessage);
    const liveTick = feed ? setInterval(() => feed.tick(Date.now()), LIVE_TICK) : undefined;
    // Watchdogs: a page that never starts, or stops answering (a busy loop), is stopped.
    const watch = setInterval(() => {
      const verdict = watchdog.check(Date.now(), !document.hidden && autoRun.current.inView);
      if (verdict === "did-not-load") haltWith("The view did not load in 5 seconds.");
      else if (verdict === "stopped-answering")
        haltWith("The view stopped answering for 3 seconds (a busy loop?).");
    }, WATCH_EVERY);
    // The app's appearance changed: the page's variables follow.
    const unTheme = onAppThemeChange(() => {
      const theme = currentTheme();
      setMode(theme.mode);
      frame.current?.contentWindow?.postMessage(
        { rc: page.token, type: "theme", css: varsCss(theme), mode: theme.mode },
        "*",
      );
    });
    return () => {
      window.removeEventListener("message", onMessage);
      selection?.leave();
      clearInterval(watch);
      clearInterval(liveTick);
      feed?.close();
      if (liveFeed.current === feed) liveFeed.current = null;
      unTheme();
    };
  }, [page, threadId, heightKey, haltWith, sizeGate, onTitleShown, onUnhandledEscape]);

  useEffect(() => {
    liveFeed.current?.setActive(liveActive, Date.now());
  }, [liveActive]);

  // Out of sight for 30 s: torn down; it runs again when it comes back.
  useEffect(() => {
    if (!page || inView) return;
    const timer = setTimeout(tearDown, HIDDEN_TIMEOUT);
    return () => clearTimeout(timer);
  }, [page, inView, tearDown]);

  if (!complete) {
    if (!streaming) return <Fallback source={source} reason="The view is unfinished." />;
    // The fragment is drawn as it arrives; when the fence closes the finished page replaces it.
    return (
      <div ref={box} aria-label={title} role="group">
        {page?.stream ? (
          <iframe
            key={page.token}
            ref={frame}
            title={title}
            sandbox="allow-scripts allow-forms"
            allow="fullscreen"
            referrerPolicy="no-referrer"
            onFocus={syncFrameFocusModality}
            onLoad={syncFrameFocusModality}
            src={page.src}
            srcDoc={page.srcdoc}
            className="block w-full border-0 bg-transparent"
            style={{ height, colorScheme: mode }}
          />
        ) : (
          <div className="flex h-[48px] items-center text-callout">
            <span className="rc-shimmer">Building an interactive view…</span>
          </div>
        )}
      </div>
    );
  }
  if (problem) return <Fallback source={source} reason={problem} />;
  if (!enabled) {
    return (
      <div className="flex h-[36px] items-center gap-2 text-callout text-fg-muted">
        <Code size={13} />
        <span className="truncate">{title}</span>
        <span className="text-fg-faint">· Smart UI is off</span>
        <button type="button" onClick={() => setSmartUi(true)} className="text-accent hover:underline">
          Turn on Smart UI
        </button>
      </div>
    );
  }

  const actions = (
    <div
      className={cx(
        "flex items-center justify-end gap-1",
        !enlarged && page && heading && "absolute top-0 right-0",
      )}
    >
      {!enlarged && page && (
        <Tooltip label="Enlarge">
          <button
            type="button"
            aria-label="Enlarge"
            onClick={() => setLarge(true)}
            className="inline-flex size-7 rc-icon-button"
          >
            <Maximize2 size={14} />
          </button>
        </Tooltip>
      )}
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label="More view actions"
            className="inline-flex size-7 rc-icon-button data-[state=open]:bg-fill"
          >
            <Ellipsis size={14} />
          </button>
        </DropdownMenu.Trigger>
        <MenuContent align="end">
          <DropdownMenu.Item className={menuItem} onSelect={() => void copyText(source)}>
            <Copy size={13} /> Copy source
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} onSelect={() => void saveView(source, title)}>
            <Download size={13} /> Save as HTML
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className={menuItem}
            onSelect={() => {
              if (!showSource) box.current?.dispatchEvent(new Event(REPORT_EXPAND, { bubbles: true }));
              setShowSource(!showSource);
            }}
          >
            <Code size={13} /> {showSource ? "Hide source" : "Show source"}
          </DropdownMenu.Item>
          {page ? (
            <DropdownMenu.Item className={menuItem} onSelect={() => haltWith()}>
              <Square size={13} /> Stop
            </DropdownMenu.Item>
          ) : (
            <DropdownMenu.Item className={menuItem} disabled={!threadId} onSelect={pressRun}>
              <Play size={13} /> Run
            </DropdownMenu.Item>
          )}
        </MenuContent>
      </DropdownMenu.Root>
    </div>
  );
  return (
    <div ref={box} className="relative" aria-label={title} role="group">
      {enlarged ? dialogActions && createPortal(actions, dialogActions) : actions}
      {page ? (
        <iframe
          key={page.token}
          ref={frame}
          title={title}
          sandbox="allow-scripts allow-forms"
          allow="fullscreen"
          referrerPolicy="no-referrer"
          onFocus={syncFrameFocusModality}
          onLoad={syncFrameFocusModality}
          src={page.src}
          srcDoc={page.srcdoc}
          className="block w-full border-0 bg-transparent"
          style={{ height, colorScheme: mode }}
        />
      ) : halt ? (
        <div className="flex min-h-[44px] items-center gap-2 text-callout">
          <Pill disabled={!threadId} onClick={pressRun}>
            <Play size={12} fill="currentColor" /> Run interactive view
          </Pill>
          <span className="truncate text-fg-muted">{title}</span>
        </div>
      ) : (
        <div className="truncate text-callout text-fg-muted" style={{ height }}>
          {title}
        </div>
      )}
      {halt?.kind === "failed" && <p className="mt-1 text-caption text-danger">{halt.reason}</p>}
      {(showSource || halt?.kind === "failed") && (
        <div className="mt-2">
          <CodeBlock code={source} lang="html" />
        </div>
      )}
      {large && (
        <EnlargedView source={source} title={title} threadId={threadId} onClose={() => setLarge(false)} />
      )}
    </div>
  );
}

/**
 * A view opened wide: dashboards and tables written for the reply's column get
 * room to lay out. A second page of the same block, so the one in the reply keeps
 * its state; Esc, the close button or a click outside closes it.
 */
function EnlargedView({
  source,
  title,
  threadId,
  onClose,
}: {
  source: string;
  title: string;
  threadId?: string;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [titleShown, setTitleShown] = useState(false);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-6">
          <Dialog.Content
            aria-describedby={undefined}
            className="elevated pointer-events-auto flex max-h-full w-[min(1176px,100%)] flex-col overflow-hidden"
          >
            <div className="flex items-center gap-2 px-5 pt-4 pb-2">
              <Dialog.Title
                className={titleShown ? "sr-only" : "min-w-0 flex-1 truncate font-semibold text-body"}
              >
                {title}
              </Dialog.Title>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="Zoom out"
                  disabled={zoom <= 0.5}
                  onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}
                  className="flex size-7 rc-icon-button"
                >
                  <Minus size={13} />
                </button>
                <button
                  type="button"
                  aria-label="Reset zoom"
                  onClick={() => setZoom(1)}
                  className="min-w-[44px] rounded-full px-1.5 py-1 text-caption tabular-nums text-fg-muted hover:bg-fill hover:text-fg"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  aria-label="Zoom in"
                  disabled={zoom >= 2}
                  onClick={() => setZoom((z) => Math.min(2, z + 0.25))}
                  className="flex size-7 rc-icon-button"
                >
                  <Plus size={13} />
                </button>
              </div>
              <div ref={setActions} className="empty:hidden" />
              <Dialog.Close asChild>
                <button type="button" aria-label="Close" className="flex size-7 rc-icon-button">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
              <div style={{ zoom }}>
                <SmartUIView
                  source={source}
                  complete
                  streaming={false}
                  threadId={threadId}
                  dialogActions={actions}
                  onTitleShown={setTitleShown}
                  onUnhandledEscape={onClose}
                />
              </div>
            </div>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Saves a view as a page that opens in any browser: the block with the app's look as it is now
 * and Chart.js inlined, under the same CSP, so it still fetches nothing.
 */
async function saveView(source: string, title: string) {
  try {
    const chart = usesChart(source) ? await chartSource() : undefined;
    const html = buildPage(source, frameToken(), currentTheme(false), chart);
    const saved = await saveText(viewFileName(title), html);
    if (saved) toast(`Saved ${saved.split(/[\\/]/).pop()}`);
  } catch (error) {
    toast(`Could not save the view: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

function Fallback({ source, reason }: { source: string; reason: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="text-callout" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="w-fit cursor-pointer list-none rounded-sm text-fg-muted hover:text-fg">
        {reason} Show source
      </summary>
      {open && (
        <div className="mt-2">
          <CodeBlock code={source} lang="html" />
        </div>
      )}
    </details>
  );
}
