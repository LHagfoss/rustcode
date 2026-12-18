import { useId } from "react";
import { cx } from "./primitives";

export function PreferenceChoice<T extends string>({
  label,
  value,
  options,
  onChange,
  kind,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  kind: "mode" | "width" | "position";
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="flex w-full flex-wrap gap-2">
      {options.map((option) => {
        const id = option.value;
        const selected = id === value;
        const dark = id === "dark";
        const system = id === "system";
        const width = id === "comfortable" ? 48 : id === "wide" ? 68 : 88;
        return (
          <label
            key={id}
            className={cx(
              "relative flex min-w-20 flex-1 cursor-pointer flex-col items-center gap-1.5 rounded-lg p-2 text-callout font-medium keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/40",
              selected
                ? "bg-accent/10 text-accent ring-1 ring-accent"
                : "bg-fill-subtle text-fg-muted hover:bg-fill",
            )}
          >
            <input
              type="radio"
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              name={name}
              value={id}
              checked={selected}
              onChange={() => onChange(id)}
            />
            <svg aria-hidden viewBox="0 0 100 48" width="100%" height={kind === "position" ? 32 : 48}>
              {kind === "mode" ? (
                <>
                  <rect width="100" height="48" rx="6" fill={dark ? "var(--rc-knob-fg)" : "var(--rc-knob)"} />
                  {system && <path d="M56 0H94Q100 0 100 6V42Q100 48 94 48H44Z" fill="var(--rc-knob-fg)" />}
                  <rect
                    opacity=".16"
                    width="22"
                    height="40"
                    x="4"
                    y="4"
                    rx="3"
                    fill={dark ? "var(--rc-knob)" : "var(--rc-knob-fg)"}
                  />
                  <path
                    d="M34 14H83M34 21H70"
                    stroke="var(--rc-text-muted)"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                </>
              ) : (
                <>
                  <rect width="98" height="46" x="1" y="1" rx="5" fill="currentColor" opacity=".1" />
                  {kind === "width" ? (
                    <g transform={`translate(${(100 - width) / 2} 8)`} fill="currentColor">
                      <rect x={width * 0.42} width={width * 0.58} height="10" rx="5" />
                      <rect y="17" width={width} height="3" rx="1.5" opacity=".75" />
                      <rect y="24" width={width * 0.7} height="3" rx="1.5" opacity=".75" />
                    </g>
                  ) : (
                    <rect
                      x={id.endsWith("left") ? 7 : id.endsWith("right") ? 55 : 31}
                      y={id.startsWith("top") ? 6 : 32}
                      width="38"
                      height="10"
                      rx="4"
                      fill="currentColor"
                    />
                  )}
                </>
              )}
            </svg>
            {option.label}
          </label>
        );
      })}
    </div>
  );
}
