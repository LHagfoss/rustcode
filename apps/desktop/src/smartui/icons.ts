import { GITHUB_REF_URL } from "../lib/links";

const CHIP_ICON_STYLE = [
  "display: block",
  "position: static",
  "width: 12px",
  "height: 12px",
  "min-width: 0",
  "min-height: 0",
  "max-width: none",
  "max-height: none",
  "flex: none",
  "align-self: center",
  "margin: 0",
  "padding: 0",
]
  .map((rule) => `${rule} !important`)
  .join("; ");

const ICON_VIEW_BOXES = [12, 14, 15, 16, 18, 20, 24]
  .map((size) => `[viewBox="0 0 ${size} ${size}"]`)
  .join(", ");

const UNSIZED_ICON = `svg:is(${ICON_VIEW_BOXES}):not([width], [height], [style*="width"], [style*="height"], :has(text))`;

const TEXT_PARENT =
  "td, th, li, dt, dd, p, a, button, summary, label, b, strong, em, small, h1, h2, h3, h4, " +
  ".rc-item, .rc-row, .rc-badge, .rc-chip, .rc-label, .rc-title, .rc-step, .rc-callout";

/**
 * Sizes for the icons the kit draws, and a text-sized default for an author's unsized icon.
 * Both page types need it: a full HTML document has the runtime but not `BASE_CSS`. The
 * default has no specificity, so any size the author sets wins, and it only matches an icon
 * grid's viewBox in text or beside other content: a chart or a lone drawing keeps its size.
 */
export const ICON_CSS = `
a.rc-github-chip { display: inline-flex; align-items: center; gap: 4px; vertical-align: middle;
  max-width: 100%; padding: 0 5px; border-radius: 999px; color: var(--rc-text);
  background: var(--rc-surface); box-shadow: inset 0 0 0 1px var(--rc-separator);
  font-size: var(--rc-text-size-sm); text-decoration: none; }
a.rc-github-chip:hover { text-decoration: underline; }
.rc-github-chip > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-spark { display: inline-block; width: 64px; height: 20px; color: var(--rc-tint, var(--rc-accent)); vertical-align: middle; }
.rc-spark > svg { display: block; width: 100%; height: 100%; overflow: visible; }
.rc-spark-line { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round;
  vector-effect: non-scaling-stroke; }
.rc-spark-area { fill: currentColor; opacity: 0.14; }
:where(:is(${TEXT_PARENT}) > ${UNSIZED_ICON}, :is(div, span) > ${UNSIZED_ICON}:not(:only-child)) {
  width: 1em; flex: none; vertical-align: -0.125em; }
.rc-card > :where(${UNSIZED_ICON}) { flex: none; width: 1em; }
`;

/** Turns a plain-text GitHub link into a chip; a link its author laid out keeps its own children. */
export const GITHUB_CHIP_SCRIPT = `
  const rcGithubChip = (link) => {
    const href = link.getAttribute("href");
    const ref = ${GITHUB_REF_URL}.exec(href);
    const number = Number(ref?.[3]);
    if (!ref || !Number.isSafeInteger(number) || number <= 0) return;
    if (link.firstElementChild || /flex|grid/.test(getComputedStyle(link).display)) return;
    const pull = ref[2].toLowerCase() === "pull";
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "12");
    icon.setAttribute("height", "12");
    icon.setAttribute("style", "${CHIP_ICON_STYLE}");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.innerHTML = pull
      ? '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v6m7-9h2a3 3 0 0 1 3 3v6"/>'
      : '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/>';
    const label = document.createElement("span");
    if (!link.textContent.trim() || link.textContent.trim() === href) {
      label.textContent = (pull ? "PR #" : "Issue #") + number;
    } else {
      label.append(...link.childNodes);
    }
    if (!link.hasAttribute("title")) link.title = href;
    link.replaceChildren(icon, label);
    link.classList.add("rc-github-chip");
  };
`;
