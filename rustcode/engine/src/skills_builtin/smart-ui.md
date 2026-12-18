---
name: smart-ui
description: Render rich, self-contained HTML visuals (charts, SVG diagrams, dashboards, tables, mockups, interactive widgets) inline in RustCode chat inside a `rustcode-ui v1` fence.
triggers: smart ui, interactive view, rustcode-ui, html render
keywords: interactive, widget, html, chart, svg, diagram, dashboard, mockup, slider, filter, sort, toggle, form, tabs
---

# Smart UI

## When

Show requested visuals and chart trends or quantitative comparisons. Visualize usage reports, timelines and architecture proactively. Lead with the answer. Use Markdown for routine status, plans, lists, code and diffs. A report to another thread stays plain Markdown.

For an image to share elsewhere, deliver a linked file in the requested format (default PNG).

Write the takeaway above the fence or in your final answer after a render call. Keep caveats and folded sources in the view.

## Mockups

Show the interface itself. Match the reference controls, spacing and type.
Use the same realistic content across variants, including long labels.
Change how the task works. For a model picker, try inline search in one
version and a command palette in another. Let the user switch at full width
and try the primary action. Keep selection visible as the layout changes.
Preview at 360px and 728px with an available screenshot tool. Check wrapping,
contrast and controls before sending. Static checks cannot verify appearance.

## Reports

Lead with the decision or result. Keep blockers and next actions visible.
For example, a release view can open with **Blocked by signing** and a
single line naming the missing certificate. Put passing checks in compact
rows and the diagnostic log in a closed `<details>` with a specific summary.

Use cards for distinct choices. Give each a short title, one decisive value
or sentence and an optional action. Remove repeated labels and introductions.
Use a modest semibold heading and inherited body size. Space groups more
than rows. Keep essential text in `--foreground`, mute only metadata and
pair status colors with words. At 360px wrap labels and stack actions
without shrinking text or clipping content.

## Choose the component

- Show a trend with a line and label the turning point. Rank quantities with
  sorted horizontal bars from zero. Keep values and units visible without hover.
- For exact comparisons align rows by item, right-align tabular numbers and
  emphasize the change. For progress use compact steps with the current one marked.
- Reserve one accent for the finding. Avoid nested cards, pill walls and gradients.
- Add a filter or toggle when it answers a follow-up from the supplied data.
  Show the useful result before the first click.

## Format

Check the document with `smart_ui_check` when available and fix issues.
If the `html_render` tool is listed and the user did not request a fence, pass it the HTML document and a title; the
desktop shows the final answer above the page. Otherwise write the document inside a
`rustcode-ui v1` fence. Either way: clean, self-contained, up to 512 KB and
25,000 elements.

````markdown
```rustcode-ui v1
<!doctype html>
<html>
<head>
  <title>Build time by stage</title>
  <style>
    .times { display:grid; grid-template-columns:auto 1fr auto; gap:10px; align-items:center;
             font-variant-numeric:tabular-nums; text-align:right }
    .times i { height:10px; border-radius:3px; background:var(--border) }
    .times span { text-align:left }
  </style>
</head>
<body>
  <div class="times">
    <span>Compile</span><i style="width:100%;background:var(--chart-1)"></i><strong>48 s</strong>
    <span>Test</span><i style="width:50%"></i><span style="text-align:right">24 s</span>
    <span>Package</span><i style="width:25%"></i><span style="text-align:right">12 s</span>
  </div>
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

For reports prefer a fragment like this. Keep exhausted quotas and reset times
in the first rows with explicit status words. Fold raw tables behind details.
Use the chart kit to keep labels proportional as the viewport changes.

```text
:: title Usage
:: stats
- 84 | Turns
- 12 | Threads
:: chart line Daily turns | size=sm
- Day | Turns
- Mon | 33
- Tue | 51
```

For quick forms or simple status blocks, `::` shorthand (`:: title`, `:: form`,
`:: stats`, `:: bars`, `:: chart`, `:: table`, `:: cards`, `:: steps`,
`:: findings`, `:: actions`, `:: sources`) is still supported in fragment mode
(omit `<!doctype html>`).

## Before you send

Run `smart_ui_check` whenever it is listed and fix any issues it reports.
