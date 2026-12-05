# Desktop design system

The rules every change to the desktop app (`apps/desktop`) follows. The
tokens live in one place, `apps/desktop/src/index.css` (CSS variables and
the Tailwind `@theme` that maps them to classes), with the built-in themes
mirrored in `apps/desktop/src/lib/themes.ts`. Theme files (user and project
themes, the CLI and the engine's `_rustcode/themes` methods) are described
in [themes.md](themes.md).

`src/design.test.ts` fails the build on a raw colour (`#hex`, `rgb()`,
`hsl()`) or a Tailwind palette class (`zinc-*`, `white`, `black`, …)
outside the tokens files, on the retired class names listed at the end, and
on a native `<select>`, `transition-colors`, `backdrop-blur` or a hand-made
menu item.

## Principles

- **Calm.** The transcript is the content; chrome stays quiet. One accent,
  used sparingly. Nothing moves, glows or changes colour unless the user did
  something or the state changed. The one exception is the live background
  (below, Motion): a slow field of light behind the chat that rests after 20
  seconds without input, holds still under Reduce motion, and can be turned
  off.
- **Neutral.** Greys are true neutrals (no warm or blue cast), and every
  grey comes from a token. Translucent fills are drawn from `--rc-text`, so
  they stay neutral on any background.
- **Dark first.** The dark theme is designed first and is the default; the
  light theme follows the same structure.
- **Minimal borders.** Separate with a step in surface, not a line. A 1px
  hairline only where two equal surfaces meet with nothing else between
  them (a list's rows inside one card, a panel edge).
- **One shell.** Sidebar, header and panes stay mounted; views swap inside
  the main column. Pressing or hovering never remounts anything.
- **Opaque panes, glass floats.** Panes, cards and rows are opaque;
  what floats over them shares one glass (below).

## Tokens

Every theme sets exactly these, as CSS variables `--rc-<token>`. In theme
files and the engine snapshot the names use underscores (`surface_2`,
`text_muted`).

| Token | Use | Default dark | Default light |
|---|---|---|---|
| `bg` | The main panel: an inset, rounded card over the window (`.rc-main-panel`) | `#111113` | `#ffffff` |
| `sidebar` | The window and the sidebar on it, a step darker than `bg` in dark | `#09090b` | `#f6f6f8` |
| `surface` | Resting cards: composer, settings groups, error cards | `#18181b` | `#f4f4f6` |
| `surface-2` | Raised: popovers, menus, dialogs, tooltips, toasts | `#202024` | `#ffffff` |
| `surface-3` | Raised over raised: kbd, a hover label or a tooltip drawn on a popover | `#2a2a30` | `#eaeaee` |
| `border` | Hairlines and the edge ring of raised surfaces | `#ffffff0a` | `#00000008` |
| `border-strong` | A line that must read: a chart marker, a dashed outline, the knob's ring | `#ffffff17` | `#0000001a` |
| `text` | Primary text and icons | `#f2f1ee` | `#171717` |
| `text-muted` | Secondary text, idle icons | `#b6b5b0` | `#525256` |
| `text-faint` | Metadata, placeholders, disabled | `#8e8d89` | `#67676c` |
| `accent` | Links, toggles on, progress, selection marks | `#93a3e8` | `#2f6fe4` |
| `accent-text` | Text and icons drawn on `accent` | `#0b0b0c` | `#ffffff` |
| `danger` | Errors, destructive actions | `#f26d6d` | `#d93d3d` |
| `success` | Passed, connected, added lines | `#4ec27a` | `#1f9d55` |
| `warning` | Needs you, warnings | `#e5a54b` | `#b7791f` |
| `focus` | The keyboard focus ring (drawn at 40%) | `#93a3e8` | `#2f6fe4` |
| `selection` | Selected text | `#93a3e84d` | `#2f6fe433` |
| `code-bg` | Code blocks, diffs, terminal | `#0c0c0e` | `#f6f6f7` |
| `scrollbar` | Scrollbar thumb | `#ffffff26` | `#00000026` |

The surfaces step evenly in lightness (CIE L\*): dark `bg` 3.0, `sidebar`
6.8, `surface` 10.9, `surface-2` 14.3, `surface-3` 17.2; light `bg` 100,
`sidebar` 97.3, `surface` 92.7, `surface-3` 90.6, with light `surface-2`
white (raised surfaces are lifted by their shadow there). A theme that
changes them should keep the steps even, and the step from `bg` to `surface`
is the one that carries every card: about 7–8 L\* of it, so a card reads as
its own plane with no border (Borders).

Two more values are the same in every theme, and no theme sets them: `knob`
(`#ffffff`, `bg-knob`) is the part of an active control that moves or is
picked, and `knob-fg` (`#171717`, `text-knob-fg`) is the label drawn on it. They
are fixed literals rather than derived, so a theme cannot soften the white pill
into a tint of its own (see Active controls).

Derived values are computed from the tokens in `index.css` and are never
set by a theme:

| Derived | Value | Use |
|---|---|---|
| `fill-subtle` | `text` at 4.5% | Resting fill of quiet controls (search field, cluster), hover on rows |
| `fill` | `text` at 8% | Hover on controls, the selected row, chips |
| `fill-strong` | `text` at 13% | Pressed, an "on" icon button, switch track off |
| `message` | `text` at 8.5% over `bg` | A sent message's bubble: a step off the pane, so it is told apart from hover fills |
| `--rc-diff-add` / `--rc-diff-del` | `success` / `danger` at 14% | Diff line backgrounds |
| `knob-shadow` | `0 1px 2px soft` plus a hairline ring: `text` at 20% on the light theme, `border-strong` on the dark one | The ring and close shadow that keep the white knob apart from its track |
| `--rc-shadow-1` / `--rc-shadow-2` | see Elevation | |

Tailwind classes use the token names, except the text family, which is
`fg`: `bg-bg`, `bg-sidebar`, `bg-surface`, `bg-surface-2`, `bg-surface-3`,
`border-border`, `border-border-strong`, `text-fg`, `text-fg-muted`,
`text-fg-faint`, `bg-accent`, `text-accent`, `text-accent-fg`,
`text-danger`, `bg-code-bg`, `bg-fill`, `bg-fill-subtle`,
`bg-fill-strong`, `bg-message`, `bg-knob`, `text-knob-fg`, `shadow-knob`. Opacity
modifiers work on any of them (`bg-danger/10`).

Primary actions are **inverted neutral** (`bg-fg text-bg`), not accent:
the accent marks state (on, selected, linked), it does not shout.

## Radius

| Step | px | Tailwind | Used by |
|---|---|---|---|
| xs | 6 | `rounded-xs` | kbd, inline code (on `bg-fill`), tiny badges, checkboxes |
| sm | 8 | `rounded-sm` | 22px icon buttons inside rows, branch chips, small inputs |
| md | 10 | `rounded-md` | Icon buttons, fields, list rows, inputs |
| lg | 12 | `rounded-lg` | Cards (tool output, error card), settings rows, menu items, pictures in replies |
| xl | 16 | `rounded-xl` | Settings group cards, menus, popovers, dialogs, the command palette, large panels, tooltips and hover cards |
| 2xl | 20 | `rounded-2xl` | The settings panel, toasts |
| composer | 20 | `--rc-composer-radius` | The composer's box: one floating card a step rounder than menus and popovers, so its corners read soft over the text sliding under it |
| 3xl | 26 | `rounded-3xl` | The largest floating surface (nothing uses it yet) |
| full | — | `rounded-full` | Labelled buttons (`Pill`), selects, segmented controls, status chips, toolbar clusters, switches, avatars, dots, trackbars |

In the chat a component names its **role** instead of a step; each role is
one of the steps above, so a theme's radius still scales it:

| Role | Step (default px) | Tailwind | Used by |
|---|---|---|---|
| inline | xs − 2 (4) | `rounded-inline` | Inline code and file references in a reply, keycaps |
| chip | sm (8) | `rounded-chip` | Compact controls H20–28: footer actions, tool rows' hover fill, thread chips |
| row | lg (12) | `rounded-row` | Standard controls H32–40 and single-line rows |
| block | xl (16) | `rounded-block` | Code blocks, diffs, tool output bodies, tables, file and preview cards |
| bubble | 2xl (20) | `rounded-bubble` | A sent message's bubble, independent cards |
| panel | 3xl (26) | `rounded-panel` | The composer, dialogs, panels |

A nested inset takes the outer radius minus the inset, and a hover fill keeps
its container's radius, so no crescent shows between them.

A theme's `radius` (`sharp`, `default`, `round`) scales the steps
(`sharp`: 2/3/4/6/8/10/12, `round`: 8/10/12/16/20/26/32); components only ever
name a step. No arbitrary radii (`rounded-[14px]`), no `rounded-4xl`. A child
inside a padded parent uses the step below the parent's.

## Borders

A surface is a plane of fill, never an outline: every card, panel, popover
and nested block is told apart by its step in `surface` (or by the glass and
the shadow where it floats), not by a line drawn round it.

- Hairline is always 1px `border-border`; never 0.5px, never 2px.
- A card is `bg-surface` on `bg-bg`, with no border. Inside it, a grouped
  block is `bg-surface-2` (a nested panel, a token chip) and a quiet inset is
  `bg-fill-subtle`, again with no border; controls are `bg-fill`, which is
  translucent and so is always a step over whatever holds it. Never stack two
  edges to tell them apart.
- The only lines left are separators: between the rows of one card, under a
  header, above a footer. They all use the one soft `--rc-separator`
  (`border-border`, `divide-border` and `bg-border` resolve to it), a few per cent of the text
  colour that is derived, never set by a theme: a theme's solid `border`
  colour read as a dark, hard line on a raised surface, so that token no
  longer draws separators. `border-strong` is for a line that must read
  (a chart marker, a dashed outline), never for a card.
- A horizontal separator stops where the content's padding does, and a
  vertical one stops short of the panel's top and bottom by the same amount
  (never edge to edge): `rule-t`, `rule-b`, `rule-l`, `rule-r` and
  `rule-rows` (a line above every child but the first) draw it as a
  background, inset by `--rc-rule-inset` (16px; set it on the element to
  match its padding, e.g. `[--rc-rule-inset:0.75rem]`). `menuSeparator`
  is `mx-2` to line up with a menu row's text. A separator inside a padded
  parent is already inset by that padding and keeps a plain `border-t`.
- A panel nested in a rounded surface (the model card's effort column) is
  inset by the surface's padding, takes the step below its radius and has
  no edge line of its own.
- Raised surfaces get their edge from `--rc-shadow-*`, which includes a 1px
  `border` ring; do not add `border` to a popover or menu as well.
- No coloured borders for state (an error card is not outlined in red; a
  focused field does not turn blue). State is a fill, a tint or a chip.

## Active controls

The part of a control that moves or is picked is **white** (`bg-knob`), not
accent and not a dark pill: the selected segment of a `Segments`/`Choice`
track, a switch's thumb, a slider's thumb. It is white in both modes, with
`shadow-knob` (a close shadow and a hairline ring) so it still reads on the
light theme's near-white track, and its label is `text-knob-fg`, dark in both
modes. That ring is `border-strong` on the dark theme and `text` at 20% on the
light one, where 12% black would leave a white pill nearly invisible. A track's
own fill marks the range or the state the control is off in (`bg-fill`, or
`accent` for a switch that is on); the accent never fills the knob. Left out of
this: pressed icon buttons (`bg-fill-strong`), primary actions (`bg-fg
text-bg`) and native checkboxes, whose check is the mark rather than a knob.

Every knob is 24 px, except a switch's: a 24×16 px pill inset 2 px inside a
44×20 px track (the track shows around it), travelling 0 → 16 px, and both the
knob and the track's fill answer a toggle over 200 ms. The button's own box is
the track's 20 px, so a switch in a Settings row does not make the row taller
than its neighbours.

A segmented track is inset 3 px around its pill (`Segments`; `Choice` is its
24 px size), so the pill reads as sitting inside the track rather than filling
it.

Knobs answer the press, not just the release:

- Held, a knob swells: a switch's grows to 28 px toward the side it would move
  to (staying inside the track), a segmented pill scales to 104%, a slider's
  thumb to 115%, each over 200 ms `--ease-snappy`.
- A switch and a segmented track can be dragged as well as pressed. A
  segmented pill follows the pointer to the segment under it and picks it on
  release. A switch's knob follows the pointer and lands on the side it is
  let go nearer; a press without a drag toggles. A cancelled gesture changes
  nothing.
- The keyboard still picks with a click (Space, Enter), so a pointer
  gesture commits once, on release, and never twice.

## Focus

- Controls normally use `:focus-visible` for a ring: 2px `focus` at 40%, offset 2px. It is
  global in `index.css`; components do not add their own focus colours.
- Rings follow the keyboard: `lib/focusModality.ts` sets `data-keyboard-nav` on `<html>` on a
  Tab and removes it on the next pointer press, and every ring is drawn under it. `:focus-visible`
  alone also matches a text field and a control focused from script after a click (Radix handing
  focus back to a menu's trigger, a `.focus()` after Enter or Escape), so a click, a hover or a
  press never draws a ring or a border. Tab itself is never taken over. A component's own focus
  mark uses the `keyboard:` variant (`keyboard:focus-visible:ring-2`); fills and reveals on
  `focus-visible` (a menu row's `bg-fill`, a row's hidden button) need no gate.
- Clicking into the composer leaves its fill as it is; tabbing into it
  draws the ring on its card. Its text field has no separate outline.
- `outline-none` is allowed only on a text field whose container already
  shows focus (the composer, a search capsule).

## Elevation

Two levels, both including the 1px edge ring and both light: half the
theme's `--rc-shadow-color` (`--rc-shadow-soft`, so `#00000040` in the dark
theme and `#0000001a` in the light one), a small blur, close to the edge.
A raised surface is told apart by its edge and glass, not by a dark halo.

- `--rc-shadow-1` (`shadow-1`, `0 1px 1px` + ring): things resting above the
  chat: the jump-to-latest button, error cards over the transcript. (Toasts
  share a slight shadow under them, `0 2px 8px -4px`; the composer lifts with
  a slightly stronger `0 3px 12px -4px`.)
- `--rc-shadow-2` (`shadow-2`, `0 2px 8px` + ring): things that open over
  everything: popovers, menus, tooltips, dialogs, the command palette.

Do not hand-tune a shadow on one component: the tokens are the whole scale.

The `elevated` utility is glass (`--rc-glass-bg-strong`) + `shadow-2` +
`rounded-xl`: use it for every popover, menu, dialog, tooltip and hover
card. A tip adds only its inset and width: `tipSurface`
(`ui/primitives.tsx`) is that surface with the tooltip's text size.

## Glass

One translucency, one recipe, for every floating surface: popovers, menus,
tooltips, dialogs, toasts, the composer and the lightbox. `--rc-glass-alpha`
(how much of the surface shows through) is the one token, read off
`--rc-transparency` (Settings › Appearance › Transparency, 0–60%, default 28%,
so 72%). The fills are
steps off it — `--rc-glass-bg` (`surface-2` at `--rc-glass-alpha`),
`--rc-glass-bg-strong` at `--rc-glass-alpha-strong` (84%) for popovers, menus
and floating pills, `--rc-glass-faint-bg` at `--rc-glass-alpha-faint` (24%) for
a new thread's cards. The filter is not a token: `saturate(1.15) blur(9px)` is
written once, literally, in the `glass-filter` utility, and every surface that
blurs takes it with `@apply glass-filter`. WebKit's prefixed
`backdrop-filter` ignores CSS variables and paints no blur for one (WebKit bug
289800), its unprefixed property is behind a flag, and Linux's WebKitGTK is
that engine: a `var()` there left the glass translucent with nothing blurred
behind it (#3328). Both properties are written, the prefixed one being the one
WebKit paints with. Use `.rc-glass` or the `elevated` utility, never a
hand-made `backdrop-filter`. The glass is macOS's alone: Windows and Linux take
the solid tokens and no filter at all (Platforms, below), as does Reduce
transparency (the media query, or the system setting the shell reads) on any
platform.
Headers use the same filter tinted with the pane instead of a surface
(`--rc-glass-pane`, `bg` at 78%; 52% with `.rc-frost` over a new thread's
banner), through `.rc-header-glass`. Panes, cards and rows stay opaque. The
sidebar is opaque too, except in the macOS app: there `lib/material.ts` sets
`data-material` on `<html>`, the page goes transparent, and the sidebar is
tinted at the same Transparency over the window's native `sidebar` vibrancy
(the system's own blur). The window takes the app's light or dark mode
(`window_theme`) so the material matches the tint. Reduce transparency makes it
solid.

The one other use of that filter is the scrim a narrow window's side sheet opens
over, `.rc-scrim`: `bg` at 52%, blurred, with what it covers opaque behind it
(ui/RightPanel.tsx). No second filter is stacked on it: the sheet over a scrim is
a pane, not glass.

Nothing that draws the glass animates. A `backdrop-filter` under an element
that fades or slides is sampled from an empty group: the blur drops for the
length of the motion and snaps back at its end. So a surface that opens or
closes keeps its filter on a stable element and moves what is inside it — a
card's fill may fade (a colour, which no group follows) while its content
fades and rises.

What floats just above the composer is that same dense glass as one class,
`.rc-glass-overlay` (strong glass + `shadow-1`'s edge ring): the strip of
threads working for this one, its group card — a row on the strip's
surface, not a second glass — and the jump-to-latest pill, so the three
read as one surface. Only their radius differs. Latest is both the
surface and the control, so its hover is a fill layer over the glass
rather than a `hover:bg-…` utility a class rule would beat.

The composer floats over the transcript as one card: the field, and under it one control row with
every control the send needs. Its `/` and `@` menus are a solid drawer attached to the box's top
edge, each opened by the token at the caret, at the start of the message or after whitespace
anywhere in it: `/` lists commands, and `@` lists agents, machines, threads and the project's
files under those quiet headings, in that order. Machines are listed once another computer is
paired: this one first, then each paired one, dimmed while it is away; picking one writes `@Name`
and the message says `@Name (machine: <id>)`, the id the thread tools take in `machine`. `@` shows a few rows of each section to begin with — what the
folder's picks pointed at last, the threads used last, and each harness's own models under a
sub-heading carrying that harness's mark (left out when a harness has one row that is simply the
harness by name) — and the rest of a section waits behind its `Show N more` row, which draws it in
place, with `Show fewer` under it to put the short list back. What is typed searches every item,
not only the rows on screen.
`#` opens the same drawer straight on the threads. A keyword
is the drawer's first row while what is typed is empty or still a prefix of it — `@agents`,
`@machines`, `@threads`, `@files` — and completing one keeps the drawer open on that group, so `@agents pi`
looks inside the agents for `pi`. The arrow keys walk the rows across the groups and never onto a
heading or a harness's name; ⏎ on `Show N more` opens that section and ⏎ on `Show fewer` closes it,
and Esc closes the drawer. Everything in the card starts on one left edge: the field, the chips,
the thumbnails and the hint rows at 20px (`px-5`); the tray at 12px (`px-3`), because its round
controls carry 8px of their own, which puts their icons on that same edge.

The first Escape shows "Esc again to stop" beside the Stop button and keeps focus in the message
field. A line under the hint counts down the two-second window (hidden under reduced motion).
A second Escape within that window stops the turn. The hint clears when its window expires or the
turn ends.

The composer takes the shared glass in the sidebar's own hue: `--rc-glass-alpha` of
`--rc-sidebar` behind the shared filter, a step denser over a
new thread's picture, so what it floats over shows through instead of stopping
at a slab. It has no edge of its own: the lift under it
(`0 3px 12px -4px` of `--rc-shadow-soft`) says it floats, and the only rim it
ever draws is the keyboard's focus-within ring, `focus` at 40%. The strip under
a new thread's card has no fill and no ring. The new thread's picture cards
stay the see-through step (`.rc-glass-faint`) and everything becomes solid under
Reduce transparency.

## Spacing

The model picker puts its effort and account control above the search and model list,
inset 12px from the card edges. The card stays fixed while its model list scrolls.

One scale, on Tailwind's 4px grid: every screen takes its gaps and insets from
it, and `design.test.ts` fails on a half step that sits between two of them
(the retired 10px `2.5` and 14px `3.5`).

| px | Utility | Use |
|---|---|---|
| 2 | `0.5` | a nudge: an icon against its label, an inset separator |
| 4 | `1` | inside one control: the gap in a chip or a field |
| 6 | `1.5` | compact rows and the gap between chips |
| 8 | `2` | between controls in a row; a list's own gutter, a menu row's inline inset |
| 12 | `3` | a row's block padding, a compact tile, a popover's content |
| 16 | `4` | card padding, page gutter, a section title above its card |
| 20 | `5` | the composer's field inset, fixed by its controls |
| 24 | `6` | between sections, a page's top |
| 32 | `8` | a page's bottom, the gap a long page gives its parts |

The insets every surface shares are named in `ui/primitives.tsx` and reused
rather than retyped: `cardInset` (`p-4`), `rowInset` (`px-4 py-3`) and
`menuInset` (`p-2`). A card's text, a settings row's text and a menu row's text
all start on the same 16px line, so the surfaces agree at their edges:

- **Sidebar and header:** the sidebar's list and its toolbar rows are `px-3`
  (12px from the edge), a row is `px-2` inside it with `gap-0.5` (2px) between
  rows, and a section header, a menu row and a toolbar button take the same 8px
  inset; the header floats at `px-2` above the pane. A menu's item text lands on the same
  16px line as a settings row's.
- **Settings:** the sidebar keeps its window controls and swaps the thread
  list for Settings navigation. The main pane shows the selected page. The
  sidebar holds a 32px search field, then a flat list of pages under
  `text-callout` group labels. Each group has 12px above it. Nav rows
  share the sidebar's 34px height, 20px centered icon column, 8px gap and
  `text-callout` labels. The open page uses `bg-fill` and foreground text.
  Hover uses `bg-fill-subtle`. The page scrolls in a centered 760px column.
  Its large title holds scope and page actions. When it scrolls out of view,
  the floating header takes over. Restore defaults is available when the page
  has changed settings and resets them together.
- **Settings subpages:** a busy page keeps its everyday controls on the
  overview and groups related settings behind rows with a title, description
  and chevron. Picking a row opens its detail in the same pane and moves
  focus to its title. The back button restores the overview's scroll and
  focus. The sidebar selection stays on the parent page. Search opens the
  matching subpage and highlights the setting with `rc-setting-hit`.
- **Settings section and row:** a section is its name in `text-base
  font-semibold text-fg`, `px-4`, `mb-2` above one group card,
  `mb-8` below it before the next section. The card is `rounded-xl
  bg-surface`, one step over the page and no border, its rows divided by a
  `border` hairline. A row is `rowInset` (`px-4 py-3`, `min-h-12`): its title
  `text-sm font-medium`, its description `text-callout leading-normal
  text-fg-muted` at the row's full width, its control at the right. The same
  `Row` draws every two-line row (General, Connections, Harnesses, MCP
  servers), so the title-to-description rhythm and the row height do not
  change from card to card. The control stays on the right at the page's
  width and stacks under the text only when the row's own container is
  narrow; a card whose controls are wide (a column of switches) may stack
  them at any width.
  Buttons and segmented tracks and items are pill-rounded; controls use `h-7` (28px)
  and `bg-fill` over the card (hover and focus
  `bg-fill-strong`), with no edge, so the same control reads at every nesting
  depth; switches keep their own shape.
- **Settings footnotes:** the one line under a card is `Group`'s `footer`
  (`text-caption text-fg-muted`, `mt-2 px-4`, `max-w-[70ch]`), the same size
  and inset everywhere. A longer tip belongs in the group's `hint`, not under
  the card.
- **Settings titles, two levels:** a section that holds several named cards (an
  account under its harness in Usage, a source under Skills) names each card
  with `minor` on `Group` or `SectionTitle`: `text-body font-medium
  text-fg-muted`, an `h3`. Two `text-title3` titles never stack.
- **Settings buttons, by place:** a page has at most one primary action
  (`prominent`, `bg-fg text-bg`), and only when it creates or pairs
  something: "Add machine", "Pair device". Every other page-header action is
  the secondary pill ("Add harness", "Add account", "Refresh", "Copy
  report", "Restore defaults"), so a page never shows two white pills. A
  section header's actions are `size="sm"` pills, the one that adds to the
  section ("Add server", "New skill") and its companions ("Edit config",
  "Create with agent", "Manage servers") alike: a pill is never a `quiet`
  text button beside another pill. The same action reads the same
  everywhere: "Restart server" is the secondary pill in `RestartToApply` and
  in Diagnostics, not a primary. A page has one refresh, in its header; a row
  that can fail by itself (a harness check, an MCP reconnect) keeps its own
  icon action, revealed on hover or in the row's menu. A repeated row's
  action ("Sign in", "Revoke") is the default fill, so a list never shows a
  column of white pills. Labels are sentence case ("Restart server").
- **Settings choice tiles:** a pick between a few large options (the hosted
  agent to connect) is told by fill, never by an outline: `bg-fill-subtle` at
  rest, `bg-fill` on hover, `bg-fill-strong` for the picked one.
- **One arrow circle:** reset, restore defaults, restart, retry, run again and
  refresh all show the same arrow-circle icon (`RefreshCw`; `RotateCcw` and
  `RotateCw` draw it too). A setting that waits for a server restart shows
  `RestartToApply`, never a hand-built row.
- **Settings text with code in it:** a title, note or hint that names a command
  goes through `withCode` (settingsKit), which sets each backticked part in code
  type on `bg-fill`; the backticks themselves are never shown.
- **Settings row, description and hint:** a description is one short line
  (about 90 characters at most): what the title does not already say. Anything
  longer a person may need goes in `hint`, a tip behind a small info mark after
  the title (`Row` and `Group` in `settingsKit`), opened on hover or keyboard
  focus. Group footers follow the same rule.
- **Settings feature switch:** a section that turns one feature on (Voice,
  Computer use) carries its switch at the right of its name (`Group`'s
  `enabled` and `onEnabledChange`). Off, the section is that one line and its
  card and footer fold away, so an unused feature costs one row; on, its rows
  show under it.
- **Settings row, reset:** a row keeps the reset button of the bullet below
  where the value differs from its default.
- **Tooltip:** `tipSurface px-2 py-1` (see Tooltips and hover cards).
- **Composer:** one card, `.rc-composer` (radius `--rc-composer-radius`,
  20px, the `2xl` step), with no padding of its own: every text row in it
  is inset `px-5` (20px) and each keeps its own air. The message row is
  `px-5 pt-4`, and `px-5 pt-1.5` while pictures sit above it: their band
  carries `px-5 pt-5 pb-1`, so the field stays close under the thumbnails
  instead of doubling the gap, and a field with nothing above it keeps the
  card's own 16px. The field itself carries 6px (`py-1.5`) above and below
  its text inside the scroller. The control row at the bottom of the card
  is `px-3 pt-1 pb-3`, its round controls carrying a few px of their own,
  which puts their icons on the same 20px edge. The sidebar's hue at
  `--rc-glass-alpha`, behind the shared filter, has
  no edge and no inner highlight, only the lift under it, and a quiet
  focus-within ring for the keyboard. The card clips to its own corner. The editor reads at
  `text-body leading-normal` (21px, a hair tighter than a reply's 1.625, so a draft reads as
  something being typed), one line at rest above the control row and 208px
  at most, then it scrolls; its text carries 6px
  above and below inside the scroller, so the padding scrolls with it and
  the first and last lines keep their room (the box is sized to whole
  lines plus that padding, so one line sits centred between its two paddings
  rather than at the top of an empty second line, and the first new line
  grows the field a line instead of jumping). The edge it is cut at fades over 20px
  (`mask-image`, `.rc-field-fade`, whose two edges `lib/fade.ts` decides):
  the top once it is scrolled down, the bottom while there is text below,
  and neither when the draft fits, so a short message never dims. Typing
  at the end of a draft that scrolls takes the field to its very end, so
  the line the caret is on is never inside a faded band. A
  slash-command chip in front of it
  is that same line box, so it keeps the field's baseline. **Tokens in the draft**
  are drawn by a mirror under the field, not by an editor (the way T3 Code's
  composer keeps references in the text): the field's text is transparent over a
  copy that sets each URL on an accent pill, and each `@file` reference, `#thread`
  mention and `@agent` token on a quiet one (`state/compose.ts` `splitTokens`). The mirror
  prints exactly the draft's characters, token by token (`mirrorText`, which a test holds to
  the draft), and a token changes only its fill, its colour and its radius: never the font's
  weight, size or spacing, which would make the mirror wider than the field and drag the
  caret and the wrap points off the text. The two take the same padding, scroll
  and mask, and a token's span adds **no** horizontal padding — that is what
  keeps the caret on its character. The field's height is measured on an
  off-screen twin of it (same font, leading, padding and width, no transition,
  `lib/fieldHeight.ts`): reading the field's own box while its height animates
  reports where it still is, so the twin is asked instead and the field is
  given the final height once, which lets its 150ms transition run from the
  height it had to the height it needs — growing and shrinking alike. Under
  the field is the card's own row (`28px` controls, `.rc-composer-tray` sets
  their height): the attach button (**+**, a 16px mark at a true 2px stroke
  on the send circle's own diameter, so the row's two ends read as one pair)
  at its start, then the working agents, the model and send/queue/stop
  at its end, with no divider above it — the air between the field and the row,
  and the row's own `pt-1`, separate them. The model reads as its harness's
  icon and its name, plain on the card, `bg-fill-strong` only while its popover
  is open; beside it a second, quieter pill names the effort (or, for a harness
  that sets its own, the login it runs on) and opens a small menu: the model's
  levels from lowest to highest with its default marked and the current one
  checked, *Reset to default*, Fast mode as a switch when the model has it, and
  the harness's logins while it has more than one. The **+** rests on
  `bg-fill-subtle` (`bg-fill` on hover). The model popover is 360px wide: a
  rail of harness icons on the left (a tooltip names each, the browsed one is
  filled with a 2px accent mark on its edge, an unavailable one is dimmed and its
  tooltip says why), and beside it a search over that harness's models with the
  current one checked; typing searches every harness, each row then led by its
  harness's icon. The card is as tall as the longest harness's list (so moving
  along the rail never resizes it), up to the room the window has under the
  pill, and only the list scrolls. The search has focus on open, ↑/↓ move the
  highlight (the current model until the user moves), ⏎ picks the model and
  closes the card, ← at the start of the search moves to the rail, where ↑/↓
  move between harnesses and → returns to the search.
- **New thread screen:** a centred heading and a rotating tip above the field and its strip, with optional cards below.
  The project name in the heading opens the folder picker; there is no path line or starter prompts.
  Neither the heading nor the tip sits in a pill: over a chosen picture both take
  `.rc-text-over-image`, a halo of the pane's colour (a crisp 1px stroke plus tight and wide
  lifts, white or near-black with the theme) that holds the glyphs off the photo, and the tip
  reads in `fg` rather than muted there, so a dark photo's scrim cannot swallow it; over the pane
  itself they carry no background at all. The tip hides in short windows, and stays
  while the overview is open (its cards scroll below the field and never move it). The folder pill in the strip
  also picks the project, and its
  panel already lists the projects and ends with `Choose Folder…`. A chosen picture covers the
  whole pane top to bottom (`object-fit: cover`, no fade) under one light scrim (`bg` at 35%), so
  what is written on it stays readable in either theme.
- **New thread cards:** under an empty thread's field, a dashboard of five see-through cards
  (`.rc-glass-faint rounded-xl`, no edge ring, `p-3`, 8px apart), a step wider than the field
  (up to 1100px, centred; the field keeps the chat's own measure): the activity heatmap and this
  project's recent threads across the first row, then the last thirty days of usage, its pull
  requests and this month against the last. One height for every card, its label in
  `text-caption text-fg-muted` with a 12px icon (faint text does not read over a picture);
  six columns from `lg` (3 + 3, then 2 + 2 + 2),
  one sideways-scrolling row below it; a card with nothing to say says so in one line rather
  than collapsing. A persisted, initially closed overview toggle sits below the centred composer;
  the cards scroll in the remaining space and never move the field. Over a picture the toggle
  takes `.rc-glass`, so its label reads whatever the picture is. The cards are also the one motion
  that happens on top of the glass: opening and closing fades each card's own fill and moves what
  is inside it, and never touches the surface or its blur, which would drop for the length of the
  animation and snap back at the end.
- **Composer strip:** where a new thread will work and what it is allowed to do
  sit under the card instead of in its glass (`.rc-composer-footer`), as plain controls with no
  fill. An open thread has no strip: the composer is only its card, and Thread info holds the
  thread's Machine (hover for live stats, press to move it to another paired machine), Project
  (the project picker), Access and Branch rows. `text-callout` in `fg-muted`, 14px icons, `gap-4`
  between the groups. The thread's folder, its worktree toggle and its branch chip are on
  the left, the permissions mode and the usage meter on the right; every one of
  them is a pill whose panel opens off the pill itself, 8px away from it,
  `top` by default. The usage meter's percentage shimmers while its turn runs
  and settles on the number when the turn ends, so a live number is not read
  as a final one. The project picker is pinned above its pill whatever the
  room below, the list belonging to the card above it; the other strip menus
  open downward when the window has room under the strip and upward when it
  does not, and shrink to the room they have (at least 280px below, else
  above) rather than flipping to a side the user did not point at. The card
  is a container (`@container`), so a narrow window drops labels (the folder
  name shortens, then the worktree label and the branch chip, then the
  permission label, the folder name and the agents pill) rather than dropping
  controls or overflowing. The
  transcript scrolls under the card (its bottom padding clears the stack
  plus air) and fades out over the pane's bottom 56px, behind the card. A
  draft is kept in app storage
  under `rustcode.drafts` (400ms after typing stops, and at once when the
  window closes), so an unsent message is still there after a restart:
  sending clears the entry, a draft over 100 KB is not kept, and only the
  200 newest survive (`state/drafts.ts`).
- **Queued message:** what waits for the thread, at the end of its transcript
  (`ui/QueuedMessages.tsx`), as a sent bubble's twin: right-aligned, at most
  80% wide, `rounded-2xl`, a dashed `border-strong` edge and `bg-message/40`
  instead of the fill, the command and links as chips over the text, pictures
  and files above it. The dashed edge is what says it waits, so under it the
  `Clock` and `Queued` and its 22px icon buttons — Send now, edit, move up and
  down (with two or more), remove — are one `.rc-meta-reveal`, hidden at rest
  on the row's reserved 22px and in together on hover or keyboard focus, the
  way a sent message's time and actions are (and shown on a coarse pointer,
  which cannot hover). `Held` stays at rest when a stopped or failed turn left
  the queue waiting, since that is why nothing runs; so does `Editing in the
  composer` with Cancel. Send now follows one rule, shared with ⌘⏎, the
  composer's running-state hint and `state/queue.ts` (`sendDecision`): plain
  text steers; pictures steer on a harness whose steer takes them (Codex, and
  Claude Code through `_session/steering`); a command, a link chip or a file
  waits for the next turn, as does any message on a harness that cannot steer,
  and one sent while an approval or a question waits on a harness that reads
  steers between steps only (the built-in one). The dimmed arrow's tooltip and
  the hint are that reason (`Files go with the next turn`, `The turn is waiting
  on you: this goes with the next one`, …). The rule reads the harness's
  freshest `steering` record (`_rustcode/harnesses`, else the thread's own), so
  the hint, ⌘⏎ and the row cannot disagree, and only a harness that cannot
  queue stops the turn and sends the message in its place. It is edited in the composer,
  never in a field of its own: its pencil, or ↑ at the start of an empty
  composer, loads its text, command, links and attachments there, ⏎ saves it
  back in the queue and Esc leaves it. A row a steer takes out of the queue
  keeps the stack's place while it glides up toward the transcript and fades
  (`rc-steer-away`, 240ms, `transform` and `opacity` only), and the message it
  became lands where the turn read it. A held queue ends with Resume, which
  starts its first message. A wake turn the app sends is one quiet line in the
  notice divider's style (`Delegate finished · Fix composer focus · Pi · 3m 49s`
  for one, the working delegate's harness marks and the longest time for
  several), never a bubble; a message another thread sent says `From “…”` and is
  not the user's to edit.
- **Jump to latest:** the pill over the composer's control row (`shadow-1`,
  `.rc-glass-overlay` — the strip below it shares that surface — 30px)
  says `Latest` and, while a turn runs, what
  that turn is doing now after a `·` (`Reading files`, `Thinking · …`), so
  a reader scrolled up knows what waits. One line, truncated.
- **Tool group:** two or more finished tool calls in a row (with the
  thoughts between them) are one row, closed by a hairline
  (`border-b border-border/60`, `pb-2`) so the answer below it is told
  apart from the work: the icon of the kind most of them are in the 18px
  column, then a sentence of the two most frequent actions,
  `Read 4 files and ran 2 commands`, the rest as `performed N other
  actions`, in `text-body text-fg-muted`, the failed count in `danger`,
  and the fold chevron. The transcript's gap sets its air, not the row: 8px
  (`ITEM_GAP`) from a neighbouring tool row, from a narration paragraph or from
  a group, the same value everywhere inside a turn, and 16px (`TURN_GAP`) where
  a message starts a turn and a footer ends it. A tool row itself is quiet:
  24px high (`min-h-6`), a 16px icon in the 18px column, its title in
  `text-body text-fg-muted`, the summary in `text-body text-fg-faint`, the
  chevron only on hover. It stays that one line while it runs, a spinner in
  the icon's place: what a call printed is never drawn under it by itself, only
  in the card its chevron opens (Command or Arguments, then Output), so a running command does
  not push the turn around as it prints. A command the harness sent to the
  background returned when it started, and says so quietly after its summary
  (`Started in background` in `text-caption text-fg-faint`): its task is the
  thread's own waiting line, not a spinner on a call that already answered.
- **Subagent row:** a subagent (Claude Code's `Agent`/`Task` call,
  RustCode's `spawn_agent`) is one row in the tool rows' grammar: its
  avatar (the harness logo, or `Bot`) with a corner badge, a `Spinner` in
  accent while it works, else `Check`, `X` or `Minus`; its type in `font-medium`,
  the task in `text-fg-muted`, and while it works its current step in
  `text-accent`, done `3 steps · 42s`. Its own steps never become
  transcript rows; the chevron opens a card (`rounded-xl bg-surface-2`) of
  one-line steps and its answer. Two or more subagents in a row are one row:
  `3 subagents`, then `2 working · 42s` in accent (or `1 failed`,
  `done`), opening to a card with each agent's row. Over the composer,
  the turn's working line reads `2 agents working`, or the one agent's name
  and task.
- **Turn fold:** while a turn runs, `Working for 12s` heads it under the
  message that started it (`text-body text-fg-muted` over a
  `border-border/60` hairline), its replies and the call it makes now
  stream below, finished calls fold into tool groups, and the foot shows
  what it does now in `rc-shimmer` when no running row does. When it ends,
  its work folds under one divider where the work began, above the final
  answer: `Worked for 1m 3s ›` or `You stopped after 12s`, in the same
  type over the same hairline, which a divider right above it already draws
  (so it drops its own). The duration lives here and nowhere else; a red
  `CircleX` marks only a turn that itself failed, and a step that failed
  keeps its own count inside. The running header (`Working for 12s`) holds
  its place for 400ms after a completed turn, settling on a green check and
  `Worked for 12s` before that divider replaces it; the live line at the foot
  settles the same way when no reply is under it. A turn that wrote no answer keeps its time in
  the header (`Worked for 4s · 09:55 PM`) and has no footer, since there is
  nothing under it to copy or fork. A turn with no steps folds nothing and
  so has no header, and its duration goes with it: a short direct answer
  needs no `Worked for 2s`, and its footer says only the time.
  What stays visible: the message sent (a `rounded-2xl bg-message` bubble at
  most 80% wide, `p-3`; consecutive messages soften the corners they share,
  `rounded-tr-md` / `rounded-br-md`; its time and actions on hover, 12px,
  clipped to the bubble, the actions before the time so a steer's kept badge and
  time end flush with the bubble rather than before their empty room; the first message of a day
  keeps its time in view, with the day, `yesterday at 12:33` or `today at 09:10`, so a thread that
  ran over several days shows where each began; the row under a bubble takes the narrow gap, since
  that time line is already its air), the final answer (the replies after the last
  step), warnings and errors, and the footer, which says only the time: no
  duration, so a folded turn never states it twice. A quiet notice the app
  appends for what it did on the thread's behalf (a call an access mode let
  through, a compaction) is one divider line; the same notice back to back is
  one line that says how many (`Cleaned up a delegate's worktree · allowed by
  Full access ×6`), and any other notice keeps its own line and the order it
  came in (`state/fold.ts` `collapseNotices`).
  Nothing else in a turn draws actions: an intermediate reply, a thought and a
  tool row only narrate what the turn does, and none of them holds room for a
  hover it would answer. A finished turn's footer is its one action row, always
  in view and never waiting for a hover: 20px high (`h-5`), copy and fork at
  12px beside the time, then the Changes chip.
  A turn's changes are one line, never two: the completion card
  (`N files changed +A −R ›`, with the checks and the files it opens)
  where the harness reported one, else the checkpoint's `Changes +A −R`
  chip (which also holds *Rewind to before turn N*). The two sources are
  picked once per turn, so the numbers can't disagree. The newest finished
  turn keeps the line in view above its footer, and so does a turn with
  nothing folded: a turn whose work was only a reply has no `Worked for 2m`
  row to hold the line, and hiding it there would lose the turn's changes
  entirely. An older turn that did fold keeps its line as the last row
  inside its `Worked for 2m`, so it is there when the turn is opened and out
  of the way when scrolling past (and its rewind goes with it). The right
  panel's Changes view is the thread's own and stays as it is.
  Opening the fold shows the steps in order,
  each fading in with `rc-expand` (opacity and 4px, so nothing lays out
  under a transition; Reduce motion makes it instant). A `<button
  aria-expanded>`, so ⏎ and Space toggle it. Opened turns are kept per
  thread while the app runs; an opened old thread starts with every turn
  folded; find in thread opens them all while it searches. Folded steps are
  not rows at all, so the virtualizer and the timeline rail have fewer.
- **Rewind an attempt.** A checkpoint is an attempt, not a one-shot restore:
  *Rewind to before turn N*, in a turn's Changes chip, puts the files back to
  before that turn (the chip names it because that turn goes too) — and the
  conversation with them when the harness rewinds — and keeps the turns it
  leaves as an **earlier attempt**: the same rows, faded to 50%, under an
  *Earlier attempt* divider at the foot of the transcript (a hairline with
  `History`, how many turns it held, and *Go back to this attempt*). The
  block starts right under the last live turn — it takes over the room the
  transcript reserves for the composer instead of sitting below that blank —
  and keeps the same room under its own last row, so the faded turns scroll
  clear of the composer. The view rests a little past the live end when an
  attempt follows, so the divider and the first lines it kept read above the
  composer rather than behind it. The turns
  stay readable and clickable — messages select and copy, a reply's footer
  copies it, a turn's Changes opens its diff — but nothing in them sends the
  thread on. The divider's *Go back* puts the files where that attempt ended,
  and its confirm says the conversation cannot follow, because the engine has
  no way to restore messages it took out. An attempt whose state the engine
  could not keep says so instead (`TriangleAlert`, "The state it left was not
  kept") rather than offering a button that would pretend. The record is the
  app's, so it lasts while the thread is open (like a question's row): the
  engine's history no longer holds those turns.
  The minimap wears the same idea at thread scale, without drawing a mark of
  its own on the strip: a turn a rewind can go back to is named in that turn's
  hover card, which says `Checkpoint · turn N` (`· current` for the head, the
  newest) and offers *Rewind here*. Pointing anywhere on the strip picks that
  turn, so the strip stays the one target: the same `rewindCheckpoint` the
  Changes chip runs, which is one click with no confirm when the engine keeps
  the state it abandons (the
  button's title says so, as the chip's does) and behind its confirm when it
  cannot. The card sits clear of the strip rather than widening it, so the
  pointer only ever picks the turn it is over: it takes the pointer itself,
  holds the turn it shows while the pointer is inside, and lingers 160ms before
  it goes, so crossing into it works, while a click on its body still goes to
  the turn. Escape closes it and puts focus back on the strip, and so does a
  rewind, since the button goes with the card. The checkpoint is in the strip's
  accessible name too, so the keyboard reaches it.
  Logic: `state/fold.ts` (`foldTurns`).
- **Turn trace:** the footer's `Trace` chip, beside Changes, opens a card above it
  (`ui/TurnTrace.tsx`): the turn's own timeline from 0 to its end, one row per
  model call, tool call and delegate. A model call has no event of its own, so
  it is the stretch between the calls around it, and it is named by the
  thread's model (the round's ordinal is a suffix only when there are several);
  its bar is `accent/55`, a tool's is `fill-strong`, and a delegate's is
  dotted. The label is on the left in a 184px column and gives way in its
  middle, keeping the file name (`edit …/app.ts`), never the bar's room; the
  cost or token count and the work duration are on the right, with
  `+38s waiting` beside it when an approval held the call, and the longest row
  by work carries `Slowest`. The stretch spent waiting on the user is hatched
  (`rc-wait-hatch`) apart from the work, and the tooltip says `38s waiting on
  you`; `Duration` and `Slowest` read work alone, so an approval someone took
  their time over is not a slow call. Delegates (`spawn_agent`,
  `start_session`, `fan_out`) fold into one dotted row that opens to each
  call. `Sort` is Timeline, Duration or the number shown; `Show` switches cost
  ↔ tokens, opening on cost when the harness reported one and on tokens when
  it did not. Hovering a bar names the call, when it ran and what it used; a
  press opens the tool row's own detail (Input, Output, diffs, Copy) or the
  text a model call streamed. The label column, the track and the number
  column are one set of widths (`TRACE_COLUMNS` in `lib/trace.ts`) for the axis
  above the rows and for every row, so `0s` and the turn's duration sit exactly
  on the bars' ends; the axis is the scroller's first row and sticks to its top,
  so a classic scrollbar's gutter cannot make it a scrollbar wider than the rows
  under it. The bars are drawn inside a 4px inset at each end of the
  track (`TRACE_TRACK_INSET`), so one at the turn's first instant never touches
  the rounded edge, with `TRACE_MIN_BAR` as the floor that keeps a short call
  visible. The numbers are the engine's per-round usage
  updates, subtracted from the turn's baseline (`state/thread.ts` `TurnUsage`);
  a row a harness left unpriced stays blank rather than guessed, and a
  replayed turn (no per-call timing) has no chip at all. Logic:
  `lib/trace.ts`, waits recorded in `state/thread.ts` (`waitingOn`,
  `settledWait`).
- **Settings reset:** a row whose value differs from its default shows a small
  reset icon before its control, on hover or keyboard focus (`Row`'s `reset`).
  When the control stacks under the text, the icon leaves the flow for the
  row's top right, so stacked controls share one left edge.
- **Right panel:** one `RightPanel` for every side view (Details, Changes, Pull
  requests, Thread). Overview uses a 280px card sized to its contents, with workspace actions,
  branch, Changes, delegates and context usage. It previews up to three active delegates, with
  the remaining agents available on demand. The detailed sections are under More thread details.
  The other views use a **second card beside the chat's**, Sable-style: the chat
  view renders it into the slot after the main card (`PANEL_SLOT_ID`, `App.tsx`), so
  the chat's card narrows as it opens (its width eases over 200ms) instead of being
  drawn over, and it is never beside the board, the review or the compare view.
  Every view draws on the chat card's own surface (`.rc-panel-card`: `bg-bg`, the
  `--rc-separator` hairline and `--rc-radius-xl`), 8px from the window's top, right
  and bottom edges and from the chat's card, the window's whole height. Where the
  window draws its own controls at the top right (Windows) the card starts under the
  header's row. The chat lane always has its card's whole width.
  A pane's header row is a 44px band of tabs (`role="tablist"`): Thread info,
  Changes, Pull requests, Issues and Preview, plus the beside thread while it shows,
  each a quiet icon `Pill` with the open one filled and named. The panel's toggle
  ("Thread info", `ui/PanelToggle.tsx`) sits in the chat header. A sheet or a panel
  with the header toggle hidden provides a close control at the right end of its tabs.
  a view adds one slim toolbar (`h-9`):
  Changes says the file count and `+/−` lines, the Unified/Split switch when the
  pane is wide enough for split, the git button (commit, push, pull, open a pull
  request) and a reload. The card draws
  420px wide by default and never wider than 560, 70% of the window, or the row
  less the 360px the chat column always keeps, nor narrower than 320; it is
  fitted down when the window or the row cannot hold what was asked and comes back
  when it can. One width is kept for every tab and thread. Details is one card with no
  tabs: a header (the harness mark, the title, then status · model · age), the
  properties (Account, Machine, Project, Branch), To-dos while the agent keeps a
  plan, This thread (a context ring with Compact, then three boxes — Cost,
  Worked and Tokens — and under them, in dimmer text and no box, the rates that
  explain them: Speed, the tokens a turn read, and the share of those the
  harness served from its cache, over the thread's message and tool counts).
  Speed is the output tokens the model wrote per second of its own time, read
  from the turns this window timed, so a thread replayed from history reads `–`
  there while its prompt and cache share, taken from what the thread reported
  for the whole of it, still read. Then
  Plan limits, Changes (the first files, Review opens the diff), Pull requests,
  then Turns, which takes the height left: every turn newest first with its
  Trace chip, and a press opens its event log (`ui/TurnEvents.tsx`), every message,
  thought and tool call laid flat with a strip of its shape; View all opens every
  turn's. Opening and closing animate the
  dock's width over 200ms (see Motion) with the content pinned to the card's right
  edge, so the chat uncovers it instead of the card sliding. The left edge drags
  and answers the keyboard too: ←/→ 24px from the width on screen (Shift 96px),
  Home/End to the ends, ⏎ the default; the 8px strip straddles the edge,
  captures the pointer, and writes the width for the frame it moves on, committing
  state once on release. Escape inside the card closes the panel (unless a field
  in it is being edited), focus goes into it when a shortcut opens it with
  nothing focused, and closing hands focus back to whatever had it, else to the
  header's toggle. While it is closed or closing it is `inert` and takes no
  pointer, so nothing it draws can be reached. The panel belongs to the
  thread: each thread keeps the view it was last showing, and opening a thread
  restores exactly that (`state/store.ts` `panelByThread`, next to the width it
  keeps in `ui/RightPanel.tsx`). A thread never seen opens on Overview in a wide window and closed in a narrow one. A view the thread cannot show when it comes
  back (Pull requests in a project without them, the Thread tab with nothing
  peeked) opens nothing rather than a view the user did not pick. ⌘⇧B toggles
  it, opening the thread's own view when it has one, else its overview
  (Details); closing it by hand is kept on that thread alone, so picking it
  again leaves it closed and another thread comes back to its own. Opening the
  thread its Thread tab shows ends the peek and returns the panel to that
  thread's own view, and a new thread ends it too. The new-thread screen opens
  without a panel, though ⌘⇧B still opens one there. Settling the selected
  thread while the chat is showing (its menu, the palette, the sidebar) closes
  the panel and leaves it for the new-thread screen in the same folder, with
  the same Undo the sidebar offers; settling from the board, review or compare
  stays on that view, and a status set by an agent or the engine never moves
  the screen. A thread that is settled and open in the chat says so in one glass
  capsule above the field, the same `.rc-glass-overlay` as the jump-to-latest
  pill — a `success` tick, *Settled*, and a quiet *Unsettle* pill — because
  settling it was the way it left the screen, and one press puts it back to
  idle where it is.
  Below 980px of window there is no room for both columns: the panel opens as a
  **sheet** over the chat instead — `w-[min(88vw,380px)]`, full height at the
  window's right edge, `bg-surface` and `shadow-2` (opaque, because it opens over
  a scrim that is already blurred) with the same header row — over a `.rc-scrim`
  (`bg` at 60% with the shared glass filter). Escape, a press on the scrim or the
  close button puts it away; there it is a dialog and takes `aria-modal`. The
  whole stack of controls under the transcript — composer, its slash drawer,
  approvals, linked threads, a report — keeps its own z-order; the docked card
  shares no space with any of it, so opening the panel can never cover a field
  being typed in.
  Details lists what a thread is, in titled sections that drop out when
  they have nothing to say: harness, workspace, linked threads, subagents with
  status and elapsed time, plan, the timed approvals still in force
  (`Allowed`, each with its minutes left and Revoke), and usage.
- **Switch row:** where a thread's model or effort changed after its first
  message, a quiet divider (`gpt-6-luna → gpt-6-astra · Medium → High`). Picks
  with no message between them are one row; the engine records it in the
  history on harness threads, so it survives a reload.
- **Approval row:** an approval waits as a row in the transcript, at the call
  it is about (`ui/AttentionCards.tsx` `ApprovalRow`): the `Hand` in the
  risk's tone in the 18px column, `Waiting for approval` in `font-medium`, a
  risk badge, then the command or title in `font-mono`, with `1 of N` when the
  turn waits on a batch. The risk (`lib/approval.ts` `assessApproval`) tints
  the icon and badge and nothing else: `success` reads *Read-only*, `warning`
  *Risky* or *Changes files*, `danger` *Destructive* — a tree deletion, a
  forced push, a dropped table, sudo, or a write outside the thread's folder.
  An unknown tool is *Risky*. Under it, indented 26px, one body at most 160px
  tall that scrolls: for a command, the key–value preview (Command, Folder,
  Path), then the change it would make (`DiffView`), then its reason when it
  has one. An edit has no block: its diff header already names the file and
  its `+N −M`, and a `why` repeating the path is not drawn. Then its answers
  as 24px pills: Decline `esc`, Approve `⏎` (once), and a Grant menu — *Allow
  for* *1 hour* or *Always allow*, the engine's other answers, and *Allow all
  N waiting*. A *Destructive* call offers no grant, here or in the bar or the
  inbox, whatever the engine listed; it is answered once or declined. It sits
  2px from the call above it, like the tool rows do. An approval whose call is
  not on screen yet (or is folded away) goes to the foot of the transcript,
  where it can still be answered.
- **Approval bar:** the card over the composer keeps one slim line for the
  same approval — `Waiting for approval · <subject>`, its risk badge (the
  icon carries the risk in a tip) and the same answers (`elevated
  rounded-2xl`, `min-h-[34px]`, `py-1`) — because it is the target for the
  keys: 1–9 pick a visible answer in the engine's order (reject, hour,
  always, allow once; a destructive call has only reject and once), `⏎`
  approves and `esc` declines, whenever no field, menu or dialog has the
  keyboard. The body is not repeated there; it is read in the row. A message
  sent from the composer meanwhile declines it and tells the agent what to do
  instead.
