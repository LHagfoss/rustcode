import { lazy, Suspense } from "react";
import { useUpdates } from "../state/updates";
import { SidebarUpdateButton } from "./SidebarUpdateButton";

const WhatsNewCard = lazy(() => import("./WhatsNewCard").then((m) => ({ default: m.WhatsNewCard })));

export function SidebarFooter() {
  const release = useUpdates((s) => (s.whatsNew?.requested ? null : s.whatsNew));
  return (
    <>
      {release && (
        <Suspense fallback={null}>
          <WhatsNewCard release={release} />
        </Suspense>
      )}
      <SidebarUpdateButton />
    </>
  );
}
