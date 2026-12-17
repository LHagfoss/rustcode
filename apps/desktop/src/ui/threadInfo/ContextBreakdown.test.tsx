import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextBreakdown, contextCategories } from "./ContextBreakdown";

test("context details require reported usage and preserve the engine's category order", () => {
  expect(contextCategories()).toEqual([]);
  const categories = contextCategories({
    categories: [
      { name: "Messages", tokens: 10, items: [{ name: "First request" }] },
      { name: "Tools", tokens: 0 },
      { name: "System", tokens: 30 },
    ],
  });
  const html = renderToStaticMarkup(<ContextBreakdown categories={categories} />);
  expect(html).toContain("width:25%");
  expect(html).toContain("width:75%");
  expect(html).not.toContain("Tools");
  expect(html).not.toContain("First request");
  expect(html).toContain('aria-expanded="false"');
  expect(html.indexOf("Messages")).toBeLessThan(html.indexOf("System"));
  expect(html.match(/<button/g)).toHaveLength(1);
});
