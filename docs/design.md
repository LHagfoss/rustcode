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
- **Opaque panes, glass floats.** Panes and cards are solid by default;
  what floats over them shares one glass (below).

## Polish and redesign

Start with the task. Look at the current screen beside a similar one that
works well. What should the user notice first? What can they do next?

- **Cut repetition first.** Use the plan title once. Drop “Plan ready”
  above it. Put optional context behind Info. Keep the affected target,
  risks and consequences visible before a decision.
- **Make actions easy to find.** Give a lone secondary action a direct
  control. Keep labels on decisions. Reuse the spacing, alignment and
  action order of similar views.
- **Leave room to read.** Let a long row use a second line. Keep controls
  steady when text wraps, status changes or hover actions appear.

Compare before and after with the same content and state. Try a narrow
view with a long example. For a family of controls, check them side by
side. When showing variants, vary what stays visible or how the user
finishes the task.

## Tokens

Every theme sets exactly these, as CSS variables `--rc-<token>`. In theme
files and the engine snapshot the names use underscores (`surface_2`,
`text_muted`).

| Token | Use | Default dark | Default light |
|---|---|---|---|
| `bg` | The main panel: an inset, rounded card over the window (`.rc-main-panel`) | `#151515` | `#ffffff` |
| `sidebar` | The window and the sidebar on it, a step darker than `bg` in dark | `#000000` | `#fafafa` |
| `surface` | Resting cards: composer, settings groups, error cards | `#1b1b1b` | `#f4f4f5` |
| `surface-2` | Raised: popovers, menus, dialogs, tooltips, toasts | `#212121` | `#ffffff` |
| `surface-3` | Raised over raised: kbd, a hover label or a tooltip drawn on a popover | `#262626` | `#e4e4e7` |
| `border` | Hairlines and the edge ring of raised surfaces | `#ffffff14` | `#0000000f` |
| `border-strong` | A line that must read: a chart marker, a dashed outline, the knob's ring | `#ffffff1f` | `#0000001a` |
| `text` | Primary text and icons | `#f5f5f5` | `#18181b` |
| `text-muted` | Secondary text, idle icons | `#a3a3a3` | `#52525b` |
| `text-faint` | Metadata, placeholders, disabled | `#8f8f8f` | `#63636b` |
| `accent` | Links, toggles on, progress, selection marks | `#60a5fa` | `#1b4ed8` |
| `accent-text` | Text and icons drawn on `accent` | `#0a0a0a` | `#ffffff` |
| `danger` | Errors, destructive actions | `#f87171` | `#b91c1c` |
| `success` | Passed, connected, added lines | `#34d399` | `#065f46` |
| `warning` | Needs you, warnings | `#fbbf24` | `#92400e` |
| `focus` | The keyboard focus ring (drawn at 75%) | `#60a5fa` | `#1b4ed8` |
| `selection` | Selected text | `#60a5fa40` | `#1b4ed833` |
| `code-bg` | Code blocks, diffs, terminal | `#111111` | `#fafafa` |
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
| sm | 10 | `rounded-sm` | Branch chips, small inputs |
| md | 12 | `rounded-md` | Tooltips, fields, list rows, inputs, a reply's code blocks |
| lg | 14 | `rounded-lg` | Cards (tool output, error card), settings rows, pictures in replies |
| xl | 20 | `rounded-xl` | Settings group cards, dialogs, the command palette, large panels, hover cards, toasts |
| menu | 14 (`xs` + 8) | `rounded-menu` | Menus and popovers use the `xs` step for rows |
| 2xl | 24 | `rounded-2xl` | The settings panel |
| composer | 16 | `--rc-composer-radius` | The composer's box (`lg` + 2), around its round controls |
| 3xl | 30 | `rounded-3xl` | The largest floating surface (nothing uses it yet) |
| full | — | `rounded-full` | Every button: labelled (`Pill`) and icon-only; selects, segmented controls, status chips, toolbar clusters, switches, avatars, dots, trackbars |

In the chat a component names its **role** instead of a step; each role is
one of the steps above, so a theme's radius still scales it:

| Role | Step (default px) | Tailwind | Used by |
|---|---|---|---|
| inline | xs − 2 (4) | `rounded-inline` | Inline code in a reply, keycaps |
| chip | sm (10) | `rounded-chip` | Compact controls H20–28: footer actions, tool rows' hover fill, thread chips |
| row | lg (14) | `rounded-row` | Standard controls H32–40 and single-line rows |
| block | xl (20) | `rounded-block` | Diffs, tool output bodies, file and preview cards, sent and queued messages and answers |
| bubble | 2xl (24) | `rounded-bubble` | Independent cards |
| panel | 3xl (30) | `rounded-panel` | The composer, dialogs, panels |

A nested inset takes the outer radius minus the inset, and a hover fill keeps
its container's radius, so no crescent shows between them.

The main pane and docked side panel sit 8px inside the window. To keep the
frame even through the corners, `--rc-pane-corner` subtracts that inset from
the estimated window radius (16px on macOS, 8px on Windows 11 with a 4px floor).
The resulting 8px and 4px corners are independent of theme rounding. Linux keeps
the theme's `rounded-xl` step.

A theme's `radius` (`sharp`, `default`, `round`) scales the steps
(`sharp`: 2/3/4/6/8/10/12, `round`: 8/12/14/18/24/30/36); components only ever
name a step. No arbitrary radii (`rounded-[14px]`), no `rounded-4xl`. A child
inside a padded parent takes the parent's radius minus that padding.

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

Sliders and segmented controls use a white thumb with a hairline ring
and `shadow-knob`. Switches use a foreground thumb on a muted track when
off and a background thumb on a foreground track when on.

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

- Controls normally use `:focus-visible` for a ring: 2px `focus` at 75%, offset 2px. It is
  global in `index.css`; components do not add their own focus colours.
- Rings follow the keyboard: `lib/focusModality.ts` sets `data-keyboard-nav` on `<html>` on F6, thread list navigation or
  an allowed Tab and removes it on the next pointer press, and every ring is drawn under it. `:focus-visible`
  alone also matches a text field and a control focused from script after a click (Radix handing
  focus back to a menu's trigger, a `.focus()` after Enter or Escape), so a click, a hover or a
  press never draws a ring or a border. Tab navigation is off by default outside forms, menus, listboxes and modal dialogs. A component's own focus
  mark uses the `keyboard:` variant (`keyboard:focus-visible:ring-2`); fills and reveals on
  `focus-visible` (a menu row's `bg-accent/12`, a row's hidden button) need no gate.
- The composer keeps its fill and has no outline. The caret shows where typing goes.
  Individual controls retain their keyboard focus indicators.
- Other text fields may use `outline-none` when their container shows focus.

## Elevation

Two levels, both including the 1px edge ring and both light: half the
theme's `--rc-shadow-color` (`--rc-shadow-soft`, so `#00000040` in the dark
theme and `#0000001a` in the light one), a small blur, close to the edge.
A raised surface is told apart by its edge and glass, not by a dark halo.

- `--rc-shadow-1` (`shadow-1`, `0 1px 1px` + ring): things resting above the
  chat: the jump-to-latest button, error cards over the transcript. (Toasts
  share a slight shadow under them, `0 2px 8px -4px`; the composer lifts with
  a slightly stronger `0 3px 12px -4px`.)
- `--rc-shadow-2` (`shadow-2`, `0 8px 24px` + ring): things that open over
  everything: popovers, menus, tooltips, dialogs, the command palette.

Do not hand-tune a shadow on one component: the tokens are the whole scale.

The `elevated` utility is glass (`--rc-glass-bg-strong`) + `shadow-2` +
`rounded-xl`: use it for every popover, menu, dialog, tooltip and hover
card; menus and popovers take `rounded-menu` over it, tooltips `rounded-md`. A tip adds only its inset and width: `tipSurface`
(`ui/primitives.tsx`) is that surface with the tooltip's text size.

## Glass

One translucency, one recipe, for every floating surface: popovers, menus,
tooltips, dialogs, toasts, the composer and the lightbox. `--rc-glass-alpha`
(how much of the surface shows through) is the one token, read off
`--rc-transparency` (Settings › Appearance › Transparency, 0–60%, default 28%,
so 72%). The fills are
steps off it — `--rc-glass-bg` (`surface-2` at `--rc-glass-alpha`),
`--rc-glass-bg-strong` at `--rc-glass-alpha-strong` (84%, so the blur shows through behind readable rows) for popovers, menus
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
Headers use a lighter blur (`saturate(1.15) blur(5px)`, `header-glass-filter`)
tinted with the pane instead of a surface
(`--rc-glass-pane`, `bg` at 62% with a 52% legibility floor; 42% with `.rc-frost` over a new thread's
banner), through `.rc-header-glass`. The Windows composer keeps a `52%` legibility floor at high Window transparency. On Windows, `:root[data-platform="windows"]` raises `--rc-separator` to 8% (`var(--rc-fill)`) so dark pane borders stay discernible without changing macOS or Linux. Settings › Appearance › Effects & layout › Window transparency adjusts the
sidebar, main pane, side panel, cards and floating surfaces together. It
appears when the desktop shell supplies native material: macOS vibrancy
or Windows 11 Mica. The pane tint keeps 8% of its theme color at the maximum.
The window takes the app's light or dark mode (`window_theme`). Reduce
transparency restores solid fills.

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

