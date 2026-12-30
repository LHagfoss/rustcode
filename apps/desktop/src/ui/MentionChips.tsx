import type { Nodes } from "mdast";
import type { ReactNode } from "react";
import { parseDeepLink, threadLink } from "../lib/deepLinks";
import { isMentionLink, type MentionLink, parseMentionLink } from "../state/mentionLinks";
import { selectThread, useApp } from "../state/store";
import { sessionById } from "../state/threadStatus";
import { HarnessIcon } from "./HarnessIcon";
import { mentionPrefix, mentionStyle } from "./mentionStyle";
import { cx, Tooltip } from "./primitives";

/** The padding inline code and mention chips share, in em units so it scales with the text. */
export const INLINE_PAD = "px-[0.4em] py-[0.15em]";

/**
 * A chip's box: its height stays inside the paragraph's line (`leading-[1.3]` plus the padding),
 * and it sits on the text's baseline rather than the icon's bottom edge.
 */
const CHIP = cx(
  "rounded-chip px-[0.4em] py-[0.12em] font-medium leading-[1.35]",
  "inline-flex max-w-full items-center gap-[0.25em] bg-fill-strong align-[-0.16em] text-fg ring-1 ring-inset ring-border/60",
);

/** A thread a message points at, as the composer writes it: `#[Title](rustcode://thread/<id>)`. */
function threadId(url: string) {
  if (!url.startsWith("rustcode://thread/")) return;
  const link = parseDeepLink(url);
  return link?.kind === "thread" ? link.id : undefined;
}

export function remarkThreadMentions() {
  const removePrefix = (node: Nodes): void => {
    if (!("children" in node)) return;
    let previous: Nodes | undefined;
    for (const child of node.children) {
      if (
        child.type === "link" &&
        threadId(child.url) &&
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
export const isAppLink = (url: string) => !!threadId(url) || isMentionLink(url);

/**
 * The chip a thread mention reads as in a sent message, and the way back to that thread: the name
 * says which thread it is, the press opens it. The title is read from the app, so a thread renamed
 * since the message was sent reads current; a thread that is gone keeps the name it was sent with.
 */
function ThreadChip({ id, label }: { id: string; label?: string }) {
  const title = useApp((s) => sessionById(s, id)?.title) ?? label ?? "A thread";
  return (
    <Tooltip label={`Open “${title}”`}>
      <a
        href={threadLink(id)}
        onClick={(event) => {
          event.preventDefault();
          selectThread(id);
        }}
        className={cx(mentionStyle, "hover:bg-accent/15 hover:ring-accent/30")}
      >
        <span className={mentionPrefix}>#</span>
        {title}
      </a>
    </Tooltip>
  );
}

/** A model or machine the message asked the agent to use: what it names, and the rest on hover. */
function UseChip({ mention }: { mention: MentionLink }) {
  if (mention.kind === "machine") {
    return (
      <Tooltip label={`Run on ${mention.name}`}>
        <span className={mentionStyle}>
          <span className={mentionPrefix}>@</span>
          {mention.name}
        </span>
      </Tooltip>
    );
  }
  const tip = `Delegate to ${[mention.harness, mention.model, mention.effort].filter(Boolean).join(" · ")}`;
  return (
    <Tooltip label={tip}>
      <span className={CHIP}>
        <HarnessIcon id={mention.harness} size={12} className="shrink-0" />
        <span className="truncate">{mention.token}</span>
      </span>
    </Tooltip>
  );
}

/** The chip for a mention link, or `null` when `href` is an ordinary link. */
export function mentionChip(href: string, children: ReactNode): ReactNode {
  const text = typeof children === "string" ? children : undefined;
  const thread = threadId(href);
  if (thread) return <ThreadChip id={thread} label={text} />;
  const mention = parseMentionLink(href, text ?? "");
  return mention ? <UseChip mention={mention} /> : null;
}
