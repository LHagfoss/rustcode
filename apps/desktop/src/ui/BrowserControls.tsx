import { DropdownMenu as Menu } from "radix-ui";
import { type RefObject, useEffect, useRef, useState } from "react";
import { openExternal } from "../lib/native";
import {
  findInPage,
  floatBrowser,
  navigateBrowserPreview,
  openBrowserPreview,
  removeRecent,
  setBrowserViewport,
  type ThreadBrowserPreview,
  VIEWPORT_PRESETS,
  type ViewportPreset,
} from "../state/browserPreview";
import { askConfirm, setPanel, showPanel, toast } from "../state/store";
import {
  ChevronDown,
  ChevronUp,
  Ellipsis,
  ExternalLink,
  Globe,
  Monitor,
  Plus,
  RotateCw,
  Smartphone,
  X,
} from "./icons";
import { Maximize2, Minimize2, Tablet } from "./iconsExtra";
import { cx, menuItem, menuSurface, Pill, Segments, Tooltip } from "./primitives";

type Props = { threadId: string; state: ThreadBrowserPreview };
export function BrowserTabs({
  threadId,
  state,
  address,
  floating,
}: Props & { address: RefObject<HTMLInputElement | null>; floating: boolean }) {
  const { tabs = [], active, titles } = state;
  const blank = () => {
    address.current?.focus();
    address.current?.select();
  };
  const change = async (action: "switch" | "close" | "new", tab?: number) => {
    if ((await navigateBrowserPreview(threadId, action, undefined, { tab })) && action === "new") blank();
  };
  return (
    <div className="flex min-w-0 items-center gap-1">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {(tabs.length ? tabs : [0]).map((id) => {
          const title = titles?.[id];
          const name =
            title && title !== "about:blank" ? title : id && id !== active ? `Tab ${id}` : "New tab";
          return (
            <div
              key={id}
              className={cx(
                "flex h-7 min-w-20 max-w-48 flex-1 items-center rounded-lg px-1 text-caption",
                !id || id === active ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill-subtle",
              )}
            >
              <button
                type="button"
                aria-pressed={id === active || !id}
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-1"
                aria-label={`Tab ${id || 1}: ${name}`}
                disabled={state.loading}
                onClick={() => (!id || id === active ? blank() : void change("switch", id))}
              >
                <Globe size={12} className="shrink-0" />
                <span className="truncate">{name}</span>
              </button>
              {tabs.length > 1 && (
                <button
                  type="button"
                  disabled={state.loading}
                  aria-label={`Close tab ${id}`}
                  className="flex size-5 shrink-0 rc-icon-button"
                  onClick={() => void change("close", id)}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <Tooltip label="New tab">
        <button
          type="button"
          aria-label="New tab"
          className="flex size-7 rc-icon-button"
          disabled={state.loading || tabs.length >= 8}
          onClick={() => (tabs.length ? void change("new") : blank())}
        >
          <Plus size={14} />
        </button>
      </Tooltip>
      <Tooltip label={floating ? "Dock preview" : "Float preview over chat"}>
        <button
          type="button"
          aria-label={floating ? "Dock preview" : "Float preview over chat"}
          className="flex size-7 rc-icon-button"
          onClick={() => {
            floatBrowser(threadId, !floating);
            if (floating) showPanel("preview");
            else setPanel(null);
          }}
        >
          {floating ? <Maximize2 size={14} /> : <Minimize2 size={14} />}
        </button>
      </Tooltip>
      {floating && (
        <button
          type="button"
          className="flex size-7 rc-icon-button"
          aria-label="Close floating preview"
          onClick={() => floatBrowser(threadId, false)}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}

export function BrowserMenu({
  threadId,
  state,
  find,
  devices,
  toggle,
  zoom,
  setZoom,
}: Props & {
  find: () => void;
  devices: boolean;
  toggle: () => void;
  zoom: number;
  setZoom: (n: number) => void;
}) {
  const disabled = !state.url || state.url === "about:blank";
  return (
    <Menu.Root>
      <Menu.Trigger aria-label="Preview menu" className="flex size-7 shrink-0 rc-icon-button">
        <Ellipsis size={14} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className={cx(menuSurface, "min-w-52")}>
          <Menu.Item className={menuItem} disabled={disabled} onSelect={find}>
            Find on page
          </Menu.Item>
          <Menu.Item
            className={menuItem}
            disabled={disabled}
            onSelect={() => void navigateBrowserPreview(threadId, "hardReload")}
          >
            Hard reload
          </Menu.Item>
          <Menu.Item className={menuItem} disabled={disabled} onSelect={() => openExternal(state.url)}>
            Open in system browser <ExternalLink size={12} />
          </Menu.Item>
          <Menu.Item className={menuItem} onSelect={toggle}>
            {devices ? "Hide" : "Show"} device toolbar
          </Menu.Item>
          <Menu.Sub>
            <Menu.SubTrigger className={menuItem}>Appearance</Menu.SubTrigger>
            <Menu.Portal>
              <Menu.SubContent className={menuSurface}>
                {["system", "light", "dark"].map((appearance) => (
                  <Menu.Item
                    className={cx(menuItem, "capitalize")}
                    key={appearance}
                    disabled={disabled}
                    onSelect={() =>
                      void navigateBrowserPreview(threadId, "appearance", undefined, { appearance })
                    }
                  >
                    {appearance}
                  </Menu.Item>
                ))}
              </Menu.SubContent>
            </Menu.Portal>
          </Menu.Sub>
          <Menu.Item
            className={menuItem}
            disabled={zoom <= 0.5}
            onSelect={(e) => {
              e.preventDefault();
              setZoom(zoom - 0.25);
            }}
          >
            Zoom out
          </Menu.Item>
          <Menu.Item
            className={menuItem}
            disabled={zoom >= 3}
            onSelect={(e) => {
              e.preventDefault();
              setZoom(zoom + 0.25);
            }}
          >
            Zoom in
          </Menu.Item>
          <Menu.Item className={menuItem} onSelect={() => setZoom(1)}>
            Reset zoom · {zoom * 100}%
          </Menu.Item>
          {(["clearCookies", "clearCache"] as const).map((action) => {
            const label = action === "clearCookies" ? "Clear cookies" : "Clear cache";
            return (
              <Menu.Item
                key={action}
                className={menuItem}
                disabled={!state.active}
                onSelect={() =>
                  askConfirm({
                    title: `${label} for this thread’s browser?`,
                    message:
                      action === "clearCookies"
                        ? "All isolated tabs in this thread may be signed out."
                        : "All isolated tabs in this thread will reload cached resources on their next visit.",
                    destructive: true,
                    action: label,
                    run: () => {
                      void navigateBrowserPreview(threadId, action).then((ok) => {
                        if (ok)
                          toast(action === "clearCookies" ? "Cookies cleared" : "Cache cleared", "success");
                      });
                    },
                  })
                }
              >
                {label}
              </Menu.Item>
            );
          })}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function BrowserDevices({
  threadId,
  state,
  fit,
  setFit,
}: Props & { fit: boolean; setFit: (v: boolean) => void }) {
  const [width, setWidth] = useState(String(state.width));
  const [height, setHeight] = useState(String(state.height));
  const resize = (
    preset: ViewportPreset,
    size: { width: number; height: number } = VIEWPORT_PRESETS[preset],
  ) => {
    setFit(false);
    void setBrowserViewport(threadId, preset, size);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Segments
        label="Viewport size"
        value={fit ? "fit" : state.viewport}
        onChange={(value) => (value === "fit" ? setFit(true) : resize(value))}
        options={[
          { value: "fit" as const, label: "Fill" },
          { value: "desktop" as const, label: "Desktop", icon: <Monitor size={12} /> },
          { value: "tablet" as const, label: "Tablet", icon: <Tablet size={12} /> },
          { value: "mobile" as const, label: "Mobile", icon: <Smartphone size={12} /> },
        ]}
      />
      <form
        className="flex items-center gap-1 text-caption text-fg-muted"
        onSubmit={(e) => {
          e.preventDefault();
          resize(state.viewport, { width: Number(width), height: Number(height) });
        }}
      >
        <input
          aria-label="Viewport width"
          className="w-12 rounded-md bg-fill-subtle p-1 text-center font-mono"
          inputMode="numeric"
          pattern="[0-9]{3,4}"
          required
          value={width}
          onChange={(e) => setWidth(e.target.value)}
        />
        ×
        <input
          aria-label="Viewport height"
          className="w-12 rounded-md bg-fill-subtle p-1 text-center font-mono"
          inputMode="numeric"
          pattern="[0-9]{3,4}"
          required
          value={height}
          onChange={(e) => setHeight(e.target.value)}
        />
        <Pill
          size="sm"
          type="submit"
          disabled={![width, height].every((n) => Number(n) >= 320 && Number(n) <= 2560)}
        >
          Apply
        </Pill>
        <Tooltip label="Rotate viewport">
          <button
            type="button"
            aria-label="Rotate viewport"
            className="flex size-7 rc-icon-button"
            onClick={() => resize(state.viewport, { width: state.height, height: state.width })}
          >
            <RotateCw size={13} />
          </button>
        </Tooltip>
      </form>
    </div>
  );
}

export function BrowserFind({ threadId, close }: { threadId: string; close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const find = async (backwards: boolean) => {
    if (query) setStatus(await findInPage(threadId, query, backwards));
  };
  return (
    <div
      className="flex items-center gap-1 text-caption"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          void find(e.shiftKey);
        }
      }}
    >
      <input
        aria-label="Find on page"
        placeholder="Find on page"
        ref={input}
        maxLength={512}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setStatus("");
        }}
        className="h-7 min-w-0 flex-1 rounded-lg bg-fill-subtle px-2"
      />
      <span role="status">{status}</span>
      <button
        type="button"
        className="flex size-7 rc-icon-button"
        aria-label="Previous match"
        onClick={() => void find(true)}
      >
        <ChevronUp size={13} />
      </button>
      <button
        type="button"
        className="flex size-7 rc-icon-button"
        aria-label="Next match"
        onClick={() => void find(false)}
      >
        <ChevronDown size={13} />
      </button>
      <button type="button" className="flex size-7 rc-icon-button" aria-label="Close find" onClick={close}>
        <X size={13} />
      </button>
    </div>
  );
}

export function BrowserRecents({ threadId, state }: Props) {
  if (!state.recent?.length) return null;
  return (
    <div className="flex w-full min-w-0 flex-col gap-1 text-left text-caption">
      <span className="text-fg-muted">Recently used</span>
      {state.recent.map((url) => (
        <div key={url} className="flex items-center gap-1">
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-left hover:text-fg-muted"
            onClick={() => void openBrowserPreview(threadId, url)}
          >
            {url}
          </button>
          <button
            type="button"
            className="flex size-7 shrink-0 rc-icon-button"
            aria-label={`Remove ${url}`}
            onClick={() => removeRecent(threadId, url)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
