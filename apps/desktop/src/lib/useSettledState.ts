import { useCallback, useRef, useState } from "react";

/**
 * `useState` whose setter does nothing when given the value it last set (by `same`). React's own
 * check skips such an update only while the component has no other update pending; during a
 * streamed reply it always has one, so each repeated value cost a render and a commit.
 */
export function useSettledState<T>(
  initial: T,
  same: (a: T, b: T) => boolean = Object.is,
): [T, (next: T) => void] {
  const [value, setValue] = useState(initial);
  const last = useRef(initial);
  const set = useCallback(
    (next: T) => {
      if (same(last.current, next)) return;
      last.current = next;
      setValue(next);
    },
    [same],
  );
  return [value, set];
}
