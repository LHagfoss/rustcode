import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("rustcode.sidebar.projectFolders", "true"));
});

test("carries the open group past a neighbor by its leading edge", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1"] },
        { key: "folder-b", label: "Website", ids: ["mock-thread-claude"] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.goto("/");
  const group = page.locator('[data-project-id="folder-a"]');
  const row = group.locator('[data-row-id="mock-thread-1"]');
  const handle = group.locator("[data-project-handle]");
  const first = page.locator('[data-project-id^="folder-"]').first();
  await expect(row).toBeVisible();
  for (const cancel of [true, false]) {
    await handle.hover();
    const box = (await handle.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y - 12);
    expect((await handle.boundingBox())!.y).toBeCloseTo(box.y, 0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 1.9);
    await expect(row).toBeVisible();
    await expect(handle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(async () => (await row.boundingBox())!.y).toBeGreaterThan(box.y + box.height * 2);
    const preview = page.locator("[data-drop-preview][data-gap]");
    await expect(preview).toBeVisible();
    const slot = (await preview.boundingBox())!;
    expect(slot.height).toBeCloseTo((await group.boundingBox())!.height, 0);
    await expect.poll(async () => (await group.boundingBox())!.y).toBeCloseTo(slot.y, 0);
    if (cancel) {
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-drop-preview]")).toBeHidden();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    }
    await page.mouse.up();
    await expect(handle).toHaveAttribute("aria-expanded", "true");
    await expect(row).toBeVisible();
    await expect(first).toHaveAttribute("data-project-id", cancel ? "folder-a" : "folder-b");
    await expect(page.locator("[data-drop-preview]")).toBeHidden();
  }
});

test("previews a settled thread inside a folder, cancels cleanly, then restores and files it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("rustcode.sidebar.threadFolders")) return;
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1", "mock-thread-claude"] },
        { key: "unassigned", label: "Unassigned", ids: [] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.settleAfterDays", "1");
    localStorage.setItem("rustcode.sidebar.settledOpen", "true");
    localStorage.setItem("rustcode.sidebar.rows", JSON.stringify("compact"));
  });
  await page.goto("/");
  const folder = page.locator('[data-project-id="folder-a"]');
  const settled = page.locator('[data-shelf="settled"]');
  const row = page.locator('[data-row-id="mock-thread-3"]');
  const peer = folder.locator('[data-row-id="mock-thread-claude"]');
  await row.click();
  await page.getByRole("button", { name: "Back to threads" }).click();
  await expect(peer).toBeVisible();
  await expect(settled.locator('[data-row-id="mock-thread-3"]')).toBeVisible();
  const before = (await peer.boundingBox())!;
  for (const cancel of [true, false]) {
    await row.hover();
    await page.mouse.down();
    await page.mouse.move(before.x + 50, before.y + 5);
    await expect(folder).toHaveAttribute("data-drop-into", "");
    await expect(row).toBeVisible();
    expect(await folder.evaluate((el) => getComputedStyle(el, "::before").boxShadow)).toBe("none");
    const gap = page.locator("[data-drop-preview][data-gap]");
    await expect(gap).toBeVisible();
    const slot = (await gap.boundingBox())!;
    const carried = (await row.boundingBox())!;
    expect(Math.abs(slot.y - before.y)).toBeLessThan(2);
    expect(Math.abs(carried.y - slot.y)).toBeLessThan(2);
    expect(carried.height).toBeCloseTo(slot.height, 0);
    await expect.poll(async () => (await peer.boundingBox())!.y).toBeGreaterThan(before.y + 10);
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(gap).toHaveCount(0);
    await expect(page.locator("[data-drop-preview]")).not.toHaveAttribute("style", /height:/);
    if (cancel) {
      await expect(settled.locator('[data-row-id="mock-thread-3"]')).toBeVisible();
      await expect(folder).not.toHaveAttribute("data-drop-into", "");
    }
  }
  await expect(folder.locator("[data-row-id]").nth(1)).toHaveAttribute("data-row-id", "mock-thread-3");
  await page.reload();
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("rustcode.sidebar.threadFolders") ?? "[]"),
  );
  expect(saved.find((f: { key: string }) => f.key === "folder-a").ids).toEqual([
    "mock-thread-1",
    "mock-thread-3",
    "mock-thread-claude",
  ]);
});

