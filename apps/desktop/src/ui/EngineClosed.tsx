import { restartEngine } from "../state/store";
import { Pill } from "./primitives";
export function EngineClosed({ detail }: { detail: string }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl bg-warning/10 p-3 text-callout">
      <span className="min-w-0 flex-1 break-words">Server offline. {detail}</span>
      <Pill size="sm" onClick={() => void restartEngine()}>
        Restart server
      </Pill>
    </div>
  );
}
