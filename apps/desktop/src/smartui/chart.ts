// Chart.js (MIT, Chart.js Contributors; node_modules/chart.js/LICENSE.md),
// loaded only when a block names `rustcode-lib:chart.js`, and inlined into
// that page. Vite ships the source as a local asset.

import chartUrl from "../../node_modules/chart.js/dist/chart.umd.min.js?url&no-inline";

let loading: Promise<string> | undefined;

export function chartSource(): Promise<string> {
  loading ??= fetch(chartUrl)
    .then(async (response) => {
      if (!response.ok) throw new Error("The Chart.js asset is unavailable.");
      // The source map comment would point at a file the page cannot load.
      return (await response.text()).replace(/\/\/# sourceMappingURL=\S+\s*$/, "");
    })
    .catch((error) => {
      loading = undefined;
      throw error;
    });
  return loading;
}
