import { describe, expect, test } from "bun:test";
import { blockTitle } from "./parse";

describe("blockTitle", () => {
  test("decodes named and numeric HTML references exactly once", () => {
    expect(blockTitle("<title>Verify B &amp; Table &#8212; &#x3B1; &amp;lt;</title>")).toBe(
      "Verify B & Table — α &lt;",
    );
  });

  test("keeps decoded markup as text and preserves literal backslashes", () => {
    expect(blockTitle("<title>\\&lt;b&gt;&quot;A&#39;s&quot; &unknown;</title>")).toBe(
      '\\<b>"A\'s" &unknown;',
    );
  });

  test("undoes only the escaping added by shorthand expansion", () => {
    expect(blockTitle(":: title A & B &amp; C")).toBe("A & B &amp; C");
  });
});
