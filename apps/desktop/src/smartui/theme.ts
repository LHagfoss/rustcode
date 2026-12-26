/** design-lint: allow-file (sandboxed Smart UI chart palette and theme fallbacks, not app chrome) */

export type ThemeMode = "light" | "dark";

export interface PageTheme {
  mode: ThemeMode;
  face?: { family: "Inter Variable" | "Nunito Variable"; url: string };
  vars: Record<string, string>;
}

const SERIES: Record<ThemeMode, string[]> = {
  light: ["#007aff", "#ff9500", "#34c759", "#ff3b30", "#af52de", "#30b0c7", "#ffcc00", "#ff2d55"],
  dark: ["#0a84ff", "#ff9f0a", "#30d158", "#ff453a", "#bf5af2", "#40c8e0", "#ffd60a", "#ff375f"],
};

const FIXED_T3_COLORS = {
  light: {
    success: "#10b981",
    successForeground: "#047857",
    info: "#3b82f6",
    infoForeground: "#1d4ed8",
    chart: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  },
  dark: {
    success: "#10b981",
    successForeground: "#34d399",
    info: "#3b82f6",
    infoForeground: "#60a5fa",
    chart: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
  },
} as const;

const HEX = /^#[0-9a-f]{3,8}$/i;

const MAC_FONTS = {
  sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", system-ui, sans-serif',
  mono: '"SF Mono", ui-monospace, Menlo, monospace',
};

type Rgb = readonly [number, number, number];

