import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("@playwright/test");

const guard = readFileSync(new URL("../rustcode/engine/src/computer_use/click.js", import.meta.url), "utf8");
const outcome = readFileSync(new URL("../rustcode/engine/src/computer_use/click_outcome.js", import.meta.url), "utf8");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const [label, attributes, expected, needle = null, matched] of [
    ["existing text", "", "expected text already visible", "Save"],
    ["async save", `onclick="requestAnimationFrame(()=>this.textContent='Saved successfully')"`, null, "Saved successfully", true],
    ["timeout", "", null, "Saved", false],
    ["child", "", null],
    ["disabled", "disabled", "disabled"],
    ["hidden", "hidden", "hidden"],
    ["overlay", "", "covered or outside viewport"],
    ["hover overlay", 'onmouseenter="cover.hidden=false"', "covered or outside viewport"],
    ["hover removal", 'onmouseenter="this.remove()"', "detached"],
    ["hover move", 'onmouseenter="this.style.marginLeft=\'4px\'"', "moved on hover"],
    ["temporary overlay", 'onmouseenter="cover.hidden=false; requestAnimationFrame(()=>requestAnimationFrame(()=>cover.hidden=true))"', null],
    ["offscreen", 'style="margin-top:2000px"', null],
  ]) {
    const page = await browser.newPage();
    await page.setContent(`<button ${attributes}><span>Save</span></button>
      <div id="cover" style="position:fixed;inset:0" ${label === "overlay" ? "" : "hidden"}></div>
      <script>window.presses=[]; document.onmousedown=e=>presses.push(e.target.closest("button")?"save":"other")</script>`);
    const cdp = await page.context().newCDPSession(page);
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "button" });
    const { node } = await cdp.send("DOM.describeNode", { nodeId });
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "rustcode" });
    const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: node.backendNodeId, executionContextId });
    let point = null;
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      if (type !== "mouseReleased") {
        const { result } = await cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId, functionDeclaration: guard, arguments: [{ value: point }, { value: needle }],
          awaitPromise: true, returnByValue: true,
        });
        point = result.value;
        if (point.reason) break;
      }
      await cdp.send("Input.dispatchMouseEvent", { type, ...point,
        ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
    }
    assert.equal(point.reason ?? null, expected, label);
    if (needle && !point.reason) {
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId: object.objectId, functionDeclaration: outcome, arguments: [{ value: needle }],
        awaitPromise: true, returnByValue: true,
      });
      assert.equal(result.value, matched, label);
    }
    assert.deepEqual(await page.evaluate(() => window.presses), expected ? [] : ["save"], label);
    console.log("PASS", label);
    await page.close();
  }
} finally {
  await browser.close();
}
