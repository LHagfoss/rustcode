import { describe, expect, test } from "bun:test";
import { failureText } from "./failureText";
import { wakeNotice } from "./wakeNotice";

const said =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing\n\nAuthentication required";
const why = "Claude Code can't use your Claude subscription, usually because a payment is past due";

describe("why a delegate failed", () => {
  test("a bare sign-in error gives way to what the harness said", () => {
    expect(failureText({ error: "Authentication required", answer: said })).toBe(why);
    expect(failureText({ error: "Authentication required" })).toBe("Authentication required");
    expect(failureText({ error: "The build broke", answer: said })).toBe("The build broke");
  });

  test("a wake row carries the reason of the one that failed", () => {
    const wake = (state: string, answer: string) =>
      wakeNotice(
        `Delegate failed: Installer\n\nFinished:\n\n- link_id a/1 · ${state} · “Installer” · Claude Code · worked 3s · session b\n  answer: ${answer}`,
      );
    expect(wake("failed", said)?.reason).toBe(why);
    expect(wake("failed", "(nothing it said came back)")?.reason).toBeUndefined();
    expect(wake("done", said)?.reason).toBeUndefined();
  });
});
