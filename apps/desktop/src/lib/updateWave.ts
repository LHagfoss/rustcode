export function updateWave(): void {
  if (
    document.visibilityState !== "visible" ||
    !document.hasFocus() ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;

  const wave = document.createElement("div");
  wave.setAttribute("aria-hidden", "true");
  wave.className = "pointer-events-none fixed inset-0 overflow-hidden z-50";
  const ring = document.createElement("div");
  const radius = Math.ceil(Math.hypot(window.innerWidth, window.innerHeight));
  const accent = (amount: number) => `color-mix(in srgb, var(--color-accent) ${amount}%, transparent)`;
  Object.assign(ring.style, {
    position: "absolute",
    left: `${32 - radius}px`,
    bottom: `${32 - radius}px`,
    width: `${2 * radius}px`,
    height: `${2 * radius}px`,
    background: `radial-gradient(closest-side, transparent 65%, ${accent(8)} 90%, ${accent(20)} 95%, ${accent(55)} 96%, transparent 96.2%, ${accent(8)} 97%, transparent)`,
  });
  wave.append(ring);
  document.body.append(wave);
  const animation = ring.animate(
    [
      { transform: "scale(0.02)", opacity: 0 },
      { opacity: 1, offset: 0.14 },
      { transform: "scale(1.1)", opacity: 0 },
    ],
    { duration: 720, easing: "cubic-bezier(.2,.55,.3,1)" },
  );
  animation.onfinish = animation.oncancel = () => wave.remove();
}
