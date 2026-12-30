import { createContext, lazy, type ReactNode, Suspense, useContext, useState } from "react";
import type { ConnectionQueue } from "../state/connectionQueue";

const ConnectionRequests = lazy(() => import("./ConnectionRequests"));
const ConnectionQueueController = lazy(() => import("../state/connectionQueue"));
const Queue = createContext<ConnectionQueue | null>(null);

export function ConnectionQueueProvider({ children }: { children: ReactNode }) {
  const [queue, publish] = useState<ConnectionQueue | null>(null);
  return (
    <Queue.Provider value={queue}>
      {children}
      <Suspense fallback={null}>
        <ConnectionQueueController publish={publish} />
      </Suspense>
    </Queue.Provider>
  );
}

export function ConnectionQueueSlot() {
  const queue = useContext(Queue);
  if (!queue || (!queue.code && !queue.requests.length)) return null;
  return (
    <Suspense fallback={null}>
      <ConnectionRequests {...queue} />
    </Suspense>
  );
}
