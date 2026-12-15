import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Group, Row, Slider } from "./settingsKit";

const render = (enabled: boolean) =>
  renderToStaticMarkup(
    <Group title="Voice" enabled={enabled} onEnabledChange={() => undefined} footer="A footer">
      <div>Transcribe with</div>
    </Group>,
  );

describe("a group with a feature switch", () => {
  test("off, it is one title row with its switch: the rows and the footer fold away", () => {
    const html = render(false);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('aria-label="Voice"');
    expect(html).not.toContain("Transcribe with");
    expect(html).not.toContain("A footer");
  });

  test("on, its rows and footer show under the switch", () => {
    const html = render(true);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("Transcribe with");
    expect(html).toContain("A footer");
  });

  test("a group without one has no switch", () => {
    const html = renderToStaticMarkup(
      <Group title="Workflows">
        <div>Rows</div>
      </Group>,
    );
    expect(html).not.toContain('role="switch"');
    expect(html).toContain("Rows");
  });

  test("an untitled group does not render an empty heading", () => {
    const html = renderToStaticMarkup(
      <Group setting="Workflows">
        <div>Rows</div>
      </Group>,
    );
    expect(html).not.toContain("<h2");
    expect(html).toContain('data-setting="Workflows"');
    expect(html).toContain("Rows");
  });
});

describe("stacked row badge and reset", () => {
  test("places the reset button inside the top-right badge group without overlapping", () => {
    const html = renderToStaticMarkup(
      <Row title="Discord Rich Presence" stacked badge={<span>Switch</span>} reset={() => undefined}>
        <div>Preview</div>
      </Row>,
    );
    expect(html).toContain("Reset Discord Rich Presence to default");
    expect(html).not.toContain("top-2 right-2");
    expect(html).toContain("pr-32");
  });
});

test("slider values use the same units on screen and for assistive technology", () => {
  for (const [unit, value, text] of [
    ["minutes", 1, "1 minute"],
    ["workers", 2, "2 workers"],
    ["%", 1, "1%"],
    ["k tokens", 1, "1k tokens"],
  ] as const) {
    const html = renderToStaticMarkup(<Slider label="Limit" value={value} min={0} max={10} unit={unit} />);
    expect(html).toContain(`aria-valuetext="${text}"`);
    expect(html).toContain(`>${text}</span>`);
  }
});
