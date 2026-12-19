import { useId } from "react";
import { BUILTIN_THEMES } from "../lib/themes";
import { Check } from "./icons";

function WorkspaceSample({ kind }: { kind: string }) {
  const scheme = BUILTIN_THEMES.find((theme) => theme.mode === kind)?.tokens;
  return (
    <span className="rc-workspace-sample" style={{ background: scheme?.bg, color: scheme?.text }}>
      <span style={{ background: scheme?.sidebar }} />
      <span>
        <i />
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

export function SettingsPreviewChoice<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  label: string;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="rc-preview-choice">
      {options.map((option) => (
        <label key={option.value} data-preview={option.value}>
          <input
            type="radio"
            name={name}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className="absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0"
          />
          <span aria-hidden className="rc-preview-frame">
            {option.value === "system" ? (
              <>
                <WorkspaceSample kind="light" />
                <WorkspaceSample kind="dark" />
              </>
            ) : (
              <WorkspaceSample kind={option.value} />
            )}
          </span>
          <span>{option.label}</span>
          {value === option.value && <Check size={14} />}
        </label>
      ))}
    </div>
  );
}
