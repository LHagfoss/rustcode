import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NeedsYouCount } from "./DashboardWidgets";

test("Needs you shows the project count before the inbox total", () => {
  const html = renderToStaticMarkup(<NeedsYouCount count={2} total={3} />);
  expect(
    html
      .replace(/<[^>]+>/g, " ")
      .trim()
      .replace(/\s+/g, " "),
  ).toBe("2 of 3");
});
