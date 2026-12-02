/**
 * The clock the relative times in the list read from.
 *
 * A minute is enough: the row says `2 min. ago`, not `2 min. 14 s ago`, and a
 * list that re-renders every second would fight the calm of the screen.
 */
import { useEffect, useState } from 'react';

const MINUTE = 60_000;

export function useNow(intervalMs: number = MINUTE): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
