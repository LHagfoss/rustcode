/** The waits between attempts at a dropped hub socket; the last one repeats. */
export const HUB_LINK_WAITS_MS = [1_000, 2_000, 5_000, 10_000, 15_000];

async function waitMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Keep restarting a dropped hub link until `stillWanted` turns false (the socket opened again, the
 * machine was removed) or the returned function is called. `restart` settles when the socket opened
 * or closed again, so this loop never polls: it waits out a backoff between attempts. `onDone` runs
 * once the loop is over, however it ended, so the caller can drop what it kept for it.
 */
export function startHubLinkRetry(options: {
  restart: () => Promise<void>;
  stillWanted: () => boolean;
  wait?: (ms: number) => Promise<void>;
  onDone?: () => void;
}): () => void {
  const wait = options.wait ?? waitMs;
  let stopped = false;
  const wanted = () => !stopped && options.stillWanted();
  void (async () => {
    let attempt = 0;
    try {
      while (wanted()) {
        await options.restart().catch(() => undefined);
        if (!wanted()) return;
        await wait(HUB_LINK_WAITS_MS[Math.min(attempt, HUB_LINK_WAITS_MS.length - 1)] ?? 15_000);
        attempt += 1;
      }
    } finally {
      options.onDone?.();
    }
  })();
  return () => {
    stopped = true;
  };
}
