import { type ComponentProps, lazy, Suspense } from "react";

let ready: typeof import("./SidebarThreadMenu").ThreadMenuItems | undefined;

export async function loadThreadMenu() {
  const { ThreadMenuItems } = await import("./SidebarThreadMenu");
  ready = ThreadMenuItems;
  return { default: ThreadMenuItems };
}

const Items = lazy(loadThreadMenu);

export function ThreadMenuItems(props: ComponentProps<typeof Items>) {
  const Loaded = ready;
  if (Loaded) return <Loaded {...props} />;
  return (
    <Suspense fallback={<div className="px-2 py-1 text-fg-muted">Loading…</div>}>
      <Items {...props} />
    </Suspense>
  );
}
