import { RpcError } from "../acp/jsonrpc";
import { parseTheme, type Role, type Theme, type Token } from "../lib/themes";
import { connectionFor } from "../state/store";
import { refreshThemes, themeParams } from "../state/themeActions";

export type ColorKey = Token | Role;
export type Changes = Partial<Record<ColorKey, string>>;
export type Draft = { tokens: Changes; palette?: { bg: string; accent: string }; generated?: Theme };

export async function editTheme(from: string, draft: Draft, name?: string) {
  const connection = connectionFor("");
  if (!connection) throw new Error("Connect to RustCode to edit themes.");
  const edit = {
    from,
    tokens: draft.tokens,
    ...(draft.palette && { palette: draft.palette }),
    ...(name && { name }),
  };
  try {
    const result = await connection.request("_rustcode/themes/edit", { edit, ...themeParams() }, 10000);
    const theme = parseTheme(result);
    if (!theme || (name && theme.name !== name)) throw new Error("Invalid theme response.");
    if (name) await refreshThemes(connection);
    return theme;
  } catch (error) {
    if (error instanceof RpcError && error.isMethodNotFound)
      throw new Error("Update the engine to save or generate themes.");
    throw error;
  }
}

const targets: [string, ColorKey][] = [
  ["button[aria-label=Send]", "send"],
  [".bg-message", "message"],
  [".rc-composer, .rc-composer-card", "composer_hue"],
  [".bg-code-bg, pre", "code_bg"],
  ["code", "code_inline"],
  [".rc-header-glass", "header_bg"],
  [".text-danger", "danger"],
  [".text-warning", "warning"],
  [".text-success", "success"],
  [".text-accent, .bg-accent", "accent"],
  ["[data-row-id][aria-current=page], [data-glide-row]:has([aria-current=page])", "sidebar_selected"],
  ["[data-glide-row]", "sidebar_hover"],
  ["[data-focus-area=threads]", "sidebar"],
  [".text-fg-muted", "text_muted"],
  [".text-fg-faint", "text_faint"],
  [".bg-surface-2", "surface_2"],
  [".bg-surface", "surface"],
  ["p, .text-fg", "text"],
];

export function inspectColor(element: Element): ColorKey {
  return targets.find(([selector]) => element.closest(selector))?.[1] ?? "bg";
}

export function textContrast(fg: string, bg: string) {
  function luminance(hex: string) {
    const linear = (index: number) => {
      const c = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  }
  const a = luminance(fg),
    b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
