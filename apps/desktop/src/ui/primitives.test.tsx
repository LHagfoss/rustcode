import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import type {
  ButtonHTMLAttributes,
  ComponentProps,
  ReactElement,
  MouseEvent as ReactMouseEvent,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardMenuItem } from "./cardPopover";
import { Copy, Pin } from "./icons";
import {
  ClusterButton,
  composeTipTrigger,
  MenuQuickActions,
  Segments,
  steppedSegment,
  Tooltip as UiTooltip,
} from "./primitives";

function render(actions: ComponentProps<typeof MenuQuickActions>["actions"]) {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <MenuQuickActions Item={CardMenuItem} actions={actions} />
    </Tooltip.Provider>,
  );
}

let rowElement: ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> | undefined;

/**
 * A menu row's button. The row is called inside a server render (which is what gives it a hook
 * dispatcher) because the props that decide a click are not markup: this suite has no DOM, and
 * what a wrapper does to a row shows only in the props the row passes on.
 */
function RowProbe({ row }: { row: ComponentProps<typeof CardMenuItem> }) {
  rowElement = CardMenuItem(row) as ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
  return null;
}

function rowButton(
  row: ComponentProps<typeof CardMenuItem>,
): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  rowElement = undefined;
  renderToStaticMarkup(<RowProbe row={row} />);
  if (!rowElement) throw new Error("the row rendered no element");
  return rowElement;
}

describe("menu quick actions", () => {
  test("uses equal single-line columns for three to five actions", () => {
    for (const count of [3, 4, 5]) {
      const html = render(
        Array.from({ length: count }, (_, i) => ({
          label: `Action ${i}`,
          icon: <Copy />,
          onSelect: () => {},
        })),
      );
      expect(html).toContain(`repeat(${count}, minmax(0, 1fr))`);
      expect(html.match(/truncate/g)?.length).toBe(count);
      expect(html).toContain('aria-label="Quick actions"');
    }
  });

  test("keeps a short visible label, full accessible name, toggle and disabled state", () => {
    const html = render([
      { label: "Unpin", description: "Unpin 3 Threads", icon: <Pin />, checked: true, onSelect: () => {} },
      { label: "Pin", icon: <Pin />, checked: false, onSelect: () => {} },
      { label: "Copy", description: "Copy Link", icon: <Copy />, disabled: true, onSelect: () => {} },
    ]);
    expect(html).toContain('role="menuitemcheckbox"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('aria-label="Unpin 3 Threads"');
    expect(html).toContain('aria-label="Copy Link"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain(">Unpin</span>");
  });

  test("an empty action set adds no section", () => {
    expect(render([])).toBe("");
  });
});

describe("a menu row a tooltip wraps", () => {
  // `Tooltip` hands the row it wraps an `onClick` of its own through a Radix slot (dismiss the
  // tip), so the row has to run both rather than let one replace the other: every tile in the
  // composer's + menu is wrapped, and a row that lost its action left the menu open doing
  // nothing.
  test("runs the row's action and the tooltip's click", () => {
    const order: string[] = [];
    const row = rowButton({
      onSelect: () => order.push("row"),
      onClick: () => order.push("tip"),
      children: "Attach",
    });
    row.props.onClick?.({} as ReactMouseEvent<HTMLButtonElement>);
    expect(order).toEqual(["row", "tip"]);
  });

  test("needs no wrapper to run its action", () => {
    let selected = 0;
    const row = rowButton({ onSelect: () => (selected += 1), children: "Attach" });
    row.props.onClick?.({} as ReactMouseEvent<HTMLButtonElement>);
    expect(selected).toBe(1);
  });
});

describe("lazy tooltip", () => {
  test("renders the trigger directly with no eager Radix state attribute when closed", () => {
    const html = renderToStaticMarkup(
      <UiTooltip label="Save changes">
        <button type="button">Save</button>
      </UiTooltip>,
    );
    expect(html).toBe('<button type="button">Save</button>');
  });

  test("composes child and tip trigger handlers in order", () => {
    const order: string[] = [];
    const composed = composeTipTrigger(
      <button
        type="button"
        onClick={() => order.push("child")}
        onPointerLeave={() => order.push("leave-child")}
      >
        Save
      </button>,
      {
        onPointerEnter: () => order.push("tip-enter"),
        onPointerLeave: () => order.push("tip-leave"),
        onPointerDown: () => order.push("tip-down"),
        onPointerUp: () => order.push("tip-up"),
        onClick: () => order.push("tip-click"),
        onFocus: () => order.push("tip-focus"),
        onBlur: () => order.push("tip-blur"),
      },
    ) as ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
    composed.props.onClick?.({} as ReactMouseEvent<HTMLButtonElement>);
    composed.props.onPointerLeave?.(
      {} as Parameters<NonNullable<ButtonHTMLAttributes<HTMLButtonElement>["onPointerLeave"]>>[0],
    );
    expect(order).toEqual(["child", "tip-click", "leave-child", "tip-leave"]);
  });
});

describe("a segmented control", () => {
  const options = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];
  const html = (value: string) =>
    renderToStaticMarkup(<Segments value={value} label="Appearance" options={options} onChange={() => {}} />);

  test("is one Tab stop, on the segment that is picked", () => {
    expect(html("light").match(/tabindex="0"/g)).toHaveLength(1);
    expect(html("light")).toContain('data-value="light"');
    expect(html("light")).toMatch(/data-value="light"[^>]*aria-checked="true"[^>]*tabindex="0"/);
  });

  test("reads as a radio group of radios", () => {
    expect(html("dark")).toContain('role="radiogroup"');
    expect(html("dark")).toContain('role="radio"');
  });
});

describe("stepping a segmented control with an arrow key", () => {
  const all = [false, false, false];

  test("moves one way and wraps at either end", () => {
    expect(steppedSegment(0, "ArrowRight", all)).toBe(1);
    expect(steppedSegment(2, "ArrowRight", all)).toBe(0);
    expect(steppedSegment(0, "ArrowLeft", all)).toBe(2);
    expect(steppedSegment(1, "ArrowDown", all)).toBe(2);
    expect(steppedSegment(1, "ArrowUp", all)).toBe(0);
  });

  test("goes to the ends on Home and End", () => {
    expect(steppedSegment(1, "Home", all)).toBe(0);
    expect(steppedSegment(1, "End", all)).toBe(2);
  });

  test("skips a disabled segment and lands on the next one that is not", () => {
    expect(steppedSegment(0, "ArrowRight", [false, true, false])).toBe(2);
    expect(steppedSegment(2, "Home", [false, true, false])).toBe(0);
  });

  test("holds the pick when nothing else is enabled or the key is not an arrow", () => {
    expect(steppedSegment(1, "ArrowRight", [true, false, true])).toBe(1);
    expect(steppedSegment(1, "Enter", all)).toBe(1);
  });
});

describe("a cluster button", () => {
  test("keeps its 24x32 box, and enlarges to a 32px circle when asked", () => {
    const markup = (size?: "lg") =>
      renderToStaticMarkup(
        <Tooltip.Provider>
          <ClusterButton label="Sidebar" size={size}>
            <Copy />
          </ClusterButton>
        </Tooltip.Provider>,
      );
    expect(markup()).toContain("h-6 w-8");
    expect(markup()).toContain("rounded-full");
    expect(markup("lg")).not.toContain("h-6 w-8");
    expect(markup("lg")).toContain("size-8");
    expect(markup("lg")).toContain("rounded-full");
  });
});
