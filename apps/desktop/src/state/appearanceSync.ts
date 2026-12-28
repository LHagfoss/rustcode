import { type Json, type JsonObject, obj } from "../acp/jsonrpc";
import { STORAGE, store } from "./appState";
import { setChatWidth, setTextSize } from "./settingsActions";
import { PREF, readPref, sidebarDensity, subscribeSidebarPrefs, writePref } from "./sidebarPrefs";
import { useApp } from "./store";

export const APPEARANCE = "desktop-appearance";

export function portableAppearance(): JsonObject {
  const { theme, themeActive, textSize, chatWidth } = useApp.getState();
  return {
    theme,
    themeActive,
    textSize,
    chatWidth,
    density: sidebarDensity(readPref(PREF.density, "detailed")),
    working: readPref(PREF.workingSection, true),
  };
}

export function appearanceChange(remote: JsonObject): JsonObject {
  const previous = obj(remote[APPEARANCE]);
  if (!previous || !readPref(PREF.syncAppearance, true)) return {};
  const next = portableAppearance();
  return Object.keys(next).some((key) => next[key] !== previous[key]) ? { [APPEARANCE]: next } : {};
}

let received: JsonObject | undefined;

export function receiveAppearance(value: Json | undefined) {
  const incoming = obj(value);
  if (!incoming) return;
  if (JSON.stringify(received) === JSON.stringify(incoming)) return;
  received = incoming;
  if (!readPref(PREF.syncAppearance, true)) return;
  const before = portableAppearance();
  const { theme, themeActive, textSize, chatWidth, density, working } = incoming;
  if ((theme === "light" || theme === "dark" || theme === "system") && theme !== before.theme) {
    useApp.setState({ theme });
    store(STORAGE.theme, theme);
  }
  if (
    typeof themeActive === "string" &&
    themeActive &&
    themeActive.length <= 256 &&
    !/[\\/]/.test(themeActive) &&
    themeActive !== before.themeActive
  ) {
    useApp.setState({ themeActive });
    store(STORAGE.themeActive, themeActive);
  }
  if ((textSize === "small" || textSize === "medium" || textSize === "large") && textSize !== before.textSize)
    setTextSize(textSize);
  if (
    (chatWidth === "comfortable" || chatWidth === "wide" || chatWidth === "full") &&
    chatWidth !== before.chatWidth
  )
    setChatWidth(chatWidth);
  if ((density === "compact" || density === "detailed") && density !== before.density)
    writePref(PREF.density, density);
  if (typeof working === "boolean" && working !== before.working) writePref(PREF.workingSection, working);
}

export function setAppearanceSync(enabled: boolean) {
  writePref(PREF.syncAppearance, enabled);
  if (enabled) {
    const pending = received;
    received = undefined;
    receiveAppearance(pending);
  }
}

export function watchAppearance(changed: () => void) {
  let last = JSON.stringify(portableAppearance());
  let enabled = readPref(PREF.syncAppearance, true);
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const next = JSON.stringify(portableAppearance());
      const on = readPref(PREF.syncAppearance, true);
      if (on && (!enabled || next !== last)) changed();
      last = next;
      enabled = on;
    });
  };
  subscribeSidebarPrefs(schedule);
  useApp.subscribe((s, p) => {
    if (
      s.theme !== p.theme ||
      s.themeActive !== p.themeActive ||
      s.textSize !== p.textSize ||
      s.chatWidth !== p.chatWidth
    )
      schedule();
  });
}
