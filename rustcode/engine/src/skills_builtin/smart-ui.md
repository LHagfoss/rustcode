---
name: smart-ui
description: Render rich, self-contained HTML visuals (charts, SVG diagrams, dashboards, tables, mockups, interactive widgets) inline in RustCode chat inside a `rustcode-ui v1` fence.
triggers: smart ui, interactive view, rustcode-ui, html render
keywords: interactive, widget, html, chart, svg, diagram, dashboard, mockup, slider, filter, sort, toggle, form, tabs
---

# Smart UI

## When

Answer visually, asked or not: data with a trend or comparison, numbers,
results, status, plans, mockups, diagrams, or 4+ items go in a view, never a
Markdown table. Only short explanations, one fact, code, and diffs stay
Markdown, as does a report to another thread.

Be brief: one short line with the finding before the view, nothing after it.
Put caveats and folded sources inside the view.

## Format

If the `html_render` tool is listed, pass it the HTML document and a title; the
page shows above your final reply. Otherwise write the document inside a
`rustcode-ui v1` fence. Either way: clean, self-contained, up to 512 KB and
25,000 elements.

````markdown
```rustcode-ui v1
<!doctype html>
<html>
<head>
  <title>Build times by crate</title>
  <style>
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; }
    .label { font-size: 12px; color: var(--muted-foreground); }
    .value { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 2px; }
  </style>
</head>
<body>
  <div class="grid">
    <div class="card"><div class="label">Total runs</div><div class="value">128</div></div>
    <div class="card"><div class="label">Failed</div><div class="value" style="color:var(--destructive)">3</div></div>
  </div>
  <div style="height:240px"><canvas id="c"></canvas></div>
  <script src="rustcode-lib:chart.js"></script>
  <script>
    new Chart(document.getElementById("c"), {
      type: "line",
      data: { labels: ["Mon", "Tue", "Wed"], datasets: [{ label: "Runs", data: [24, 31, 42] }] }
    });
  </script>
</body>
</html>
```
````

- Always include `<title>...</title>` so the view is labelled cleanly.
- Inline `<style>` and `<script>` work out of the box. You can also load
  libraries from public `https:` CDNs (e.g. D3, Mermaid, Chart.js, KaTeX) or
  use the offline bundled `<script src="rustcode-lib:chart.js"></script>`
  (which auto-themes `Chart.defaults` to match the app).
- Non-linked `<img>` elements are automatically click-to-zoom in the app's
  lightbox.

## Layout

- Frame width is reply width (~728 px desktop, ~360 px narrow), on the thread
  background. Use fluid widths.
- Leave `html`, `body`, and the outer wrapper with no background color, no
  outer card, border, banner title, or side padding. The app adds an
  overridable 8 px `html` gutter for focus rings and shadows.
- A box that needs its own surface gets `16px` padding and `var(--radius)`
  corners. Give charts fixed pixel heights.
- Let content set the height. Never use `vh`/`dvh`/`svh`/`lvh`/`vb`/`vmax`
  units or `height: 100%` on `html` or `body` (both cause resize loops).

## Theme

Use theme CSS variables on `:root`, not fixed colors, so the view adapts
automatically to light/dark mode and custom themes:

- Surfaces & ink: `--background`, `--foreground`, `--muted`,
  `--muted-foreground`, `--card`, `--card-foreground`, `--popover`,
  `--popover-foreground`, `--secondary`, `--secondary-foreground`, `--border`,
  `--input`, `--ring`, `--code-background`, `--code-foreground`
- Semantic: `--primary`, `--primary-foreground`, `--accent`,
  `--accent-foreground`, `--accent-surface`, `--destructive`,
  `--destructive-foreground`, `--destructive-surface`, `--warning`,
  `--warning-foreground`, `--warning-surface`, `--success`,
  `--success-foreground`, `--info`, `--info-foreground`
- Charts & typography: `--chart-1` .. `--chart-6`, `--radius`, `--font-sans`,
  `--font-mono`
- Base styles set text color and font automatically. Read variables in canvas
  scripts with `getComputedStyle(document.documentElement).getPropertyValue("--chart-1")`.

## Interactive bridge & live data

- Follow-up messages: add `data-rc-send="Show details"` to any button or
  element, or call `window.rustcode?.send(text, contextObject?)` inside a click
  or key press handler.
- Copy: `data-rc-copy="text"` or `window.rustcode?.copy(text)`.
- Theme updates: `window.rustcode?.theme` (`"light" | "dark"`) and
  `window.rustcode?.onThemeChange(cb)`.
- Live RustCode data (no network): `data-rc-live="SELECT count(*) FROM turns"`
  on an element or `<table>`, or `rustcode.live("query", { sql, limit }, cb, ms)`
  / `rustcode.read("usage", { groupBy, since })`.
- Folded sources go last: `<details class="rc-sources"><summary>Sources</summary><ol><li><a href="https://…">Title</a></li></ol></details>`.

## Optional `::` shorthand

For quick forms or simple status blocks, `::` shorthand (`:: title`, `:: form`,
`:: stats`, `:: bars`, `:: chart`, `:: table`, `:: cards`, `:: steps`,
`:: findings`, `:: actions`, `:: sources`) is still supported in fragment mode
(omit `<!doctype html>`).

## Before you send

Run `smart_ui_check` whenever it is listed and fix any issues it reports.