- **Answered approval:** the bar folds into one settled line where the card
  was (`ResolvedApprovalBar`, `rc-resolve`, 180 ms): a `CircleCheck` in
  `success` for an allow or the `Hand` in `text-fg-muted` for a decline, then
  `Allowed edit src/app.ts · once`, `Allowed cargo test --lib · 1 hour` or
  `Declined git push --force`. It stays `RESOLVED_APPROVAL_MS` (1.8 s) and
  then drops away over `RESOLVED_EXIT_MS` (140 ms, `rc-resolve-out`, fade and
  4px down, `ease-in` as a closing surface is), so an answer has a visible
  result instead of a card vanishing under the pointer.
- **Question panel:** a question waiting on the user is a panel over the
  composer (`ui/AttentionCards.tsx` `QuestionCard`, `rc-composer-card px-5 py-4`,
  `rc-in`), sharing the composer's surface, glass, shadow and `--rc-composer-radius`
  corner, not in place of it: the composer stays below with its draft, so the thread
  and the user's own words keep their place while the question is answered.
  The header (`h2`, accent) names the question and, for a set asked one after
  another, `2 of 3` (`step`/`steps` in the request's `_meta.rustcode`); the
  question scrolls past 168px so a long one leaves its answers in view. The
  panel takes focus when it appears unless a field has it, never its first
  answer, so ⏎ cannot send an answer nobody chose; ↑/↓, Home and End move
  between answers, 1–9 pick one, esc dismisses outside a field, and once
  answered focus goes back to the composer's field. A question that takes the
  user's own answer also takes files: a `Paperclip` beside Send (Attach
  files), a paste into the field or a drop on the panel (a dashed accent
  outline while a drag is over it), shown in the composer's strip
  (`ui/Attachments.tsx`). An answer leaves the panel as the settled line
  approvals use (`Answered: Plain · 2 files`, `rc-resolve`); reduced motion
  makes both instant.
