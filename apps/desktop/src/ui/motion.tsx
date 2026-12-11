import { AnimatePresence, LayoutGroup, LazyMotion, MotionConfig, type Transition } from "motion/react";
import * as m from "motion/react-m";
import type { ReactNode } from "react";
import { cx } from "./primitives";

const loadDomAnimation = () => import("motion/react").then((mod) => mod.domAnimation);
const loadDomMax = () => import("motion/react").then((mod) => mod.domMax);

/** Crisp, zero-wobble spring for shared-element highlights, tabs, and selection pills. */
export const SPRING_SNAPPY: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.8,
};

/** Near-instant spring for a highlight that follows the pointer across a list. */
export const SPRING_POINTER: Transition = {
  type: "spring",
  stiffness: 1400,
  damping: 52,
  mass: 0.5,
};

/** Smooth spring for card morphs, layout shifts, and Kanban card travel. */
export const SPRING_MORPH: Transition = {
  type: "spring",
  stiffness: 420,
  damping: 34,
  mass: 0.9,
};

/** Fast micro-interaction spring for icon swaps and badges. */
export const SPRING_MICRO: Transition = {
  type: "spring",
  stiffness: 600,
  damping: 32,
  mass: 0.6,
};

/**
 * Root motion provider using `LazyMotion` with async `domAnimation` features by
 * default, opting into `domMax` only when `layout` is set for `layoutId` shared
 * elements, plus system-wide reduced-motion support.
 */
export function MotionRoot({ children, layout = false }: { children: ReactNode; layout?: boolean }) {
  return (
    <MotionConfig reducedMotion="user" transition={SPRING_SNAPPY}>
      <LazyMotion features={layout ? loadDomMax : loadDomAnimation} strict>
        {children}
      </LazyMotion>
    </MotionConfig>
  );
}

/**
 * Shared-element spring pill that glides smoothly between active items in a
 * `LayoutGroup` (nav rails, tab strips, command palette selection).
 */
export function SpringHighlight({
  layoutId,
  className,
  testId,
  transition = SPRING_SNAPPY,
}: {
  layoutId: string;
  className?: string;
  testId?: string;
  transition?: Transition;
}) {
  return (
    <m.span
      layoutId={layoutId}
      aria-hidden
      data-testid={testId}
      transition={transition}
      className={cx("pointer-events-none absolute inset-0", className)}
    />
  );
}

/**
 * Smooth height and opacity disclosure using `AnimatePresence` and spring timing.
 * Collapses cleanly without clipping open popovers once settled.
 */
export function MorphDisclosure({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={SPRING_MORPH}
          className={cx("overflow-hidden", className)}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

/**
 * Spring-animated icon crossfade for tactile control feedback (e.g. Copy -> Check, Star toggle).
 */
export function AnimatedIconSwap({
  activeKey,
  children,
  className,
}: {
  activeKey: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={cx("relative inline-flex items-center justify-center", className)}>
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={activeKey}
          initial={{ opacity: 0, scale: 0.6 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.6 }}
          transition={SPRING_MICRO}
          className="inline-flex items-center justify-center"
        >
          {children}
        </m.span>
      </AnimatePresence>
    </span>
  );
}

export { AnimatePresence, LayoutGroup, m };
