---
name: Tokenaissance
description: A hosted coding agent sold to customers, running their commands in a real sandbox.
colors:
  paper: 'oklch(0.977 0.004 75)'
  paper-raised: 'oklch(0.988 0.003 75)'
  ink: 'oklch(0.275 0.007 60)'
  ink-strong: 'oklch(0.22 0.005 60)'
  ink-muted: 'oklch(0.5 0.005 60)'
  wash: 'oklch(0.948 0.006 75)'
  hairline: 'oklch(0.908 0.005 75)'
  signal: 'oklch(0.577 0.245 27.325)'
  night: 'oklch(0.145 0 0)'
  night-ink: 'oklch(0.985 0 0)'
  ring: 'oklch(0.708 0 0)'
typography:
  display:
    fontFamily: 'Libre Baskerville, Noto Serif SC, ui-serif, Georgia, serif'
    fontSize: '3rem'
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: '-0.025em'
  title:
    fontFamily: 'Inter Variable, Inter, sans-serif'
    fontSize: '1rem'
    fontWeight: 500
    lineHeight: 1.4
  body:
    fontFamily: 'Inter Variable, Inter, sans-serif'
    fontSize: '0.875rem'
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: 'Inter Variable, Inter, sans-serif'
    fontSize: '0.8rem'
    fontWeight: 500
    lineHeight: 1.3
rounded:
  sm: '6px'
  md: '8px'
  lg: '10px'
  xl: '14px'
spacing:
  xs: '4px'
  sm: '8px'
  md: '16px'
  lg: '24px'
  xl: '32px'
components:
  button-primary:
    backgroundColor: '{colors.ink-strong}'
    textColor: '{colors.paper}'
    rounded: '{rounded.lg}'
    padding: '0 10px'
    height: '32px'
    typography: '{typography.label}'
  button-outline:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '0 10px'
    height: '32px'
    typography: '{typography.label}'
  button-ghost:
    backgroundColor: 'transparent'
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '0 10px'
    height: '32px'
    typography: '{typography.label}'
  button-destructive:
    backgroundColor: '{colors.signal}'
    textColor: '{colors.paper}'
    rounded: '{rounded.lg}'
    padding: '0 10px'
    height: '32px'
    typography: '{typography.label}'
  card:
    backgroundColor: '{colors.paper-raised}'
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '24px'
  input:
    backgroundColor: 'transparent'
    textColor: '{colors.ink}'
    rounded: '{rounded.md}'
    padding: '0 12px'
    height: '36px'
    typography: '{typography.body}'
---

# Design System: Tokenaissance

> Extracted from the code on 2026-10-27 (`src/styles/globals.css`, `src/config/appearance.ts`,
> `src/components/ui/*`, `src/blocks/*`). The **tokens are normative** — they are what the
> application renders. The descriptive naming and the North Star below are inferred from the
> palette and typography rather than confirmed by the product owner; correct them if they
> misdescribe the intent.

## Overview

**Creative North Star: "Warm Paper, Sharp Ink"**

The interface reads like a well-set document rather than a dashboard: a warm off-white
paper (every neutral carries a faint 75° hue, never pure grey), near-black ink for
anything that carries weight, and one serif face for display against one neutral sans
for everything else. Nothing glows. There is no gradient, no glass, no coloured panel
that exists only to decorate — the colour that appears is either ink or a signal.

Density is quiet and workmanlike: 14 px body text, 32 px control heights, 10 px radii,
hairlines instead of boxes. The transcript — the surface customers spend their time in —
is where the system earns its keep, so its type scale and line height are the reference
for everything else, not the marketing pages' 3 rem display sizes.

**Key Characteristics:**

- Warm neutrals at hue 75 in light mode; true neutral greys in dark mode.
- A serif display face (`Libre Baskerville`) for section headings and the wordmark only.
- Flat: depth is conveyed by a warm wash and hairlines, not by shadow.
- One signal colour, red, used only for destruction and error.

## Colors

A paper-and-ink palette with a single alarm. Every light-mode neutral is tinted warm;
the chart colours are the only place a second hue is allowed.

### Primary

- **Sharp Ink** (`oklch(0.22 0.005 60)`): the primary action colour and the wordmark. It is
  nearly black on purpose — the interface should look like text that happens to be
  clickable, not like a product with a brand colour.
- **Body Ink** (`oklch(0.275 0.007 60)`): default foreground. One step off Sharp Ink so a
  button and its label never sit at the same value.

### Neutral

- **Warm Paper** (`oklch(0.977 0.004 75)`): page background.
- **Raised Paper** (`oklch(0.988 0.003 75)`): cards, popovers, the sidebar — lighter than
  the page, not darker, so raised surfaces read as paper on paper.
