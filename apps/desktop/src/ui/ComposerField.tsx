import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComposerFieldElement } from "../lib/composerField";
import { FIELD_FADE, type FieldFade, fieldFade } from "../lib/fade";
import { measuredFieldHeight } from "../lib/fieldHeight";
import { observeSize } from "../lib/resize";
import { onRichComposerChange, richComposerEnabled } from "../lib/richText";
import type { Mention } from "../state/compose";
import { cx, noTextHelpers } from "./primitives";
import type { RichFieldProps } from "./RichField";

/** 14px at 1.625 (`leading-relaxed`), as in T3 Code's composer. */
const LINE = 22.75;
/** Padding inside the scroller, so it scrolls with the text. */
const PAD = 6;
/** Whole lines, so the first new line never moves the card. */
const MIN_HEIGHT = Math.ceil(LINE * 2 + PAD * 2);
const MAX_HEIGHT = 240;

type Rich = React.ComponentType<RichFieldProps>;
let loaded: Rich | null = null;

/**
 * The composer's message field: the rich editor, or a plain textarea until that has loaded and
 * for as long as Settings › Chat turns it off. Either way its draft is plain Markdown.
 */
export function ComposerField({
  field,
  draftKey,
  value,
  mentions,
  readOnly,
  placeholder,
  describedBy,
  onChange,
  onSelect,
  onBlur,
  onKeyDown,
  onPaste,
}: {
  field: React.RefObject<ComposerFieldElement | null>;
  draftKey: string;
  value: string;
  mentions?: readonly Mention[];
  readOnly: boolean;
  placeholder?: string;
  describedBy?: string;
  onChange: (value: string, start: number, end: number) => boolean;
  onSelect: (start: number, end: number) => void;
  onBlur: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onPaste: (e: React.ClipboardEvent) => void;
}) {
  const wanted = useSyncExternalStore(onRichComposerChange, richComposerEnabled, richComposerEnabled);
  const [rich, setRich] = useState<Rich | null>(() => loaded);
  const resume: RichFieldProps["resume"] = useRef(null);
  const box = useRef<HTMLDivElement>(null);
  const gauge = useRef<HTMLTextAreaElement>(null);
  const [fade, setFade] = useState<FieldFade>("none");
  const Field = wanted ? rich : null;

  useEffect(() => {
    if (!wanted || rich) return;
    let live = true;
    import("./RichField").then(
      (module) => {
        loaded = module.RichField;
        if (!live) return;
        setRich(() => module.RichField);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wanted, rich]);

  const attachPlain = useCallback(
    (el: HTMLTextAreaElement | null) => {
      if (!el) return;
      field.current = el;
      return () => {
        resume.current =
          document.activeElement === el ? { start: el.selectionStart, end: el.selectionEnd } : null;
        field.current = null;
      };
    },
    [field],
  );

  const plain = () => (field.current instanceof HTMLTextAreaElement ? field.current : null);

  const syncFade = () => {
    const el = plain() ?? field.current?.closest(".cm-scroller");
    if (el) setFade(fieldFade(el.scrollTop, el.scrollHeight, el.clientHeight));
  };

  const followCaret = () => {
    const el = plain();
    if (!el || el.scrollHeight <= el.clientHeight) return;
    if (el.selectionStart === el.value.length && el.selectionStart === el.selectionEnd) {
      el.scrollTop = el.scrollHeight;
    }
  };

  const fit = () => {
    const el = plain();
    if (!el || !gauge.current) return;
    const text = { value: el.value, width: el.clientWidth };
    el.style.height = `${measuredFieldHeight(gauge.current, text, MIN_HEIGHT, MAX_HEIGHT)}px`;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: measure on every draft change
  useLayoutEffect(() => {
    if (Field) return;
    fit();
    followCaret();
    syncFade();
    const frame = requestAnimationFrame(() => {
      followCaret();
      syncFade();
    });
    return () => cancelAnimationFrame(frame);
  }, [value, Field]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the field is a ref
  useEffect(() => {
    if (!box.current) return;
    return observeSize(box.current, () => {
      fit();
      syncFade();
    });
  }, []);

  return (
    <div
      ref={box}
      className={cx("rc-field-fade relative text-body text-fg leading-relaxed", Field && "-mx-1")}
      style={
        {
          "--rc-fade-top": fade === "top" || fade === "both" ? `${FIELD_FADE}px` : "0px",
          "--rc-fade-bottom": fade === "bottom" || fade === "both" ? `${FIELD_FADE}px` : "0px",
        } as React.CSSProperties
      }
      onKeyDownCapture={onKeyDown}
      onPasteCapture={onPaste}
      onBlur={onBlur}
      onScrollCapture={syncFade}
    >
      {Field ? (
        <Field
          field={field}
          draftKey={draftKey}
          value={value}
          mentions={mentions}
          readOnly={readOnly}
          placeholder={placeholder}
          describedBy={describedBy}
          minHeight={MIN_HEIGHT}
          maxHeight={MAX_HEIGHT}
          resume={resume}
          onChange={onChange}
          onSelect={onSelect}
          onLayout={syncFade}
        />
      ) : (
        <>
          <textarea
            ref={gauge}
            aria-hidden
            tabIndex={-1}
            readOnly
            rows={1}
            className="pointer-events-none invisible absolute top-0 left-0 block resize-none overflow-hidden py-1.5 text-body leading-relaxed"
            style={{ height: 0, width: 0 }}
          />
          <textarea
            ref={attachPlain}
            value={value}
            onChange={(e) => onChange(e.target.value, e.target.selectionStart, e.target.selectionEnd)}
            onFocus={(e) => onSelect(e.currentTarget.selectionStart, e.currentTarget.selectionEnd)}
            onSelect={(e) => {
              onSelect(e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
              followCaret();
            }}
            rows={1}
            placeholder={placeholder}
            aria-label="Message"
            data-focus-default
            data-rc-field=""
            aria-describedby={describedBy}
            readOnly={readOnly}
            {...noTextHelpers}
            className="relative block w-full resize-none bg-transparent py-1.5 text-body leading-relaxed outline-none transition-[height] duration-150 ease-snappy placeholder:text-fg-muted placeholder:indent-1"
          />
        </>
      )}
    </div>
  );
}
