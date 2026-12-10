import { expect, test } from "bun:test";
import { primaryAction } from "./ComposerPrimaryActions";

const idle = { editingQueued: false, running: false, stopping: false, canSend: false };

test("the composer's one round button follows the turn and the draft", () => {
  expect(primaryAction(idle)).toBe("send");
  expect(primaryAction({ ...idle, canSend: true })).toBe("send");
  expect(primaryAction({ ...idle, running: true })).toBe("stop");
  expect(primaryAction({ ...idle, running: true, canSend: true })).toBe("queue");
  expect(primaryAction({ ...idle, running: true, canSend: true, stopping: true })).toBe("stop");
  expect(primaryAction({ ...idle, running: true, editingQueued: true })).toBe("save");
});