test("moving a thread out of a folder opens a gap between loose threads and keeps their order", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("rustcode.sidebar.threadFolders")) return;
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1"] },
        { key: "folder-b", label: "Empty folder", ids: [] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.rows", JSON.stringify("compact"));
  });
  await page.goto("/");
  const folder = page.locator('[data-project-id="folder-a"]');
  const row = folder.locator('[data-row-id="mock-thread-1"]');
  const loose = page.locator('[data-project-id="unassigned"] [data-row-id]');
  const paired = page.locator('[data-project-id="unassigned"] [data-row-id$="/mock-linux-1"]');
  await expect(row).toBeVisible();
  const website = page.locator('[data-project-id="folder-b"]');
  const header = website.locator("[data-project-handle]");
  const empty = website.getByText("No threads yet");
  await page.getByRole("button", { name: "Show empty folders" }).click();
  await header.click({ modifiers: ["Shift"] });
  await expect(website.locator("[data-fold]")).toHaveCSS("overflow", "visible");
  await expect(paired).toBeVisible();
  await expect(loose.nth(1)).toBeVisible();
  const leadingIds = () =>
    loose.evaluateAll((rows) => rows.slice(0, 3).map((el) => el.getAttribute("data-row-id")));
  const [first, second] = await leadingIds();
  await row.hover();
  const headerY = (await header.boundingBox())!.y;
  const emptyY = (await empty.boundingBox())!.y;
  const peer = (await loose.nth(1).boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(peer.x + 50, peer.y + 5);
  const gap = page.locator("[data-drop-preview][data-gap]");
  await expect(gap).toBeVisible();
  const slot = (await gap.boundingBox())!;
  const carried = (await row.boundingBox())!;
  expect(carried.x).toBeCloseTo(peer.x, 0);
  expect(slot.x).toBeCloseTo(peer.x + 2, 0);
  expect(carried.y).toBeCloseTo(slot.y, 0);
  expect(carried.height).toBeCloseTo(slot.height, 0);
  expect(slot.y + slot.height).toBeLessThanOrEqual(peer.y);
  await expect
    .poll(async () => {
      const previous = (await loose.first().boundingBox())!;
      return previous.y + previous.height;
    })
    .toBeLessThanOrEqual(slot.y);
  const shift = slot.height + 2;
  await expect.poll(async () => (await header.boundingBox())!.y).toBeCloseTo(headerY - shift, 0);
  await expect.poll(async () => (await empty.boundingBox())!.y).toBeCloseTo(emptyY - shift, 0);
  await page.mouse.up();
  await expect(gap).toHaveCount(0);
  await expect(row).toHaveCount(0);
  const expected = [first, "mock-thread-1", second];
  await expect.poll(leadingIds).toEqual(expected);
  await page.reload();
  await expect(paired).toBeVisible();
  await expect.poll(leadingIds).toEqual(expected);
});

test("drops directly into pinned, active and settled sections", async ({ page }) => {
  await page.goto("/");
  const row = page.locator('[data-row-id="mock-thread-attempts"]');
  const first = page.locator('[data-row-id="mock-thread-1"]');
  const active = page.locator('[data-drop-section="threads"]');
  const pinned = page.locator('[data-drop-section="pinned"]');
  const settled = page.locator('[data-shelf="settled"]');
  await expect(row).toBeVisible();
  await first.click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Pin", exact: true }).click();
  await expect(pinned).toBeVisible();
  await row.dragTo(first);
  await expect(pinned.locator("[data-row-id]")).toHaveCount(2);
  await row.dragTo(active.locator('[data-row-id="mock-thread-claude"]'));
  await expect(active.locator('[data-row-id="mock-thread-attempts"]')).toBeVisible();
  await row.dragTo(settled.locator("button").first());
  await expect(row).toBeHidden();
  await settled.locator("button").first().click();
  await expect(settled.locator('[data-row-id="mock-thread-attempts"]')).toBeVisible();
  await row.click();
  await page.getByRole("button", { name: "Back to threads" }).click();
  await row.dragTo(first);
  await expect(pinned.locator('[data-row-id="mock-thread-attempts"]')).toBeVisible();
});

