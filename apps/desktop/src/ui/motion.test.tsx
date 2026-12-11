import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AnimatedIconSwap,
  MorphDisclosure,
  MotionRoot,
  SPRING_MICRO,
  SPRING_MORPH,
  SPRING_SNAPPY,
  SpringHighlight,
} from "./motion";

describe("motion primitives", () => {
  test("spring presets use critically tuned spring physics without excessive bounce", () => {
    for (const preset of [SPRING_SNAPPY, SPRING_MORPH, SPRING_MICRO]) {
      expect(preset.type).toBe("spring");
      if (preset.type === "spring") {
        expect(preset.stiffness).toBeGreaterThanOrEqual(400);
        expect(preset.damping).toBeGreaterThanOrEqual(30);
      }
    }
  });

  test("MorphDisclosure omits closed content and renders open content", () => {
    const closed = renderToStaticMarkup(
      <MotionRoot>
        <MorphDisclosure open={false}>
          <span>Hidden detail</span>
        </MorphDisclosure>
      </MotionRoot>,
    );
    expect(closed).not.toContain("Hidden detail");

    const open = renderToStaticMarkup(
      <MotionRoot>
        <MorphDisclosure open={true}>
          <span>Visible detail</span>
        </MorphDisclosure>
      </MotionRoot>,
    );
    expect(open).toContain("Visible detail");
  });

  test("SpringHighlight and AnimatedIconSwap render cleanly in SSR", () => {
    const html = renderToStaticMarkup(
      <MotionRoot layout>
        <SpringHighlight layoutId="pill-test" testId="pill-test-id" className="rounded-lg bg-fill" />
        <AnimatedIconSwap activeKey="copied">
          <span>Check</span>
        </AnimatedIconSwap>
      </MotionRoot>,
    );
    expect(html).toContain('data-testid="pill-test-id"');
    expect(html).toContain("Check");
  });
});
