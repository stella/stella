# Stella Design System

Portable design specification for AI agents and human contributors.
This file documents the visual language of Stella's web application
so that any tool producing UI (Claude Code, Cursor, Stitch, Copilot)
generates consistent, on-brand output.

> **Canonical source of truth:** `packages/ui/src/styles/theme.css`.
> This file is a human-readable summary; when in doubt, read the CSS.
> The token table and font stack are generated from it:
> `bun scripts/design-tokens-doc.ts --write`.

---

## 1. Visual Theme & Atmosphere

**Keywords:** crystal-clear, subtle, detail-oriented, high-precision.

Stella is a legal workspace. The aesthetic is closer to a well-typeset
legal brief than a consumer SaaS dashboard. Every pixel of chrome
should recede so the user's content (documents, matters, deadlines)
is the loudest thing on screen.

**Two surfaces.** Everything people read or work in is solid: pages,
panels, menus, tabs and the chat box. The brand's glass is the fluted
one (`FlutedGlass`), and it appears only at an opening, in setup and on
a page not used yet. No control imitates glass.

**Reference products:** Linear, Notion, Clio (clarity, not flash).

**What this is NOT:** dark-mode-neon, glassmorphism, "AI aesthetic"
with purple gradients, gamified, playful, or illustration-heavy.

---

## 2. Color Palette & Roles

### Semantic Tokens

All colours are consumed via CSS custom properties. Never hard-code
hex values in components; use the semantic tokens below.

<!-- BEGIN GENERATED DESIGN TOKENS -->

| Token                  | Light                         | Dark                          | Role                      |
| ---------------------- | ----------------------------- | ----------------------------- | ------------------------- |
| `--background`         | white                         | neutral-950 / 95% white blend | Page canvas               |
| `--foreground`         | neutral-900                   | neutral-100                   | Primary text              |
| `--card`               | white                         | background / 98% white blend  | Card surfaces             |
| `--card-foreground`    | neutral-900                   | neutral-100                   | Text on cards             |
| `--primary`            | neutral-800                   | neutral-100                   | Primary actions, headings |
| `--primary-foreground` | neutral-50                    | neutral-800                   | Text on primary           |
| `--secondary`          | black / 4%                    | white / 4%                    | Secondary surfaces        |
| `--muted`              | black / 4%                    | white / 4%                    | Subdued backgrounds       |
| `--muted-foreground`   | neutral-500 / 90% black blend | neutral-400 / 90% white blend | Secondary text            |
| `--accent`             | black / 4%                    | white / 4%                    | Hover/focus highlights    |
| `--destructive`        | red-500                       | red-500 / 90% white blend     | Destructive actions       |
| `--info`               | sky-day-main                  | sky-day-main                  | Informational status      |
| `--success`            | #3e9649                       | #4baa56                       | Success status            |
| `--warning`            | amber-500                     | amber-500                     | Warning status            |
| `--highlight`          | yellow-300 / 50%              | yellow-500 / 20%              | Search/text highlight     |
| `--border`             | black / 10%                   | white / 8%                    | Borders, dividers         |
| `--input`              | black / 12%                   | white / 10%                   | Input borders             |
| `--ring`               | neutral-400                   | neutral-500                   | Focus rings               |

<!-- END GENERATED DESIGN TOKENS -->

### Sidebar Tokens

The sidebar has its own surface family (`--sidebar`, `--sidebar-foreground`,
`--sidebar-accent`, `--sidebar-border`, `--sidebar-ring`) to allow
independent treatment from the main content area.

### The Sky Palette