The jump control floats above the composer with the `.rc-glass-overlay`
surface. It uses a fill layer over the glass on hover. Thread launches, agent
status and reports move with the transcript. Pending requests stay above the composer.

The composer floats over the transcript as one card: the field, and under it one control row with
every control the send needs. The idle field says “Ask anything…”. Type `/help` and press Enter or choose
**Composer shortcuts** in the command palette to search examples, available commands and keyboard shortcuts.
Its `/`, `#` and `@` menus are a solid drawer attached to the box's top
edge, each opened by the token at the caret, at the start of the message or after whitespace
anywhere in it: `/` lists commands, and `@` lists agents, machines and the project's
files under those quiet headings, in that order. Machines are listed once another computer is
paired: this one first, then each paired one, dimmed while it is away; picking one writes `@Name`
and the message says `@Name (machine: <id>)`, the id the thread tools take in `machine`. `@` shows a few rows of each section to begin with — what the
folder's picks pointed at last, and each harness's own models under a
sub-heading carrying that harness's mark (left out when a harness has one row that is simply the
harness by name) — and the rest of a section waits behind its `Show N more` row, which draws it in
place, with `Show fewer` under it to put the short list back. What is typed searches every item,
not only the rows on screen.
`#` opens the same drawer for threads, including running delegates. A keyword
is the drawer's first row while what is typed is empty or still a prefix of it — `@agents`,
`@machines`, `@files` — and completing one keeps the drawer open on that group, so `@agents pi`
looks inside the agents for `pi`. The arrow keys walk the rows across the groups and never onto a
heading or a harness's name; ⏎ on `Show N more` opens that section and ⏎ on `Show fewer` closes it,
and Esc closes the drawer. Everything in the card starts on one left edge: the field, the chips,
the thumbnails and the hint rows at 16px (`px-4`); the tray at 8px (`px-2`), because its
controls carry 8px of their own, which puts their icons on that same edge.

Escape in the idle message field clears the draft and its attachments. While a turn runs,
Escape keeps the draft intact. The first Escape shows "Esc again to stop" beside Stop or Queue
and keeps focus in the message
field. A line under the hint counts down the two-second window (hidden under reduced motion).
A second Escape within that window stops the turn. The hint clears when its window expires or the
turn ends.

The composer takes the shared glass in the sidebar's own hue: `--rc-glass-alpha` of
`--rc-sidebar` behind the shared filter, a step denser over a
new thread's picture, so what it floats over shows through instead of stopping
at a slab. The composer and compact Thread info share the same
border and shadow, including any theme override for `composer_border`. The strip under
a new thread's card has no fill and no ring. The new thread's picture cards
stay the see-through step (`.rc-glass-faint`) and everything becomes solid under
Reduce transparency.

## Spacing

The composer has separate model, effort and account buttons. Hover the
account icon to see the selected login. Scroll over a button to change its
value, even with its picker open. The model button follows Latest, falling
back to the current harness’s models when fewer than two recent choices
are available. Scrolling inside the list moves the list. Model search also
accepts harness names and account aliases. An account result names the
model, harness and account together.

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
  (12px from the edge), a row is `px-2` inside it with `gap-px` (1px) between
  rows, 5px between cards, and a section header, a menu row and a toolbar button take the same 8px
  inset; the header floats at `px-2` above the pane. A menu's item text lands on the same
  16px line as a settings row's.
- **Settings** uses a 32px navigation row and a fixed breadcrumb with scope
  and actions. Page sections have a 28px gap, with headings 8px above each
  card. Keep labels and descriptions above the control on narrow rows.
- **Popovers and menus:** the surface is `menuInset` with rows at `px-2 py-1`, at least 32px tall;
  a content popover (`popoverSurface`) is 12px, its own sections 8px apart.
- **Cards:** `cardInset` (16) for a card that holds content; a compact tile or
  a row inside a card takes 12, never 14.

The chat lane is **736px**
(`--rc-chat-content-max-width`, 46rem) for the transcript's rows and the
composer alike. Use a 12px gutter until the chat pane reaches 40rem, then
48px. Count the space reserved by classic scrollbars toward that gutter on
both sides. Measure the room for Thread info against the whole pane so
activity and the composer share both edges.

Short activity headers, alerts and file summaries fit their content up to
36rem. The chevron follows the label. Agent cards share a 28rem cap.
Delegate starts and results use up to 42rem. A single delegate shows its
status, duration and harness under the title. Its recorded result replaces
the launch where the result arrived. Grouped results stack the status under
the title below 28rem. Requests have up to 36rem for controls. A narrower
lane takes precedence. Event lines sit left-aligned without flanking rules,
and finished `Worked` folds open directly to a flat single-rail list of steps.
Replies, code, diffs and interactive output can use the whole lane.

Settings › Chat › Chat width moves that one cap and nothing else: Wide is
72rem, Full is the pane's own width. The right panel is the one thing that
narrows the column: it is docked beside it in the same row, so the chat keeps
its lane and re-centres in the room that is left (Right panel below).

## Type

Inter (bundled, `@fontsource-variable/inter`, the same face on every OS) /
SF Mono. Settings › Appearance › Font picks Inter, System (the platform's own
face, below) or Rounded (SF Pro Rounded on Mac, Nunito on Linux). Settings › Appearance › Text size
picks Default, Large or Larger. Each step adds one pixel to reading and caption sizes.
On macOS the webview uses native smoothing and text rendering. Inter uses 580 for semibold.
Sizes below are Default / Large / Larger. Sent messages and replies share
`text-reading` and the chat line height. Replies use the primary foreground.

| Class | Size / line (Default · Large · Larger) | Use |
|---|---|---|
| `text-caption` | 11/14 · 12/15 · 13/16 | Metadata, badges |
| `text-sub` | 12/15 · 13/16 · 14/17 | Sidebar secondary lines, section headers |
| `text-callout` | 13/17 · 14/18 · 15/19 | Controls, chips, secondary copy |
| `text-body` | 14/19 · 15/20 · 16/21 | Body, rows, tool rows |
| `text-reading` | 15/24 · 16/25 · 17/26 | Conversation prose |
| `text-title3` | 16/21 · 17/22 · 18/23 | Card titles |
| `text-title2` | 18/23 · 19/24 · 20/25 | Onboarding, a document's headings |
| `text-title` | 23/29 · 24/30 · 25/31 | Empty-state heading |

The chat reads on two named line heights that follow the text size:
`leading-chat` (body + 10px, 24px at Default) for replies and sent messages,
and `leading-chat-sub` (callout + 7px, 20px) for a row's secondary line. Its
rhythm is tight, then airy (`ui/transcriptHeight.ts`): the steps of the work
(tool rows, thoughts, groups) sit 4px apart, 4px below `Worked …` for a step or 8px for prose,
other items of a turn 12px apart, a reply's blocks 10px apart, the footer 16px
under the answer and turns 28px apart. A footer between an answer and
an automatic update keeps 4px on either side, with room for its controls. Sent messages, steers and answers use `px-4 py-3` on
`rounded-block`, at most 80% of the lane. A sent message’s actions fade in to the left
of its metadata, keeping the timestamp aligned with the bubble’s right edge.
A tool row is its 16px icon, a `text-callout` title, a 2px dot and a `text-callout` summary
on one line. A failed command keeps its title grey and ends on
a neutral capsule with a red
dot and the exit code, which never truncates. The footer's actions stay in view
on the newest turn when it ends in a reply; an older turn's fade in (100ms) on
hover or focus in room the row keeps, and stay visible on touch. They come
last in the row, after the Trace and Changes chips, so hidden actions never
leave a gap before a chip.

Weights: 400 body, 500 controls and selected rows, 600 titles. Numbers
that change use `tabular`.

## Motion

- **Live background** (`ui/LiveBackdrop.tsx`, engine in `lib/backdrop/`,
  ported from Sable, MIT): the one ambient loop. It draws in a Web Worker on an
  OffscreenCanvas (the main thread where that is missing), only while visible
  and the window is focused, rests to a still frame after 20 s without input
  or a running turn, sheds effects and frame rate under load, and holds still
  under Reduce motion. Its colour is the only colour outside the accent and
  the state colours: the harness's own (as its mark), or the accent. It
  answers moments with one-shot beats (`fieldBeat` in `lib/backdrop/events.ts`):
  `send` from the composer, `done` and `fail` when a turn ends.

- Hover: **in 60ms, out 120ms** (`--rc-hover-in`, `--rc-hover-out`),
  set once for colour in `index.css` for every button, link, row,
  switch and menu item, and for the row the keyboard lands on. Components
  never add `transition-colors` or their own hover duration.
- Compact buttons lift slightly under a fine pointer, compress over 65ms on press and
  settle over 210ms with a small overshoot. Use `.rc-icon-button` for quiet round
  actions and `Pill` for labels, which scale less to keep text readable. Single SVG
  buttons share the icon motion. Other buttons and disclosure summaries use a smaller
  scale change so wide rows stay aligned. Keep glide rows, menu items, drag handles
  and switches still. Skip scaling under Reduce motion.