function parseHex6(color: string): Rgb | undefined {
  const trimmed = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return [
      Number.parseInt(trimmed.slice(1, 3), 16),
      Number.parseInt(trimmed.slice(3, 5), 16),
      Number.parseInt(trimmed.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    return [
      Number.parseInt(trimmed[1]! + trimmed[1]!, 16),
      Number.parseInt(trimmed[2]! + trimmed[2]!, 16),
      Number.parseInt(trimmed[3]! + trimmed[3]!, 16),
    ];
  }
  return undefined;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const scaled = value / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Moves `color` toward white or black until lines drawn with it reach WCAG's 3:1 on `background`. */
export function graphicColorOn(color: string, background: string): string {
  const ink = parseHex6(color);
  const paper = parseHex6(background);
  if (ink === undefined || paper === undefined || contrastRatio(ink, paper) >= 3) return color;
  const target = contrastRatio([255, 255, 255], paper) >= contrastRatio([0, 0, 0], paper) ? 255 : 0;
  let mixed = ink;
  for (let step = 1; step <= 20 && contrastRatio(mixed, paper) < 3; step += 1) {
    const toward = (value: number) => Math.round(value + ((target - value) * step) / 20);
    mixed = [toward(ink[0]), toward(ink[1]), toward(ink[2])];
  }
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The page's CSS custom properties from the app's tokens (`index.css`).
 * Exposes both T3 Code's standard semantic variables (`--background`, `--foreground`, `--card`,
 * `--chart-1`..`--chart-6`, etc.) and RustCode's `--rc-*` tokens for backward compatibility.
 */
export function pageTheme(
  mode: ThemeMode,
  token: (name: string) => string,
  fonts: { sans?: string; mono?: string } = {},
): PageTheme {
  const bg = token("--rc-bg");
  const text = token("--rc-text");
  const muted = token("--rc-text-muted");
  const faint = token("--rc-text-faint");
  const accentRaw = token("--rc-accent");
  const accentText = token("--rc-accent-text");
  const surface = token("--rc-surface");
  const border = token("--rc-border");
  const danger = token("--rc-danger");
  const success = token("--rc-success");
  const warning = token("--rc-warning");
  const sans = fonts.sans || MAC_FONTS.sans;
  const mono = fonts.mono || MAC_FONTS.mono;
  const radius = token("--rc-radius-md") || "10px";
  const fixed = FIXED_T3_COLORS[mode];
  const accentGraphic = graphicColorOn(accentRaw, bg);

  const vars: Record<string, string> = {
    "--rc-text": text,
    "--rc-knob": token("--rc-knob") || "#ffffff",
    "--rc-knob-fg": token("--rc-knob-fg") || "#171717",
    "--rc-bg": bg,
    "--rc-muted": muted,
    "--rc-faint": faint,
    "--rc-accent": accentRaw,
    "--rc-accent-text": accentText,
    "--rc-surface": surface,
    "--rc-separator": border,
    "--rc-danger": danger,
    "--rc-success": success,
    "--rc-warning": warning,
    "--rc-font": sans,
    "--rc-mono": mono,
    "--rc-radius": radius,
    "--rc-radius-sm": token("--rc-radius-sm") || "8px",
    "--rc-radius-xs": token("--rc-radius-xs") || "6px",
    "--rc-radius-pill": token("--radius-full") || "999px",
    "--rc-text-size-body": token("--text-body") || "14px",
    "--rc-text-size-heading": token("--text-title2") || "18px",
    "--rc-text-size": token("--text-callout") || "13px",
    "--rc-text-size-sm": token("--text-sub") || "12px",
    "--rc-text-size-xs": token("--text-caption") || "11px",
    "--rc-text-size-title": token("--text-title3") || "16px",
    "--rc-text-size-value": token("--text-title") || "23px",

    "--background": bg,
    "--foreground": text,
    "--muted": surface,
    "--muted-foreground": muted,
    "--card": surface,
    "--card-foreground": text,
    "--popover": surface,
    "--popover-foreground": text,
    "--secondary": surface,
    "--secondary-foreground": text,
    "--border": border,
    "--input": border,
    "--ring": accentGraphic,
    "--primary": accentRaw,
    "--primary-foreground": accentText,
    "--accent": accentGraphic,
    "--accent-foreground": accentText,
    "--accent-surface": `color-mix(in srgb, ${accentRaw || fixed.info} 14%, transparent)`,
    "--accent-surface-foreground": accentGraphic,
    "--destructive": danger,
    "--destructive-foreground": "#ffffff",
    "--destructive-surface": `color-mix(in srgb, ${danger || "#ef4444"} 14%, transparent)`,
    "--warning": warning,
    "--warning-foreground": mode === "dark" ? "#fef3c7" : "#78350f",
    "--warning-surface": `color-mix(in srgb, ${warning || "#f59e0b"} 14%, transparent)`,
    "--success": success || fixed.success,
    "--success-foreground": fixed.successForeground,
    "--info": fixed.info,
    "--info-foreground": fixed.infoForeground,
    "--code-background": surface,
    "--code-foreground": text,
    "--chart-1": HEX.test(accentGraphic) ? accentGraphic : SERIES[mode][0]!,
    "--chart-2": fixed.chart[0],
    "--chart-3": fixed.chart[1],
    "--chart-4": fixed.chart[2],
    "--chart-5": fixed.chart[3],
    "--chart-6": fixed.chart[4],
    "--radius": radius,
    "--font-sans": sans,
    "--font-mono": mono,
  };

  const ramp = SERIES[mode];
  const series = [HEX.test(accentRaw) ? accentRaw : ramp[0]!, ...ramp.slice(1)];
  series.forEach((c, i) => {
    vars[`--rc-series-${i + 1}`] = c;
  });
  return { mode, vars };
}

function safeValue(value: string): string {
  return value.replace(/[;{}<>\\]/g, "");
}

export function varsCss(theme: PageTheme): string {
  const body = Object.entries(theme.vars)
    .map(([k, v]) => `${k}: ${safeValue(v)};`)
    .join(" ");
  const face = theme.face;
  const font =
    face && /^data:font\/woff2;base64,[a-zA-Z0-9+/]+=*$/.test(face.url)
      ? `@font-face { font-family: "${face.family}"; font-weight: 100 900; src: url("${face.url}") format("woff2"); }`
      : "";
  return `${font}:root { color-scheme: ${theme.mode}; ${body} }`;
}