stella has one palette, in light and dark. Whatever only tells things apart (a
matter, a tag, a person in a chart) takes one of eight colours, named after one
day of the sky: `day` (the brand's Blue Accent), `golden`, `dusk`, `dawn`,
`night`, `horizon`, `sunset`, `haze`. Each has four steps, and a step has one
job:

| Step                | Job                                        |
| ------------------- | ------------------------------------------ |
| `--sky-<name>-tint` | The ground of a tag                        |
| `--sky-<name>-soft` | A border, a highlight, a matter's icon     |
| `--sky-<name>-main` | A chart, a dot, the picker's swatch        |
| `--sky-<name>-text` | Words and thin lines on the page or a tint |

`--chart-1` to `--chart-8` are the main steps in a fixed order that people with
colour blindness can follow. `day` and `golden` are pale on white, so a chart
always names its parts.

Red, green and amber carry a meaning (failed, done, careful) and are the status
tokens. They never mark a person or a matter. Someone may pick them for the
options of a list, where a value such as "High risk" means exactly that.
Marks people draw on their own pictures are part of the picture, so the
picker also offers any colour there.

### Brand Colours (Reference)

Rendered from `BRAND_PALETTE` in `packages/brand/src/palette.ts`
(`@stll/brand`), which also exports the sRGB triples PDF output draws with.

<!-- BEGIN GENERATED BRAND COLOURS -->

| Name        | Hex       | Usage                          |
| ----------- | --------- | ------------------------------ |
| Black       | `#000`    | Primary text, logo mark        |
| Soft Blue   | `#cae1fb` | Illustration/accent background |
| Pale Blue   | `#e2f6fd` | Light tint surfaces            |
| Blue Accent | `#59a1d4` | Accent in marketing material   |

<!-- END GENERATED BRAND COLOURS -->

### Colour Discipline

- A colour is a theme token (`var(--token)` or a token class) or a
  `@stll/brand` constant. The `no-raw-color-literals` lint rule and the
  stylelint colour rules reject a raw hex, `rgb()`, `hsl()`, `oklch()` or
  `color()` anywhere else; colour that is document data, not design, is
  exempted by path in `oxlint.config.ts` and `stylelint.config.mjs`, each entry
  with its reason.
- One accent colour per surface region; everything else is neutral
  or a semantic status colour.
- No pure `#000000` backgrounds in app chrome (dark mode uses a
  warm neutral-950 blend).
- Accent saturation stays under 80% oklch. No neon, no glowing
  outer shadows, no oversaturated gradients.

### Option Tag Colours

Tags, columns and matters store a colour by name (`--option-blue`). Each name
points to a sky colour, with `-bg`, `-fg` and `-soft` for its tint, text and
soft steps, so older names keep working and no name brings a colour of its own.

---

## 3. Typography Rules

### Font Stack

<!-- BEGIN GENERATED FONT STACK -->

```
"DM Sans", "Noto Sans Arabic", ui-sans-serif, system-ui, sans-serif,
"Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"
```

<!-- END GENERATED FONT STACK -->

**DM Sans** is the brand typeface. Variable font (weight 100-900),
normal and italic styles, WOFF2 with Latin + Latin Extended coverage.
`font-display: swap` for fast first paint. **Noto Sans Arabic** covers
Arabic script, which DM Sans does not.

**Source Serif 4** (`--reader-body-font`, defined in
`packages/decision-reader/src/reader.css`) is reserved for legal
reading surfaces: statute, provision, and case-law text. App chrome never
uses it. Legal document content renders in document-specific fonts.

### Typographic Conventions

| Rule                                | Implementation                           |
| ----------------------------------- | ---------------------------------------- |
| Antialiased rendering               | `@apply antialiased` on `<html>`         |
| Tabular numerals for dynamic values | `font-variant-numeric: tabular-nums`     |
| Balanced headings                   | `text-wrap: balance`                     |
| Pretty body text (no orphans)       | `text-wrap: pretty` on `<body>`          |
| Font weights                        | `font-medium` (500) for controls/buttons |

### Text Sizes (Tailwind Scale)

The app primarily uses `text-xs` through `text-xl`. Most UI text
is `text-sm`.

A heading is `Heading` (`@stll/ui/heading`); its `variant` says what it
does and sets the size, and `level` sets its place in the outline. The
`heading-owner` lint rejects a heading styled by hand. Documents, legal
readers and email show their own headings.

| Variant   | Use                                                  | Look                                           |
| --------- | ---------------------------------------------------- | ---------------------------------------------- |
| `display` | The one line of a screen that opens or closes a flow | 30px light                                     |
| `reader`  | The document title in a legal reader                 | 30px regular on phones, 36px on larger screens |
| `title`   | The one line any other screen is about               | 24px light                                     |
| `section` | A group of content                                   | 16px medium                                    |
| `label`   | A card, a row group, a page's name in its top bar    | 14px medium                                    |
| `note`    | A group in a menu or a dense panel                   | 12px medium                                    |

At most one `display`, `reader` or `title` leads a screen. Hierarchy comes from size
and space: no heading is bold, uppercase or coloured.

Three tokens extend the scale in `@stll/ui/text-scale-theme.css`: `text-desc`
(13px, line-height 18px) for row descriptions and compact UI copy, and
`text-2xs` (11px) and `text-3xs` (10px) for badges, counts, and captions. Use
them instead of arbitrary values such as `text-[13px]` or `text-[10px]`.

### Elevation

Use the shared shadow tokens in `@stll/ui`: `shadow-float` for floating
surfaces and soft bars, `shadow-popup` with `before:shadow-edge` for menus,
dialogs, sheets and popovers, and `before:shadow-edge` / `inset-shadow-edge`
for thin control edges. Tailwind's `shadow-xs` to `shadow-lg` remain for
other controls; borderless floating surfaces use a `border` or `ring`. Do
not write new hand-written shadow values inline.

---

## 4. Component Stylings

### Component Library

Components are built on **@base-ui/react** (v1.8.0), styled with
Tailwind CSS (v4.3.3) and composed via **class-variance-authority**
(CVA). Class merging uses the `cn()` utility (clsx + tailwind-merge).

Registered as `@coss` in `components.json` (shadcn "new-york" preset).
Icons: **lucide-react**. Sign-in provider marks live in `@stll/ui/brand-icons`.
The web and native renderers share the Apple, Google and Microsoft artwork.

### Key Components

Accordion, AlertDialog, Avatar, Badge, Breadcrumb, Button, Checkbox,
Collapsible, Combobox, Dialog, Field, Form, Input, InputGroup, InputOTP, Label,
Menu, Pagination, Popover, PreviewCard, ScrollArea, Select,
Separator, Sheet, Skeleton, Sparkline, Table, Tabs, Textarea, Toast,
Tooltip, TruncatedText.

### Component Conventions

- Use existing coss components; do not write raw `<button>`,
  `<input>`, etc. `className` places a component (margin, width,
  flex, position); its appearance (padding, colour, typography,
  shape) comes from a variant, added in `packages/ui` when the design
  calls for one. The `shadcn/*` lint rules enforce this; their
  messages name the variant, size, or token to use.
- A `className` on a `@stll/ui` component is written where it is
  read: `no-imported-class-constant` rejects one that arrives as an
  identifier imported from another module, which `shadcn/no-restyle`
  cannot inspect.
- App chrome scrolls through `ScrollArea` (`@stll/ui/scroll-area`),
  which owns the scrollbar; `no-raw-overflow-scroll` rejects a raw
  `overflow-auto`/`overflow-scroll` utility outside the textareas,
  `<pre>` blocks, editor canvases and wide tables that need a native
  scroller. Content that can grow after it was drawn sits in
  `ScrollAreaContent`: the area measures itself only, so its fade and its
  thumb would otherwise stay as they were.
- Text that may not fit renders through `TruncatedText`
  (`@stll/ui/truncated-text`), never `truncate` plus a `title=`: it
  shows the full text only when it was cut, and on touch as well.
- Use semantic HTML (`<nav>`, `<main>`, `<section>`) over generic
  `<div>` with ARIA roles.
- Under a coarse pointer every control's touch area reaches at most 2px
  past its box on every side (`TOUCH_TARGET_CLASS` from `@stll/ui/touch-target`,
  the only owner; the `touch-target-owner` lint rejects a hand-written
  reach). Half the 4px gap of the densest row, so no control's area ever
  covers a neighbour's face, in either direction of writing. A control
  under 24px keeps 24px between its centre and its neighbours' (WCAG
  2.5.8 spacing); a control that stands alone may be drawn at 44px.
