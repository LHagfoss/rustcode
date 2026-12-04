import type { AutoAnimateOptions, AutoAnimationPlugin } from "@formkit/auto-animate";
import { type RefObject, useEffect, useRef } from "react";

const DEFAULT_OPTIONS: Partial<AutoAnimateOptions> = {
  duration: 200,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
};

/**
 * Attaches `@formkit/auto-animate` lazily on mount so dynamic lists smoothly animate
 * additions, removals, and reorders without adding weight to the startup bundle.
 * Automatically disables motion when `prefers-reduced-motion: reduce` is active.
 */
export function useAutoAnimate<T extends HTMLElement>(
  options?: Partial<AutoAnimateOptions> | AutoAnimationPlugin,
  targetRef?: RefObject<T | null>,
): RefObject<T | null> {
  const internalRef = useRef<T | null>(null);
  const ref = targetRef ?? internalRef;
  const configRef = useRef(options);
  configRef.current = options;

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }

    let cancelled = false;
    let controller: { disable: () => void; enable: () => void } | undefined;

    void import("@formkit/auto-animate").then(({ default: autoAnimate }) => {
      if (cancelled || !ref.current) return;
      const cfg = configRef.current;
      controller = autoAnimate(ref.current, typeof cfg === "function" ? cfg : { ...DEFAULT_OPTIONS, ...cfg });
    });

    return () => {
      cancelled = true;
      controller?.disable();
    };
  }, [ref]);

  return ref;
}