- The sidebar and Settings' section list share one gliding highlight (`ui/GlideHighlight.tsx`): one
  fill for the hovered row and one for the open row, moved by `translate` from row to row, instead
  of a fill per row. It starts on the row the pointer enters, fades when it leaves, hides while the
  list scrolls, and jumps under Reduce motion. Layout is read once per row entered. A press shrinks
  the fill behind the text, never the text. A row opts in with `data-glide-row`, and
  `data-glide-current` while it is open. A nested row's `data-glide-inset` starts its fill at the
  end of its tree line. Hover never moves a row's contents: its buttons fade in over the marks and
  status at its end, which always keep their room, and the hover card is its only popover.
- Everywhere else what is filled on hover is pure CSS `:hover` (or Radix's `data-highlighted`). No hover
  state in React (`onMouseEnter` setting an id); a keyboard-driven list may
  keep a selected index. Menus, the model picker and the command palette use `bg-accent/12` for the highlighted row. A popover's menu row
  has neither hook, so it fills on `:hover` and `:focus-visible` itself. Row
  menus are `modal={false}`, so other rows keep answering the pointer while
  one is open.
- Opening: popovers, menus, tooltips 160ms `--ease-snappy` (fade + 4px);
  closing 120ms `ease-in`. Dialogs 180ms.
- A screen the sidebar or a shortcut opens (Settings, the inbox, the board,
  the dashboard, Jobs, Machines, a review, a comparison) enters with `rc-in`
  (200ms `--ease-snappy`, fade + 4px), keyed on the kind of view in
  `App.tsx`. Switching threads does not animate: the new-thread hand-over
  must move nothing, and a thread you flip between should be there at once.
- Nothing animates layout on hover. Height transitions only for folding
  sections (`ui/Fold.tsx`: the sidebar's sections, a Settings row's details,
  an inline add form, a card a feature switch turns on), and for the plain composer field (150ms `--ease-snappy`); the formatted one takes
  each line's height at once. The transcript stays pinned to its end as the card rises.
- Panels and sheets never animate the room they take across the chat as a
  matter of course: every frame of it reflows the transcript, so a slot's
  `width`, `height`, `top` or grid rows only change on the one animation that
  is about the slot opening or closing — the right panel docking in and out,
  which runs 200ms `--ease-snappy` (`ui/RightPanel.tsx`), the sidebar hiding
  and showing (220ms, `.rc-sidebar-slot`, in step with its surface's slide and
  the header's inset, so the chat glides with it), and the composer's
  field gaining or losing a line, which the pinned transcript follows. Every
  other width a panel takes — a tab switching it, the window resizing it down,
  the end of a drag — is committed with the transition off in the same frame,
  so nothing glides. A panel's left edge also widens it frame by frame while it
  is dragged: that width is written to one custom property on the dock, never
  to React state, which is committed once the pointer is up. Animate only
  `transform`, `opacity` and those two; never `filter` or `box-shadow` on
  something that moves every frame.
- Toasts rise in with `rc-toast-in` (220ms, from 10px below) and drop away
  in 140ms `ease-in` (at a top position `rc-toast-in-top` and `rc-toast-out-top`, from and to
  above); a drag slides it toward its edge only (other ways rubber-band at
  a sixth) and it snaps back or flies off that edge in 160ms, and a card shown meanwhile takes the top of the stack. At rest only
  the front card is in flow, the ones behind peeking 6px above it; hovering or
  focusing the stack fans them out 8px apart (`transform` only).
- A new transcript row rises in with `rc-row-in` (260ms, fade + 6px), once:
  rows there when the thread opened, or remounted by the virtualizer, do not.
  A status dot that appears pops in (`rc-dot-in`); a segmented control's
  selection slides (`translate`) to the new segment. A count that changes rolls
  its digits vertically in 220ms `--ease-snappy` (`ui/RollingNumber.tsx`),
  keeping each column's place from the right, so 9 → 10 rolls the units and
  grows a tens.
- A message sent from the composer flies instead of rising: it starts a
  little inside the field's card (at 96%) and lands in its row in 220ms
  `--ease-snappy`, `transform` and `opacity` only, so nothing around it moves
  (`lib/sendFlight.ts`). The composer is found by the marker on its card. It
  starts at the card whatever the gap above it, so a message whose row rests
  above the field (its own `Working` line, a reply already streaming) rises
  into place instead of fading where it stands; the row travels at most 220px.
  Only a message typed here flies, and only once: the item the app sends from
  the composer is marked (`thread.ts` `beginTurn`), so a wake, a resume, one
  another thread or a view sent, and the history a thread opens with keep the
  plain row rise, and a flight is never replayed by a re-render, a closed
  turn, or opening the thread again. The field it left fades back in empty
  over 160ms rather than blinking. `prefers-reduced-motion` gets the fade
  alone.
  A message sent from the new-thread screen does not fly: it is drawn where
  the thread's own first row will keep it (the lane's cap, 20px under the
  header) and arrives from 8px below over 160ms (`rc-send-in`,
  `--ease-snappy`), while the composer glides from the middle of the chat to
  the foot. A session can exist in a single frame, so the thread takes the
  screen when that entry has played and not before (at most one entry,
  `PENDING_ENTRY_MS`): the screen it keeps draws the same row in the same
  place, at rest, so the hand-over itself moves nothing. A harness slower than
  the entry is already past it and takes the screen the moment its session
  exists. And each of the send's own updates gets a painted frame of its own
  (`lib/frame.ts` `afterPaint`): the pending screen is drawn before
  `session/new` is asked for, and the message's row before its prompt is built,
  so an in-process harness cannot fold all of it into one frame.
- A steering note landing in a running turn: the queued row it took from the
  stack glides 14px up toward the transcript and fades there (`rc-steer-away`,
  240ms `--ease-snappy`, `transform` and `opacity` only, and it collapses
  under reduced motion), and the note's marker appears where the turn
  read it, on the message's own `Steered` label, without
  moving anything around it.
- A row mounts at the size the transcript already reserved for it: `estimateSize`
  is the row's own air (`rowGap`) plus its content, and a measured row keeps
  both. An estimate that left the gap out, or guessed a live `Working…`
  at 24px when it draws 28, was corrected a frame after mounting — and a
  pinned transcript takes that difference back in one step, moving every row
  above it, the message just sent included.
- A streaming reply's new words fade in once each (`rc-reveal`, 280ms, from
  `opacity: 0` and a 4px blur, 18ms apart, no word waiting past 180ms).
  `lib/reveal.ts` wraps only the words that arrived in the chunk, and only in
  the last block, so the text already on screen is plain text: nothing fades
  twice, and a finished reply has no spans and no animation. The blur is the
  one `filter` that animates: 280ms on a handful of words, never on a box that
  moves. Settings › Appearance turns it off; reduced motion does too, and
  Windows and Linux never paint it (Platforms).
- A value that changes in the Statistics tiles when the period does rolls
  instead of blinking: a count digit by digit (`RollingNumber`), a cost or a
  compact token total up into place once (`rc-roll`, 240ms, `transform` and
  `opacity` only).
- Skeletons sweep once every 1.6s (`transform` only, on the compositor).
- `prefers-reduced-motion`: all durations collapse to ~0; shimmer and the
  skeleton sweep stop.

## Platforms

The design is drawn on macOS; Windows (WebView2) and Linux (WebKitGTK) get the
same layout with their own type. `lib/platform.ts`
sets `data-platform="mac|windows|linux"` on `<html>` from the web view's user
agent before the first render (`main.tsx`); a browser (the mock, `dev:web`)
is always `mac`, or the one a dev build's `?platform=windows` asks for. Every
rule for another platform is a token override under
`:root[data-platform=…]` at the end of `index.css`, never a per-component
branch, and nothing applies to `mac` or to a page without the attribute, so
the macOS look is the base rules alone. The few controls that are not a token
override — the banner's blur radius (`ui/NewThreadBanner.tsx`, off through
`paintsBlur()` in `lib/platform.ts`) and the window's own title bar and its buttons — ask `appPlatform()`,
which reads that attribute. To look at Windows in the mock, open it at
`/?platform=windows` (`bun run mock-window open "/?platform=windows"`), so the
first render is already that platform.

The in-app glass is the same on every platform: Windows (WebView2) blurs it
like macOS, and Linux does wherever WebKitGTK composites, turning it solid
elsewhere. The window material is macOS's and Windows 11's; the decorative blurs are macOS's alone. The chat background's Blur setting is not
painted there either: the effects worker bakes it into the picture once
(`boxBlur` in `lib/bannerEffects.ts`).

| | macOS | Windows | Linux |
|---|---|---|---|
| Sans (`--font-sans`, `--font-rounded`) | Inter by default; System: SF Pro / SF Pro Rounded | Inter by default; System: Segoe UI Variable Text, Segoe UI | Inter by default; System: Inter, Cantarell, Ubuntu, Noto Sans |
| Mono (`--font-mono`) | SF Mono, Menlo | Cascadia Mono, Consolas | JetBrains Mono, DejaVu Sans Mono |
| Font smoothing | `antialiased` | system (ClearType) | system |
| Glass | the recipe above | the recipe above | the recipe above; solid `surface-2` without compositing |
| Window material | `sidebar` vibrancy, through the sidebar's tint | Mica on Windows 11, through the sidebar's tint; none on Windows 10 | none |
| Word reveal | fade + 4px blur | fade only | fade only |
| Popovers, toasts open | scale + fade | scale + fade | slide/fade, no scale |

