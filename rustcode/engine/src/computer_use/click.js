async function checkClick(hovered, needle) {
  if (!hovered) this.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  const end = performance.now() + 2000;
  let previous;
  let reason;
  do {
    if (!this.isConnected) return { reason: "detached" };
    const rect = this.getBoundingClientRect();
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    let hit = document.elementFromPoint(x, y);
    while (!this.contains(hit) && hit?.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(x, y);
      if (!child || hit === child) break;
      hit = child;
    }
    if (!this.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        !rect.width || !rect.height) reason = "hidden";
    else if (this.closest(":disabled, [aria-disabled=true], [inert]")) reason = "disabled";
    else if (!this.contains(hit)) reason = "covered or outside viewport";
    else if (hovered && (hovered.x !== x || hovered.y !== y)) return { reason: "moved on hover" };
    else if (previous && previous.x === x && previous.y === y) {
      if (needle && document.body?.innerText.includes(needle)) {
        return { reason: "expected text already visible" };
      }
      return { x, y };
    }
    else reason = "moving";
    previous = { x, y };
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (performance.now() < end);
  return { reason };
}
