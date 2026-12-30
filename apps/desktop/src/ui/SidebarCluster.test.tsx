import { describe, expect, test } from "bun:test";
import { DropdownMenu, Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { FolderHeading, LooseThreads } from "./FolderControls";
import FolderMenuItems from "./FolderMenu";
import { SidebarCluster } from "./MainHeader";
import { SidebarTitlebar, ThreadsHeading } from "./SidebarTitlebar";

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

describe("sidebar navigation", () => {
  test("keeps the toggle and honors the search toolbar preference", () => {
    for (const toolbar of [true, false]) {
      const html = renderToStaticMarkup(
        <Tooltip.Provider>
          <SidebarTitlebar hidden={false} toolbar={toolbar} />
        </Tooltip.Provider>,
      );
      expect(html).toContain('aria-label="Settings"');
      expect(html.indexOf('aria-label="Hide sidebar"')).toBeGreaterThan(
        html.indexOf('aria-label="Settings"'),
      );
      if (toolbar)
        expect(html.indexOf('aria-label="Search threads"')).toBeLessThan(
          html.indexOf('aria-label="Settings"'),
        );
      expect(html.includes('aria-label="Search threads"')).toBe(toolbar);
      expect(html).not.toContain("RustCode");
    }
  });

  test("offers sort and filter once beside Threads with or without folders", () => {
    const counts = { hidden: { working: 1, needs: 0, finished: 0 }, items: [{ id: "thread", cwd: "/repo" }] };
    const loose = (key: string) => (
      <LooseThreads
        mixed
        group={{ key, label: key, ...counts, hidden: key === "unassigned" ? counts.hidden : undefined }}
      >
        Thread
      </LooseThreads>
    );
    for (const heading of [<ThreadsHeading key="flat" group={counts} />, loose("unassigned")]) {
      const html = renderToStaticMarkup(
        <Tooltip.Provider>
          {loose("loose-pinned")}
          <FolderHeading />
          {heading}
        </Tooltip.Provider>,
      );
      expect(html.match(/aria-label="1 thread is working"/g)).toHaveLength(1);
      expect(html.match(/tabular-nums">1</g)).toHaveLength(2);
      for (const label of ["Sort threads", "Filter threads", "New thread"]) {
        expect(html.split(`aria-label="${label}"`)).toHaveLength(2);
        expect(html.indexOf(`aria-label="${label}"`)).toBeGreaterThan(html.lastIndexOf("Threads"));
      }
    }
  });
});

test("empty folders can settle or snooze without offering selection", () => {
  const menu = (ids: string[]) =>
    renderToStaticMarkup(
      <DropdownMenu.Root>
        <DropdownMenu.Content forceMount>
          <FolderMenuItems
            Menu={DropdownMenu}
            group={{
              key: "launch",
              label: "Launch",
              items: ids.map((id) => ({ id, cwd: "/app", updatedAt: 1 })),
            }}
            onPickThreads={() => {}}
          />
        </DropdownMenu.Content>
      </DropdownMenu.Root>,
    );
  expect(menu(["a", "b"])).toContain("Settle folder");
  expect(menu(["a"])).toContain("Select threads");
  expect(menu([])).toContain("Settle folder");
  expect(menu([])).toContain("Snooze folder");
  expect(menu([])).not.toContain("Select threads");
});
