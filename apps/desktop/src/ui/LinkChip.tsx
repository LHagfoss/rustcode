import { useEffect, useState } from "react";
import { type LinkMeta, linkChipLabel, linkMetaCached, loadLinkMeta } from "../lib/links";
import { openExternal } from "../lib/native";
import { ArrowUpRight, CircleDot, GitPullRequest, Globe, X } from "./icons";
import { cx, Tooltip } from "./primitives";

export function useLinkMeta(url: string): LinkMeta | null {
  const [meta, setMeta] = useState<LinkMeta | null>(() => linkMetaCached(url));
  useEffect(() => {
    let live = true;
    setMeta(linkMetaCached(url));
    void loadLinkMeta(url).then((m) => live && setMeta(m));
    return () => {
      live = false;
    };
  }, [url]);
  return meta;
}

export function LinkChip({
  url,
  onRemove,
  className,
  variant = "inline",
}: {
  url: string;
  onRemove?: () => void;
  className?: string;
  /**
   * `inline` sits in a paragraph and takes no more room than the text's own line box;
   * `token` is one line of the composer's row, level with the field's first line and with
   * the slash-command chip beside it.
   */
  variant?: "inline" | "token";
}) {
  const meta = useLinkMeta(url);
  const { title, host, showsHost, tag, github } = linkChipLabel(url, meta);
  const inline = variant === "inline";
  const short = inline && !onRemove && !!github;
  // A favicon that will not decode is the same as no favicon: a globe, never a gap. The URL is
  // what is remembered, so a chip that later gets another icon tries that one.
  const [brokenIcon, setBrokenIcon] = useState<string | null>(null);
  const icon = meta?.icon === brokenIcon ? undefined : meta?.icon;
  const iconSize = !github && icon ? 14 : 12;
  const leftPadding = ((inline ? 18 : 21) - iconSize) / 2;
  const padding = inline ? "pr-[5px]" : "pr-1";
  return (
    <Tooltip
      label={
        short ? (
          <span className="flex flex-col gap-0.5">
            <span>{title}</span>
            <span className="break-all text-fg-faint">{url}</span>
          </span>
        ) : (
          <span className="break-all">{url}</span>
        )
      }
    >
      <span
        // Never a drag source: a press on a chip and a drag across it select the words around
        // it, instead of starting a drag of the URL that no text selection survives.
        draggable={false}
        style={onRemove ? { paddingLeft: leftPadding } : undefined}
        className={cx(
          // `align-middle` centres the chip on the x-height rather than on a flex baseline, and
          // that keeps it inside the line box: on the reply's 14px/22.75px line an 18px chip
          // reaches `9 - 3.65 = 5.35px` below the baseline, under the line's 6.2px of descent, so
          // a line with a chip is exactly as tall as one without. A taller chip would push every
          // line it sits on apart, which is what made the chip look off its baseline.
          // The composer's row is a flex line, where `align-middle` does nothing: the chip takes
          // the field's own line box (21px) and the call site gives it the field's 6px of top
          // padding, so it sits on the first line and not above it.
          "group/link inline-flex max-w-[340px] shrink-0 items-center gap-1 text-callout leading-none select-text hover:brightness-125",
          // Reply chips are round and composer chips match the field's other tokens.
          inline ? "relative -top-[0.75px] h-[18px] rounded-full align-middle" : "h-[21px] rounded-sm",
          onRemove && padding,
          "bg-fill",
          className,
        )}
      >
        <a
          href={url}
          style={onRemove ? undefined : { paddingLeft: leftPadding }}
          draggable={false}
          onClick={(e) => {
            e.preventDefault();
            openExternal(url);
          }}
          className={cx(
            "inline-flex h-full min-w-0 cursor-pointer items-center gap-1.5 text-fg no-underline",
            inline ? "rounded-full" : "rounded-sm",
            !onRemove && padding,
            // Extend the hit area above and below the chip while leaving its text selectable.
            inline &&
              !onRemove &&
              "relative before:absolute before:inset-x-0 before:bottom-full before:h-0.5 after:absolute after:inset-x-0 after:top-full after:h-0.5",
          )}
        >
          {/* A favicon sits on its own light tile: sites draw them dark as often as light, and a
              dark mark straight on the chip's grey disappears in the dark theme. `bg-knob` is the
              one white in every theme, so both kinds read on it. */}
          {/* An issue or pull request says which it is, the way GitHub draws them, rather than
              showing GitHub's own mark on every one. */}
          {github ? (
            github.kind === "pull" ? (
              <GitPullRequest size={12} aria-hidden className="shrink-0 text-fg-muted" />
            ) : (
              <CircleDot size={12} aria-hidden className="shrink-0 text-fg-muted" />
            )
          ) : icon ? (
            <span className="flex size-[14px] shrink-0 items-center justify-center rounded-xs bg-knob p-px">
              <img
                src={icon}
                alt=""
                draggable={false}
                onError={() => setBrokenIcon(icon)}
                className="size-full rounded-xs object-contain"
              />
            </span>
          ) : (
            <Globe size={12} aria-hidden className="shrink-0 text-fg-muted" />
          )}
          {/* One text run, so a selection across the chip copies "title host" and not
              "titlehost": the host is the faint tail of the same words, and the whole run
              truncates to the chip's cap. */}
          <span className="truncate">
            {short ? (
              <span className="font-medium tabular">#{github?.number}</span>
            ) : (
              <>
                {tag && <span className="font-medium">{tag} </span>}
                <span className={tag ? undefined : "font-medium"}>{title}</span>
                {showsHost && <span className="text-caption text-fg-faint"> {host}</span>}
              </>
            )}
          </span>
          {!onRemove && (
            <ArrowUpRight
              size={12}
              className="-ml-0.5 shrink-0 text-fg-faint group-hover/link:text-fg-muted"
            />
          )}
        </a>
        {onRemove && (
          <button
            type="button"
            aria-label={`Remove link ${host}`}
            onClick={onRemove}
            className="ml-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
          >
            <X size={10} strokeWidth={2.25} />
          </button>
        )}
      </span>
    </Tooltip>
  );
}
