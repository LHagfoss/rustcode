import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("@playwright/test");

const guard = readFileSync(new URL("../rustcode/engine/src/computer_use/click.js", import.meta.url), "utf8");
const outcome = readFileSync(new URL("../rustcode/engine/src/computer_use/click_outcome.js", import.meta.url), "utf8");
const json = process.argv.includes("--json");
const cases = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const [label, attributes, expected, needle = null, matched] of [
    ["existing text", "", "expected text already visible", "Save"],
    ["async save", `onclick="requestAnimationFrame(()=>this.textContent='Saved successfully')"`, null, "Saved successfully", true],
    ["timeout", "", null, "Saved", false],
    ["submit form", 'form="settings" type="submit"', null, "Settings updated", true],
    ["case-sensitive confirmation", `onclick="this.textContent='SAVE'"`, null, "SAVE", true],
    ["aria disabled", 'aria-disabled="true"', "disabled"],
    ["transparent", 'style="opacity:0"', "hidden"],
    ["pointer blocked", 'style="pointer-events:none"', "covered or outside viewport"],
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
    const entry = { label, passed: false, expectedReason: expected };
    cases.push(entry);
    try {
      await page.setContent(`<form id="settings" onsubmit="event.preventDefault(); this.textContent='Settings updated'"></form>
        <button ${attributes}><span>Save</span></button>
        <div id="cover" style="position:fixed;inset:0" ${label === "overlay" ? "" : "hidden"}></div>
        <script>const target=document.querySelector("button");
          window.presses=[];
          document.onmousedown=e=>presses.push(target.contains(e.target)?"save":"other")</script>`);
      const cdp = await page.context().newCDPSession(page);
      const { root } = await cdp.send("DOM.getDocument");
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "button" });
      const { node } = await cdp.send("DOM.describeNode", { nodeId });
      const { frameTree } = await cdp.send("Page.getFrameTree");
      const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "rustcode" });
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: node.backendNodeId, executionContextId });
      const start = performance.now();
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
      entry.inputMs = Math.round(performance.now() - start);
      if (needle && !point.reason) {
        const { result } = await cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId, functionDeclaration: outcome, arguments: [{ value: needle }],
          awaitPromise: true, returnByValue: true,
        });
        entry.matched = result.value;
      }
      entry.totalMs = Math.round(performance.now() - start);
      entry.reason = point.reason ?? null;
      entry.presses = await page.evaluate(() => window.presses);
      assert.equal(entry.reason, expected, label);
      assert.equal(entry.matched, matched, label);
      assert.deepEqual(entry.presses, expected ? [] : ["save"], label);
      entry.passed = true;
    } catch (error) {
      entry.error = String(error);
    } finally {
      await page.close();
    }
    if (!json) console.log(entry.passed ? "PASS" : "FAIL", label, entry.error ?? entry.totalMs + " ms");
  }
} finally {
  await browser.close();
}

const summary = {
  chromium: browser.version(),
  scenarios: cases.length,
  passed: cases.filter(c => c.passed).length,
  missingPressRecords: cases.filter(c => !c.presses).length,
  blockedCasePresses: cases.filter(c => c.expectedReason).flatMap(c => c.presses ?? []).length,
  wrongTargetPresses: cases.flatMap(c => c.presses ?? []).filter(p => p === "other").length,
  extraPresses: cases.reduce((n, c) => n + Math.max(0, (c.presses?.length ?? 0) - 1), 0),
};
if (json) console.log(JSON.stringify({ summary, cases }, null, 2));
else console.log(summary);
if (summary.passed !== summary.scenarios) process.exitCode = 1;