test("opening a loose thread closes folders and keeps manual expansion available", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([{ key: "folder-a", label: "Launch", ids: ["mock-thread-1"], looseBefore: 1 }]),
    );
  });
  await page.goto("/");
  const heading = page.locator("[data-project-handle]").first();
  const loose = page.locator('[data-row-id="mock-thread-claude"]');
  await expect(heading).toBeVisible();
  await expect(loose).toBeVisible();
  expect((await heading.boundingBox())!.y).toBeLessThan((await loose.boundingBox())!.y);
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await loose.click();
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await heading.click();
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-row-id="mock-thread-1"]')).toBeVisible();
});

test("a collapsed folder stays visible through cancellation and filing", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([{ key: "folder-b", label: "Website", ids: ["mock-thread-claude"] }]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.goto("/");
  const folder = page.locator('[data-project-id="folder-b"]');
  const handle = folder.locator("[data-project-handle]");
  const row = page.locator('[data-row-id="mock-thread-1"]');
  const controls = page.locator('[data-project-id="unassigned"] [aria-label="New thread"]').locator("..");
  for (const cancel of [true, false]) {
    await row.hover();
    const box = (await handle.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + 50, box.y + box.height / 2);
    await expect(folder).toHaveAttribute("data-drop-into", "");
    await expect(row).toBeHidden();
    expect(await folder.evaluate((el) => getComputedStyle(el, "::before").boxShadow)).not.toBe("none");
    await expect(page.locator("[data-drop-preview]")).toBeHidden();
    expect((await handle.boundingBox())!.y).toBeCloseTo(box.y, 0);
    const ghost = page.locator("[data-folder-ghost]");
    await expect(ghost).toBeVisible();
    await expect(controls).toHaveCSS("opacity", "0");
    const label = (await ghost.boundingBox())!;
    expect(Math.abs(label.x - (box.x + 50))).toBeLessThanOrEqual(10);
    expect(label.y).toBeGreaterThan(box.y + box.height);
    expect(label.y).toBeLessThanOrEqual(box.y + box.height + 8);
    expect(label.height).toBeLessThanOrEqual(box.height);
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(ghost).toHaveCount(0);
    await expect(controls).toHaveCSS("opacity", "1");
    await expect(folder).not.toHaveAttribute("data-drop-into", "");
    if (cancel) await expect(row).toBeVisible();
  }
  await expect(handle).toHaveAttribute("aria-expanded", "true");
  await handle.click();
  await expect(row).toHaveCount(0);
  await handle.click();
  await expect(folder.locator('[data-row-id="mock-thread-1"]')).toBeVisible();
});

for (const density of ["compact", "detailed"]) {
  test(`${density} folder drops and reorders use the pointer at both ends with multiple picks`, async ({
    page,
  }) => {
    await page.addInitScript((density) => {
      localStorage.setItem("rustcode.sidebar.rows", JSON.stringify(density));
      localStorage.setItem(
        "rustcode.sidebar.threadFolders",
        JSON.stringify([{ key: "folder-a", label: "Launch", ids: ["mock-thread-1", "mock-thread-claude"] }]),
      );
    }, density);
    await page.goto("/");
    const rows = page.locator('[data-project-id="folder-a"] [data-row-id]');
    const row = page.locator('[data-row-id="mock-thread-attempts"]');
    await rows.first().click({ modifiers: ["Meta"] });
    await row.click({ modifiers: ["Meta"] });
    await expect(page.getByText("2 selected", { exact: true })).toBeVisible();

    for (const destination of ["first", "last", "first"]) {
      const first = destination === "first";
      const filing = (await rows.count()) === 2;
      const peer = first ? rows.first() : rows.last();
      await row.hover();
      const source = (await row.boundingBox())!;
      const box = (await peer.boundingBox())!;
      await page.mouse.move(source.x + 50, source.y + (first ? 5 : source.height - 5));
      await page.mouse.down();
      await page.mouse.move(box.x + 50, box.y + box.height / 2 + (first ? -2 : 2));
      if (filing) {
        const gap = page.locator("[data-drop-preview][data-gap]");
        await expect(gap).toBeVisible();
        const slot = (await gap.boundingBox())!;
        expect(box.x).toBe(source.x);
        expect(box.width).toBe(source.width);
        expect(slot.x).toBeCloseTo(box.x + 2, 0);
        expect((await row.boundingBox())!.x).toBeCloseTo(box.x, 0);
        expect(slot.y).toBeCloseTo(box.y, 0);
        expect(slot.height).toBeCloseTo(source.height, 0);
      }
      await page.mouse.up();
      await expect(rows).toHaveCount(3);
      await expect(peer).toHaveAttribute("data-row-id", "mock-thread-attempts");
      await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
    }
  });
}

