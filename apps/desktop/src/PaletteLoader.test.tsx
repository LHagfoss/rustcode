import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { loadCommandPalette, PaletteLoader } from "./App";

test("the first open after preload skips the temporary search input", async () => {
  await loadCommandPalette();
  expect(renderToStaticMarkup(<PaletteLoader />)).not.toContain("Search threads and actions");
});