- Windows and Linux keep the frosted surfaces. On Linux, WebKitGTK paints a
  `backdrop-filter` only with accelerated compositing, which the environment
  can take away; the shell's `webview_blur` says so and `lib/transparency.ts`
  then turns on `reduce-transparency`: glass and popovers opaque `surface-2`,
  the composer and the sidebar `sidebar`, the header and the scrims `bg`. The
  release CSS must keep the unprefixed `backdrop-filter` for WebView2 (see
  `glass-filter` in `index.css`). The streaming reveal drops its 4px blur, and
  the new thread's banner turns its own blur and its glow off
  (`ui/NewThreadBanner.tsx`): the decorative blurs stay macOS's.
- Windows' window is transparent (`"transparent": true` in
  `tauri.windows.conf.json`) and the shell applies Mica when it builds it
  (`apply_material` in `src-tauri/src/webview.rs`, through
  `window_vibrancy::apply_mica`, whose result is the real answer; tauri's
  `set_effects` reports success on Windows 10 too). The page asks
  `window_material` and only then sets `data-material`, so the window can show Mica through its surfaces and the Window transparency
  slider appears. Windows 10 has no Mica: the answer is `none` and the page
  stays opaque over the transparent window. `window_theme` gives the window
  the app's light or dark mode, so Mica is tinted to match. Windows has no native
  decorations either, so the shell draws the window's own minimize,
  maximize/restore and close at its top right (ui/WindowControls.tsx); Linux
  keeps its native title bar. Linux has no window material
  either: Tauri cannot ask a compositor to blur behind the window.
- Settings › Appearance › Reduce transparency makes all glass solid on any
  platform (default off). The system's request does the same: the media query
  where the web view has it, the shell's `reduce_transparency` on macOS. The
  sidebar goes solid too.
- Settings › Appearance › Rounded uses bundled Nunito on Linux and keeps
  the system face on Windows.
- WebKitGTK often composites in software, so on Linux nothing animates
  `filter` or `scale`; durations stay the ones under Motion.
- A Smart UI page takes the app's `--font-sans` / `--font-mono` off macOS; the
  terminal's font list ends in the Windows and Linux faces after Menlo.
- `prefers-reduced-motion` and Reduce transparency apply on every platform.

## Tooltips and hover cards

One `Tooltip` (`ui/primitives.tsx`) and one `HoverCard` recipe, both timed by
`lib/hover.ts`: the pointer rests **300 ms** before a tip appears, a tip the
pointer has left keeps its place **80 ms** for tooltips (**140 ms** for hover
cards, so crossing the gap onto an interactive card never drops it), and a
target entered while a tip is open — or within **400 ms** of one closing —
takes the tip over **at once**, so reading along a row of buttons never waits.
A press, Escape, a scroll, a resize, the window losing focus or the target
going away puts the tip out (whether open or still waiting), and nothing brings
it back on its own: a click's own focus is not a reason for a tip, and the next
one waits for a fresh pointer enter. The keyboard opens tips too, under
`data-keyboard-nav` like every focus ring.

Tooltips and hover cards mount lazily (`TipAnchor` in `ui/primitives.tsx`) and
subscribe per tip ID (`lib/hover.ts`), so unhovered views carry zero Radix
tooltip/popper roots and hover transitions notify only the tips whose state
changed without remounting any control.

A tooltip and a hover card never close each other: they are one behaviour
on two tracks, so a tooltip on a control inside a hover card shows over the
card instead of taking the card out from under the pointer. Only one tip of a
track is ever on screen.

Both share `elevated` glass and `surfaceCollisionPadding` (8px from the
window's edges). A tooltip sits on `rounded-md text-sub leading-snug text-fg`,
adds `pointer-events-none px-3 py-1.5 max-w-72 max-h-60 overflow-hidden
wrap-anywhere`, opens on top by default, 8px from its trigger, and flips when
there is no room; plain-string labels preserve newlines (`whitespace-pre-line`)
and clamp at five lines (`line-clamp-5`) so no tooltip can grow into an
unreadable wall of text. A hover card sits on `tipSurface` (`elevated
rounded-xl text-callout text-fg`), adds `p-3` and its own width, and takes the
pointer only when it has controls in it. Controls in the composer open theirs
below, clear of the box. Inside a popover, hints are secondary text, not
tooltips. A tooltip's line stops at 288px and a word wider than that breaks
inside itself (`wrap-anywhere`) rather than running out of the panel: the
labels here are paths, branch names and `folder · reason` pairs, and a path has
no space to break at.

The enter and exit are the popper rule in `index.css` (160 ms
`--ease-snappy` in, 120 ms `ease-in` out), one motion for every tip: no tip
carries an animation class of its own.

## Cursor

A pointer on everything clickable (buttons, rows, chips, switches, radios,
tabs, menu items, links), set on the control so its children inherit it;
the default arrow on static text; the text cursor only in fields and
`.selectable` text. Disabled controls show the arrow.

## Icons

Import desktop icons from `ui/icons.tsx` or the lazy `ui/iconsExtra.tsx`.
Use Hugeicons stroke-rounded via `Rounded`, or `Custom` for simpler outlines.
Both inherit a 1.85 stroke on a 24-unit grid from `ui/iconCore.tsx`. Keep
round caps and joins. Use `Ring` for circled symbols. Leave room between
arrowheads and returning curves. Check new shapes at 12 and 14px beside
the existing set and remove details that merge at those sizes. Reserve
heavier strokes for tiny marks such as 10–12px chevrons (2.5).
Sizes, and no others
(`design.test.ts` checks every `size={n}` in `ui/`): 10 for a glyph inside a
status dot and a spinner in a caption line, 12 inside chips and caption rows,
13 in menus, 14 in toolbar and composer buttons, 16 in page headers and tool
rows, 18 in empty states, 24 for a page's own mark. Icon colour follows text (`text-fg-muted` idle,
`text-fg` on hover).

## Scrollbars

Overlay where the system allows (macOS default), thin elsewhere:
`scrollbar-width: thin` in `scrollbar`, transparent until the scroller is
hovered or scrolling, and `scrollbar-gutter: stable` on long scrollers so
content never shifts when a classic scrollbar appears.

## Component recipes

Shape rule: **a button is fully round, what holds content is a
rounded rectangle.** Fully round (`rounded-full`): labelled buttons (`Pill`, never a
circle), icon buttons (a circle), segmented controls and their items, status chips, toolbar clusters,
switches, selects, the composer's footer chips, and the chat header's machine
pill and side-panel toggle (a quiet pill that names the tab it opens, the
panel icon before the name). A labelled button with an icon always has a fill;
`quiet` (no fill at rest) is for text-only actions. Settings' `Action` is
`Pill`, so every labelled button in the app shares one shape.
Rounded rectangles from the scale: text fields (`rounded-lg`), cards, menus,
panels, and what fills its container when pressed: list rows, menu items and
tiles. Rows are `rounded-md`, cards `rounded-lg`, menus and popovers
`rounded-menu`, and large panels `rounded-xl`. `design.test.ts` fails a filled
`<button>` that takes a radius step without being a row or a tile.

Nested corners are concentric: an inner radius is the outer one minus the
padding between them. `--radius-menu` is built that way, as
`--radius-menu-item` plus the menu's 8px inset, at every theme `radius`.

The shared controls are in `ui/primitives.tsx`; use them instead of restyling
a raw element. `?catalog` in a dev build shows them all on one page.

- **Button:** `Pill`, 24, 26 (default) or 30px high. Secondary by default
  (`bg-fill text-fg`, hover `bg-fill-strong`); `prominent` (`bg-fg text-bg`,
  hover 90%) for the one primary action; `danger` (`bg-danger/12 text-danger`);
  `quiet` (transparent, `text-fg-muted`, hover `bg-fill text-fg`). **Icon:**
  `ChromeButton`, or `ClusterButton` inside a `Cluster`. Disabled: 40% opacity,
  no hover.