- **Question row:** an answered question stays in the transcript
  (`ui/Rows.tsx` `QuestionRow`, `bg-fill-subtle rounded-lg px-3 py-2`): the
  header in `font-medium` after a `MessageCircleQuestion` in accent, the
  question itself in `text-fg-muted` (three lines at most), and the answer
  under a `CornerDownRight` in `success`, then the names of any files the
  answer carried as `bg-fill` chips with a `Paperclip`. It is not folded away
  with its turn. A question still waiting keeps its form over the composer, since its
  answer is a choice; only the answer leaves a row.
- **Plan card:** a thread's plan, at the foot of the transcript
  (`ui/PlanCard.tsx`): `rounded-2xl bg-surface p-4`, a `ListChecks` and
  `Plan` in `font-semibold` with `3 of 8 left` in `text-fg-muted tabular`, a
  Copy button and Implement (a prominent 24px pill that sends `Implement the
  plan.` as an ordinary message; it is only there while the plan waits on
  you). Its steps are one line each, `text-body` with a 6px status dot
  (`success` done, `accent` now, `warning` blocked, `fill-strong` next) and
  done steps in `text-fg-muted`. A step the agent marked blocked says
  `Blocked · <reason>` under it in `text-caption`, the word in `warning`, and
  a blocked step counts as left rather than done. A step carries its clock at the right in `text-caption
  text-fg-faint tabular`: the time it has run while the turn is on it, its
  whole time once it is done, and nothing when the app did not see it start
  (`state/steer.ts`). Under the step the turn was on sits each steering note
  it read there, as `Steered: <first line>` (`ui/SteerMark.tsx`); a click, or
  the hover tip, gives the whole note and when it was sent. Past 220px it
  clips and fades over its last 24px, with `Expand · N steps` under it;
  expanded, it shows whole and offers `Collapse`. It is drawn while a turn
  works through the plan — live, with the running step's clock — and once the
  thread waits on you with something left; an all-done plan still draws it
  while it holds a note, and otherwise leaves no card. The header's popover
  remains available. Thread info draws the plan as To-dos, with context under This
  thread and plan usage under Plan limits.