test("the carried title stays inside the narrow sidebar and clear of both folder names", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("rustcode.sidebarWidth", "246");
    localStorage.setItem("rustcode.sidebar.rows", JSON.stringify("compact"));
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-claude"] },
        { key: "folder-b", label: "Design System Docs", ids: ["mock-thread-attempts"] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-a", "project:folder-b"]));
  });
  await page.goto("/");
  const site = page.locator('[data-project-id="folder-b"] [dir=auto]').first();
  const launch = page.locator('[data-project-id="folder-a"] [data-project-handle]');
  await page.locator('[data-row-id="mock-thread-1"]').hover();
  const box = (await launch.boundingBox())!;
  await page.mouse.down();
  const ghost = page.locator("[data-folder-ghost]");
  for (const x of [box.x + 22, box.x + box.width - 8]) {
    await page.mouse.move(x, box.y + box.height / 2);
    await expect(ghost).toBeVisible();
    const neighbor = (await site.boundingBox())!;
    const preview = (await ghost.boundingBox())!;
    expect(preview.y).toBeGreaterThan(box.y + box.height);
    expect(preview.x).toBeGreaterThan(neighbor.x + neighbor.width);
    expect(preview.x + preview.width).toBeLessThanOrEqual(box.x + box.width);
  }
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("the shifted next folder stays under the pointer through a return and drop", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("rustcode.sidebar.rows", JSON.stringify("compact"));
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-attempts"] },
        { key: "folder-b", label: "Website", ids: ["mock-thread-claude"] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.goto("/");
  const launch = page.locator('[data-project-id="folder-a"]');
  const website = page.locator('[data-project-id="folder-b"]');
  const header = website.locator("[data-project-handle]");
  const divider = page.locator('[data-project-id="unassigned"] > :first-child');
  const row = page.locator('[data-row-id="mock-thread-1"]');
  await row.hover();
  const last = (await launch.locator("[data-row-id]").boundingBox())!;
  const original = (await header.boundingBox())!;
  const source = (await row.boundingBox())!;
  const x = last.x + 50;
  await page.mouse.down();
  for (let pass = 0; pass < 2; pass++) {
    await page.mouse.move(x, last.y + last.height * 0.85, { steps: 6 });
    await expect(launch).toHaveAttribute("data-gap", "");
    await expect
      .poll(async () => (await header.boundingBox())!.y)
      .toBeCloseTo(original.y + source.height + 2, 0);
    const shifted = (await header.boundingBox())!;
    expect((await divider.boundingBox())!.y).toBeGreaterThan(shifted.y + shifted.height);
    const y = shifted.y + shifted.height / 2;
    await page.mouse.move(x, y, { steps: 6 });
    await expect(website).toHaveAttribute("data-drop-into", "");
    await expect(page.locator("[data-folder-ghost]")).toBeVisible();
    await expect(page.locator("[data-drop-preview]")).toBeHidden();
    await page.mouse.move(x + 1, y + 1);
    expect((await header.boundingBox())!.y).toBeCloseTo(shifted.y, 0);
    await expect(website).toHaveAttribute("data-drop-into", "");
  }
  await page.mouse.up();
  await expect(website.locator('[data-row-id="mock-thread-1"]')).toBeVisible();
});