- **Select:** `Select` for one choice from a list, native `<select>` never: a
  pill trigger with a chevron, opening a menu with a check on the current
  option. `Segments` when two to four short options should all show: a
  `bg-fill` track with the picked segment on a white pill that slides to it
  (`bg-knob`, `text-knob-fg`), the others muted; `Choice` (settingsKit) is the
  same pill track and selected pill inside Settings' cards. Both tracks fit
  their segments (`w-fit`), so a flex column never stretches one into a
  full-width track with its buttons at one end; a toggle that spans its card
  (the usage card's Before / After) passes `fill` to `Segments`, and the
  segments share the width equally.
- **Switch:** the track is 44×20 px (`bg-accent` on, `bg-fill-strong` off)
  and its thumb a 24×16 px white pill knob (`bg-knob shadow-knob`), inset 2 px
  and sliding 16 px over 200 ms.
- **Slider:** `Slider` (settingsKit) for a whole number in a short range, such
  as the delegates one thread may run at once: the native range (so arrows, Home
  and End work), a thin track filled with accent up to the white thumb, the value vertically centred beside it and the minimum and maximum flanking the rail.
  The native thumb is the knob too (`.rc-range` in index.css): the browser would
  draw it in the accent colour. Its focus ring is the global one, drawn by the
  `.rc-range` rule because the base layer takes the outline off every field.
- **Chip:** `Chip` for a row's short state — signed in, not signed in, active,
  stale — tinted 12% in its tone, never a coloured border.
- **Input:** `h-8 rounded-md bg-fill-subtle px-3 text-callout`,
  placeholder `text-fg-faint`, no ring until `:focus-visible`. A control in a
  Settings row takes `fieldClass` instead: `bg-fill`, hover and focus
  `bg-fill-strong`, and still no edge. The row's `Action` rests on
  `bg-fill-subtle`, hovers `bg-fill` and presses `bg-fill-strong`, so it never
  reads as a second input.
- **Chip:** `h-6 rounded-full bg-fill px-2 text-callout text-fg-muted`;
  status chips tint with their colour at 12–14%.
- **Row (list):** `rounded-md px-2 py-1`, hover `bg-fill-subtle`,
  selected `bg-fill` + `font-medium`; the hover action button appears with
  opacity only (no layout change).
- **Card:** `rounded-lg bg-surface p-4`, no border; rows inside separated
  by `divide-border`.
- **Menu:** `menuSurface` (`elevated p-2`) with `menuItem` rows
  (`min-h-8 rounded-menu-item px-2 py-1`, a 16px leading icon), highlighted
  `bg-fill` (not accent); disabled rows sit at 50% and keep their label legible;
  destructive rows add `menuItemDanger`; `menuSeparator` and `menuLabel`
  between them. For 3–5 frequent, icon-friendly actions, put `MenuQuickActions`
  first: equal columns, 56px tall, with a 16px icon over a one-line caption, `fill-subtle`
  at rest and `fill-strong` for a toggle that is on. Pass the menu's own `Item`
  (`DropdownMenu.Item`, `ContextMenu.Item` or `CardMenuItem`) to preserve activation
  and closing. Full action names live in accessible labels and tooltips. Left/Right
  move across the row; Down enters the list, and Up returns to the quick row.
  Pickers, long command names and destructive actions stay as ordinary rows.
  **Popover:** `popoverSurface` (`elevated p-3`).
- **Dialog:** `elevated rounded-xl p-5` over a `bg-bg/60` scrim.
- **Toast:** `.rc-toast` (opaque `surface-2` with a 1px theme border, elevation shadow, and `rounded-xl` 20px corners),
  content-hugging between `min-w-48` and `max-w-96`, `py-3 px-4 text-callout` (`pr-2` with an action). A 16px icon
  aligned with the first line (info `text-accent`, success `text-success`, error
  `text-danger`, a spinner while it has progress) pops in on entry and nudges on hover. The card includes text in `text-fg` (up to 3
  lines), and at most one action as a prominent `Pill` (no close `×` button: click, swipe, or Escape dismisses). The card is as tall as its text. Progress is a 2px accent bar along its foot.
  A card that names something — a thread's finish, failure, limit or a wait — puts the name on
  one line in `text-fg` and what became of it on the next in `text-fg-muted` (`detail`, one line
  each), the words `state/notify.ts` `NOTIFY_BODY` gives its system notification, so a long title
  is cut short instead of wrapping around a status quoted after it.
  `Toaster` shows at most three (`state/toasts.ts` enforces the queue), newest in front: at rest
  only the front card is fully shown, the others taking its height with their text hidden and
  peeking 6px past it, and hovering or focusing the stack fans them out 8px apart, away from the
  panel edge. On desktop `Toaster` anchors inside the main panel so `top-center` stays centered
  over the workspace and `bottom-left` clears the sidebar's footer. Settings › Appearance › Toast
  position puts the stack 16px in from the bottom-right corner, the bottom-left, the top-right or
  the top center (the default, 56px down, 8px under the header); at the top it stacks and enters
  downward. No timer line: a card's clock is not drawn. A card replaced in place from spinner to
  check settles onto the check. The same message again refreshes its card and restarts its time
  instead of stacking; past three, the oldest is dropped.
  Info and success leave after 2.5s, errors after 5s. The pointer or focus on
  the stack, a drag, and a window in the background stop every clock, which
  resumes with what was left. A click opens a linked thread or dismisses the card. ×, Escape (after a
  draft or an open overlay has taken it), or a drag toward the card's edge (left
  in the bottom-left corner, right elsewhere) past 48px or a quick flick that way
  dismisses; the card slides that way only, rubber-bands any other way, snaps back in 160ms, and never selects text. Use a
  toast for what is not tied to a message (copied, engine events, errors of an
  action), not to repeat what the screen already shows (no pin, archive,
  theme, harness-switch or steering notice); an error about a thread's turn
  stays an error card over the composer. No banners.
- **Title row** — The sidebar shows Search, Settings and the sidebar toggle
  on one line (48px on macOS, 36px elsewhere). On macOS the row starts 8px down
  to align with the main header and leaves room for the traffic lights.
  The toggle is a 32px round button with an 18px icon, on the right. Search opens the command palette (⌘K or Ctrl+K).
  Sort and filter sit beside Threads. The Settings rail keeps its close button.
  Neither rail repeats the page title. When the sidebar is hidden, the main header
  shows the toggle and Settings.
  The Settings gear shows an amber dot while a paired machine is disconnected.
  The sidebar shows an update card at the bottom when a release is available.
  Settings › About shows the installed version and lets you check manually.
- **Sidebar sections:** one Threads list, always open, under Pinned when
  anything is pinned, then the Snoozed and Settled shelves at the foot, each a one-line header with
  its count and a chevron that folds it. Pinned has no heading. Every shelf folds on its own and the choice is kept per shelf
  (`rustcode.sidebar.<shelf>Open`; Snoozed and Settled shut by default); a shut
  shelf still shows its count, the dot for a thread that needs you or
  works, and the open thread's own row. A shelf opens and shuts at once, with no unfold. Threads leads with the threads whose turn runs and the threads
  waiting on work they handed out, the one the user last sent work to first,
  then the threads that have an approval or a question open, longest wait
  first, and then the rest, the one that last came back to the user first with
  unseen completions and failures above it. A thread that waits says "Needs you"
  in its own chip, and a failure never moves a thread; the inbox that lists every
  approval, question, failed turn and delegate opens from the Dashboard, ⌘K and
  ⌘⇧I, not from the sidebar. A section sorts from marks the app
  already keeps, so it never reorders as turns stream, and a row the user
  dragged keeps its place. Turning Working at the top off (⌘K,
  `rustcode.sidebar.workingSection`) gives back the layout before it: Pinned
  and Threads lead, Working folds into the foot shelf with Snoozed and Settled.
  A settled thread never sits under Pinned, and a pinned thread that works or
  needs you stays in Pinned and says so in its chip, never drawn twice. A
  section header never folds and is always open, so a `rustcode.sidebar.folded`
  value an older release stored for one (`working`, `threads`) is dropped on
  mount; a project's folder (`project:<path>`) is kept. Threads from every paired
  machine share the one list; a thread from another machine carries its glyph
  and name in muted text on its meta line, and a thread from this computer
  names this computer only when the filtered rows span several machines
  (docs/desktop.md › Several machines). The sidebar toolbar is on by default.
  Turn it off in Settings › Appearance or the command palette to hide Search
  and the **Sort** and **Filter** menus. **New folder** sits beside **Folders**.
  **Sort**, **Filter** and **New thread** sit beside **Threads**. With the toolbar
  visible, the "Only <project>" chip above the list has its own clear button.
  The menu button carries an accent dot while a filter is active. Manual is the default sort, so rows stay put
  while threads work and finish; Activity is the only one that moves rows as
  turns start and end. Repository import creates editable folders alongside manual ones.
  Collapsing a folder hides all its rows, including the open thread. Threads settle after 3 idle days
  unless Settings › Appearance › Settle idle threads says otherwise (Never, 1,
  3, 7 or 14 days). ⌘K finds threads and holds every one of these options, plus
  Add project folder, Open Git, Open Usage and Statistics, each with the
  shortcut it has. A snoozed row shows when
  it wakes where the age goes. Snooze (presets, or Custom…) is a submenu of the
  row's menu. A snoozed thread keeps its place in the shelf until its time is
  up: it works, waits on an approval or a question, and finishes there without
  coming back to the list, counting in Needs you, badging the Dock or notifying
  the system, and nothing it does marks it unread. Its folded shelf shows its
  count and no dot either, so what it hides is not news until the snooze ends.
  It comes back when its snooze ends — or when the user writes in it — with the
  state it reached then, and one notification at most, for a request that waits
  or a turn that ended unseen.
  Section and folder headers are one 32px line of `text-body` (`14px`).
  Section labels use `fg-muted`. Folder labels use `fg` with an open or closed
  folder icon, status pills, a plain count of remaining threads, then the chevron.
  Both open and folded folders omit zero counts.
  The Threads heading shows the total and, when active, the working count beside New thread. Hover or focus the controls to reveal Sort and Filter in their place.
  The folder's three-dot button and right-click menu share the same actions.
