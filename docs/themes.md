# Themes

One theme system colours both the terminal UI and the desktop app. A theme is
a TOML file; the engine (`rustcode/engine/src/themes/`) parses, derives and
validates it, the terminal UI renders its terminal keys, and the desktop app
gets its desktop tokens over ACP. Users edit theme files by hand, with
`rc theme`, or by asking an agent (the built-in `rustcode-themes` skill).

## Where themes come from

| Source | Location | Notes |
| --- | --- | --- |
| `builtin` | compiled in (`rustcode/engine/src/themes/builtin/`) | also copied to the user directory on first run |
| `user` | `<config>/themes/*.toml` (`rc theme path`) | synced by `rc config sync` |
| `project` | `.rustcode/themes/*.toml` in the workspace or an ancestor | closer directory wins |

Themes are matched by `name`, case-insensitively: a project theme overrides a
user theme of the same name, which overrides a built-in. A user file that is
byte-identical to a built-in is reported as `builtin`. A copy of a built-in
written by an older release (the terminal keys alone, or an earlier version of
the whole file, unedited) is upgraded to the current built-in at startup; an
edited copy is never touched. Files that do not parse are left out of the
list; `rc theme validate` says why.

The active theme is `theme` in the config (`/theme`, `rc theme set`,
`_rustcode/themes/set`). The default is `rustcode`, a neutral graphite dark
(new configs only: an existing config keeps the theme it names). Built-ins:
`rustcode`, `catppuccin-mocha`, `default`, `rain`, `cozy-rain`, `light`,
`nightly-black`, `oled`, `nord`, `dracula`, `tokyo-night`, `sky`.

## Live editor

Choose **Settings → Appearance → Edit colors** or **Edit theme colors** in
the command palette. Settings closes so the editor can preview changes over
the current thread. **Move left** or **Move right** moves the editor out of
the way.

Search by colour name, or choose **Inspect** and click a component such as
a message, sidebar row or the composer. The click selects a colour without
activating the control. Escape leaves inspection. Unrecognised elements
select the background. Use the colour picker or enter a six-digit hex value.
**Auto** means the app supplies the component colour.

The ratio compares body text with the main background. **Generate from
background and accent** replaces the preview with a contrast-adjusted
palette for desktop and terminal. **Undo** restores the previous preview.
Individual colour edits affect desktop only. **Reset** reverts the selected
override. **Cancel** discards the preview. **Save copy** creates and selects
a new user theme. Existing files are never overwritten.

## Generate a palette

Save a file like this in the directory printed by `rc theme path`. Run
`rc theme validate ink` and select **ink** in Appearance or with `rc theme set ink`.

```toml
name = "ink"

[palette]
bg = "#000000"
accent = "#346bf1"
contrast = 4.5
```

Only `bg` and `accent` are required in `[palette]`. Both accept hex or RGB
arrays. RustCode generates the terminal and desktop colours in OKLCH,
reducing chroma where necessary to fit sRGB. It chooses light or dark text
from the background and checks contrast after conversion to 8-bit RGB.

`contrast` is an optional foreground contrast target from 4.5 to 7, default
4.5. Body text always aims for 7. When the target is impossible, the
generator uses the higher-contrast choice of black and white. It adjusts
the accent for use as text and chooses a separate label colour for buttons.

Explicit terminal keys above `[palette]` and colours in `[desktop]` override
generated values. Check contrast again after overrides. Copies made with
`rc theme new` contain the resolved colours. Files without `[palette]`
keep the derivation rules below.

## Full format

```toml
name = "mine"                      # lowercase letters, digits, - and _
description = "My theme"           # optional

# Terminal UI: all required. "#rrggbb", [r, g, b], or "reset"
# ("none", "transparent") for the terminal's own colour.
bg = "reset"
panel = "#141416"
element = "#212124"
text = "#ededed"
muted = "#a1a1a1"
primary = "#93a3e8"
secondary = "#8a8f98"
green = "#5fbf8a"
selection = "#ededed"
tip = "#e0b25c"
status_border = "#2c2c30"
turn_separator = "#3a3a3f"
notice_bg = "reset"
hover_bg = "#1a1a1d"

# Desktop app: optional, and so is every entry in it.
[desktop]
mode = "dark"                      # dark | light
radius = "default"                 # sharp | default | round
bg = "#0b0b0c"
# ... any of the tokens below, "#rrggbb" (or [r, g, b]) only
```