- Polymorphic rendering via `useRender` from @base-ui/react;
  prop merging via `mergeProps`.

### Button Variants (CVA)

- **default:** primary foreground on primary background
- **composer:** background text on foreground fill, retaining the primary
  action's border, shadows and pressed treatment
- **destructive:** destructive colours
- **destructive-outline:** the outline box with destructive text and a
  destructive tint on hover
- **outline:** border + transparent background
- **secondary:** secondary surface
- **ghost:** transparent, accent on hover
- **muted:** muted text, foreground text and accent on hover (quiet
  actions in toolbars and rows)
- **destructive-ghost:** destructive text, transparent, tinted on hover
- **muted-destructive:** muted text until hovered, then destructive: a
  delete beside quiet row actions
- **link:** underline, no background
- **plain:** no box at all: a click target whose look is its content
  (a card, a thumbnail, a cell). It keeps the button's disabled
  disposition, tooltip and focus ring, lays out like a native button
  (`inline-block`, content from the start), and ignores `size`.
  `shape` (`box`, the container radius; `round`, an avatar or pill)
  sets the outline its focus ring follows. Selected, it draws an inset
  edge above its content.

Sizes: `default` (h-9), `sm` (h-8, small type), `xs` (h-7, small
type), `lg` (h-10), `xl` (h-11), `chip` (a 28px pill beside the
composer's round controls), `icon` and `icon-*` (square),
`icon-round` (a fixed 28px circle), `icon-2xs` (a 16px glyph action
in a dense row or on another control, drawn at 24px under a coarse
pointer), `row` (a menu-list row),
`inline` (a short action inside a line of text: no height, padding or
type of its own, and text that stays selectable; quiet variants drop
their hover fill, and with no variant it is an underlined link). A
`<button>` is one atomic box even at `display: inline`, so an inline
button never breaks across the paragraph's lines: a label too long for
the line moves down whole. Text that must flow with the prose (a
citation in reader text) is a `ButtonTextRun`: the text sits in a
native `<label>` that wraps with the line and forwards a press to the
button it holds.

**Text selection.** Buttons are `select-none`: a label is not text to
copy. Two exceptions: `size="inline"` and `ButtonTextRun` are
`select-text`, because a reference inside prose is copied with the
passage; and
`plain` leaves selection to the browser, which in practice does not
drag-select inside a button. So a plain row or card is fine as is, but
if a reader needs to select or copy its text (a quoted passage, an
identifier), the text is not the button: make a heading, an inline
`Button` or a `CopyButton` the target and leave the text beside it.

These are the only variants and sizes. A screen that seems to need
another (a card button, a tile, a hint) composes `plain` with the
content's own surface, or adds the variant here first.

**Selected.** `selected` marks the current choice in a set (the active
filter, a picked option) with the variant's selected treatment: an
inset edge and a raised or stronger surface, never the hover fill
alone, so the choice stays visible under the pointer and without it.
The ARIA state (`aria-pressed`, `aria-current`, ...) stays the
caller's. A row of exclusive options (filter tabs, view modes) is a
`ToggleGroup`, which owns that state.

**Focus ring.** Drawn outside the box with a gap by default;
`focusRing="inside"` draws it within the box, for a target that fills
an `overflow-hidden` container where an outside ring would be clipped.
`focusRing="container"` draws none, for a target whose container shows
the focus around everything it holds.

### One Name per Concept

When a screen needs a look the components lack, add it once here and in
`packages/ui`, under these names:

| Concept                                                            | API                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wordmark in the interface language                                 | `StellaWordmark` with `locale`. Pending web frames inherit the document language.                                                                                                                                                  |
| Box-less click target (card, cell, image)                          | `Button variant="plain"` (+ `shape`, `focusRing`)                                                                                                                                                                                  |
| Action inside running text                                         | `Button size="inline"` (`variant="link"` underlined by default)                                                                                                                                                                    |
| Long reference that wraps with running text                        | `ButtonTextRun`                                                                                                                                                                                                                    |
| Recent speech while dictating                                      | `@stll/ui/speech-level` supplies `recentSpeech`, `SPEECH_FRAME_MS` and `paintSpeech`. A temporary phone caption uses `ComposerFrame inlineStatus`.                                                                                 |
| Reordering rows by drag or press                                   | `ReorderList` with a six-dot `ReorderHandle` at the start of each row                                                                                                                                                              |
| Current choice in a set                                            | `Button selected`, or a `ToggleGroup` for exclusive options                                                                                                                                                                        |
| Filter tabs, view modes, density                                   | `ToggleGroup` + `ToggleGroupItem` (a segmented tray; `appearance="strip"` for a filter row over a list)                                                                                                                            |
| Filter, sort and select chips in view toolbars                     | `ViewToolbarChip` with `ViewToolbarChipButton` for split actions, `ViewFilterChip` for filters, `ViewToolbarSelectTrigger` for selects, `ViewToolbarChipFace` while loading and `ViewToolbarChips` for the strip of active ones    |
| Full-width inspector action row                                    | `Button size="inspector-row" variant="ghost"`                                                                                                                                                                                      |
| Quiet caption that opens a menu or popover                         | `MenuTrigger` / `PopoverTrigger` `appearance="caption"`                                                                                                                                                                            |
| Current value that opens a picker at the end of a settings row     | `SelectTrigger` or `ComboboxTrigger` with `variant="row"`, or `PopoverTrigger appearance="row"`. All use `ROW_TRIGGER_CLASS_NAME`.                                                                                                 |
| Form field that opens a popover                                    | `PopoverTrigger appearance="field"`                                                                                                                                                                                                |
| A button that stays pressed                                        | `Toggle`                                                                                                                                                                                                                           |
| DOM test for a disabled button                                     | `isDisabledControl` from `@stll/ui/disabled-control` checks both native and focusable disabled buttons                                                                                                                             |
| Settings page: sections of option rows                             | `SettingsSection` + `SettingsRow` (`interaction="label"` for a switch without dotted help, `control="field"` for fields, `control="value"` for short choices, `control="fill"` for a full line), `SettingsPanel` for a form        |
| Saved choice when alternatives open setup                          | `SettingsSelectionMark` with a translated selected label                                                                                                                                                                           |
| The day over its rows in a list that runs by day                   | `ListDayHeading`, in a list whose days are parted by `divide-y`                                                                                                                                                                    |
| Switch row inside a menu or popover                                | `SwitchField` (`label`, `description`); `Switch size="sm"`                                                                                                                                                                         |
| Keyboard shortcut                                                  | `Kbd keys={["mod", "K"]}` (platform spelling); `MenuShortcut`, `TooltipPopup shortcut`                                                                                                                                             |
| Menu row that navigates                                            | `MenuLinkItem` (an `<a>`)                                                                                                                                                                                                          |
| Fact with no value                                                 | `DetailsItem` with empty children (draws a dash)                                                                                                                                                                                   |
| Task name in a card, table, inspector or mobile list               | `@stll/ui/task-name` renders the task name or a muted label in the viewer’s language. `useTaskDisplayName` supplies the label for titles and accessibility text.                                                                   |
| Mark for content that expands in place                             | `DisclosureChevron` (`open`, or the state of the trigger around it): `>` closed, `v` open. A chevron that always points down opens a menu.                                                                                         |
| Mark for what leaves the app                                       | `LeavesAppMark` (arrow up and out, mirrored under RTL): another website, another program, the system’s settings. On the website that means leaving stella.                                                                         |
| Mark for a page of stella that opens in a new tab                  | `NewTabIcon`, and the control’s spoken name says “new tab”.                                                                                                                                                                        |
| Mark for what opens inside stella                                  | An arrow through `DirectionalIcon`; `PanelRightIcon` for the side panel; `Maximize2Icon` for the full view.                                                                                                                        |
| Single section with a native summary                               | `Disclosure` with a text `label` and the section content as children. The browser handles opening and closing before hydration.                                                                                                    |
| Quiet disclosure line                                              | `AccordionTrigger variant="muted"`                                                                                                                                                                                                 |
| Delete confirmed by typing the name                                | `DestructiveConfirmDialog`; inside another dialog `DestructiveActionConfirmation`. The text to type stands once: name, e-mail or domain in the title (`in-title`); web address, id or fixed word in the label (`in-label`).        |
| Copy beside a text the person types to confirm                     | `DialogProvider renderCopy` holds the app's own control; the confirmation places it beside the title or the label                                                                                                                  |
| Choose how a step ends                                             | `DecisionBar` puts `main` last in a row and first in a stack. Use `others` for nearby actions and either `start` for a separate action or `destructive` for Delete. Set `footer` to stack on phones.                               |
| Row of small actions and status text (answer footer)               | `ActionRow density` with `ActionRowButton`, `ActionRowMeta`                                                                                                                                                                        |
| Disclosure inside a dialog or card                                 | `AccordionTrigger`/`AccordionPanel` `size="sm"`                                                                                                                                                                                    |
| Choice row or card around a radio                                  | `Label variant="choice"` / `"choice-card"`                                                                                                                                                                                         |
| Checkbox row in a filter list among menu rows                      | `Label variant="choice-row"`                                                                                                                                                                                                       |
| Wide table inside a text                                           | `ScrollArea` with its bar always shown, `viewportLabel` for its spoken name and `direction` for the text's own direction                                                                                                           |
| Short label and value record                                       | `DetailsGrid variant="list"` (+ `orientation`), or `DetailsListFace` for fixed horizontal rows                                                                                                                                     |
| Colour dot in a kanban column header                               | `KanbanColumnColorSwatch` (`color`)                                                                                                                                                                                                |
| Small muted caption in a filter bar or dense form                  | `Label variant="muted"`                                                                                                                                                                                                            |
| One-line or compact form                                           | `Form layout="inline"`, `density="snug" \| "compact"`                                                                                                                                                                              |
| Form around a dialog's or sheet's header, panel and footer         | `Form layout="sections"` (its `className` only places it)                                                                                                                                                                          |
| Checkbox or switch beside its caption in a form                    | `Field layout="inline"`                                                                                                                                                                                                            |
| A form's column in a pending view                                  | `FormFace` with the live form's `layout` and `density`                                                                                                                                                                             |
| Borderless field in a line of text                                 | `Input inline`, `Textarea inline` (one class: `INLINE_FIELD_CLASS_NAME`)                                                                                                                                                           |
| Fixed-height text area in a row or cell                            | `Textarea fieldSizing="fixed"`                                                                                                                                                                                                     |
| Number with a unit; stepping number                                | `NumberInput suffix`; it reads as a spin button with its bounds                                                                                                                                                                    |
| Duration typed as people write it                                  | `DurationField`; `readingSpace="released"` only where the buttons stand apart from the scrolling fields                                                                                                                            |
| Screen a finished flow ends on (connected, signed in, declined)    | `OutcomeScreen` (`tone`, `counterpart`, `details`), with `OutcomeScreenFace` while loading                                                                                                                                         |
| Setup screen: title with its reason, picture, closing row          | `SetupHeading`, `SetupStage` with one `SetupScene`, `SetupFooter`; `SetupCover` on a phone's or a pane's first screen; held by `@stll/ui/setup-screen-checks`                                                                      |
| Question whose few answers each say what they mean                 | `ChoiceGroup` with `ChoiceCard` (`details` only for the chosen answer)                                                                                                                                                             |
| First rows of a long list beside other content                     | `CappedItems` (`limit`, `placement`), with one row that shows the rest. A caller that speaks about the visible rows holds `expansion` and asks `shownCappedItems`                                                                  |
| Words with more behind them (dotted underline, small card)         | `DottedDetail` (`title`, `detail`); a link keeps a solid underline                                                                                                                                                                 |
| Row for a feature, an app or a permission in a card                | `IconRow` (`media`, `actions`)                                                                                                                                                                                                     |
| Icon of one particular skill                                       | `SkillMark` from `@stll/ui/skill-mark` with `SKILL_ICONS` from `@stll/ui/skill-icon`; skills as a kind stay `SkillIcon`                                                                                                            |
| Wide content (a table) on a phone held upright                     | `OrientationGate` (`fit`, `onReveal`), with `OrientationGateFace` while loading                                                                                                                                                    |
| Effect, latest value, mount state, state reset on a key            | `@stll/ui/effects`: `useMountEffect`, `useExternalSyncEffect`, `useLayoutSyncEffect`, `useKeyedState`; DOM-observed state: `@stll/ui/effects-dom` (`useLayoutMeasurement`, `useObservedPixels`, `useIntersecting`, `useObjectUrl`) |
| State of a system outside the DOM, before paint                    | `@stll/ui/effects-dom`: `useObservedValue` with a `createObservedSystem` held in state                                                                                                                                             |
| Time on screen                                                     | `@stll/ui/effects`: `useNow` for a running time, `useClockReading` for what the clock says and rarely changes, such as the day                                                                                                     |
| Several refs on one element                                        | `@stll/ui/effects-refs`: `useComposedRefs` (stable while its refs are; never `composeRefs` during render)                                                                                                                          |
| Focus for a control that appears unasked                           | `ref={focusUnlessWriting}` from `@stll/ui/editable-target`, never `autoFocus`; `SPEECH_TO_FIELD` on the controls of a running dictation                                                                                            |
| A small control renders small type itself; do not add `text-xs` to |
| a `sm` button, select, or input.                                   |
| Name of a section a model may have written                         | `AttributedName` (the words only together with their author), `nameWithAuthor` where a name is plain text                                                                                                                          |

`DialogPopup` includes the portal, backdrop and viewport. Use
`DialogPopupSurface` only when the host already supplies those layers and
needs the popup itself inside its existing dialog.

`useDialogNoticeTarget` returns the place for a page notice just above the
footer of the topmost dialog or sheet, or below the header of a sheet that has
no footer; `useDialogNoticePlace` says which of the two. The page owns the
notice and its actions. Only the active copy announces the message.

`HighlightedTextarea` owns an editable text layer and its highlighted backdrop.
Both share text metrics, inherited direction and scrolling; callers supply the
controlled value and matching inline highlights. Its `className` places the
whole editor. It does not accept uncontrolled defaults or alternative wrapping.

**Every name in use.** Each closed set of names an exported component
accepts (variants, sizes, tones, layers, sides, ...), one line per prop:
the components, the prop, then its names. It is read from `packages/ui`
into `scripts/ui-api-snapshot.json`, and
`.oxlint-plugins/__tests__/ui-api-snapshot.test.ts` fails when this list,
that snapshot and the source disagree. A new name is a design decision:
check the concepts above and the names below for one that already says
it, and add it here in the same change that adds it to `packages/ui`.

- `AccordionContent`, `AccordionPanel`, `AccordionTrigger` `size`: `compact`, `default`, `sm`
- `AccordionTrigger` `align`: `center`, `start`
- `AccordionTrigger` `variant`: `default`, `muted`
- `ActionRow` `density`: `compact`, `default`
- `ActionRowButton` `variant`: `muted`, `outline`
- `ActionRowGroup` `lead`: `divider`, `none`
- `AlertDialogBackdrop`, `AlertDialogContent`, `AlertDialogOverlay`, `AlertDialogPopup`, `AlertDialogViewport`, `DatePickerPopover`, `DateRangeFilter`, `DialogBackdrop`, `DialogContent`, `DialogOverlay`, `DialogPopup`, `DialogViewport`, `PopoverContent`, `PopoverPopup` `layer`: `chrome`, `chrome-raised`, `default`, `popup`, `search`, `search-child`
- `AlertDialogFooter`, `DialogFooter`, `SheetFooter` `variant`: `bare`, `default`
- `AnimatedPreview`, `AnimatedPreviewMotion` `pace`: `beat`, `glance`, `read`
- `AnimatedPreview` `playback`: `loop`, `once`
- `Avatar` `size`: `default`, `prose`
- `Badge`, `EntityActionsButton`, `ReviewDecisionActions`, `ReviewStatusBadge` `size`: `sm`, `xs`
- `Badge` `tone`: `destructive`, `info`, `media`, `neutral`, `success`, `warning`
- `BidiText`, `UserText` `as`: `bdi`, `div`, `p`, `span`
- `BidiText`, `UserText` `direction`: `auto`, `ltr`, `rtl`
- `Button` `focusRing`: `container`, `inside`, `outside`
- `Button`, `ButtonFace`, `ButtonTextRun` `layout`: `wrap`
- `Button` `shape`: `box`, `round`
- `Button`, `Toggle`, `ToggleGroup`, `ToggleGroupItem` `size`: `chip`, `default`, `icon`, `icon-2xs`, `icon-lg`, `icon-round`, `icon-sm`, `icon-xl`, `icon-xs`, `inline`, `inspector-row`, `lg`, `row`, `sm`, `touch`, `xl`, `xs`
- `Button` `variant`: `composer`, `default`, `destructive`, `destructive-ghost`, `destructive-outline`, `ghost`, `link`, `muted`, `muted-destructive`, `outline`, `plain`, `secondary`
- `ButtonFace` `size`: `chip`, `default`, `icon`, `icon-2xs`, `icon-lg`, `icon-round`, `icon-sm`, `icon-xl`, `icon-xs`, `inline`, `inspector-row`, `lg`, `row`, `sm`, `touch`, `xl`, `xs`
- `ButtonFace` `variant`: `composer`, `default`, `destructive`, `destructive-ghost`, `destructive-outline`, `ghost`, `link`, `muted`, `muted-destructive`, `outline`, `secondary`
- `ButtonTextRun` `variant`: `link`, `plain`
- `CappedItems` `placement`: `compact`, `inline`, `list`, `text`
- `Checkbox` `appearance`: `cell`, `default`
- `Checkbox` `firstLine`: `control`, `text`
- `ColorPicker`, `EntityActionsButton`, `SortableHead`, `SortableHeadFace`, `TableCell`, `TableCellFace`, `TableHead` `align`: `center`, `end`, `start`
- `ColorPicker`, `EntityActionsButton` `side`: `bottom`, `left`, `right`, `top`
- `ColorPickerContent` `presentation`: `inline`, `popover`
- `ColorPickerContent` `size`: `default`, `sm`
- `ComboboxTrigger` `variant`: `field`, `plain`, `row`
- `CommandItem` `size`: `default`, `row`
- `CopyFeedback` `labelWidth`: `shown`, `widest`
- `ComposerFrame` `ring`: `anonymized`, `attention`, `focus`, `none`
- `ComposerFrame` `surface`: `document`, `page`
- `ComposerFrame` `stature`: `compact`, `large`
- `ContactMark` `type`: `organization`, `person`
- `CourtBadge`, `DocumentIdentityBadge` `size`: `default`, `inline`, `prose`
- `CourtBadge` `weight`: `dashed`, `outline`, `solid`, `tinted`
- `DatePickerPopover`, `DateRangeFilter`, `SegmentedIconToggle`, `SegmentedIconToggleFace` `size`: `compact`, `touch`
- `DatePickerPopover`, `DateRangeFilter` `variant`: `field`, `inline`, `toolbar`
- `DateRangeFilter` `orientation`: `horizontal`, `vertical`
- `DestructiveActionConfirmation`, `DestructiveConfirmDialog` `phrase`: `in-label`, `in-title`
- `DetailsGrid` `density`: `compact`, `default`
- `DetailsGrid` `labelWidth`: `auto`, `lg`, `md`, `sm`
- `DetailsGrid` `orientation`: `auto`, `horizontal`, `vertical`
- `DetailsGrid` `variant`: `list`, `sheet`
- `DetailsItem` `span`: `wide`
- `DialogContent`, `DialogPopup` `size`: `default`, `lg`, `sm`, `xl`
- `DialogTitle`, `PopoverTitle` `size`: `default`, `sm`
- `DocumentMark` `kind`: `asicE`, `asicS`, `bdoc`, `cades`, `cadesDetached`, `csv`, `dataBox`, `eAkta`, `epub`, `et3`, `excel`, `fatturaPA`, `isdoc`, `isdocx`, `markdown`, `mbox`, `numbers`, `ofd`, `openDocumentSheet`, `openDocumentText`, `pages`, `pdf`, `powerpoint`, `pst`, `rtf`, `uyap`, `webArchive`, `word`, `wordPerfect`, `works`, `xades`, `xadesZep`, `xml`, `zep`, `zip`
- `DottedDetail` `reach`: `line`, `words`
- `DropdownMenuCheckboxItem`, `MenuCheckboxItem` `variant`: `default`, `switch`
- `DropdownMenuItem`, `MenuItem` `variant`: `default`, `destructive`
- `DropdownMenuRadioItem`, `MenuRadioItem` `appearance`: `row`, `segment`
- `DropdownMenuRadioItem`, `MenuRadioItem` `indicator`: `check`, `none`
- `DropdownMenuTrigger`, `MenuTrigger` `appearance`: `caption`, `default`
- `DurationField` `readingSpace`: `kept`, `released`
- `Field`, `FieldFace` `density`: `default`, `snug`
- `Field`, `FieldFace` `layout`: `inline`, `stack`
- `Form`, `FormFace` `density`: `compact`, `default`, `snug`
- `Form`, `FormFace` `layout`: `inline`, `sections`, `stack`
- `FlutedGlass` `variant`: `calm`, `heavy`
- `FormFace` `role`: `search`
- `FrameTitle`, `ListGroupTitle`, `SettingsSection` `tone`: `default`, `destructive`
- `Heading` `tone`: `default`, `muted`
- `Heading` `variant`: `display`, `label`, `note`, `reader`, `section`, `title`
- `HighlightedTextarea` `dir`: `ltr`, `rtl`
- `InlineDropIndicator` `position`: `after`, `before`
- `InputGroupAddon` `align`: `block-end`, `block-start`, `inline-end`, `inline-start`
- `InputGroupTextarea`, `Textarea` `appearance`: `composer`, `default`
- `InputGroupTextarea`, `Textarea` `fieldSizing`: `content`, `fixed`
- `InputOTPGroup` `size`: `default`, `field`
- `InspectorDock` `mount`: `content`, `shell-end`
- `InspectorEntityTab` `inactiveIcon`: `dim`, `legible`
- `KanbanCardShell` `actionsVisibility`: `always`, `hover`
- `KanbanCardShell` `appearance`: `proposal`, `standard`
- `KanbanVirtualCell` `footerPlacement`: `end`, `sticky-start`
- `Kbd` `variant`: `cap`, `plain`
- `Label` `variant`: `choice`, `choice-card`, `choice-row`, `default`, `muted`
- `LandingBoxPending` `box`: `composer`, `search`
- `LandingItemText` `iconTone`: `matter`, `muted`
- `LandingLayout` `scrolls`: `columns`, `page`
- `LandingRowIcon` `tone`: `matter`, `muted`
- `ListItem` `layout`: `inline`, `wrap`
- `ListItem` `surface`: `chosen`, `current`, `plain`, `pressable`, `unavailable`
- `ListItemDescription` `variant`: `code`, `paragraph`, `text`
- `ListItemMedia` `variant`: `icon`, `initial`
- `ListItemSkeleton` `trailing`: `text`
- `ListItemStatus` `tone`: `destructive`, `neutral`, `success`, `warning`
- `ListItemTitle` `variant`: `control`, `name`, `statement`
- `Loader` `animation`: `none`, `spin`
- `Loader` `size`: `lg`, `md`, `sm`
- `Loader` `variant`: `decorative`, `status`
- `MatterIcon` `variant`: `all`, `none`
- `MatterPickerPopover` `align`: `end`, `start`
- `NotificationBellTrigger` `placement`: `sidebar`, `toolbar`
- `NotificationPanel` `placement`: `sidebar`, `toolbar`
- `OrientationGate`, `OrientationGateFace` `fit`: `container`, `free-space`
- `OutcomeScreen` `surface`: `embedded`, `page`
- `OutcomeScreen` `tone`: `error`, `success`
- `OutlineRail` `presentation`: `panel`, `popover`, `rail`
- `PanelTrigger`, `Sidebar` `side`: `left`, `right`
- `PopoverContent`, `PopoverPopup` `padding`: `default`, `md`, `none`, `sm`, `xs`
- `PopoverTrigger` `appearance`: `caption`, `default`, `field`, `row`
- `PreviewPane` `overflow`: `clip`, `scroll`
- `PreviewPane` `size`: `default`, `thumbnail`
- `Prose` `size`: `default`, `lede`, `sm`
- `Prose`, `TableCell`, `TableCellFace`, `TableRow` `tone`: `default`, `muted`
- `Quote` `variant`: `annotation`, `answer`, `citation`, `confirmation`, `evidence`, `excerpt`, `finding`, `history`, `passage`, `review`
- `ReviewCommentNote` `presence`: `dimmed`, `highlighted`, `normal`
- `ReviewDecisionActions` `emphasis`: `primary`, `quiet`
- `ReviewDecisionActions` `state`: `accepted`, `applying`, `dismissed`, `pending`, `rejected`
- `ReviewOutOfDateNotice` `tone`: `muted`, `warning`
- `ReviewSeverityDot` `level`: `critical`, `high`, `low`, `medium`, `none`
- `ReviewStatusBadge`, `ReviewStatusDot` `tone`: `destructive`, `highlight`, `neutral`, `success`, `warning`
- `ReviewStatusBadge` `variant`: `outline`, `solid`, `strong`
- `RowsSkeleton` `control`: `button`, `link`, `select`, `toggle`, `value`
- `RunStateMark` `size`: `badge`, `row`
- `RunStateMark` `state`: `needs-you`, `working`
- `ScrollArea`, `ScrollAreaContent` `axis`: `both`, `vertical`
- `ScrollArea` `direction`: `ltr`, `rtl`
- `SearchFieldFace`, `TabsFace`, `TabsList` `size`: `default`, `sm`
- `SelectRow` `presentation`: `menu`, `segmented`
- `SelectTrigger` `align`: `center`, `start`
- `SelectTrigger` `variant`: `field`, `row`, `text`
- `SettingsPanel` `inset`: `flush`, `padded`
- `SettingsRow` `control`: `end`, `field`, `fill`, `value`
- `SettingsRow` `depth`: `nested`, `top`
- `SettingsRow` `interaction`: `label`, `none`
- `SetupActionButton` `kind`: `back`, `primary`, `secondary`
- `SetupActionButton` `size`: `default`, `lg`
- `SetupDocument` `clauseFocus`: `gone`, `hidden`, `shown`
- `SetupFocus` `focus`: `gone`, `hidden`, `shown`
- `SheetContent`, `SheetPopup` `entrance`: `motion`, `none`
- `SheetContent`, `SheetPopup` `side`: `block-end`, `block-start`, `inline-end`, `inline-start`
- `SheetContent`, `SheetPopup` `variant`: `default`, `inset`
- `Sidebar` `collapsible`: `icon`, `none`, `offcanvas`
- `Sidebar` `surface`: `soft`, `solid`
- `Sidebar` `variant`: `floating`, `inset`, `sidebar`
- `SidebarMenuButton` `size`: `default`, `lg`, `rail`, `sm`
- `SidebarMenuButton` `variant`: `default`, `outline`
- `SidebarMenuSubButton`, `SplitButton`, `SplitButtonFace` `size`: `md`, `sm`
- `SidebarPreviewFrame` `active`: `chat`, `matters`
- `SortDirectionIcon` `direction`: `asc`, `desc`
- `SortableHead`, `SortableHeadFace` `sortDirection`: `asc`, `desc`
- `SplitButton` `surface`: `hosted`, `menu`, `popover`
- `SplitButton` `variant`: `ghost`, `outline`
- `StatusMark` `status`: `done`, `failed`, `pending`, `running`
- `Steps` `variant`: `compact`, `default`
- `Switch`, `SwitchFace`, `SwitchField` `size`: `default`, `sm`
- `Table` `cellText`: `single-line`, `wrap`
- `Table` `density`: `compact`, `default`, `prose`
- `Table` `inset`: `card`, `default`
- `Table` `scroll`: `parent`, `self`
- `TableChart` `kind`: `bar`, `line`, `pie`, `scatter`
- `TableChart` `xMode`: `category`, `numeric`
- `TableHeader` `surface`: `muted`, `plain`
- `TabsList` `variant`: `default`, `flush`, `underline`
- `TaskName`, `Text` `variant`: `badge`, `body`, `button`, `caption`, `display`, `error`, `headline`, `label`, `link`, `meta`, `rowTitle`, `section`, `title`
- `TextFieldRow` `dir`: `auto`, `ltr`
- `TextMark` `state`: `active`, `matched`, `rest`
- `TextMark` `tone`: `destructive`, `muted`, `option-fuchsia`, `option-purple`, `option-sky`, `option-teal`, `option-violet`, `option-yellow`, `success`, `warning`
- `TextMark` `variant`: `dotted`, `fill`, `strike`, `tint`, `underline`, `wavy`
- `TextMark` `weight`: `inherit`, `medium`
- `ToastProvider` `position`: `bottom-center`, `bottom-left`, `bottom-right`, `top-center`, `top-left`, `top-right`
- `Toggle`, `ToggleGroupItem` `variant`: `ghost`, `muted`, `outline`
- `ToggleGroup` `appearance`: `strip`, `tray`
- `ToolbarIconAction` `density`: `header`, `toolbar`

### Table First Lines

`TABLE_FIRST_LINE` from `@stll/ui/table` owns the first-line boxes shared by
row content, readonly row labels, struts, and Checkbox's cell appearance.
`TableFirstLine` derives its keys from that definition: `text` uses a 20px
slot and content minimum; `control` uses 28px for a line inside an editable
field. Consumers use the same entry's `slot` and `content` values rather
than maintaining parallel geometry maps.

`TableSkeletonRows` from `@stll/ui/table-shell` follows the table's column
specification, including responsive cell classes. Each loading cell draws
the column's bar or a custom placeholder for its content. Shorter loading
lists use a prefix of `SKELETON_ROW_KEYS` from `@stll/ui/skeleton` to keep
row identities stable as the placeholder count changes.

### Disclosure Panels

`CollapsiblePanel` changes layout directly and fades opening content from
transparent to opaque for 200ms with ease-in-out timing. Closing hides the
panel immediately; disclosure motion never animates height. Open content
permits overflow throughout the reveal, so hanging document controls and
focus rings remain reachable. Closed content stays hidden and searchable
through the existing hidden-until-found owner. Reduced motion, an initially
open panel, and find-in-page reveal do not replay the opening animation.

### Menu Rows & Sections

One metric for every row of a menu list, whichever component draws
it: `min-h-8` (`min-h-11` under a coarse pointer), `px-2 py-1`, `gap-2`,
`text-sm` at every breakpoint, a 16px leading icon or checkbox,
start-aligned and full width.
`MENU_ROW_CLASS_NAME` in `packages/ui` owns it, and the `row` size of
both `Button` and `CommandItem` is built from it. `MenuSection`
(`@stll/ui/menu-section`) owns the group around them: `px-4 py-2`, a
`text-muted-foreground mb-1 text-xs font-medium` heading, and a
`space-y-0.5` row stack. Sibling lists in one panel use both, so their
indent, heading and rhythm cannot drift apart.

---

## 5. Layout Principles

### Spacing

Tailwind 4's `--spacing()` function with the default 0.25rem
(4px) increment. Common patterns:

- Page padding: `p-4` to `p-6` (16-24px)
- Component gaps: `gap-2` to `gap-4` (8-16px)
- Button internal: `px-3` minus 1px border offset
- Section spacing: `space-y-4` to `space-y-6`

### Border Radius

Tailwind's default scale: 4, 6, 8, 12 and 16px. Name the step: a bare
`rounded` or a pixel value (`rounded-[7px]`) drifts off the scale, and
`radius-scale` rejects both.

| Usage                                              | Class          | Size |
| -------------------------------------------------- | -------------- | ---- |
| Checkboxes, keycaps, inline chips and tags         | `rounded-sm`   | 4px  |
| Compact buttons, icon buttons, menu rows, tooltips | `rounded-md`   | 6px  |
| Buttons, inputs, selects, popovers, menus, toasts  | `rounded-lg`   | 8px  |
| Cards and frames                                   | `rounded-xl`   | 12px |
| Dialogs and sheets                                 | `rounded-2xl`  | 16px |
| Pills, avatars, dots                               | `rounded-full` | -    |

`--radius` (0.5rem, equal to `--radius-lg`) is the corner radius generated
visuals receive; app markup does not read it.

**Concentric radius rule:** outer = inner + gap. Nested rounded
elements must account for the padding between them. An inner layer one
border width in uses `rounded-[calc(var(--radius-lg)-1px)]`.

### Content Width

Application views are bounded by the layout shell. Content areas
typically max out at `max-w-5xl` to `max-w-7xl` depending on
context (document editor vs. table view).

### Viewport

Use `min-h-dvh`, not `h-screen`. The `dvh` unit accounts for
mobile browser chrome.

---

## 6. Motion & Interaction

### Principles

- Animations should be felt, not noticed. Linear is the reference.
- Simpler is better; when in doubt, skip it.
- What people press all day answers at once: a tab, a switch or a menu row
  never swells, bounces or makes the reader wait.
- GPU-only: animate `transform` and `opacity` exclusively.
  Never animate `width`, `height`, `top`, `left`, `padding`,
  or `margin`.

### Transition Defaults

| Property                   | Duration  | Easing     |
| -------------------------- | --------- | ---------- |
| Interactive states (hover) | 150-200ms | `ease-out` |
| Dialogs/popovers entry     | 150ms     | `ease-out` |
| Skeleton pulse             | 2s loop   | `linear`   |
| Caret blink                | 1.25s     | `ease-out` |

### Entry Animations (data-driven)

Components use `data-starting-style` / `data-ending-style`
attributes for CSS view transitions:

- **Dialog:** `scale-98` + `opacity-0` on entry (scales up)
- **Sheet:** `translate-y-8` on exit (slides down)
- **Popover:** `opacity-0` on entry (fades in)
- **Backdrop:** `opacity-0` on entry with `backdrop-blur-sm`

### Staggered Reveals

List and grid items should cascade with 30-60ms stagger delay
(capped at ~8 items). The group should read as a cohesive reveal,
not a sudden block.

### Skeleton Loading

Skeletons use an animated gradient (`skeleton` keyframe, 2s
infinite linear). The `--skeleton-highlight` variable adjusts
per theme. **Skeleton dimensions must match the real content
layout** to prevent shift on load.

---

## 7. Anti-Patterns

Patterns that do not belong in a professional legal workspace.
AI agents: treat these as hard constraints.

| Category    | Banned Pattern                                            |
| ----------- | --------------------------------------------------------- |
| Colour      | Neon/glowing outer shadows, oversaturated gradients       |
| Colour      | Pure `#000000` backgrounds in app chrome                  |
| Colour      | "AI purple/blue" aesthetic (pulsing gradient borders)     |
| Typography  | Decorative/display fonts in the product UI                |
| Layout      | Centred hero sections in application views                |
| Layout      | Default three-equal-cards grid when data doesn't warrant  |
| Content     | Emojis in the product UI (use Lucide icons instead)       |
| Content     | Lorem ipsum, "John Doe", "Acme Corp", fake percentages    |
| Content     | AI copywriting clichés ("Elevate", "Seamless", "Unleash") |
| Content     | "Scroll to explore", bouncing chevrons                    |
| Motion      | `transition: all` (specify exact properties)              |
| Motion      | Animating layout properties (width, height, top, left)    |
| Motion      | Custom cursors or pointer overrides                       |
| Motion      | Flashy slot-machine number animations                     |
| Interaction | Decorative scroll indicators                              |
| CSS         | Dynamic Tailwind class construction (`` `bg-${x}-200` ``) |
| CSS         | Raw colour hex values instead of semantic tokens          |
