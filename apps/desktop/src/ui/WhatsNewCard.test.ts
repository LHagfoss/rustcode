import { expect, test } from "bun:test";
import { changeSummary } from "./WhatsNewCard";

test("previews the first note and counts remaining changes across categories", () => {
  expect(changeSummary("## New\n- One\n- Two\n\n## Faster\n- Three\n- Four\n- Five")).toBe(
    "One and 4 more changes.",
  );
  expect(changeSummary("- One.\n- Two")).toBe("One and 1 more change.");
  expect(changeSummary("- **One** (#123)")).toBe("One");
  expect(changeSummary(null)).toBe("See what changed in this update.");
});