`rc theme new <name> [--from <theme>]` writes a file like this with every
key and token filled in from the base theme and a comment on each.

### Terminal keys

| Key | Colours |
| --- | --- |
| `bg` | terminal background |
| `panel` | panels, composer, cards |
| `element` | selected rows, raised elements |
| `text` | body text |
| `muted` | secondary text, hints |
| `primary` | accent: active items, the prompt mark |
| `secondary` | second accent |
| `green` | success, added lines |
| `selection` | selected text |
| `tip` | tips and warnings |
| `status_border` | status bar and box borders |
| `turn_separator` | line between turns |
| `notice_bg` | notice background |
| `hover_bg` | hovered rows |

### Component colours

These optional `[desktop]` entries override the app’s component styles. Omit
a key to keep the current CSS derivation. For example, `nightly-black` uses
pure black for both panes, `message = "#1e1e1e"` for sent messages and
`composer_hue = "#070707"` with `composer_border = "#191919"` for the composer.
Theme copies retain overrides.

| Key | Controls |
| --- | --- |
| `message` | outgoing message background |
| `message_text` | outgoing message text |
| `composer_hue` | composer surface before transparency |
| `composer_border` | composer outline |
| `composer_footer_bg` | composer footer |
| `send` | send button |
| `send_text` | send button foreground |
| `sidebar_hover` | sidebar row hover |
| `sidebar_selected` | current sidebar row |
| `sidebar_text` | sidebar foreground |
| `sidebar_muted` | sidebar secondary text |
| `header_bg` | header tint |
| `glass_bg` | floating surface |
| `glass_bg_strong` | popover surface |
| `separator` | dividers |
| `fill_subtle` | subtle hover |
| `fill` | hover |
| `fill_strong` | pressed fill |
| `knob` | selected control |
| `knob_fg` | selected control foreground |
| `code_inline` | inline code text |
| `diff_add` | added line |
| `diff_del` | deleted line |
| `diff_add_word` | added word |
| `diff_del_word` | deleted word |
| `chart_violet` | secondary chart series |
| `effort_peak` | highest reasoning effort |

### Desktop tokens

| Token | Colours | Derived from (when left out) |
| --- | --- | --- |
| `bg` | window and chat background | `bg`; if `reset`: `panel` mixed 25% toward black (dark) or 50% toward white (light) |
| `sidebar` | sidebar | `panel`, else `step(2%)` |
| `surface` | cards, composer, popovers | `step(4%)` |
| `surface_2` | hovered, raised surfaces | `hover_bg`, else `step(7%)` |
| `surface_3` | selected rows, pressed controls | `element`, else `step(11%)` |
| `border` | hairlines between areas | `bg` mixed 60% toward `status_border`, else `step(8%)` |
| `border_strong` | control outlines | `status_border`, else `step(16%)` |
| `text` | body text | `text` |
| `text_muted` | secondary text, labels | `muted`, else `text` mixed 35% toward `bg` |
| `text_faint` | placeholders, timestamps, disabled | `text_muted` mixed 40% toward `bg` |
| `accent` | primary buttons, links, active state | `primary` |
| `accent_text` | text on an accent fill | `#ffffff` or `#0b0b0c`, whichever contrasts more with `accent` |
| `danger` | errors, destructive actions | `#f26d6d` (dark), `#c62828` (light) |
| `success` | success, added lines | `green` |
| `warning` | warnings, pending approvals | `tip` |
| `focus` | keyboard focus ring | `accent` |
| `selection` | selected text background | `bg` mixed 25% toward `accent` |
| `code_bg` | code blocks, terminal output | `step(2.5%)` |
| `scrollbar` | scrollbar thumb | `step(15%)` |

`step(t)` is the resolved desktop `bg` mixed `t` toward the resolved desktop
`text` (per channel, rounded). Tokens resolve in table order and each
derivation uses the tokens already resolved, so setting `[desktop] bg` alone
re-steps every surface from it. A terminal key that is `reset` or invalid
counts as missing; then `text` falls back to `#ededed` (dark) or `#1a1a1a`
(light), `accent` to `#93a3e8` / `#3b5bdb`, `success` to `#5fbf8a` /
`#1f7a35`, `warning` to `#e0b25c` / `#9a5f12`.