- **Steering note:** a message sent into a running turn says where the turn
  read it. The plan card marks it on the step that was active then; a thread
  with no plan, or a plan rewritten past that step, gets a quiet row in the
  transcript instead (`ui/Transcript.tsx`), on the divider's own line under the
  message it was sent as (`Steered: use the fast path`, in `accent` behind a
  `CornerDownRight`). Either marker is one line at rest and stays out of the
  turn's fold, and opening it — a click, or the hover tip — shows the whole
  note and when it was sent. The note is the app's own record of the turn, kept
  while the thread is open and not replayed from history.
- **Jump to latest:** `.rc-glass-overlay rounded-full`, centred 8px
  above the composer stack and above its drawer when one is open, over it
  in z.
- **Error card:** `rounded-lg bg-surface px-4 py-3`, the icon in `danger`
  (or `warning` for notices), text `text-fg-muted`, actions at the right
  as secondary pills. No coloured border or tinted background.
- **Markdown in a reply** (`ui/Markdown.tsx`): 14px at 1.625 in `fg` at 90%,
  the blocks in one column with a 10px gap and no block margins of their own.
  A heading takes one more step above it than the gap gives it (h1/h2 12px,
  h3 8px, h4 6px) so it groups with the text it heads; bold is semibold 600,
  never the browser's 700. A fenced block is one `rounded-lg bg-code-bg`
  surface — the one the terminal and a reply's own diagrams use, so two fences
  in one reply do not read as two materials — with a `text-caption
  text-fg-muted` language in its head, a Copy pill, and the code in
  `font-mono text-callout leading-[18px]`, scrolling sideways rather than
  wrapping. Inline code is `rounded-sm bg-fill` at 0.85em; a task item's
  checkbox is its marker (no bullet beside it, the box in the marker's place);
  nested lists step their marker (disc, circle, square; decimal, letters,
  roman) rather than only indenting; a table sits on its own `bg-fill-subtle`
  card with a hairline under every row but the last; a quote is that same card
  with a 3px bar in the gutter. Pictures, `hr`, links and formulas follow the
  radius and token rules above.

## Do / Don't

| Do | Don't |
|---|---|
| Use a token class or `var(--rc-…)` | Write `#hex`, `rgb()`, `zinc-800`, `text-white` |
| Separate with a surface step | Outline every card with a border |
| Name a radius step | Write `rounded-[14px]` |
| Take a gap from the spacing scale | Write `p-3.5`, `px-2.5` or `gap-7` |
| Show focus with `:focus-visible` only | Recolour a field's border on focus |
| Mark state with the accent | Fill primary buttons with the accent |
| Keep subtrees mounted; toggle visibility | Remount a view on open, or key it on hover |
| Change colour or opacity on hover | Change size, padding or border width on hover |
| Put hints in secondary text inside popovers | Let a tooltip cover a neighbouring control |
| Use the glass tokens for floating surfaces | Hand-tune a `backdrop-filter` or blur a pane |
| Make a labelled button a pill | Make a labelled button a circle |
| Let `index.css` time hover | Add `transition-colors duration-200` to a control |

Retired class names (failing `design.test.ts`): `fg-2`, `fg-3`, `fg-4`,
`fill-1`…`fill-4`, `hairline`, `brand`, `brand-fill`, `chat`, `field`,
`attention`, `info`, the `surface` utility (now `elevated`), `shadow-float`,
`shadow-panel`. Off-scale spacing (`p-3.5`, `px-2.5`, `gap-7` and the like) is
held by the spacing scale's test, not this list.

## Mermaid diagrams

Diagrams fit the chat column and use the transcript's scroll. Click a
diagram to open it in the lightbox for a closer look. Use
`A@{ icon: "rc:brain", label: "Orchestrator", form: "rounded" }` in a
flowchart to draw a bundled icon node. The `rc` pack includes `book`,
`brain`, `check`, `display`, `download`, `edit`, `message`, `search`, and `tools`.
