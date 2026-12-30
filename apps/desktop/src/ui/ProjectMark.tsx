// A project's mark: its initials in a small rounded square, tinted from its
// name so two projects are told apart before you read either (the sidebar's
// rows and the chat header).

import { lazy, memo, type ReactNode, Suspense } from "react";
import { cx } from "./primitives";
import { colors, type IconProject, useProjectIcon } from "./projectIcons";

const initialsCache = new Map<string, string>();

/**
 * A project's initials: the first letter of its first two words ("Rust Code" is
 * RC), else the first and last letter of its one word ("rustcode" is RE), so a
 * name's ends stand for it rather than its first two letters.
 */
export function projectInitials(name: string): string {
  const cached = initialsCache.get(name);
  if (cached !== undefined) return cached;
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const first = words[0];
  let out: string;
  if (!first) {
    out = "?";
  } else {
    const letters = [...first];
    const head = letters[0] ?? "?";
    const tail = letters[letters.length - 1] ?? head;
    out =
      words.length > 1
        ? (head + (words[1]?.charAt(0) ?? "")).toUpperCase()
        : (letters.length > 2 ? head + tail : letters.join("")).toUpperCase();
  }
  if (initialsCache.size >= 512) initialsCache.clear();
  initialsCache.set(name, out);
  return out;
}

/** The tints a mark picks from, all from the tokens: the name picks one, always the same. */
const TINTS = [
  "bg-accent/15 text-accent",
  "bg-success/15 text-success",
  "bg-warning/15 text-warning",
  "bg-danger/15 text-danger",
  "bg-fill-strong text-fg-muted",
];

const tintCache = new Map<string, string>();

/** Which tint a name gets: a small hash, so it is the same in every place the mark shows. */
export function projectTint(name: string): string {
  const cached = tintCache.get(name);
  if (cached !== undefined) return cached;
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) % 9973;
  const out = TINTS[hash % TINTS.length] ?? "bg-fill-strong text-fg-muted";
  if (tintCache.size >= 512) tintCache.clear();
  tintCache.set(name, out);
  return out;
}

const ProjectSymbol = lazy(() => import("./ProjectSymbol"));

type ProjectMarkProps = {
  name: string;
  project?: IconProject;
  fallback?: ReactNode;
  size?: number;
  /** The corner class; a small list mark takes a squarer one than the default. */
  radius?: string;
  className?: string;
};

export const ProjectMark = memo(
  function ProjectMark({
    name,
    project,
    fallback,
    size = 16,
    radius = "rounded-xs",
    className,
  }: ProjectMarkProps) {
    const icon = useProjectIcon(project);
    if (!icon && fallback !== undefined) return fallback;
    if (icon && "image" in icon)
      return (
        <img
          alt=""
          draggable={false}
          src={icon.image}
          style={{ width: size + 2, height: size + 2 }}
          className={cx("shrink-0 object-contain", radius, className)}
        />
      );
    const initials = projectInitials(name);
    const color = icon ? colors[icon.color] : undefined;
    return (
      <span
        aria-hidden
        title={name}
        style={{
          color,
          backgroundColor: icon ? "color-mix(in srgb, currentColor 15%, transparent)" : undefined,
          width: size + 2,
          height: size + 2,
          fontSize: Math.max(8, Math.round(size * 0.44)),
        }}
        className={cx(
          "flex shrink-0 items-center justify-center font-semibold uppercase tracking-tight",
          radius,
          !icon && projectTint(name),
          className,
        )}
      >
        {icon ? (
          <Suspense fallback={initials}>
            <ProjectSymbol size={Math.round(size * 0.82)} symbol={icon.symbol} fallback={initials} />
          </Suspense>
        ) : (
          initials
        )}
      </span>
    );
  },
  (a, b) =>
    a.name === b.name &&
    a.size === b.size &&
    a.radius === b.radius &&
    a.className === b.className &&
    a.fallback === b.fallback &&
    a.project?.path === b.project?.path &&
    a.project?.host === b.project?.host,
);
