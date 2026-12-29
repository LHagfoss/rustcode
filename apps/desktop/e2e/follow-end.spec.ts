import { expect, openThread, test } from "./fixtures";

test("sending multiline messages keeps the reply above the composer", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto("/");
  await openThread(page, "Draft the release notes");
  const log = page.getByRole("log");
  const reply = log.getByText("Ran it on Lars's Linux box.", { exact: false });
  await expect(log).toBeVisible();
  for (let turn = 1; turn <= 4; turn++) {
    await page.getByRole("textbox", { name: "Message", exact: true }).click();
    await page.keyboard.insertText(
      Array.from({ length: 10 }, (_, i) => `Review section ${i + 1} in release ${turn}.`).join("\n"),
    );
    await page.keyboard.press("Enter");
    await expect(reply).toHaveCount(turn);
    await expect(log).toHaveAttribute("aria-busy", "false");
    await expect
      .poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThan(1);
  }
});
