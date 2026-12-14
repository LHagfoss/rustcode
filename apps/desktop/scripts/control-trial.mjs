import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  await page.goto(new URL("../../../scripts/control-trial/index.html", import.meta.url).href);
  const reference = page.waitForEvent("popup");
  await page.getByText("Open reference").click();
  const tab = await reference;
  await tab.getByText("Reference project: Cedar").waitFor();
  await tab.close();
  const project = page.getByLabel("Project");
  await project.fill("Cedar");
  await page.getByText("Refresh field").click();
  await page.getByText("Field replaced").waitFor();
  assert.equal(await project.inputValue(), "");
  const confirm = page.getByText("Confirm by hand");
  const finish = page.getByText("Finish");
  await project.fill("Wrong");
  assert.ok(await confirm.isDisabled());
  await project.fill("Cedar");
  assert.ok(await finish.isDisabled());
  await confirm.click();
  await finish.click();
  assert.match(await page.getByRole("status").textContent(), /^Complete in \d+ ms$/);
} finally {
  await browser.close();
}
