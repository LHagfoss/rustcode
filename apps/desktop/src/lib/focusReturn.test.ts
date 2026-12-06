import { describe, expect, test } from "bun:test";
import { returnTarget } from "./focusReturn";

const el = (isConnected: boolean) => ({ isConnected }) as unknown as HTMLElement;
const composer = el(true);

describe("returnTarget", () => {
  test("the control that had focus keeps it while it is still in the document", () => {
    const previous = el(true);
    expect(returnTarget(previous, composer)).toBe(previous);
  });

  test("a control the closing view took away leaves the keyboard to the composer", () => {
    expect(returnTarget(el(false), composer)).toBe(composer);
  });

  test("no control at all is the composer, and no composer is nothing", () => {
    expect(returnTarget(null, composer)).toBe(composer);
    expect(returnTarget(null, null)).toBeNull();
  });
});