- **Sidebar rows:** T3 Code's (MIT), in this app's colours (`ui/SidebarRowLayout.tsx`
  `RowLayout`, `state/sidebarRows.ts` `rowVariant`). Where a row is drawn picks its layout:
  - A **card** in the flat list, folders, project groups, Snoozed and Settled shows the project mark and name opposite the status.
    The single-line title sits below them. The footer shows the machine or branch on the left,
    with delegates, pull request, model name and harness icon on the right. Hover for the full model name.
  - A compact **folder** row shows the title under its project header.
  - An **outline** row sits under the thread that started it, joined by a rail
    (`ui/SidebarFolds.tsx`).
  - A **slim** row keeps the project mark before the title in the compact flat list and shelves.
  Detailed cards are the default and are 78px high. Compact and nested rows are 36px high. Long titles truncate.
  The status slot says one thing: the state by `rowStatus` as an icon and a word in its tone
  (`Working` with its clock, `Waiting`, `Approval`, `Input`, `Failed`, `Done` until the thread is
  opened, `Woke`, `Review`), else the hour a snoozed thread wakes, else its age. Hovering replaces the end of the title line
  with buttons for Snooze and Settle; Wake now or Unsettle in
  a shelf; and Unpin on a pinned row. The slot widens to their room and the title gives it up, so
  nothing is drawn over text. Everything else is in the row's menu (right-click, Shift+F10).
  A row that works, waits, only has a call to approve, or has been read recedes (`rowRecedes`):
  its title at weight 400 and 90%, back to full on hover. A
  question, a failure, an unseen finish, the open row and a picked one read at weight 500.
  Renaming edits the title in place at the row's height, its status and marks hidden under the
  field (`titleFieldClass`), with the selected title in the `selection` tint rather than the
  page's white selection. Dragging a row slides the rows it passes
  aside, and near the list's top or bottom edge the list scrolls (`ui/sidebarDrag.tsx`).
- **Delegated threads:** a thread an agent started has no row of its own while
  its parent exists, and it is nested from its first frame: the parent
  is recorded on the thread when it is created (`_meta.rustcode.parent`, carried
  by the row `session/new` adds), so a thread being spawned never shows as a
  row of its own in between. The tree is resolved against every session, so a
  project filter or a search never turns a delegate into a top-level row. Its
  parent's footer counts them; a group card in the chat draws a stack of at
  most three 16px circles (`ui/AgentStack.tsx`), each with a 1.5px ring in the sidebar's surface so the
  overlapping marks stay apart, the harness glyph filling 60% of the circle,
  the circles overlapping by 30% of the diameter, then `+N` past the third.
  A mark never spins: the row's one spinner is in its trailing slot, so the
  stack stays still and what it cannot say in a glyph is in its tooltip. What
  needs you comes first,
  and the stack's state is one badge for the whole stack rather than one per
  mark: an 8px ringed dot on the last circle, in `warning` when something needs
  you, in `danger` when something failed; finished delegates draw neither a
  badge nor a count. The slot is a fixed 74px, so a count going from one to
  three never moves the title's start, the age or the status; it ends on the
  same right edge as the chip above. In front of the marks a row that works for
  another thread shows ↳, and nothing counts messaged threads: the threads it
  started are the marks, and one it messaged is what makes the chip say
  `Waiting`. Hovering lists
  the running threads and their state, and the row opens the parent. The open
  delegate itself is drawn as a compact one-line indented row, with a thin inward elbow, directly
  under its parent's row, unfolding in with the list's fold motion and folding
  away when the user opens another thread or goes back; the threads between it
  and its nearest row of its own come with it, and a parent in the Settled shelf
  opens the shelf and its slice far enough to be reached. A delegated thread
  whose parent is gone from the app entirely keeps a row of its own: with no
  parent row to sit under, nesting it would take it out of the app altogether.
  A search lists every match, delegates included, each row saying
  `in <parent title>` rather than un-nesting the tree. In the
  chat's group cards the same stack reads at 20px with a `surface` ring; once
  all are done it shows the finished marks instead, with no spinner and no badge
  (the text beside it says `done`). Logic: `state/agentStack.ts`,
  `state/topLevel.ts`.
- **Thread details:** the right panel's first view (`ui/ThreadDetails.tsx`), the
  one a thread opens on: what the thread is and where it works first (folder,
  terminal, branch, changes, pull requests), then what it is as facts. The
  threads it worked with are one `Threads` section, grouped by what the
  relationship is in the words of `docs/terminology.md`: `Started` (a task
  handed to a new thread) and `Messaged` (a message to a thread already
  running), each heading carrying its count and one line saying which it is.
  The thread above this one reads `Started from` or `Working for`, or
  `Messaged by`. A row is the thread's own name, its state word, and at its end
  what the sidebar's row for that thread ends with: the review mark when it
  waits for review, and its age in the same short form (`4m`, `2d`). `Started`
  draws its delegates as a tree (`ui/DelegateTree.tsx`, the rules in
  `state/delegates.ts`): the threads it started and the threads those started,
  each row a harness mark, its name, its state word, the work time and the
  best-known cost of its branch, indented under a tree line. A parent's figures
  are the sum of its whole branch; time counts only while a thread works, so a
  wait on an approval holds the clock still, and a cost no turn reported is `—`,
  never a zero (`≈` marks an estimate). A branch that finished folds to one
  line, opening a node folds the one open beside it, and its reply button shows
  the last answer in place. A Board card carries the same tree as one line
  (`3 delegates · 1 working · $8.71`). Its subagents are their own section, said
  to be helpers inside this thread and not threads.
- **Sidebar selection:** one tab stop for the whole list, on the row the
  keyboard is on (the open thread — an open delegate is a row of its own while
  it is open — else the first): ↑ ↓ move it through the rows on screen,
  including an open delegate's indented row, skipping shut sections and project
  groups, ⏎ opens the thread, Esc lets the
  selection go. Keys in a field inside the list (the
  rename box) stay the field's, and ⌘/⌃/⌥ stay the app's. ⌘-click toggles a
  row into the selection and ⇧-click takes the range from the last one clicked;
  picked rows are `bg-accent/12` + `font-medium`, which is not the open row's
  `bg-fill`, and a plain click opens the thread and lets the selection go. A
  thread that leaves the list leaves the selection. With more than one picked,
  the row's menu and a bar under the list (`3 selected`, Pin, Settle unless all
  of them are settled, Unsettle while one of them is, Clear)
  act on all of them, with one toast and one failure message for the lot.
- **Skeleton:** `Skeleton` (`.rc-skeleton`): `fill-subtle` blocks the shape
  of what will appear (a text line `h-3`, a meta line `h-2`, a pill
  `rounded-full`), radius `sm` unless the real thing is rounder, varied
  widths so it does not read as a grid. Use it where content will appear
  (thread rows, the model pill, a transcript, Settings lists), never a
  spinner with "Loading…". A container of skeletons has `role="status"`
  and a label. Long waits on something that is not content (the engine
  starting) get a toast after 2s instead.
- **Header:** `MainHeader` matches the sidebar title row’s height so the two
  are one line through the traffic lights, `.rc-header-glass` floating over its
  view (`absolute`, z 10): the view starts its content `HEADER_HEIGHT`
  down and scrolls under it, and the glass fades out over 24px below the
  header's edge, as the transcript fades above the composer. Every view
  that has a header uses this one (the chat, new or open); the Settings
  panel brings its own. On Windows it keeps the window's own controls
  (`ui/WindowControls.tsx`) their room at the window's right edge.
- **Settings** fills the window with an independent search and navigation
  rail. Up and Down move focus between pages, Home and End reach the first and
  last page, and Enter opens the focused page. Search matches page names too.
  Enter on a result highlights the destination. Escape returns focus to the
  control that opened Settings.
  The rail, pane and cards follow Window transparency. The breadcrumb,
  scope and actions stay pinned over the same fading glass as the thread header.
  The breadcrumb contains the page heading. The titlebar uses the strong glass
  opacity floor to keep scrolled content from obscuring the title. In narrow panes
  the actions wrap and the Settings prefix drops away. A side panel that turns into a sheet
  during a resize waits until Settings closes before taking focus.
  Keep the same left edge within a centered 960px region. Content uses up to
  808px, or the full 960px for Usage. Scroll section shortcuts horizontally
  with the wheel. At either end the wheel returns to scrolling the page.
