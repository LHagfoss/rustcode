import mountains from "../assets/sidebar-mountains.webp";
import { PREF, usePref } from "../state/sidebarPrefs";
export function useSidebarBanner(settingsOpen: boolean) {
  const [bannerMode] = usePref<string>(PREF.banner, "default");
  const [picture] = usePref(PREF.bannerImage, "");
  return settingsOpen || bannerMode === "off"
    ? null
    : bannerMode === "custom" && typeof picture === "string" && picture.startsWith("data:image/jpeg;base64,")
      ? picture
      : mountains;
}
export function SidebarBackdrop({ src }: { src: string }) {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 h-16"
      style={{ maskImage: "linear-gradient(to bottom, black 75%, transparent)" }}
    >
      <img alt="" src={src} aria-hidden className="h-full w-full object-cover" />
      <span
        className="absolute inset-0"
        style={{
          background:
            src === mountains
              ? "linear-gradient(110deg, var(--rc-knob-fg), transparent)"
              : "var(--rc-knob-fg)",
          opacity: src === mountains ? 0.72 : 0.63,
        }}
      />
    </div>
  );
}
