import { describe, expect, test } from "bun:test";
import { newPairedDevice } from "../state/remotePairing";

describe("pairing challenge", () => {
  test("recognizes a new device by id even when names match", () => {
    const devices = [
      { id: "old", name: "iPhone", kind: "phone" as const, platform: "ios" },
      { id: "new", name: "iPhone", kind: "phone" as const, platform: "ios" },
    ];
    expect(newPairedDevice(["old"], devices)?.id).toBe("new");
    expect(newPairedDevice(["old", "new"], devices)).toBeUndefined();
  });
});
