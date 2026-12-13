import { useEffect, useState } from "react";
import { hapticEvent } from "../lib/haptics";
import { Check, Copy } from "./icons";
import { copyText, cx, Pill, Tooltip } from "./primitives";

/** Copy button with brief confirmation state, kept separate from Markdown to avoid pulling its parser. */
export function CopyButton({
  text,
  label = "Copy",
  iconOnly,
  size = "sm",
}: {
  text: string;
  label?: string;
  iconOnly?: boolean;
  size?: "sm" | "md";
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const said = copied ? "Copied" : label;
  const copy = () =>
    void copyText(text).then(() => {
      hapticEvent("copy");
      setCopied(true);
    });
  const iconSize = iconOnly && size === "md" ? 14 : 12;
  const icon = (
    <span key={copied ? "copied" : "copy"} className="rc-icon-pop">
      {copied ? <Check size={iconSize} className="text-success" /> : <Copy size={iconSize} />}
    </span>
  );
  if (iconOnly)
    return (
      <Tooltip label={label}>
        <button
          type="button"
          aria-label={said}
          onClick={copy}
          className={cx(
            "inline-flex items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg",
            size === "md" ? "size-7" : "size-[22px]",
          )}
        >
          {icon}
        </button>
      </Tooltip>
    );
  return (
    <Pill quiet size="sm" aria-label={said} onClick={copy}>
      {icon}
      {said}
    </Pill>
  );
}
