import { expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerStrip } from "./ComposerStrip";

test("even in compact chat, Worktree collapses only below the medium composer width", () => {
  const strip = renderToStaticMarkup(
    <Tooltip.Provider>
      <ComposerStrip cwd="/project" host="" draft="" compact />
    </Tooltip.Provider>,
  );
  expect(strip).toContain('<span class="@max-md/composer:hidden">Worktree</span>');
});