test("returning from loose threads keeps the shifted empty folder under the pointer", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1"] },
        { key: "folder-b", label: "Empty folder", ids: [] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.rows", JSON.stringify("compact"));
  });
  await page.goto("/");
  const folder = page.locator('[data-project-id="folder-a"]');
  const row = folder.locator('[data-row-id="mock-thread-1"]');
  const loose = page.locator('[data-project-id="unassigned"] [data-row-id]');
  const website = page.locator('[data-project-id="folder-b"]');
  const header = website.locator("[data-project-handle]");
  const empty = website.getByText("No threads yet");
  await expect(row).toBeVisible();
  await page.getByRole("button", { name: "Show empty folders" }).click();
  await header.click({ modifiers: ["Shift"] });
  await expect(website.locator("[data-fold]")).toHaveCSS("overflow", "visible");
  await expect(empty).toBeVisible();
  await row.hover();
  const original = (await header.boundingBox())!;
  const source = (await row.boundingBox())!;
  const peer = (await loose.nth(1).boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(peer.x + 50, peer.y + 5, { steps: 10 });
  await expect(page.locator('[data-project-id="unassigned"]')).toHaveAttribute("data-gap", "");
  await expect
    .poll(async () => (await header.boundingBox())!.y)
    .toBeCloseTo(original.y - source.height - 2, 0);
  const shifted = (await header.boundingBox())!;
  const y = shifted.y + shifted.height / 2;
  await page.mouse.move(shifted.x + 50, y, { steps: 14 });
  await expect(website).toHaveAttribute("data-drop-into", "");
  await expect(page.locator("[data-folder-ghost]")).toBeVisible();
  await expect(empty).toBeHidden();
  await page.mouse.move(shifted.x + 51, y + 1);
  expect((await header.boundingBox())!.y).toBeCloseTo(shifted.y, 0);
  await page.mouse.up();
  await expect(website.locator('[data-row-id="mock-thread-1"]')).toBeVisible();
});

test("dragging selected threads across folders moves the selection in sidebar order", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1", "mock-thread-claude"] },
        { key: "folder-b", label: "Website", ids: [] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.goto("/");
  const source = page.locator('[data-project-id="folder-a"] [data-row-id]');
  const target = page.locator('[data-project-id="folder-b"]');
  await source.last().click({ modifiers: ["Meta"] });
  await source.first().click({ modifiers: ["Meta"] });
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await expect(target).toBeHidden();
  for (const cancel of [true, false]) {
    await source.last().hover();
    const box = (await source.last().boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + 20, box.y + 10);
    await target.locator("[data-project-handle]").hover();
    await expect(target).toHaveAttribute("data-drop-into", "");
    if (cancel) {
      await source.first().focus();
      await page.keyboard.press("Escape");
    }
    await page.mouse.up();
    if (cancel) {
      await expect(target).toBeHidden();
      await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
    }
  }
  const moved = target.locator("[data-row-id]");
  await expect(moved).toHaveCount(2);
  await expect(moved.first()).toHaveAttribute("data-row-id", "mock-thread-1");
  await expect(moved.last()).toHaveAttribute("data-row-id", "mock-thread-claude");
  await expect(source).toHaveCount(0);
});

test("collapsing a folder keeps only its open thread", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([{ key: "folder-a", label: "Launch", ids: ["mock-thread-1", "mock-thread-claude"] }]),
    ),
  );
  await page.goto("/");
  const folder = page.locator('[data-project-id="folder-a"]');
  const current = folder.locator('[data-row-id="mock-thread-1"]');
  await current.click();
  await folder.locator("[data-project-handle]").click();
  await expect(folder.locator("[data-row-id]")).toHaveCount(1);
  await expect(current).toBeVisible();
  await folder.locator("[data-project-handle]").click();
  await expect(folder.locator("[data-row-id]")).toHaveCount(2);
});