- **Wash** (`oklch(0.948 0.006 75)`): hover, muted blocks, secondary buttons.
- **Hairline** (`oklch(0.908 0.005 75)`): every border and divider.
- **Quiet Ink** (`oklch(0.5 0.005 60)`): secondary text, captions, metadata.

### Tertiary

- **Signal Red** (`oklch(0.577 0.245 27.325)`): destructive actions, invalid fields, failed
  tool calls. Nothing else may use it.

### Named Rules

**The One Alarm Rule.** Red means something went wrong or is about to be destroyed. It is
never a highlight, never an accent, never "look here first".

**The Warm-Ink Rule.** In light mode no neutral is grey. If a new surface needs a colour,
start from the paper hue (75°) and vary lightness only.

**The Empty First Screen Rule.** The hero's emptiness is the design, not a gap waiting for
artwork. No background pattern, no illustrative SVG, no floating shapes — the headline,
one sentence, one button, and paper. If a first screen ever needs a picture, it is a
screenshot of the product doing the thing the product does, never a drawing of an idea.

## Typography

**Display Font:** Libre Baskerville (with Noto Serif SC, Georgia, serif)
**Body Font:** Inter Variable (with Inter, sans-serif)

The serif is the voice of the product and is rationed: page and section headings
(`text-4xl`–`text-7xl`, weight 400, `tracking-tight`), the blog, and the wordmark. It is
never used for UI chrome, buttons, or body copy. Chinese falls back through Noto Serif SC
for display and PingFang/Hiragino/YaHei for body.

The sans runs the application. 14 px (`text-sm`) is the default size for anything that is
read or operated; 13 px (`text-[0.8rem]`) for buttons and dense labels; 12 px for
metadata. Line height stays at 1.5 for prose and 1.3–1.4 for chrome.

## Layout

Two container models, chosen by surface:

- **Document surfaces** (marketing, blog, legal) are `max-w-3xl`, centred, with
  `px-4 md:px-8` and generous vertical rhythm. They read as one column of text.
- **Application surfaces** (settings, admin, transcript) use the full width inside the
  sidebar shell, with `px-4 md:px-6` and a denser vertical rhythm.

Breakpoints are Tailwind's defaults; `sm` (640 px) is where control heights drop from
44 px to 32 px — the touch floor is 44 px below it, which is why the workspace panel's
folder button is `size-11 sm:size-8`.

Spacing steps are 4 / 8 / 16 / 24 / 32 px (`xs`–`xl`). Cards use 24 px padding; form
rows 16 px; icon-to-label gaps 6–8 px.

## Elevation & Depth

Deliberately flat. Surfaces are separated by **tone and hairline**, never by a raised
shadow: Raised Paper on Warm Paper, with a 1 px Hairline border. The only shadows in the
system belong to overlays that must leave the page plane — dropdown menus, popovers,
sheets, dialogs (`shadow-md` to `shadow-xl`) — because an overlay that blends into the
page is a usability defect, not a stylistic choice.

## Shapes

Rounded rectangles at `--radius: 0.625rem` (10 px), with a derived scale of 6 / 8 / 10 /
14 px. Controls use the full 10 px; small chips and inner elements step down to 8 or 6.
There is no pill geometry, no cut corner, no clipping. Borders are 1 px hairlines; focus
is a 3 px ring at 50 % opacity, not a border change.

## Components

**Buttons** come in six variants and never carry a shadow. Default is Sharp Ink on Warm
Paper; outline is a hairline on paper; ghost is transparent until hovered (a Wash fill);
secondary is the Wash fill; destructive is Signal Red at 10 % opacity with red text, not a
solid red block — a solid red button is reserved for a confirmation the user has already
opened. Sizes are 24 / 28 / 32 / 36 px tall, all with 1 px active-state downward nudge.

**Cards** are Raised Paper with a hairline and 10 px radius, 24 px padding.

**Inputs** are transparent with a hairline, 36 px tall, 8 px radius; focus uses the ring.

**The transcript** (the agent surface) is the densest place in the system: tool cards sit
inline with their result summary, reasoning folds under a disclosure, and per-turn cost and
time sit in the turn's footer as metadata at 12 px.

## Do's and Don'ts

- **Do** keep light-mode neutrals warm; pick lightness before hue.
- **Do** use the serif for headings only, at weight 400 with tight tracking.
- **Do** separate surfaces with tone + hairline; reserve shadow for overlays.
- **Do** keep 44 px touch targets below `sm`.
- **Don't** introduce a second accent colour; chart colours stay in charts.
- **Don't** use red for emphasis, only for destruction and failure.
- **Don't** hand-edit `src/components/ui/*` — they come from `npx shadcn add` and drift.
- **Don't** add a gradient, glass blur, or coloured panel that carries no meaning.
- **Don't** fill the hero: see the Empty First Screen rule. Emptiness there is deliberate.
