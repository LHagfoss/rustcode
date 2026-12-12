import { expect, test } from "bun:test";
import { ArrowDown01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArrowUpCircle, Check, ChevronDown, iconPaths } from "./icons";
import { CircleArrowUp } from "./iconsExtra";

test("icons draw the same SVG the icon library draws", () => {
  const library = (icon: typeof Tick02Icon, name: string, strokeWidth = 1.85, size = 24) =>
    renderToStaticMarkup(
      <HugeiconsIcon icon={icon} strokeWidth={strokeWidth} size={size} aria-hidden="true" data-icon={name} />,
    );
  expect(renderToStaticMarkup(<Check />)).toBe(library(Tick02Icon, "Check"));
  expect(renderToStaticMarkup(<ChevronDown size={14} />)).toBe(
    library(ArrowDown01Icon, "ChevronDown", 1.85, 14),
  );
});

test("an icon's paths are built once per stroke width", () => {
  expect(iconPaths(Tick02Icon, 1.85)).toBe(iconPaths(Tick02Icon, 1.85));
  expect(iconPaths(Tick02Icon, 2)).not.toBe(iconPaths(Tick02Icon, 1.85));
});

test("both icon modules share the circled arrow and respect weight overrides", () => {
  for (const Icon of [ArrowUpCircle, CircleArrowUp]) {
    expect(renderToStaticMarkup(<Icon />)).toContain('stroke-width="1.85"');
    expect(renderToStaticMarkup(<Icon strokeWidth={2} />)).toContain('stroke-width="2"');
  }
});
