import { lazy, Suspense, useMemo } from "react";
import { splitReply } from "../smartui/splitReply";
import { useModels } from "../state/models";
import { useApp } from "../state/store";
import { ChevronRight } from "./icons";
import { Markdown } from "./Markdown";

const ModelView = lazy(() => import("./ModelView"));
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
    <div
      className={
        segments.some((s) => s.kind === "details")
          ? "flex selectable flex-col gap-2"
          : "flex selectable flex-col gap-5"
      }
    >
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
        ) : segment.kind === "details" ? (
          <details key={i} className="group/details min-w-0 text-callout text-fg-muted">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden rounded-sm font-medium leading-chat hover:text-fg wrap-anywhere">
              <ChevronRight size={12} aria-hidden className="shrink-0 group-open/details:rotate-90" />
              {segment.summary}
            </summary>
            <div className="mt-1.5 ml-1 border-border border-l pl-3">
              <Markdown text={segment.text} className={className} />
            </div>
          </details>
        ) : segment.kind === "model" ? (
          segment.complete && (
            <Suspense key={segment.source + i} fallback={null}>
              <ModelView source={segment.source} threadId={id} />
            </Suspense>
          )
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

const InlineModel = lazy(() => import("./ModelView").then((m) => ({ default: m.InlineModel })));

export function LiveModel({ threadId }: { threadId: string }) {
  const turn = useApp((s) => s.threads[threadId]?.turn?.startedAt);
  const visible = useModels((s) => {
    const view = s.threads.get(threadId);
    return view?.inline && view.turn === turn;
  });
  if (!visible) return null;
  return (
    <Suspense fallback={null}>
      <InlineModel threadId={threadId} />
    </Suspense>
  );
}
