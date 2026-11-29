import { describe, expect, test } from "bun:test";
import { materialFor, materialFrom } from "./material";

describe("materialFor", () => {
  test("only the macOS app window has a material before the shell answers", () => {
    expect(materialFor("mac", true)).toBe("vibrancy");
    // The mock and dev:web are `mac` too, with no window behind the page.
    expect(materialFor("mac", false)).toBe("none");
    expect(materialFor("windows", true)).toBe("none");
    expect(materialFor("linux", true)).toBe("none");
  });
});

describe("materialFrom", () => {
  test("only an answer of mica lets the Windows material through", () => {
    expect(materialFrom("mica")).toBe("mica");
    expect(materialFrom("none")).toBe("none");
    expect(materialFrom(undefined)).toBe("none");
    expect(materialFrom(true)).toBe("none");
  });
});
