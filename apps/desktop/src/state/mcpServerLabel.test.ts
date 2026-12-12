import { describe, expect, test } from "bun:test";
import { mcpServerLabel } from "./mcpServerLabel";

describe("mcpServerLabel", () => {
  test("spells known servers by their brand", () => {
    expect(mcpServerLabel("github")).toBe("GitHub");
    expect(mcpServerLabel("rustcode")).toBe("RustCode");
  });

  test("turns other identifiers into words", () => {
    expect(mcpServerLabel("google_drive")).toBe("Google Drive");
    expect(mcpServerLabel("claude_ai_Google_Docs")).toBe("Google Docs");
    expect(mcpServerLabel("my-server")).toBe("My Server");
  });
});
