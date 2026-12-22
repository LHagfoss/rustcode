import { expect, test } from "bun:test";
import { changeSummary } from "./WhatsNewCard";

test("keeps the first note separate from the total across categories", () => {
  const first = "Thread launches now share a compact row with a floating thread picker.";
  expect(
    changeSummary(
      `## New\n- ${first} Repeated checks stay under Worked.\n- Two\n\n## Faster\n- Three\n- Four\n- Five`,
    ),
  ).toEqual({
    preview: first,
    count: 5,
  });
  expect(changeSummary("- One.\n- Two")).toEqual({ preview: "One.", count: 2 });
  expect(changeSummary("- **One** (#123)")).toEqual({ preview: "One", count: 1 });
  expect(changeSummary(null)).toEqual({ preview: "See what changed in this update.", count: 0 });
});
