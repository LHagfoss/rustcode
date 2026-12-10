import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarCluster } from "./MainHeader";

function render(): string {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <SidebarCluster />
    </Tooltip.Provider>,
  );
}

describe("the header's standing controls", () => {
  test("offer the sidebar's toggle and Settings, and no second search", () => {
    const html = render();
    expect(html).toContain('aria-label="Show sidebar"');
    expect(html).toContain('aria-label="Settings"');
    expect(html).not.toContain("Search threads");
  });

  test("are two 32px round targets with no capsule around them", () => {
    const html = render();
    expect(html.match(/size-8/g)?.length).toBe(2);
    expect(html.match(/rounded-full/g)?.length).toBe(2);
    expect(html).not.toContain("bg-fill-subtle");
    expect(html).toContain('width="18"');
    expect(html).not.toContain('width="14"');
  });
});
