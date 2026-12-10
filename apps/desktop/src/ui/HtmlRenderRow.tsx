import { lazy, memo, Suspense } from "react";

const SmartUIView = lazy(() => import("./SmartUIView").then((m) => ({ default: m.SmartUIView })));

/** The page an `html_render` call shows, in place of the call's row (docs/smart-ui.md). */
export const HtmlRenderRow = memo(function HtmlRenderRow({
  source,
  threadId,
}: {
  source: string;
  threadId?: string;
}) {
  return (
    <Suspense fallback={null}>
      <SmartUIView source={source} complete streaming={false} threadId={threadId} />
    </Suspense>
  );
});
