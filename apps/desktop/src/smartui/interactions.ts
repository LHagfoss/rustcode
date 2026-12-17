export const INTERACTION_CSS = `
.rc-sources > summary { max-width: 100%; }
.rc-sources:not([open]) > summary[data-sites]::after {
  content: attr(data-sites); overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  font-size: var(--rc-text-size-xs); color: var(--rc-muted); font-weight: 400;
}
.rc-rewrite ins, .rc-rewrite del {
  padding: 0 .2em; border-radius: .25em; background: color-mix(in srgb, currentColor 12%, transparent);
}
.rc-rewrite ins { color: var(--rc-success); text-decoration: none; }
.rc-rewrite del { color: var(--rc-danger); }
.rc-rewrite[data-preview] del { display: none; }
.rc-rewrite[data-preview] ins { color: inherit; background: none; padding: 0; }
.rc-rewrite > button.rc-preview { margin-inline-start: 8px; padding: 1px 6px; font-size: var(--rc-text-size-xs); }
.rc-scrub { display: inline-block; cursor: ew-resize; touch-action: pan-y; user-select: none; }
.rc-scrub::after { content: "↔"; color: var(--rc-muted); padding-inline: 5px; }
.rc-scrub:hover::after { color: var(--rc-accent); }
`;

export const INTERACTION_SCRIPT = `
  const rcInteractions = () => {
    for (const edit of document.querySelectorAll(".rc-rewrite")) {
      if (!edit.querySelector("ins, del") || edit.querySelector(":scope > .rc-preview")) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "rc-preview";
      button.textContent = "Preview";
      button.onclick = (event) => {
        event.stopPropagation();
        button.textContent = edit.toggleAttribute("data-preview") ? "Show changes" : "Preview";
      };
      edit.append(button);
    }
    for (const input of document.querySelectorAll("label.rc-field > input[type=number]")) {
      const label = input.previousElementSibling;
      if (!label?.matches("span:not(.rc-scrub)") || label.children.length || input.step === "any" ||
          input.disabled || input.readOnly) continue;
      label.classList.add("rc-scrub");
      label.title = "Drag left or right to adjust";
      label.onpointerdown = (event) => {
        if (!event.isPrimary || event.button !== 0 || input.matches(":disabled, [readonly]") ||
            input.step === "any" || label.onpointermove) return;
        const start = input.value;
        const id = event.pointerId;
        let steps = 0;
        label.setPointerCapture(id);
        const notify = (type) => input.dispatchEvent(new Event(type, { bubbles: true }));
        label.onpointermove = (move) => {
          if (move.pointerId !== id || !label.hasPointerCapture(id)) return;
          const next = Math.trunc((move.clientX - event.clientX) / 8);
          if (next === steps || input.step === "any" || input.matches(":disabled, [readonly]")) return;
          const previous = input.value;
          input.value = start;
          if (next) input.stepUp(next);
          steps = next;
          if (input.value !== previous) notify("input");
        };
        label.onpointercancel = (cancel) => {
          if (cancel.pointerId !== id || input.value === start) return;
          input.value = start;
          notify("input");
        };
        label.onlostpointercapture = (end) => {
          if (end.pointerId !== id) return;
          label.onpointermove = label.onpointercancel = label.onlostpointercapture = null;
          if (input.value !== start) notify("change");
        };
      };
    }
  };
`;
