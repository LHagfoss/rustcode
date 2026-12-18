import { type ComponentProps, lazy, Suspense } from "react";

const Items = lazy(() => import("./SidebarThreadMenu").then((m) => ({ default: m.ThreadMenuItems })));

export function ThreadMenuItems(props: ComponentProps<typeof Items>) {
  return (
    <Suspense fallback={null}>
      <Items {...props} />
    </Suspense>
  );
}