- **Settings subpages** expand inline. Search opens the matching section and
  highlights the setting with `rc-setting-hit`. Esc closes Settings.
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
  24px, the `2xl` step; the layout follows T3 Code's composer), with no padding of its own: every text row in it
  is inset `px-4` (16px) and the message row is `px-4 pt-2`, `pt-1.5` under
  pictures. The field itself carries 6px (`py-1.5`) above and below its text inside the
  scroller. The control row at the bottom of the card is `px-2 pb-2`. The fill is a 3% lift of the
  pane at `--rc-glass-alpha` behind the shared filter, with a 1px inner border and a faint top
  highlight. The card clips to its own corner. The editor reads at
  `text-body leading-relaxed` (1.625), two lines at rest above the control row and 208px
  at most, then it scrolls; its text carries 6px
  above and below inside the scroller, so the padding scrolls with it and
  the first and last lines keep their room (the box is sized to whole
  lines plus that padding, so the first new line never moves the card). The edge it is cut at fades over 20px
  (`mask-image`, `.rc-field-fade`, whose two edges `lib/fade.ts` decides):
  the top once it is scrolled down, the bottom while there is text below,
  and neither when the draft fits, so a short message never dims. Typing
  at the end of a draft that scrolls takes the field to its very end, so
  the line the caret is on is never inside a faded band. A
  slash-command chip in front of it
  is that same line box, so it keeps the field's baseline. **The draft is
  Markdown, drawn as it reads** (`ui/RichField.tsx`, a CodeMirror 6 editor in a chunk of its own,
  after T3 Code's rich composer): headings at 20, 18, 16 and 14px in semibold, list markers in a
  1.25rem gutter, tappable task boxes, quotes behind a 2px rule, inline code on a quiet fill, and a
  fence as one block with its language and Shiki's colours. A line's own marker (`#`, `-`, `>`) is
  hidden and ⌫ at the start of its text removes it; `**`, `` ` `` and the rest show, muted, while
  the caret is in what they style. The draft is always the exact Markdown source, so drafts, sends
  and offsets never see any of this. Each URL sits on an accent pill, and each `@file`
  reference, `#thread` mention and `@agent` token on a quiet one (`state/compose.ts`
  `splitTokens`). Enter goes on with a list and writes a line in a code block; ⇧⏎ goes on with a
  quote; Tab nests a list item. Settings › Chat › **Format messages as you type** turns it off: the
  field is then the plain textarea it also is until the editor has loaded (`ui/ComposerField.tsx`). Under
  the field is the card's own row (`28px` controls with 8px corners): a +
  button at its start, and at its end the model, the thread's access while it differs from its
  default, the microphone and one 32px round button (`ui/ComposerPrimaryActions.tsx`): Send, or while a turn runs
  Stop with an empty field and Queue once there is something to send. No divider sits above
  it. The + menu opens above its button. When the harness accepts images, opening
  the menu checks the local clipboard for an image. Selecting its preview adds
  that image to the draft and animates it into the tray unless Reduce motion is on.
  The model reads as its harness's icon and its name in medium weight, plain on
  the card, with `bg-fill-strong` only while its popover is open. The effort pill
  opens a 244px slider panel with one dot per level and the current value in its
  header. Fast mode appears below the slider when available. The model popover is 360px wide: a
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
  The accented project name opens the folder picker. Optional starter prompts sit below the
  composer in three cards that stack in narrow columns. Selecting one fills the draft.
  The attachment plus rotates into a close mark while its menu is open.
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
  (the project picker), Access and Branch rows. `text-sub` in `fg-muted`, 24px tall with 14px icons, a
  hairline after the machine. The thread's folder, its worktree toggle and its branch chip are on
  the left, the permissions mode and the usage meter on the right; every one of
  them is a pill whose panel opens off the pill itself, 8px away from it,
  `top` by default. The usage meter's percentage shimmers while its turn runs
  and settles on the number when the turn ends, so a live number is not read
  as a final one. The project picker is pinned above its pill whatever the
  room below, the list belonging to the card above it; the other strip menus
  open downward when the window has room under the strip and upward when it
  does not, and shrink to the room they have (at least 280px below, else
  above) rather than flipping to a side the user did not point at. Thread
  info's rows are not in the card: Machine, Project and Access each open their
  panel on the side that has the room, measured against the chat pane rather
  than the card's own scroll box, so every row shows instead of the menu
  scrolling in the sliver of height above its row. The card
  is a container (`@container`), so a narrow window drops labels (the folder
  name shortens, then the worktree label hides below 28rem of composer width and the
  permission and folder labels also hide as space runs out) rather than dropping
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
  80% wide, `rounded-block`, a dashed `border-strong` edge and `bg-message/40`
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
  starts its first message. A delegate update sits on the left with its outcome and elapsed time.
  A single result opens the child directly when available. Consecutive results
  share one disclosure with individual titles, harnesses and times. A group
  with failures opens by default and keeps the failed count when collapsed.
  Groups of more than six outcomes also open for questions or stalls.
  Count all listed results, questions and stalls in the expanded heading.
  Put requests for input first, followed by failures with a reason when
  available, then stalled work. In a mixed group, the count of other finished
  delegates opens their individual rows. An all-success group opens to six
  rows with Show more for the rest.
  A message another thread sent says `From “…”` and cannot be edited here.
- **Jump to latest.** Live updates scroll smoothly above the composer. Scrolling
  up or selecting transcript text pauses following. Selecting text in
  the composer leaves following active. Press
  Latest to follow it again. Animate only within one screen when motion
  is allowed. Jump directly across longer distances. Reading earlier
  messages keeps pending decisions and drafts within reach.
  Opening earlier updates keeps the control in place.
- **Transcript rows.** Use the shared parts in `ui/TranscriptParts.tsx`.
  Thinking, tools and questions have a 24px icon slot followed by an
  8px gap. Align previews and expanded details with the label. Fold controls
  point right when closed and down when open. The icon can carry accent,
  waiting or success color while the label still names the state. An
  answered question appears with a sent bubble below it. Forks, side chats, switches,
  and handoffs use a left-aligned line (`ui/NoticeShell.tsx`). Informational notices align with activity.
  Pull request notices use a check for passing checks, a merge icon for
  merges, a speech bubble for reviews or comments and a red X for failures
  or conflicts. Keep the latest failure visible. Earlier repeated failures for the same checks
  can fold together. Restored GitHub
  access alone says nothing about check results. Wrap notices with issue and
  pull request links so every link stays visible.
- **Tool group.** In Compact, consecutive finished calls can share a row
  such as `Read 4 files and ran 2 commands`. Its icon represents the most
  common action. Failures keep a visible count. In Detailed, individual
  calls can show output previews, pictures and diffs below the label.
  A command sent to the background says so after its summary. The thread’s
  waiting line tracks its ongoing work.
- **Subagent row.** A subagent has a harness avatar, state badge and name.
  Open its row to see its steps and answer. Consecutive subagents share
  one card, with a stack of avatars and the group’s status.
- **Thread activity.** Consecutive starts and messages show the number of
  distinct threads. Keep active work and launch errors on the start row.
  Once a matching result reports the same outcome, keep the launch as a
  quiet receipt, such as `Started 2 delegates`. A later retry or a different
  error stays visible. Open the group for up to six titles, harnesses and
  statuses. On opening, put questions and failures first. Keep that order
  while the list is open so incoming updates leave controls in place.
  Use Show more to see the rest or Show fewer to go back.
  Each entry can open its thread or stop running work when available. A launch
  without a target opens its details. Status checks stay under Worked.
