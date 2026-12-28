import {
  AnimatePresence,
  LayoutGroup,
  LazyMotion,
  MotionConfig,
  type Transition,
  useIsPresent,
  useReducedMotion,
} from "motion/react";
import * as m from "motion/react-m";
import type { ComponentProps, ReactNode } from "react";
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

const SWAP_EASE: [number, number, number, number] = [0.23, 1, 0.32, 1];
const SWAP_TRANSITION: Transition = { duration: 0.18, ease: SWAP_EASE };

export const EFFORT_TRANSITION: Transition = { duration: 0.3, ease: [0.22, 1, 0.36, 1] };
const WHEEL_TRANSITION = { duration: 0.5, ease: [0.22, 0.65, 0.25, 1] } satisfies Transition;

function followWheelWidth(grid: HTMLSpanElement | null) {
  const frame = grid?.parentElement;
  if (!grid || !frame) return;
  const observer = new ResizeObserver(([entry]) => {
    if (entry) frame.style.width = `${entry.contentRect.width}px`;
  });
  observer.observe(grid);
  return () => observer.disconnect();
}

function WheelLabel(props: ComponentProps<typeof m.span>) {
  const present = useIsPresent();
  return (
    <span
      ref={present ? followWheelWidth : undefined}
      className="col-start-1 row-start-1 grid w-max justify-self-end"
    >
      <m.span {...props} />
    </span>
  );
}

export function AnimatedSwapText({
  value,
  direction = 1,
  wheel = false,
  transition = wheel ? WHEEL_TRANSITION : SWAP_TRANSITION,
  className,
  textClassName,
}: {
  value: string;
  direction?: number;
  wheel?: boolean;
  transition?: Transition;
  className?: string;
  textClassName?: string;
}) {
  const reduce = useReducedMotion();
  const sign = direction < 0 ? -1 : 1;
  const offset = (dir: number) => {
    if (reduce) return "none";
    return wheel
      ? `perspective(160px) translateY(${dir * 65}%) rotateX(${-dir * 70}deg)`
      : `translateY(${dir * 6}px)`;
  };
  const Label = wheel ? WheelLabel : m.span;
  return (
    <span
      className={cx("relative inline-grid overflow-hidden align-middle", wheel && "grid-cols-1", className)}
      style={
        wheel && !reduce
          ? { transition: `width ${WHEEL_TRANSITION.duration}s cubic-bezier(${WHEEL_TRANSITION.ease})` }
          : undefined
      }
    >
      <AnimatePresence mode={wheel ? "sync" : "popLayout"} initial={false} custom={sign}>
        <Label
          key={value}
          custom={sign}
          variants={{
            enter: (dir: number) => ({
              opacity: 0,
              transform: offset(dir),
            }),
            center: {
              opacity: 1,
              transform: offset(0),
              transitionEnd: { transform: "none" },
            },
            exit: (dir: number) => ({
              opacity: 0,
              transform: offset(-dir),
            }),
          }}
          initial="enter"
          animate="center"
          exit="exit"
          transition={reduce ? (wheel ? { duration: 0 } : SWAP_TRANSITION) : transition}
          className={cx("col-start-1 row-start-1", textClassName)}
        >
          {value}
        </Label>
      </AnimatePresence>
    </span>
  );
}

export function AnimatedSwapIcon({
  activeKey,
  children,
  className,
}: {
  activeKey: string;
  children: ReactNode;
  className?: string;
}) {
  const reduce = useReducedMotion();
  const scaled = reduce ? "scale(1)" : "scale(0.9)";
  return (
    <span className={cx("relative inline-flex shrink-0 items-center justify-center", className)}>
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={activeKey}
          initial={{ opacity: 0, transform: scaled }}
          animate={{ opacity: 1, transform: "scale(1)" }}
          exit={{ opacity: 0, transform: scaled }}
          transition={SWAP_TRANSITION}
          className="inline-flex items-center justify-center"
        >
          {children}
        </m.span>
      </AnimatePresence>
    </span>
  );
}

export { AnimatePresence, LayoutGroup, m };