`mode`, when left out, is `light` when the desktop `bg` (else the terminal
`bg`) is light by the terminal UI's test (`(299r + 587g + 114b) / 1000 > 140`);
with a `reset` background it is `light` when `text` is dark. `radius` defaults
to `default`.

## Validation

`rc theme validate [<name>|<path>]` (no argument: every built-in, user
and project file) prints each file's problems and exits 1 on any error.

- Errors: invalid TOML, a missing or mistyped terminal key, an empty `name`,
  a colour that is not `#rrggbb`/`reset`, `reset` in `[desktop]`, a `mode`
  other than `dark`/`light`, a `radius` other than `sharp`/`default`/`round`,
  `desktop` not a table. A bad colour is ignored where it is used: the
  terminal UI draws it as `reset` (as it always has), the desktop derives it.
- Warnings: an unknown key (top level or in `[desktop]`) is ignored; the
  resolved desktop `text` on `bg` below 4.5:1 contrast (WCAG AA).

## CLI

```bash
rc theme list                         # * marks the active theme
rc theme show <name> [--json]         # resolved tokens; --json as ACP reports it
rc theme new <name> [--from <theme>]  # commented file in the user directory
rc theme set <name>                   # make it active in the user config
rc theme validate [<name>|<path>]
rc theme path [<name>]                # user directory, or the theme's file
```

## ACP

- `_rustcode/themes` (`{"cwd"?}`): the snapshot below. `cwd` adds that
  project's themes and is remembered per connection. Windows in different
  projects receive separate lists. The active theme name is shared. Put personal
  themes in the directory printed by `rc theme path` to see them in every project.
- `_rustcode/themes/set` (`{"name", "cwd"?}`): writes `theme` to the user
  config (as `/theme` does) and answers with the snapshot; an unknown name is
  `invalid_params`.
- `_rustcode/themes/new` (`{"name", "from"?, "cwd"?}`): writes a user theme
  copied from `from` (the default theme when absent), as `rc theme new` does,
  and answers `{"path"}`; a taken or invalid name is `invalid_params`.
  Settings › Appearance › New theme sends it and then makes the copy active.
- `_rustcode/themes/edit` accepts `{"cwd"?, "edit":{"from","name"?,"tokens"?,"palette"?}}`.
  It returns one theme entry. Omit `name` for preview or supply a unique name
  to write a user copy. Optional `palette` contains `bg` and `accent` seed
  colours. The engine applies the optional desktop `tokens` map last.
  Saving and activation are separate requests.
- `_rustcode/themes/changed` (notification, params = the snapshot): sent when
  a theme file in the user or project directory, or the user config, changed
  and then held still for 200 ms. It starts once the client first sends
  `_rustcode/themes`, `_rustcode/themes/set` or `_rustcode/themes/new`.

```json
{
  "active": "rustcode",
  "themes": [
    {
      "name": "rustcode",
      "description": "Neutral graphite dark, the RustCode default",
      "source": "builtin",
      "path": "/Users/me/.config/rustcode/themes/rustcode.toml",
      "mode": "dark",
      "tokens": {
        "bg": "#111113", "sidebar": "#0a0a0b", "surface": "#1a1a1d",
        "surface_2": "#212125", "surface_3": "#29292e", "border": "#1c1c1f",
        "border_strong": "#29292c", "text": "#f2f1ee", "text_muted": "#aeada9",
        "text_faint": "#7a7975", "accent": "#93a3e8", "accent_text": "#0b0b0c",
        "danger": "#f26d6d", "success": "#5fbf8a", "warning": "#e0b25c",
        "focus": "#93a3e8", "selection": "#252a3d", "code_bg": "#101012",
        "scrollbar": "#2a2a2e"
      },
      "radius": "default"
    }
  ]
}
```

`source` is `builtin`, `user` or `project`; `path` is absent for a built-in
with no file on disk. Core tokens are always present in lowercase `#rrggbb`. Component colours appear only when set. The
default theme comes first, the rest by name. `active` is the configured theme
as the list spells it, or the default when the config names a missing theme.

## Skill

The built-in skill `rustcode-themes`
(`rustcode/engine/src/skills_builtin/rustcode-themes.md`) teaches agents the
format, tokens, derivation, CLI and design rules (neutral palette, contrast,
no pure black, a restrained accent). An agent edits the file, runs
`rc theme validate`, and the desktop app restyles on save through
`_rustcode/themes/changed`.
