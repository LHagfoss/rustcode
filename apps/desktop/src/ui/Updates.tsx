// The update row at the foot of the sidebar and the What's New notes
// (state/updates.ts). The row shows only when a newer release is out; the
// notes in the What's New card (WhatsNewCard.tsx) once, after the app updated.

import { useMemo } from "react";
import { openExternal } from "../lib/native";
import { parseReleaseNotes, splitPullRefs } from "../lib/releaseNotes";
import type { WhatsNew } from "../state/updates";
import { type LucideIcon, Sparkles, TriangleAlert, Wrench } from "./icons";
import { BookOpen, Bug, FlaskConical, Gauge, GitCompareArrows, Hammer, Paintbrush, Tag } from "./iconsExtra";
import { Markdown } from "./Markdown";
import { cx, Skeleton } from "./primitives";

export { UpdateRow } from "./UpdateRow";

/** The repository the release pages and pull requests live in. */
export const REPO = "LHagfoss/rustcode";

/**
 * The What's New card's notes: the notes' own shape while the shell looks them up, then
 * the notes as one badge per category (lib/releaseNotes.ts), so a release reads
 * as what changed rather than as GitHub's generated pull request list.
 */
export function Notes({ whatsNew, page }: { whatsNew: WhatsNew; page: string }) {
  // One parse per answer: a re-render (the pointer moving over the card) keeps it.
  const notes = useMemo(
    () => (whatsNew.notes ? parseReleaseNotes(whatsNew.notes, REPO) : null),
    [whatsNew.notes],
  );
  if (whatsNew.state === "loading") return <NotesSkeleton />;
  if (whatsNew.state === "error")
    return (
      <p className="rc-in text-callout text-fg-muted">
        The notes could not be loaded. They are on the release page.
      </p>
    );
  if (!notes?.groups.length)
    return (
      <p className="rc-in text-callout text-fg-muted">The notes for this release are on its release page.</p>
    );
  return (
    <div className="rc-in flex flex-col gap-4">
      {notes.groups.map((group, i) => (
        <section key={`${group.heading}-${i}`} className="flex flex-col gap-2">
          {group.heading && <CategoryHeading name={group.heading} />}
          <ul className="ml-[1.1em] list-disc space-y-2 marker:text-fg-faint">
            {group.items.map((item, j) => (
              <Note key={j} item={item} />
            ))}
          </ul>
        </section>
      ))}
      {notes.compare && (
        <button
          type="button"
          onClick={() => openExternal(notes.compare?.url ?? page)}
          className="inline-flex w-fit cursor-pointer items-center gap-1 text-caption text-fg-faint hover:text-fg-muted"
        >
          <GitCompareArrows size={12} aria-hidden />
          {notes.compare.label}
        </button>
      )}
    </div>
  );
}

/** One note in the sub size, its pull requests trailing it as quiet `#N` links. */
function Note({ item }: { item: string }) {
  const { text, refs } = useMemo(() => splitPullRefs(item, REPO), [item]);
  return (
    <li className="pl-0.5">
      <Markdown text={text} className="inline! text-sub! leading-snug! [&_p]:inline [&_p]:leading-snug" />
      {refs.map((ref) => (
        <button
          key={ref.number}
          type="button"
          onClick={() => openExternal(ref.url)}
          className="ml-1.5 cursor-pointer align-baseline font-mono text-caption text-fg-faint hover:text-accent"
        >
          #{ref.number}
        </button>
      ))}
    </li>
  );
}

/**
 * The header's picture: a dot grid in the accent that fades out toward the
 * notes, over a soft accent wash, drawn in SVG so it follows the theme.
 */
export function ReleaseBanner() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 text-accent">
      <div className="absolute inset-0 bg-linear-to-b from-accent/18 to-transparent" />
      <svg
        className="absolute inset-0 size-full [mask-image:radial-gradient(120%_100%_at_100%_0%,black,transparent_70%)]"
        role="presentation"
      >
        <defs>
          <pattern id="rc-whatsnew-dots" width="12" height="12" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" fill="currentColor" opacity="0.6" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#rc-whatsnew-dots)" />
      </svg>
    </div>
  );
}

/** The notes on their way: five lines of the shape they will take, sweeping once. */
function NotesSkeleton() {
  return (
    <div role="status" aria-label="Loading the release notes" className="flex flex-col gap-3">
      {[76, 92, 64, 86, 58].map((width, i) => (
        <Skeleton key={i} className="h-3" style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

/**
 * A category as a small tinted badge, so Features, Fixes and Breaking changes
 * are told apart at a glance. The tone marks the kind of change; a category the
 * app does not know (a release's own heading) stays on the quiet fill.
 */
function CategoryHeading({ name }: { name: string }) {
  const { icon: Icon, tone } = category(name);
  return (
    <h3
      className={cx(
        "inline-flex w-fit items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-caption",
        tone,
      )}
    >
      <Icon size={12} aria-hidden />
      {name}
    </h3>
  );
}

const CATEGORIES: [pattern: RegExp, icon: LucideIcon, tone: string][] = [
  [/^feature/i, Sparkles, "bg-accent/12 text-accent"],
  [/^fix|^bug/i, Bug, "bg-success/12 text-success"],
  [/^performance/i, Gauge, "bg-warning/12 text-warning"],
  [/^breaking/i, TriangleAlert, "bg-danger/12 text-danger"],
  [/^refactor/i, Wrench, "bg-fill text-fg-muted"],
  [/^ui|^design/i, Paintbrush, "bg-fill text-fg-muted"],
  [/^doc/i, BookOpen, "bg-fill text-fg-muted"],
  [/^test/i, FlaskConical, "bg-fill text-fg-muted"],
  [/^build|^ci/i, Hammer, "bg-fill text-fg-muted"],
];

function category(name: string): { icon: LucideIcon; tone: string } {
  const hit = CATEGORIES.find(([pattern]) => pattern.test(name));
  return hit ? { icon: hit[1], tone: hit[2] } : { icon: Tag, tone: "bg-fill text-fg-muted" };
}
