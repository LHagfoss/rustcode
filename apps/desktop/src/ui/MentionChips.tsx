import type { Nodes } from "mdast";
import type { ReactNode } from "react";
import { isMentionLink, type MentionLink, parseMentionLink } from "../state/mentionLinks";
import { selectThread, useApp } from "../state/store";
import { HarnessIcon } from "./HarnessIcon";
import { Monitor } from "./icons";
import { cx, Tooltip } from "./primitives";

/** The padding inline code and mention chips share, in em units so it scales with the text. */
export const INLINE_PAD = "px-[0.4em] py-[0.15em]";

/**
 * A chip's box: its height stays inside the paragraph's line (`leading-[1.3]` plus the padding),
 * and it sits on the text's baseline rather than the icon's bottom edge.
 */
const CHIP = cx(
  "rounded-chip px-[0.45em] py-[0.1em] leading-[1.3]",
  "mx-[0.05em] inline-flex max-w-full items-baseline gap-[0.3em] bg-fill-strong align-baseline text-fg",
);

/** A thread a message points at, as the composer writes it: `#[Title](rustcode://thread/<id>)`. */
const THREAD_LINK = /^rustcode:\/\/thread\/([^/?#\s]+)$/;

export function remarkThreadMentions() {
  const removePrefix = (node: Nodes): void => {
    if (!("children" in node)) return;
    let previous: Nodes | undefined;
    for (const child of node.children) {
      if (
        child.type === "link" &&
        THREAD_LINK.test(child.url) &&
        previous?.type === "text" &&
        previous.value.endsWith("#") &&
        previous.position?.end.offset === child.position?.start.offset
      ) {
        previous.value = previous.value.slice(0, -1);
      }
      removePrefix(child);
      previous = child;
    }
  };
  return removePrefix;
}

/** Whether a URL is one of the app's own mention links: it opens nothing outside the app. */
export const isAppLink = (url: string) => THREAD_LINK.test(url) || isMentionLink(url);

/**
 * The chip a thread mention reads as in a sent message, and the way back to that thread: the name
 * says which thread it is, the press opens it. The title is read from the app, so a thread renamed
 * since the message was sent reads current; a thread that is gone keeps the name it was sent with.
 */
function ThreadChip({ id, label }: { id: string; label?: string }) {
  const title = useApp((s) => s.sessions.find((session) => session.id === id)?.title) ?? label ?? "A thread";
  return (
    <Tooltip label={`Open “${title}”`}>
      <button
        type="button"
        onClick={() => selectThread(id)}
        className={cx(CHIP, "cursor-pointer hover:bg-accent/12")}
      >
        <span className="truncate">#{title}</span>
      </button>
    </Tooltip>
  );
}

/** A model or machine the message asked the agent to use: what it names, and the rest on hover. */
function UseChip({ mention }: { mention: MentionLink }) {
  const tip =
    mention.kind === "machine"
      ? `Run on ${mention.name}`
      : `Delegate to ${[mention.harness, mention.model, mention.effort].filter(Boolean).join(" · ")}`;
  return (
    <Tooltip label={tip}>
      <span className={CHIP}>
        {mention.kind === "machine" ? (
          <Monitor size={12} className="shrink-0 self-center text-fg-muted" />
        ) : (
          <HarnessIcon id={mention.harness} size={12} className="shrink-0 self-center" />
        )}
        <span className="truncate">{mention.kind === "machine" ? mention.name : mention.token}</span>
      </span>
    </Tooltip>
  );
}

/** The chip for a mention link, or `null` when `href` is an ordinary link. */
export function mentionChip(href: string, children: ReactNode): ReactNode {
  const text = typeof children === "string" ? children : undefined;
  const thread = THREAD_LINK.exec(href);
  if (thread?.[1]) return <ThreadChip id={thread[1]} label={text} />;
  const mention = parseMentionLink(href, text ?? "");
  return mention ? <UseChip mention={mention} /> : null;
}