- **Turn fold:** Compact starts with one animated status line showing
  the current action and elapsed time, for example `Reviewing results for 1m 18s`.
  The line follows the conversation, including steers and queued messages.
  Once there are steps to inspect, a tool count and chevron appear at the
  right of the same line. Before the first tool call the count shows steps.
  Show only the number beside the chevron. Hover for the full label.
  Thoughts stay inside activity. Select the row to follow up
  to ten recent steps at a glance without cramped scrolling; progress replies
  remain readable as text and thoughts stay separate from tool groups. Select a step to read its details directly beneath it. The list grows
  and pauses automatic scrolling while details are open. Select the row again to collapse the list. Failed calls carry a red cross in the list. Automatic approvals appear there too.
  Opening the live list at the end of chat keeps it
  above the composer. If the list is open when the turn ends, Worked
  stays open and inherits focus from the live controls. A command
  waiting for approval stays ahead of later steps.
  A steer stays between the steps it separates and keeps the same turn and elapsed time. The launch opens the thread,
  shows its current status and offers Stop for active delegates. A delegate's
  completion notice stays where it arrived. A standalone thread has no such
  return message.
  Command previews omit shell wrappers and redundant changes to the current
  folder. In Compact mode, Trace shows calls with recorded timing.
  Switch to Detailed mode to inspect an individual command and its output,
  including calls missing from Trace.
  A tool awaiting approval and the latest reply stay visible. A turn with steps keeps a `Worked`
  header with its duration. Open it to review the steps along an indented rule. A stopped turn
  shows “Stopped by you” and its duration once, in the header when present.
  Failed turns retain their divider and outcome. A turn that wrote no answer keeps its time in
  the header (`Worked 4s · 09:55 PM`) and has no footer, since there is
  nothing under it to copy or fork. A direct answer with no steps keeps the
  timestamp in its footer. From five seconds onward, the footer includes
  the duration too. This keeps a delegate result next to the reply it prompted.
  What stays visible: the message sent (a `rounded-block bg-message` bubble at
  most 80% wide, `px-4 py-3`; consecutive messages soften the corners they share,
  `rounded-tr-md` / `rounded-br-md`; a link in it keeps the words that were
  sent, underlined in the accent, never a chip, so the bubble's text is the
  user's own and every link sits on the line's own padding; its time and
  actions on hover, 12px,
  clipped to the bubble, the actions before the time so a steer's kept badge and
  time end flush with the bubble rather than before their empty room; the first message of a day
  keeps its time in view, with the day, `yesterday at 12:33` or `today at 09:10`, so a thread that
  ran over several days shows where each began; the row under a bubble takes the narrow gap, since
  that time line is already its air), the final answer (the replies after the last
  step), warnings and errors, and the footer, which says only the time: no
  duration, so a folded turn never states it twice. Automatic access records appear inside
  Worked when it can expand. Repeated notices show their count. Adjacent
  quiet status updates share a disclosure that opens to the individual events
  (`state/fold.ts` `collapseNotices` and `groupStatuses`).
  Nothing else in a turn draws actions: an intermediate reply, a thought and a
  tool row only narrate what the turn does, and none of them holds room for a
  hover it would answer. A finished turn's footer is its one action row.
  The time follows any changes chip and precedes the actions, so hidden
  buttons leave no gap before the timestamp.
  A turn's changes are one line, never two: the completion card
  (`N files changed +A −R ›`, with the checks and the files it opens)
  where the harness reported one, else the checkpoint's `Changes +A −R`
  chip (which also holds *Rewind to before turn N*). The two sources are
  picked once per turn, so the numbers can't disagree. The newest finished
  turn keeps the line in view above its footer, and so does a turn with
  nothing folded: a turn whose work was only a reply has no `Worked 2m`
  row to hold the line, and hiding it there would lose the turn's changes
  entirely. An older turn that did fold keeps its line as the last row
  inside its `Worked 2m`, so it is there when the turn is opened and out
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
  Total time (work across all turns) and Tokens — and under them, in dimmer text and no box, the rates that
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
  keeps in `ui/RightPanel.tsx`). A thread never seen opens on Overview in a wide window and closed in a narrow one.
  In a wide window Thread info always shows as a compact card at the chat's right edge and never covers
  the transcript by default: with a chat column of 1056px or more (`INFO_BESIDE_MIN`) the lane moves left
  just enough to clear it (`--rc-info-room`), and below that the card folds into the header's toggle
  until there is room again. The card aligns Machine, Project, Access and Branch values
  on the right. Only a clipped branch name gets a tooltip. Changes opens the file list.
  Delegates opens its list directly. Back returns to the Thread info overview.
  The headline stats share one hover target and separators between values.
  Context and each usage limit have their own focusable rows when shown separately.
  The Thread info toggle in the chat header docks the full panel.
  When the toggle is hidden in Settings, the compact card adds a title row with an expand button.
  The panel's float button or the toggle returns it to the compact card. A view the thread cannot show when it comes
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
  the screen. An open settled thread shows a success tick and
  *Settled* above the composer. *Unsettle* returns it to idle in place.
  Below 980px of window there is no room for both columns: the panel opens as a
  **sheet** over the chat instead — `w-[min(88vw,380px)]`, full height at the
  window's right edge, `bg-surface` and `shadow-2` (opaque, because it opens over
  a scrim that is already blurred) with the same header row — over a `.rc-scrim`
  (`bg` at 60% with the shared glass filter). Escape, a press on the scrim or the
  close button puts it away; there it is a dialog and takes `aria-modal`. The
  composer and its slash drawer keep their own z-order. The docked card
  shares no space with any of it, so opening the panel can never cover a field
  being typed in.
  Details lists what a thread is, in titled sections that drop out when
  they have nothing to say: harness, workspace, linked threads, subagents with
  status and elapsed time, plan, the timed approvals still in force
  (`Allowed`, each with its minutes left and Revoke), and usage.
- **Switch row:** where a thread's model or effort changed after its first
  message, a quiet divider (`gpt-6-luna → gpt-6-astra · Medium → High`). Picks
  with no message between them are one row; the engine records it in the
  history on harness threads, so it survives a reload. A handoff is the same
  quiet divider: harness → harness, then model → model and effort → effort
  when both sides are known and changed (`ui/HandoffRow.tsx`).
- **Pending requests.** Float one scrollable area 8px above the composer (`ui/RequestDock.tsx`), at most 45% of the viewport height.
  It holds permissions, plan reviews, secret forms and questions, followed
  by requests from child threads in arrival order. Scrolling the transcript
  leaves the controls in place. Tool calls stay in history. Cached chats,
  previews and offline threads have no active cards.
  Use one heading per request. Keep the 2px dock inset and 12px request
  padding. Leave 12px between the heading, task and actions. Put secondary
  actions to the left and labelled decisions to the right. Use a feedback
  button when feedback is the only secondary action. Otherwise, use the
  ellipsis menu for feedback, longer permissions and batch actions.
  Use the risk as the heading and show the exact command without an inner
  box. Keep specific consequences visible at every width. Expand the command
  or file for its folder, paths or diff. Destructive actions allow only a
  one-time decision. The request count expands later requests in that
  thread. Only the visible head of the dock can take shortcuts.
  Show a plan’s leading Markdown heading once as its title. Keep smaller
  headings within the body. The info button beside a credential name shows
  who requested it, why and its scope. Keep any file destination and
  remote machine warning visible even when details are closed.
  Keep the desktop composer visible and inert during blocking requests.
  Omit visible shortcut badges. Deny with feedback restores the draft.
  Cancel feedback disables the composer again without answering. Sending from the composer
  declines the current approval. For a proposed plan, sending gives the
  agent feedback and keeps it planning without building.
- **Answered approval.** After a decision, the transcript briefly
  shows one settled line (`ResolvedApprovalBar`, `rc-resolve`, 180 ms).
  It uses a `CircleCheck` in
  `success` for an allow or the `Hand` in `text-fg-muted` for a decline, then
  `Allowed edit src/app.ts · once`, `Allowed cargo test --lib · 1 hour` or
  `Declined git push --force`. It stays `RESOLVED_APPROVAL_MS` (1.8 s) and
  then drops away over `RESOLVED_EXIT_MS` (140 ms, `rc-resolve-out`, fade and
  4px down, `ease-in` as a closing surface is), so an answer has a visible
  result instead of a card vanishing under the pointer.
- **Questions.** Pending questions stay above the composer
  (`ui/AttentionCards.tsx` `QuestionCard`). A blocking question disables the
  composer and preserves its draft. While the turn runs, Stop turn moves
  to the question heading. An asynchronous question leaves the
  composer available for steering while the agent continues.
  The header (`h2`, semibold) names the question and, for a set asked one after
  another, `2 of 3` (`step`/`steps` in the request's `_meta.rustcode`); the
  question scrolls past 168px so a long one leaves its answers in view. The
  panel takes focus when it appears unless a field has it, never its first
  answer, so ⏎ cannot send an answer nobody chose; ↑/↓, Home and End move
  between answers, 1–9 pick one, esc dismisses outside a field, and once
  answered focus goes back to the composer's field. A question that takes the
  user's own answer also takes files: a `Paperclip` beside Send (Attach
  files), a paste into the field or a drop on the panel (a dashed accent
  outline while a drag is over it), shown in the composer's strip
  (`ui/Attachments.tsx`).
- **Question row:** after the user answers, `QuestionRow` in `ui/Rows.tsx`
  shows the full prompt beside a `MessageCircleQuestion` icon, with any
  custom title above the prompt. The answer uses the same right-aligned
  `bg-message` bubble and 80% width limit as a sent message, with tighter
  vertical padding. Screen readers announce “Question” and “Your answer”.
  Attached files appear below the answer as `Paperclip` chips.
  The exchange stays visible when its turn folds.
- **To-dos:** a thread's plan, listed in one place, Thread info
  (`ui/threadInfo/TodosSection.tsx`); the header's `3/8` and the compact
  card's row open it, and the transcript does not repeat it. The heading holds
  Copy, Clear and `3 of 8`. A step's mark ticks it off or puts it back, a
  remove button shows on hover or focus, and a blocked step gives its reason
  under it. A step's clock sits at the right in `text-caption text-fg-faint
  tabular`: the time it has run while the turn is on it, its whole time once
  done, and nothing when the app did not see it start (`state/steer.ts`).
  While the thread waits on you with steps left, a prominent pill under the
  list sends `Implement the plan.` (Implement), or asks to go on when some are
  done (Continue).
- **Steering note:** a message sent into a running turn says `Steered` on its
  own bubble.
- **Jump to latest:** `.rc-glass-overlay rounded-full`, centred 8px
  above the composer stack and above its drawer when one is open, over it
  in z.
- **Composer notices** (`ui/ComposerNotice.tsx`) float 8px above the composer.
  Keep edits and feedback inside it. Use a short label
  and a quiet action in a 40px minimum height. Show additional context on
  demand. Keep commands, consequences and decisions legible at narrow widths.
  Distinguish deleting scheduled messages from dismissing errors.
- **Markdown in a reply** (`ui/Markdown.tsx`, `markdown.css`): laid out after
  T3 Code's `ChatMarkdown`. 14px at 1.625 in `fg` at 90%, blocks 10px apart;
  headings 20/18/16/14 in semibold with 20px above and 8px below; bold 700;
  list markers in the text's own colour. Links are the accent with no
  underline (dots on hover), and a file reference is such a link with its icon.
  Inline code is a 10% fill at 0.85em. A fenced block is `rounded-md
  bg-code-bg` (a hairline in the light theme only) with its language and icon
  buttons over the code and no rule between. A table has hairlines and no card,
  with its copy menu under it; a quote is a 2px bar. A task item's checkbox is
  its marker.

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
