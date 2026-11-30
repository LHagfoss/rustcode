import { expect, test } from "bun:test";
import {
  beginWidgetLayoutEdit,
  endWidgetLayoutEdit,
  getWidgetLayout,
  savedWidgetLayout,
  setWidgetLayout,
} from "./widgetLayout";

test("previewing a layout leaves the saved layout intact until Done", () => {
  const original = savedWidgetLayout();
  try {
    beginWidgetLayoutEdit();
    setWidgetLayout([]);
    expect(getWidgetLayout()).toEqual([]);
    expect(savedWidgetLayout()).toEqual(original);
    endWidgetLayoutEdit(false);
    expect(getWidgetLayout()).toEqual(original);

    beginWidgetLayoutEdit();
    setWidgetLayout([]);
    endWidgetLayoutEdit(true);
    expect(savedWidgetLayout()).toEqual([]);
  } finally {
    endWidgetLayoutEdit(false);
    setWidgetLayout(original);
  }
});
