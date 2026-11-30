import {
  BookOpen01Icon,
  Brain02Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Download01Icon,
  Edit02Icon,
  Message01Icon,
  Search01Icon,
  ToolsIcon,
} from "@hugeicons/core-free-icons";

const glyphs = {
  book: BookOpen01Icon,
  brain: Brain02Icon,
  check: CheckmarkCircle02Icon,
  display: ComputerIcon,
  download: Download01Icon,
  edit: Edit02Icon,
  message: Message01Icon,
  search: Search01Icon,
  tools: ToolsIcon,
};

export const mermaidIcons = {
  prefix: "rc",
  width: 24,
  height: 24,
  icons: Object.fromEntries(
    Object.entries(glyphs).map(([name, glyph]) => {
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("fill", "none");
      group.setAttribute("stroke", "currentColor");
      group.setAttribute("stroke-width", "1.5");
      for (const [tag, attributes] of glyph) {
        const element = document.createElementNS(group.namespaceURI, tag);
        for (const [key, value] of Object.entries(attributes)) {
          if (key === "key") continue;
          const attribute = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
          element.setAttribute(attribute, String(value));
        }
        group.append(element);
      }
      return [name, { body: group.outerHTML }];
    }),
  ),
};
