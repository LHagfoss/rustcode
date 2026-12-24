import { type Choice, modelDisplayName } from "./ModelPicker";

/**
 * The names one harness's list holds more than once, so a row among them can name its provider beside
 * the name instead of reading as an unlabelled twin of its neighbour.
 */
export function repeatedModelNames(models: Choice[]): Set<string> {
  const counts = new Map<string, number>();
  for (const model of models) {
    const key = modelDisplayName(model).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}
