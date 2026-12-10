import { lazy, Suspense, useMemo } from "react";
import { splitReply } from "../smartui/splitReply";
import { useApp } from "../state/store";
import { Markdown } from "./Markdown";

const SmartUIView = lazy(() => import("./SmartUIView").then((m) => ({ default: m.SmartUIView })));
const VizView = lazy(() => import("./Viz").then((m) => ({ default: m.VizView })));

/**
 * A reply drawn wherever one appears: its prose as Markdown and its `rustcode-ui` and
 * `rustcode-viz` blocks as the views they are, so no surface comes out as raw source.
 */
export function ReplySegments({
  text,
  className,
  streaming = false,
  threadId,
  reveal,
  revealKey,
}: {
  text: string;
  className?: string;
  streaming?: boolean;
  threadId?: string;
  reveal?: boolean;
  revealKey?: string;
}) {
  const segments = useMemo(() => splitReply(text, !streaming), [text, streaming]);
  const selected = useApp((s) => s.selectedId);
  const id = threadId ?? selected ?? undefined;
  const [only] = segments;
  if (segments.length === 1 && only?.kind === "markdown")
    return (
      <Markdown
        text={only.text}
        className={className}
        streaming={streaming}
        reveal={reveal}
        revealKey={revealKey}
      />
    );
  return (
    <div className="flex selectable flex-col gap-5">
      {segments.map((segment, i) =>
        segment.kind === "markdown" ? (
          <Markdown
            key={i}
            text={segment.text}
            className={className}
            streaming={streaming && i === segments.length - 1}
            reveal={reveal}
            revealKey={revealKey && `${revealKey}:${i}`}
          />
        ) : segment.kind === "ui" ? (
          <Suspense key={`ui${segment.index}`} fallback={null}>
            <SmartUIView
              source={segment.source}
              complete={segment.complete}
              streaming={streaming}
              threadId={id}
            />
          </Suspense>
        ) : (
          <Suspense key={`viz${segment.index}`} fallback={null}>
            <VizView source={segment.source} complete={segment.complete} />
          </Suspense>
        ),
      )}
    </div>
  );
}
