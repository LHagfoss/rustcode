import { useEffect, useRef, useState } from "react";

const DWELL_MS = 120;

/**
 * Whether an open thread's footer is out. Resting on the composer's bottom edge opens it, and it
 * stays out until the pointer leaves the whole composer, so the card never drops from under a
 * pointer on its way from the footer to Send.
 */
export function useFooterReveal() {
  const [revealed, setRevealed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    revealed,
    zone: {
      onPointerEnter: () => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setRevealed(true), DWELL_MS);
      },
      onPointerLeave: () => clearTimeout(timer.current),
    },
    hide: () => {
      clearTimeout(timer.current);
      setRevealed(false);
    },
  };
}
