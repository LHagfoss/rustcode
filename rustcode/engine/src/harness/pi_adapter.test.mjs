import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialize, load } from "./pi_adapter.mjs";

const fixture = `var PiAcpSession = class {
  emit(update) {}
  handlePiEvent(ev) {
    switch (ev.type) {
      case "turn_end": {
        break;
      }
    }
  }
  async settleTurn() {
    const reason = this.cancelRequested ? "cancelled" : "end_turn";
    this.pendingTurn?.resolve(reason);
    this.pendingTurn = null;
  }
};`;
initialize("pi");
const { source } = await load("pi", {}, async () => ({
  source: process.argv[2] ? readFileSync(process.argv[2], "utf8") : fixture,
}));
const sessionClass = source.match(/var PiAcpSession = class \{[\s\S]*?\n\};/)[0];
const Session = Function("RequestError3", sessionClass + "return PiAcpSession;")({
  internalError: (_, message) => new Error(message),
});

async function prompt(updates, cancelRequested = false) {
  const session = Object.assign(Object.create(Session.prototype), {
    cancelRequested, turnQueue: [], lastEmit: Promise.resolve(),
    conn: { sessionUpdate() {} }, publishContextUsage() {},
  });
  const result = new Promise((resolve, reject) => {
    session.pendingTurn = { resolve, reject };
  });
  for (const update of updates) {
    if (update.sessionUpdate) session.emit(update);
    else session.handlePiEvent({ type: "turn_end", message: { role: "assistant", ...update } });
  }
  await session.settleTurn();
  return result;
}

const failure = { stopReason: "error", errorMessage: "API key auth failed for provider example: private-command" };
const answer = { sessionUpdate: "agent_message_chunk", content: { text: "done" } };
await assert.rejects(prompt([failure]), error => /API key/.test(error.message) && !error.message.includes("private-command"));
await assert.rejects(prompt([{ sessionUpdate: "session_info_update" }]), /no output/);
assert.equal(await prompt([failure], true), "cancelled");
assert.equal(await prompt([failure, answer, { stopReason: "stop" }]), "end_turn");
assert.equal(await prompt([{ sessionUpdate: "tool_call" }]), "end_turn");
