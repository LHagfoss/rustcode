export type SweepDirection = "up" | "down" | "left" | "right";

interface Point {
  x: number;
  y: number;
}

const SWEEP_MS = 220;
const SWEEP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
/** A pointer still for this long did not cause the hover: the list scrolled, or a key moved it. */
const STILL_MS = 100;
const DECAY = 0.5;
const HOVERED = ":hover, [data-highlighted]";
/** A menu's trigger keeps its fill while the menu is open, wherever the pointer goes. */
const OPEN = '[data-state="open"]';

/** Opposite directions share an axis, so the one can be played backwards as the other. */
const SWEEPS: Record<
  SweepDirection,
  { toward: string; before: string; after: string; opposite: SweepDirection }
> = {
  right: { toward: "to right", before: "100% 0%", after: "0% 0%", opposite: "left" },
  left: { toward: "to left", before: "0% 0%", after: "100% 0%", opposite: "right" },
  down: { toward: "to bottom", before: "0% 100%", after: "0% 0%", opposite: "up" },
  up: { toward: "to top", before: "0% 0%", after: "0% 100%", opposite: "down" },
};

/**
 * Which way a fill crosses an element: along the side the pointer is quicker to cross, so a wide
 * row answers a diagonal move up or down and not sideways.
 */
export function sweepDirection(
  move: Point,
  size: { width: number; height: number },
): SweepDirection | undefined {
  if (!size.width || !size.height || (!move.x && !move.y)) return undefined;
  if (Math.abs(move.x) / size.width > Math.abs(move.y) / size.height) return move.x > 0 ? "right" : "left";
  return move.y > 0 ? "down" : "up";
}

/**
 * Frames that draw `to` over `from` behind a soft edge travelling in `direction`. They paint the
 * element's own background, so its corners and its text need nothing.
 */
export function sweepFrames(from: string, to: string, direction: SweepDirection): Keyframe[] {
  const { toward, before, after } = SWEEPS[direction];
  const vertical = direction === "up" || direction === "down";
  const fill = {
    backgroundColor: "transparent",
    backgroundImage: `linear-gradient(${toward}, ${to} 40%, ${from} 60%)`,
    backgroundOrigin: "border-box",
    backgroundRepeat: "no-repeat",
    backgroundSize: vertical ? "100% 250%" : "250% 100%",
  };
  return [
    { ...fill, backgroundPosition: before },
    { ...fill, backgroundPosition: after },
  ];
}

function backgroundTransition(el: HTMLElement, pseudo: string): [from: string, to: string] | undefined {
  for (const animation of el.getAnimations({ subtree: pseudo !== "" })) {
    if (!(animation instanceof CSSTransition) || animation.transitionProperty !== "background-color")
      continue;
    const effect = animation.effect;
    if (!(effect instanceof KeyframeEffect) || effect.target !== el) continue;
    if ((effect.pseudoElement ?? "") !== pseudo) continue;
    const [start, end] = effect.getKeyframes();
    const from = start?.backgroundColor;
    const to = end?.backgroundColor;
    if (typeof from === "string" && typeof to === "string") return [from, to];
  }
  return undefined;
}

interface Sweep {
  animation: Animation;
  direction: SweepDirection;
  from: string;
  to: string;
  pseudo: string;
  hovered: boolean;
}

/**
 * Turns every hover's background change into a sweep that travels with the pointer: the fill
 * enters where the pointer did and leaves after it. The stylesheet still decides what is filled and
 * with what; this listens for the colour transition it starts, reads both colours off it and plays
 * them as a sweep. Without it (a key, a scroll, Reduce motion) the plain fade shows.
 *
 * A browser starts no transition on a property a script is animating, so a pointer that crosses an
 * element faster than its sweep is followed by `pointerover` until the sweep ends.
 */
export function installHoverSweep(): () => void {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const running = new Map<HTMLElement, Sweep>();
  const entered = new WeakSet<HTMLElement>();
  let move: Point = { x: 0, y: 0 };
  let last: Point | undefined;
  let movedAt = 0;
  const stop = new AbortController();
  const on = { capture: true, passive: true, signal: stop.signal };

  const track = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.buttons) return;
    if (event.timeStamp - movedAt > STILL_MS) move = { x: 0, y: 0 };
    if (last) {
      move = {
        x: move.x * DECAY + event.clientX - last.x,
        y: move.y * DECAY + event.clientY - last.y,
      };
    }
    last = { x: event.clientX, y: event.clientY };
    movedAt = event.timeStamp;
  };

  const directionOver = (el: HTMLElement) =>
    sweepDirection(move, { width: el.offsetWidth, height: el.offsetHeight });

  const play = (el: HTMLElement, sweep: Omit<Sweep, "animation">) => {
    const animation = el.animate(sweepFrames(sweep.from, sweep.to, sweep.direction), {
      duration: SWEEP_MS,
      easing: SWEEP_EASING,
      pseudoElement: sweep.pseudo || undefined,
    });
    running.set(el, { ...sweep, animation });
    animation.onfinish = () => {
      if (running.get(el)?.animation === animation) running.delete(el);
    };
  };

  const turn = (el: HTMLElement, sweep: Sweep) => {
    const direction = directionOver(el);
    const { from, to, pseudo } = sweep;
    const hovered = !sweep.hovered;
    if (hovered) entered.add(el);
    else entered.delete(el);
    if (direction && SWEEPS[sweep.direction].opposite === direction) {
      sweep.animation.reverse();
      Object.assign(sweep, { direction, hovered, from: to, to: from });
      return;
    }
    sweep.animation.cancel();
    running.delete(el);
    if (direction) play(el, { direction, hovered, pseudo, from: to, to: from });
  };

  const onOver = (event: PointerEvent) => {
    track(event);
    if (!(event.target instanceof Node)) return;
    for (const [el, sweep] of [...running]) {
      if (!el.isConnected) running.delete(el);
      else if (el.contains(event.target) !== sweep.hovered && !el.matches(OPEN)) turn(el, sweep);
    }
  };

  const onPress = () => {
    move = { x: 0, y: 0 };
    for (const { animation } of running.values()) animation.cancel();
    running.clear();
  };

  const onTransition = (event: TransitionEvent) => {
    const el = event.target;
    if (event.propertyName !== "background-color" || !(el instanceof HTMLElement)) return;
    const hovered = el.matches(HOVERED);
    const current = running.get(el);
    if (current?.hovered === hovered) return;
    if (!hovered && !entered.delete(el)) return;
    if (hovered) entered.add(el);
    if (reduced.matches || event.timeStamp - movedAt > STILL_MS) return;
    const direction = directionOver(el);
    if (!direction) return;
    if (current) {
      turn(el, current);
      return;
    }
    const pseudo = event.pseudoElement;
    const colors = backgroundTransition(el, pseudo);
    if (!colors || getComputedStyle(el, pseudo || null).backgroundImage !== "none") return;
    play(el, { direction, hovered, pseudo, from: colors[0], to: colors[1] });
  };

  window.addEventListener("pointermove", track, on);
  window.addEventListener("pointerover", onOver, on);
  window.addEventListener("pointerdown", onPress, on);
  window.addEventListener("pointerup", onPress, on);
  document.addEventListener("transitionrun", onTransition, on);
  return () => {
    onPress();
    stop.abort();
  };
}
