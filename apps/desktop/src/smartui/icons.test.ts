import { describe, expect, test } from "bun:test";
import { GITHUB_CHIP_SCRIPT, ICON_CSS } from "./icons";
import { buildPage, pageTheme } from "./page";

class FakeElement {
  attributes = new Map<string, string>();
  childNodes: unknown[] = [];
  classes: string[] = [];
  classList = { add: (name: string) => this.classes.push(name) };
  innerHTML = "";
  title = "";
  text = "";
  constructor(
    readonly tag: string,
    readonly display = "inline",
  ) {}
  get firstElementChild(): unknown {
    return this.childNodes.find((node) => node instanceof FakeElement) ?? null;
  }
  get textContent(): string {
    return (
      this.text +
      this.childNodes.map((node) => (node instanceof FakeElement ? node.textContent : node)).join("")
    );
  }
  set textContent(value: string) {
    this.text = value;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  append(...nodes: unknown[]) {
    this.childNodes.push(...nodes);
  }
  replaceChildren(...nodes: unknown[]) {
    this.childNodes = nodes;
  }
}

const chip = (display: string, ...children: unknown[]) => {
  const link = new FakeElement("a", display);
  link.setAttribute("href", "https://github.com/LHagfoss/rustcode/pull/5077");
  link.append(...children);
  const doc = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  };
  const run = new Function(
    "document",
    "getComputedStyle",
    "link",
    `${GITHUB_CHIP_SCRIPT}; rcGithubChip(link);`,
  );
  run(doc, (el: FakeElement) => ({ display: el.display }), link);
  return link;
};

describe("icons in a page", () => {
  test("a plain text GitHub link becomes a chip whose icon no author rule can resize", () => {
    const link = chip("inline", "the fix");
    expect(link.classes).toEqual(["rc-github-chip"]);
    const [icon, label] = link.childNodes as FakeElement[];
    expect(label!.textContent).toBe("the fix");
    expect(icon!.getAttribute("width")).toBe("12");
    const style = icon!.getAttribute("style") ?? "";
    for (const rule of ["width: 12px", "height: 12px", "min-width: 0", "flex: none", "align-self: center"]) {
      expect(style).toContain(`${rule} !important`);
    }
  });

  test("a GitHub link laid out by its author keeps its children", () => {
    const spans = [new FakeElement("span"), new FakeElement("span")];
    const card = chip("block", ...spans);
    expect(card.childNodes).toEqual(spans);
    expect(card.classes).toEqual([]);
    for (const display of ["flex", "inline-flex", "grid"]) {
      expect(chip(display, "List machines").childNodes).toEqual(["List machines"]);
    }
  });

  test("a full HTML document and a fragment both carry the icon sizes", () => {
    const theme = pageTheme("dark", () => "#000");
    for (const source of ["<!doctype html><html><body><p>x</p></body></html>", "<p>x</p>"]) {
      const page = buildPage(source, "tok", theme);
      expect(page.includes(ICON_CSS)).toBe(true);
      expect(page).toContain("a.rc-github-chip {");
      expect(page).toContain(".rc-spark > svg {");
      expect(page).toContain("rcGithubChip(link)");
      if (page.includes(".rc-card > * {")) {
        expect(page.indexOf(".rc-card > :where(")).toBeGreaterThan(page.indexOf(".rc-card > * {"));
      }
    }
  });
});
