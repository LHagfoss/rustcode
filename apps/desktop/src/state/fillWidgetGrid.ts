import { packLayout, type WidgetExtent, type WidgetSlot } from "./widgetLayout";

export function fillWidgetGrid(layout: readonly WidgetSlot[], columns: number) {
  const { rows, places } = packLayout(layout, columns);
  const cards = places.map((place, index) => ({
    ...place,
    w: Math.min(layout[index]?.w ?? 1, columns),
    h: layout[index]?.h ?? 1,
  }));
  for (const card of cards) {
    const fits = (row: number, column: number, w: number, h: WidgetExtent) =>
      row >= 0 &&
      column >= 0 &&
      column + w <= columns &&
      row + h <= rows &&
      cards.every(
        (other) =>
          other === card ||
          row + h <= other.row ||
          column + w <= other.column ||
          other.row + other.h <= row ||
          other.column + other.w <= column,
      );
    if (card.h === 1) {
      if (fits(card.row, card.column, card.w, 2)) card.h = 2;
      else if (fits(card.row - 1, card.column, card.w, 2)) {
        card.row -= 1;
        card.h = 2;
      }
    }
    while (fits(card.row, card.column, card.w + 1, card.h)) card.w += 1;
    while (fits(card.row, card.column - 1, card.w + 1, card.h)) {
      card.column -= 1;
      card.w += 1;
    }
  }
  return { rows, cards };
}
