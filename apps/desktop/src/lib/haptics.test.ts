import { describe, expect, it } from "bun:test";
import { HAPTIC_PROFILE_DEFAULT, resolveHaptic } from "./haptics";

describe("haptic profiles", () => {
  it("defaults to crisp with hover and edge feedback", () => {
    expect(HAPTIC_PROFILE_DEFAULT).toBe("crisp");
    expect(resolveHaptic("hoverAction", "crisp")).toBe("alignment");
    expect(resolveHaptic("step", "crisp")).toBe("level");
    expect(resolveHaptic("edge", "crisp")).toBe("generic");
  });

  it("drops hover haptics in subtle mode", () => {
    expect(resolveHaptic("hoverAction", "subtle")).toBeNull();
    expect(resolveHaptic("toggle", "subtle")).toBe("alignment");
    expect(resolveHaptic("send", "subtle")).toBe("generic");
  });

  it("uses double-tap confirmations in tactile mode", () => {
    expect(resolveHaptic("send", "tactile")).toEqual(["alignment", 55, "generic"]);
    expect(resolveHaptic("copy", "tactile")).toEqual(["alignment", 50, "alignment"]);
    expect(resolveHaptic("toggle", "tactile")).toBe("generic");
  });
});
