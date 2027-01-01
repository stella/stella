---
name: conventions-ux
description: "Apply when building or modifying user-facing UI components."
---

# UX Conventions

Apply when building or modifying user-facing UI components.

## Brand & Visual Identity

Keywords: **crystal-clear, subtle, detail-oriented, high-precision.**
Clean, solid, precise surfaces; the fluted glass is the one brand material.

Default palette: clean neutral grays on white, and the sky palette
(`DESIGN.md`) for what has to be told apart; there are no other themes.
The brand stays monochrome with the Stella symbol (`StellaMark` from
`@stll/ui/stella-mark`). Never substitute a letter or a section-sign glyph
for the symbol; static markup uses the official
`apps/landing/public/brand/stella-symbol.svg` asset. An app's own
packaged icon (the app icon stella desktop and the browser extension
ship) is shown unchanged where that app names itself in its own shell,
such as the extension popup's header, so it matches the icon the
operating system or browser shows; everywhere inside the product the
brand stays monochrome with the symbol.

Brand colours (reference, not for hard-coding):

| Name        | Hex       | Usage                          |
| ----------- | --------- | ------------------------------ |
| Black       | `#000`    | Primary text, logo mark        |
| Soft Blue   | `#cae1fb` | Illustration/accent background |
| Pale Blue   | `#e2f6fd` | Light tint surfaces            |
| Blue Accent | `#59a1d4` | Accent in marketing material   |

Use semantic tokens (`bg-muted`, `text-foreground`, `border`)
rather than raw colour values.

### Colour Discipline

- **Only palette colours.** What tells things apart uses the sky palette, each
  step for its own job; red, green and amber only ever mean failed, done and
  careful. People choose from the palette too, with no
  free colour field; the options of a list also offer red, amber and green,
  which stella never assigns by itself.
  Marks people draw on their own pictures are part of the picture, so the
  picker also offers any colour there.
  [test: scripts/sky-palette.test.ts]
- **Keep colour off the leading edge** of cards, boxes and rows in every
  state, including warnings. A stripe can look like a second status.
  A quotation may have a thin neutral line.
  [test: packages/ui/src/inspector/entity-tab.test.tsx,
  packages/ui/src/calendar/day-calendar.dom.test.tsx]
- **Keep matters recognisable.** Use the matter's colour in `MatterIcon`.
  A calendar or day strip may fill a recorded time entry evenly with
  that colour. Use grey for time entries without a matter.
  [test: packages/ui/src/calendar/day-calendar.dom.test.tsx]
- **One accent per surface.** A screen region gets at most one
  saturated accent; everything else is neutral or semantic status
  colours. Competing accents create visual noise. [review]
- **No pure `#000000` backgrounds** in the app chrome. Use the
  `--background` token (neutral-950 blend in dark mode) so
  surfaces retain subtle warmth and depth. [review]
- **Saturation ceiling:** accents should stay under 80% saturation
  in oklch. Neon, oversaturated gradients, and glowing outer
  shadows are off-limits; they read as consumer/gaming, not
  professional. [review]

## Core Beliefs

**Every new feature should make stella feel more coherent, even as it
becomes more capable. Complexity belongs in the implementation.
Simplicity belongs in the experience.**

Users notice the little things. Every interaction should feel smooth, good UX
is invisible, and minimum clutter keeps users in the flow.

A first-time user should be able to tell what to do next and predict
what will happen. Keep the main action visible. Reveal extra controls
when they apply. Selecting rows, for example, brings up a floating bar
with the count and available actions while the rows stay put.

Before someone shares work, changes data or spends credits, show who
or what is affected and any cost. Use existing chat controls to show which
sources are in scope and where the request will run.

## One product on every surface

stella on the web, desktop, phones and tablets, in the browser extension
and in the Office add-ins is one product. Someone who moves between them
should recognise it without reading the name.

- **Start from the surface that already solved it.** Before designing a
  screen, open the same moment on the other surfaces (setup, sign-in,
  settings, empty states) and use its layout, type, background and wording.
  Setup on the web is the reference for setup everywhere. Only window
  controls, permissions, menus, keyboard keys and touch follow the platform.
  [review]
- **One thing, one picture, one name.** What two screens show alike is one
  component,
  in `@stll/ui` when two surfaces need it. A matter is `MatterIcon`, a file
  `DocumentMark`, dictation `DictateIcon`, a recording `FileAudioIcon`, a
  live voice `DotScope`, the progress of a setup `StepProgress`, the brand's
  background `FlutedGlass`. A setup screen is `SetupHeading`, `SetupFooter`
  and a `SetupScene` on the `SetupStage`; a sign-in is a `SetupCover`.
  Search for the owner before drawing anything: a
  coloured dot, a second wave or a new glyph in its place is a second
  language. A preview of stella is built from the parts stella is built from,
  such as `SidebarPreviewFrame`. An entry carries the icon of what it opens:
  Matters shows `MatterIcon`, not a document.
  **One thing, one word on every surface.** Different words must mean
  different things. Before adding a noun, check the glossary and search
  existing labels. The list of sections is "Contents" in a decision,
  a statute and a book. [review]
- **Use the page's own word.** Memory remembers. Its labels never call
  what it remembers a note. [check: i18n:check]
- **Align adjacent desktop bars.** Give them one height, a shared centre
  line and a continuous divider so the window reads as one surface. Show
  problems and their actions. Keep normal status available to screen
  readers without announcing it live. [review]
- **One glass on every surface.** `FlutedGlass` takes no artwork and no
  colour: a screen picks `calm` or `heavy`, and the dark theme shows the same
  blue rays. Where no component can draw it (a phone image, an
  installer, a shared link's card), the picture is rendered by
  `scripts/brand-glass-images.ts`, never exported by hand.
  [test: scripts/brand-glass-images.test.ts]
- **Sign-in shows the plain sky.** It is a form people pass every day, so
  no glass stands behind it: only the wash that follows the time of day
  (`auth-sky.logic.ts`), on the web, the phone and in Outlook. No other
  screen fades into it. [test: scripts/auth-sky.test.ts]
- **People read on clear ground.** The glass stands beside the words: the
  rays rise on the side the lines end at, thin out towards the text and mirror
  with the reading direction. Only one large sentence on its own may stand on
  the glass; a form, a list or small print never does.
  [test: apps/landing/src/lib/og-card.test.ts]
- **An app opens once, by itself.** `BrandOpening` shows the glass, then
  the logo, then the claim, one thing leading at a time, and slides aside
  for the first step. It comes the first time someone opens the app or the
  add-in and never again. A screen that asks for nothing has no button; any
  press moves it on. No surface builds an opening of its own.
  [test: packages/ui/src/components/brand-opening.dom.test.tsx,
  apps/desktop/tests/browser/onboarding-opening.playwright.spec.ts,
  apps/outlook/e2e/opening.spec.ts]
- **Prefer the real icon.** An app, a file type or a system setting is shown
  with the icon people already know, read from the operating system where it
  offers one (its permissions, its menu bar or taskbar). A glyph of ours is
  the fallback, and for things that have no icon of their own. [review]

## Level one at a glance

People read stella between two meetings. Every window, card and row has a
first level they take in at a glance, and it is short.

- **Decide what level one is, and make it the largest thing there.** It is
  the one or two facts the decision depends on: to sign a PDF, the file and
  the certificate. It stands about twice the size of the supporting text.
  Facts of equal size mean nobody chose. A large line tells something new: a
  count, a sum, the next deadline. The time report leads with the recorded
  hours; a question or the page's title again leads nowhere. What the person
  used last is offered first, ready to confirm. [review]
- **A setup screen says one thing:** a title of at most two lines, one short
  line that names the gain ("See your matters here"), then the control. How
  it works ("Sign-in opens in your browser") sits beside the control.
  [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]
- **The steps come first at every width; then the picture, then the
  question.** On a narrow screen that is the order from top to bottom, and a
  step's name keeps to one line. [test:
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]
- **A title breaks where its sentence breaks:** after a comma, a colon or a
  semicolon. A clause that fits on a line is never split. Never put a line
  break in a text: `SetupHeading` and `SetupCover` set the lines. [test:
  packages/ui/src/components/setup-heading.playwright.spec.ts]
- **A title states a fact; only a control gives a command.** People using
  stella know their profession. A title, a heading or a result says what is
  there ("8 points from your playbook", "6 of 8 points differ from your
  playbook"), never what they should do or when ("Check 8 points before you
  sign", "6 points to settle"). Do not guess why someone opened a document,
  and name the standard behind a judgement: their playbook, not stella's
  opinion. A button is the person's own action, so it uses a verb ("Check
  the document"). Setup titles that name a gain, the one line of an empty
  page and an error's next step keep their verb. [review]
- **One main action, always in the same place, and the largest button.** It
  is whatever comes next: "Sign in", then "Continue" once that is done.
  Never a greyed-out Continue beside the button that does the work, and
  never the same action twice. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/desktop/tests/browser/static-dialog-fit.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]
- **A bar of actions ends with the main button.** In a dialog, a setup step
  or the bar under a panel, the main button stands last, at the end of the
  row (the right in English), and quieter actions stand before it. The start
  of the bar says where the person is: "1 of 6" with its arrows, or how far
  a run has come. Back is an arrow at the start, as in a flow run; ‹ › stand
  only beside a count. The bar's component sets the places, so no screen
  orders them itself (`ReviewPage`, `DialogFooter`, `SetupFooter`). [test:
  apps/web/src/components/inspector/review-page.dom.test.tsx]
- **A setup step asks one thing.** Each choice is a title and one short
  line; an answer that is not offered says why on that line. Controls show
  only inside the choice that was made, and extras, such as a second key,
  wait for Settings. Nothing is chosen for the person when choosing turns
  something on. Until there is something to save, the one way on is "Skip";
  then "Continue" takes its place. On a phone the steps name only the open
  one. [test:
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]
- **Everything technical waits for a click.** Versions, addresses, issuers,
  dates and assurances ("encrypted", "nothing is uploaded") go under one
  closed "Details", or in small muted text at the edge, said once. A fact
  that changes the decision (an expired certificate, a cost, a wrong
  recipient, where speech is processed) moves up to level one when it
  applies. [review]
- **A complete list is not a useful list to pick from.** Order it by what this
  person will probably pick: what is chosen first, then a handful of likely
  ones (countries: the neighbours of the firm's own; languages: the ones in
  use, then English), and everything else only through search. A Czech firm
  sees Slovakia, Poland, Germany and Austria, not Afghanistan and Åland
  Islands. The alphabet is right when people look up a name they know in a
  list of their own things (members, contacts). [test:
  apps/web/src/i18n/likely-first.logic.test.ts,
  apps/web/src/features/organization/components/jurisdiction-picker.dom.test.tsx]
- **The same place has one name.** The breadcrumb, the menu entry and the page
  title use the same word. [test:
  apps/web/src/routes/_protected.settings/-components/settings-shell/settings-names.dom.test.tsx]

## Screens that feel finished

Short text on a blank page is unfinished, however correct the words are.
What leaves the text has to come back as the product itself. Before showing
a set of screens, put the weakest one beside an approved one, write down
what looks cheaper, and fix that.

- **Show the product at work.** Setup, a first run or an introduction pairs
  each choice with a picture of what it does: real words, names and numbers
  on one made-up matter, never grey placeholder bars or a large logo. One
  subject, large, that may run off the edge; at most two smaller pieces
  overlap it, and each serves what this screen says: the screen about the
  menu bar shows the bar and its menu, not a document under them. A half
  with nothing to show gets what the person needs next (what is ready, the
  keys that start it), or the screen gets smaller. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]
- **Composed, not assembled.** A group reads as one thing: its name first,
  its current value as the quiet line under it (press it to change it), its
  one action at the end of the same row. Four signs that parts were only put
  in a box: a bordered field and a bordered button inside a bordered card
  (boxes in a box); a label that repeats the row or heading above it (an
  echo); a line, step or button that floats, with no list, heading or edge it
  belongs to (an orphan); a value cut off next to free space. Steps stand
  together from the start edge. Imagine the borders gone: if the parts no
  longer hold together, the box was doing the design's job. Setup once showed
  a "Microphone" card under a row named Microphone, a cut-off device name and
  "Test microphone" on a line of its own; now the one row names the device
  and ends in "Test".
  [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]
- **One list, one kind of row.** Rows that stand together share their icon
  tile, text sizes and edges, whatever they hold; only what stands at the end
  differs (keys, a button, a switch); on a setup screen the row is `IconRow`.
  Features on open rows above permissions in a card read as two screens glued
  together. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts]
- **The picture answers the choice.** Picking an option changes the picture
  at once, before saving finishes: names blur when they will not be
  recorded, messy speech becomes the clean sentence. A refused save puts it
  back. Pointing at a feature shows it, a drawn clock tells the time and a
  drawn menu lists the real entries. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]

- **Cover the words: the picture still says what the feature does.** A closed
  pile of cards did not say "what you copied"; open clips with their app and
  time, the older one landing in the document, do. A relation is part of the
  picture: what is not connected yet stands apart, and its line closes once
  it is. [review]
- **What happens is shown happening.** A voice moves, words arrive one by
  one, what the speaker takes back is crossed out and drops away. It is a
  script: it never listens or reads anything, plays the same each time and
  rests on the finished result, which is also what reduced motion shows.
  Nothing around it moves or changes size while it plays. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]
- **A picture shows only what the feature does.** Read what it really does
  first: a sample no real answer could match promises too much. [test:
  apps/desktop/tests/dictation-film.test.ts]
- **Pieces on the brand glass are solid.** Text never sits on a see-through
  panel over it. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]

## Every request says why

- **Name the gain before the request.** A sign-in, a permission or a download
  says in one short line what the person gets: "To type what you say". [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts,
  apps/web/e2e/specs/onboarding.spec.ts,
  apps/outlook/e2e/sign-in.spec.ts]
- **Say who decided.** A setting the organization controls is left out, or
  shown with its value, `LockIcon` and "Set by your organization". Never a
  dead control without a reason. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]
- **Ask where it is used.** A permission is asked on the screen of the feature
  that needs it, never in a mixed list. What serves the whole app comes last,
  together. [test:
  apps/desktop/tests/browser/setup-screens.playwright.spec.ts]

## Make the consistent choice easy

The matter view picker shows the effect of a choice,
`FloatingSelectionBar` reveals actions in context, and `DockedComposer`
keeps chat beside its sources. Start with a working example and reuse
its owner. Shared controls own type, icon size, internal spacing and
states. Screens arrange them.

- Use `numeric` on table headings and cells for figures, and `align` for
  other alignment. Keep exceptions shrinking through the design lint
  baseline. [test: packages/ui/src/components/table.test.tsx,
  scripts/design-lint-baseline.test.ts]
- Controls in one row share one height, set by `size`, and a new row is as
  tall as the rows around it. Measure both, and column alignment, at the
  shared component in both reading directions. [test: apps/web/e2e/ui-playground/control-sizes.geometry.spec.ts,
  apps/web/e2e/ui-playground/sortable-head.geometry.spec.ts]
- Check movement on selection, overlay clearance and contrast on the
  surfaces a control can actually cover.
  [test: apps/web/e2e/ui-playground/workspace-table.geometry.spec.ts,
  apps/web/e2e/ui-playground/pdf-fit-width.geometry.spec.ts]

## Micro-interactions

**Let small details teach.** A brief preview in the matter view picker
can show the same items becoming a board or a table. Keep the choice
clear in a still frame and let people choose immediately.

Small, almost invisible touches. Linear is a good reference. Number and count
changes get a subtle fade (~200ms), never a slot-machine animation. State
transitions (loading, success, error) should feel continuous, not jarring; when
in doubt, simpler is better, or skip it.

## Icon Semantics

- Sharing names access. Use a person with a plus to invite and a group with
  the localized shared label when others have access. Keep the accessible
  name on narrow screens. Never cover the glyph with a dot. A presence dot
  belongs at the bottom end of an avatar and requires a live presence signal.
  [test: apps/web/src/features/chat/thread-shares/chat-thread-share-button.dom.test.tsx]

- Skills as a kind (the Skills tab, a menu entry that opens them) are
  `SkillIcon`, the graduation cap. One particular skill is drawn with
  `SkillMark` from `@stll/ui/skill-mark` with its stored `icon` name everywhere it appears: list,
  skill page, menus, composer chip, sent message. The names are the closed
  set `SKILL_ICONS` in `@stll/ui/skill-icon`; the cap stands for
  a skill nobody has picked one for. No uploads, emoji or colours, and
  the set holds no icon that means a matter, a document or an AI action.
  [review]
- `AiActionIcon` (the magic wand) is for AI actions: rewrite, refine,
  redraft, search query refinement, prompt editing, AI rename. Do not
  use generic sparkles for this function, and never for a skill. [review]
- A third-party logo (Claude, OpenAI, Gemini, Antigravity, GitHub…) is
  copied from the owner's asset or a licensed icon set (Simple Icons,
  LobeHub, Octicons) in its own colours, never redrawn, simplified or
  recoloured. It lives in `@stll/ui/brand-icons` with a comment naming
  its source; with no official asset, show the name instead. [review]

## Review chrome

Review-like surfaces (document review, playbook findings, AI
suggestions, skill proposals, version history, comments) render
their status badges, severity dots, accept/reject controls,
comment cards, out-of-date notices and diff text through
`@stll/ui/review-*`. Do not mint a local chip class map, a local
`<ins>`/`<del>` style, or a bespoke accept/reject button pair: map
the surface's vocabulary onto `ReviewStatusTone` /
`ReviewSeverityLevel` with a total `as const satisfies
Record<...>` map and pass it in.

## Editors

Two editors, two jobs, and they never swap:

- **Document model → Folio.** Anything that is a document (`.docx`,
  drafts, templates, redlines, tracked changes) is edited in Folio. [review]
- **Source text → the hybrid markdown editor.** Skills, prompts and
  knowledge files are plain source; they are edited in the hybrid
  markdown editor. [review]

Never route one through the other: a document forced through the
markdown editor loses its formatting model, and source text forced
through Folio gains one it does not have.

## Reduce Visual Noise

Keep names and primary content readable before making room for counts,
avatars or other metadata. Keep secondary information subtle. More about
words on the page waits behind a dotted underline (`DottedDetail`), as the
label of AI text does: hover, a press and the keyboard open it.
[test: packages/ui/src/components/dotted-detail.playwright.spec.ts]

- **Let people record the same time on several matters.** The allocation
  is theirs. An overlap alone warrants no hint, warning or block. [review]
- **One mark for one state.** The selected item has its blue ring and no
  second tint under it; a window closes with the system's own controls, with
  no "x" of ours beside them. [review]

**Start with the label alone; say each fact once per page.** Remove any
sentence that repeats a heading, button or visible state. An explanatory line
is right only when a person needs that fact to choose safely: then put one
short line beside the choice. Keep further explanation in on-demand help.
Prefer a clear label over an unfamiliar icon that needs a tooltip to make
sense. A name already in view, such as the matter someone works in, shows only
where it differs: the side panel names a document's matter when it is another
one. `agent:drive` lists words a page shows twice under "Worth a second
look"; it is advice, you decide.
[test: apps/web/e2e/unit/second-look.test.ts]

## Typography Polish

Headings are `Heading` (`@stll/ui/heading`): one light `display` or `title`
leads a screen, and `section`, `label` and `note` only name things.
`heading-owner` rejects a heading styled by hand.

No text is drawn in capitals: a small heading reads "Firm setup", never
"FIRM SETUP". `no-css-capitals` rejects the `uppercase` class and
`text-transform: uppercase`, and Stylelint rejects it in stylesheets. A code
whose letters are capitals (EN, PDF) is written that way in its value, by the
code that owns it.
[test: scripts/stylelint.test.ts]

The base stylesheet applies `-webkit-font-smoothing: antialiased` globally for
crisper macOS text on light backgrounds. Numbers that change in place
(counters, timers, numeric table columns) use
`font-variant-numeric: tabular-nums` so the layout does not shift; headings and
short blocks use `text-wrap: balance`, body text `text-wrap: pretty`.

## Surfaces & Depth

Nested rounded elements are concentric: outer radius = inner radius + the
padding between them. Depth comes from layered semi-transparent `box-shadow`;
`border` marks semantic boundaries (inputs, dividers). Images on light
backgrounds get a subtle `outline: 1px solid rgb(0 0 0 / 0.06)` edge.

## Interactions & Animations

- **Reordering a list.** Use `ReorderList` and `ReorderHandle` from
  `@stll/ui/reorder-handle`. Put six dots at the start of the row, before
  any number. Drag by mouse or touch. A press opens Move up and Move down
  for people who use a keyboard or prefer not to drag. Keep the active
  row visible, announce its new position and hide the grip for a single
  item. Do not draw separate arrow buttons.
  [test: packages/ui/src/components/reorder-handle.dom.test.tsx]

- **Right-click means the object's own actions.** An object the user
  can act on (a matter, document, message, row, card, sidebar item,
  tab) hands `EntityActions` (`@stll/ui/entity-actions`) one action
  list; its "…" button (`EntityActionsButton`) and its right-click
  menu both render that list. Shift + right-click, editable text,
  links and selected text keep the native menu, and the desktop app
  shows no browser menu elsewhere. `no-raw-context-menu` rejects a
  hand-written `onContextMenu` or `contextmenu` listener.
  [test: packages/ui/src/components/entity-actions.dom.test.tsx,
  packages/ui/src/lib/native-context-menu.dom.test.ts]
- **Opening a panel never moves what is already on screen.** A sidebar's
  rail and its open form draw the same entries in the same order and the same
  places; opening it only adds the names beside the icons. The button that
  opens it keeps to the panel's far edge and rides along with it. An entry
  never changes its look or its order between the two.
  [test: apps/web/e2e/specs/sidebar-keeps-its-place.spec.ts]
- **Interruptible animations:** use CSS `transition` for
  interactive state changes (hover, press) so the browser can
  interrupt mid-animation. Reserve `@keyframes` for staged
  sequences (page load, modals). [review]
- **Frequency decides whether it animates.** What people repeat many
  times a day (keyboard shortcuts, command palette open/close, list
  keyboard navigation) gets no animation; occasional surfaces (dialogs,
  sheets, toasts) get the standard one. [review]
- **Tooltips open instantly once one is open:** the app-level
  `TooltipProvider` groups them; do not mount another provider. [review]
- **Pressable controls give feedback on press.** The shared `Button`
  already scales slightly while enabled; do not add per-call-site
  press effects. [test: packages/ui/src/components/button.test.tsx]

A list or grid that appears (page load, filter change) may cascade its items
with a small stagger (30–60ms per item, capped at ~8 items). Icons in circles,
play triangles and other asymmetric glyphs are aligned optically, not
geometrically.

## Control States

- **Every control answers every state:** hover, pressed, focus-visible,
  disabled and, where it loads, pending. A press with no visible
  response reads as a missed click. [review]
- **Show where people are.** The current item in navigation and
  breadcrumbs is styled as current and carries `aria-current`. A tab
  shows its selected state through `aria-selected`, which
  `@stll/ui/tabs` supplies. Keep `aria-current` off tabs.
  [test: packages/ui/src/components/tabs.test.tsx,
  apps/web/src/components/breadcrumbs/chat-breadcrumb.dom.test.tsx,
  apps/web/src/routes/_protected.settings/-components/settings-shell/settings-shell.dom.test.tsx]
- **Protect the submitted revision.** In web forms that pause editing during
  a save, use `BlockingForm` or `useBlockingSubmission` with `BlockingFields`.
  Two submits before render must start only one write. For text that
  stays editable, use `useTextSubmission` within one keyed editor. Return
  success only after the write and required refresh settle. A refusal keeps
  the draft. A delayed success must preserve any later edit, even when the
  user restores the original text.
  [test: apps/web/src/components/blocking-form.dom.test.tsx,
  apps/web/src/hooks/use-text-submission.dom.test.tsx,
  apps/web/src/routes/_protected.settings/organization/-components/sso/editable-settings.dom.test.tsx]
- **A dialog only when the work has to stop.** A small edit happens
  inline; a side task that needs the page behind it opens in a
  `@stll/ui/sheet`. [review]
- **Hidden means out of reach.** Content hidden from everyone
  (a collapsed panel, an inactive rail) leaves the tab order (`inert`,
  `hidden`, or unmounted); `aria-hidden` alone still lets focus land
  inside. The control that reveals it stays reachable, keeps an
  accessible name, and reports `aria-expanded`. A control that is
  visually hidden until focus reveals it (a skip link, the data
  table's keyboard row action) stays in the tab order by design. [review]

Report a completed or background outcome with `@stll/ui/toast` and put a field
error next to the field.

## Destructive Actions & Drafts

- **Deleting saved work is never one click.** A click that sends a delete asks
  first; one the person can take back in the same place is listed in the test
  with its reason. The test cannot see a keyboard shortcut, a handler from
  another file or a native command named elsewhere; the rule holds there too.
  [test: apps/web/src/one-click-delete.test.ts]
- **A confirmation shows how the delete ended.** `onConfirm` of
  `@stll/ui/destructive-confirm-dialog` returns `"done"`, `"keep-open"` or
  `{ type: "failed", message }`; the dialog sends the delete once, cannot close
  while it runs, and stays open on a failure. While it is open it alone says
  why, through `describeFailure` for a thrown error, so the write raises no
  toast of its own.
  [test: packages/ui/src/components/destructive-confirm.dom.test.tsx]
- **The confirm dialog hands the focus on.** It goes back to what opened the
  dialog, or near to where a deleted item stood, also when the item leaves
  later. Callers do not move it. Beside the opener itself it goes only to a
  link, a button that says it opens something (`aria-haspopup`,
  `aria-expanded`), a row, a heading or a labelled region: the next Enter must
  not change another item.
  [test: packages/ui/src/components/focus-after-deletion.dom.test.tsx]
- **Escape belongs to the open dialog.** A page-wide Escape listener asks
  `isPageEscape`. [test: apps/web/src/components/page-escape.dom.test.ts]
- **The confirm button names the action** ("Delete rate table"), never "OK",
  "Yes" or "Confirm". [test: apps/web/src/one-click-delete.test.ts]
- **A dialog reports unsaved work** through `DialogFormState`, on web and
  desktop. [test: apps/web/src/dialog-form-inventory.test.ts]

## Lists, Settings Pages & Search

- **A settings page answers the questions people arrive with.** Start from
  the one to three questions that bring someone to the page; what needs
  their action leads it. Compose web and desktop settings only from
  `@stll/ui/settings` (`packages/ui/src/components/settings.tsx`):
  `SettingsSection`s over one surface of `SettingsRow`s, a form in a
  `SettingsPanel`. Give each option a name, at most one short line if the
  name needs it, and its control at the end. Leave the section title out
  of the rows. A single control needs no box. Put a page switch beside the
  page title so its scope is clear. The switch itself shows the state.
  Pressing a plain label toggles its switch once, just like pressing the
  control. [test: packages/ui/src/components/settings.dom.test.tsx]
- **Give a name one action.** When more help is needed, dot the name itself
  with `DottedDetail` so asking for help cannot change the setting. Keep the
  switch's accessible name. [review]
- **Make warnings easy to scan.** An amber dot and one line give the fact
  and consequence once, without a box or tag. Open the full text from that
  line. Show a lockout warning in full before the choice so nobody has to
  discover the risk by clicking.
  [test: apps/desktop/tests/browser/onboarding-dictation-setup.playwright.spec.ts,
  apps/web/src/routes/_protected.settings/organization/-components/sso/sso-active.dom.test.tsx]
- **Expand only what the person opened.** Give the edit room,
  with one quiet line of facts below. Put rare actions in “…” and reveal
  repeated actions on hover or focus to keep the list readable. Keep them
  reachable by touch and visible when the row needs an answer. [review]
- **A setting of one country shows only where it applies**, or where a value
  is saved: data boxes come with Czechia, and saved ones stay in sight without
  it. [test:
  apps/web/src/routes/_protected.settings/organization/-components/organization/data-boxes-card.dom.test.tsx]
- **The likely choice comes first, not the alphabet.** The time zone field
  offers this device's zone, then those of the practice's countries. Rare
  entries, such as most countries and languages, appear only through search.
  [test: apps/web/src/lib/time-zone-picker.logic.test.ts]
- **Inventories of named things are grouped lists, not tables.**
  Connections, sessions, keys, integrations: use `@stll/ui/list`. A
  `ListGroup` has a header (title + `ListGroupCount` + one quiet line +
  an optional quiet trailing action) over one `List` surface of
  hairline-divided rows. Row anatomy: 32px `ListItemMedia` tile, a
  truncating title, one clamped secondary line, then trailing status or
  actions. Use a `Table` only when people compare values across columns
  (sorting, numbers, dates side by side). [review]
- **Nothing scrolls sideways.** Free text (descriptions, scope lists,
  notes) never sits in a `whitespace-nowrap` cell or row. Clamp it
  (`<TruncatedText lines={2}>` with `min-w-0` on the column), and collapse a
  long list into a count that opens a popover ("15 permissions"). The
  trailing actions stay on screen at every width. [review]
- **A long list beside other content shows its first rows, then "Show 7
  more".** `CappedItems` (`@stll/ui/capped-items`, in the web app
  `@/components/capped-items`) owns the cap, the words and where focus goes; a
  list that would hide a single row shows it. The opened list grows with the
  page, never in a scroll box of its own, and "Show less" stands under its
  last row. A page's own collection and a table page instead.
  [test: packages/ui/src/components/capped-items.dom.test.tsx]
- **Name the status in words** so it remains clear without colour. Where
  a dot helps, use `ListItemStatus` with a tone. [review]
- **Anything people look up by name gets search.** Use
  `@stll/ui/search-field`: an instant local filter, case- and
  accent-insensitive, and Escape clears it. While a query is active,
  hide setup and help content, show match counts in the group headers,
  and when nothing matches, show one line plus the next action. [review]
- **A collection page opens with the shared toolbar row.** Matters, the
  Intelligence library and every future list page draw the row from
  `apps/web/src/components/collection-toolbar.pending.tsx` in both the
  loaded page and its loading view: the view switch, the search
  (`SearchField size="sm"`), the sort, then the create action, all at one
  control height. The page's title lives only in the top bar, never in a
  heading above the row. The view switch is a menu with a chevron when it
  holds a default and a rarely visited alternative (active or archived,
  `CollectionToolbarShell`), and tabs with counts when a few peer types are
  switched between often (`CollectionToolbarRow`), which give way to that
  menu wherever the row has no room for every tab.
  [test: apps/web/src/features/knowledge/views/intelligence-library.dom.test.tsx]
- **Show things where people look for them.** When an entity is managed
  elsewhere but people expect it on another page (integrations live in
  Tools, yet people look for them under Connections), list it there too
  as a read-mostly row that links to its one source of truth. Don't copy
  the management UI. [review]
- **Write for a lawyer who has never heard of MCP.** The first path names
  the tools people already use (Claude, ChatGPT) and asks for at most one
  thing to copy. Protocol names, server variants, CLI commands and developer
  tools (Cursor, Codex) live behind a folded "Developer access" section,
  never in the default view. [review]
- **Setup steps have one source.** Product copy, onboarding and copied agent
  instructions point to the same guide (one docs page, one shared component
  such as `AssistantSetup`); they never carry their own step lists that can
  drift. [review]
- **One-time setup is rows with copy buttons**, placed below the live
  state: server URLs, CLI commands, keys. No stacks of paragraphs and
  read-only inputs. Copy confirms in place (the icon turns into a check).
  [review]

## Empty States & Inline Help

Three kinds of empty look different, because the reader is somewhere else in
each:

- **A page never used yet shows itself in use.** `EmptyScreen` takes a
  picture of the page with a few made-up entries, on the brand glass, and
  one primary action under it. The toolbar, the filters and the second
  create button stay away until there is something to filter.
  [test: apps/web/src/components/collection-empty.dom.test.tsx]
- **An empty day or week on a page in use says so in one line**
  (`EmptyPeriod`), never a report of zeros. Its one action keeps the place
  it has on a full day. [test:
  apps/web/src/routes/_protected.time_.report/-components/report-page.dom.test.tsx,
  apps/web/src/features/my-week/my-week.dom.test.tsx]
- **A part with nothing to say is left out.** A column, a figure that did
  not change, a count of zero, "Version 1": drop it and let its neighbours
  take the room. A failed read is not empty; say it failed.
  [test: packages/ui/src/components/landing.test.tsx,
  apps/web/src/features/knowledge/views/intelligence-library.dom.test.tsx]

- **Keep the way to add something.** An empty list within a page or
  side panel needs no message or zero count. When the gesture is hard
  to find, show it in one line (“Select text → right-click → Make field”)
  so people can start. Keep background explanations in help. Search
  results, unused pages and empty periods keep their own guidance. [review]
- Reserve a full-width button for the main action so it stands out. A
  secondary add can use a quiet text action or a clickable list row.
  [review]

## Loading States

- **Skeleton loaders must match the real layout.** The skeleton's
  dimensions, spacing, and column count should mirror the content
  it replaces so the page doesn't shift on load.
  [test: apps/web/e2e/ui-playground/inspector-phone-header.geometry.spec.ts]
- **Inline spinners over full-page loaders.** Scope loading
  indicators to the region that's actually waiting. A full-page
  spinner for a sidebar fetch is disorienting. [review]
- **Render the destination's structure, not a logo.** When a route
  loads, show its real shape (table chrome with header and columns,
  toolbar, section cards) with the values shimmering in. The centered
  glowing logo (`DefaultPendingComponent`) is the last-resort
  fallback, not the default. Give each route its own
  `pendingComponent` so the route you navigate to picks its own shape.
  [test: apps/web/src/routes/-route-pending-view.dom.test.tsx]
- **Shimmer only what you do not know yet.** Chrome that needs no data
  (the logo, primary nav icons, rail toggles, fixed icons) renders for real
  in a skeleton, taken from the same definitions the real chrome uses; only
  data- or locale-dependent parts (labels, lists, the account, the page
  body) shimmer. A grey box where the stella logo belongs reads as broken.
  [test: apps/web/e2e/specs/route-pending-shell.spec.ts,
  apps/web/src/routes/_protected.settings/-components/settings-shell/settings-shell.pending.dom.test.tsx]
- **What already works stays mounted.** An action offered while the page
  loads is one element before and after; drawing it once in the skeleton
  and again in the page loses the press that lands on the swap.
  [test: apps/web/src/features/my-week/my-week.dom.test.tsx]
- **Skeletons must be structurally drift-proof.** Generate the
  skeleton from the same source as the real UI, never a hand-copied
  parallel tree. For tables, render the header, rows, and skeleton
  from one column model (`@stll/ui` table plus the shared
  `TableSkeletonRows` helper) so adding or reordering a column moves
  all three at once. Where the page chrome does not need the data,
  move the Suspense boundary inward (render the real chrome, suspend
  only the leaves). For scaffolds that cannot share a source, mirror
  the real layout faithfully. [review]

## Mobile

- In iOS previews, show the system switch, keyboard, sheets and date
  picker as iOS draws them. Browser controls misrepresent the interaction
  people will get on their phone. [review]
- A surface fixed to a screen edge pads that edge with the
  `--safe-area-*` properties (`@stll/ui` `lib/safe-area.ts`); shared
  sheets, dialogs, toasts and the shell already do.
  [test: packages/ui/src/components/sheet.playwright.spec.ts]
- A new interactive primitive gets `select-none` and its own pressed
  state; never `select-none` on text people may copy. [review]

## Hit Areas

- Under a coarse pointer a control's touch area reaches at most 2px past its
  box on every side, from `TOUCH_TARGET_CLASS` (`@stll/ui/touch-target`),
  the only owner: half the 4px gap of the densest row, so no control's area
  covers a neighbour. A control under 24px keeps 24px between its centre and
  its neighbours (WCAG 2.5.8 spacing) or is drawn at 24px under a coarse
  pointer, as `icon-2xs` is; a control that stands alone may be drawn at
  44px. Never size or push out a pseudo-element by hand
  (`touch-target-owner`). [review]
- Respect reduced-motion preferences. Meaning and completion feedback must not
  depend on animation, hover, colour alone, or pointer precision. [review]

## Right-to-Left (RTL) & Bidirectional

Stella ships an Arabic (RTL) UI; every surface must mirror correctly
and stay locale-aware. Test new UI in `ar` (not just `en`) before
shipping — flipping `documentElement.dir` is not enough on its own.

- **Mirror direction, not identity.** Render directional glyphs (chevrons,
  arrows, back/forward, next/prev, breadcrumb separators, pagination, drawer
  toggles) through `<DirectionalIcon icon={...} />` (`@stll/ui`), which
  centralizes the `rtl:-scale-x-100` mirror. Do NOT mirror brand marks/logos,
  the media play triangle, checkmarks, or anything whose meaning is
  orientation-free. [review]
- **`>` expands here, `v` opens a menu.** Content that opens in place is
  marked by `DisclosureChevron` (`@stll/ui/disclosure-chevron`): it points at
  the text's end while closed and down while open, and owns its mirroring. A
  chevron that points down while closed says a menu or picker opens.
  [test: packages/ui/src/components/disclosure-chevron.test.tsx]
- **Isolate embedded Latin & numerals.** Wrap Latin runs inside RTL text
  (case numbers, ECLI, citations, file names, emails) in `<bdi>` so bidi
  reordering doesn't scramble neighbouring punctuation; keep `tel`/`email`/`url`
  and code fields LTR. [review]
- **Document surfaces stay LTR-based.** The editor/document canvas (folio)
  keeps an LTR base direction even under an RTL UI; only the app chrome
  mirrors. [review]
- **Use the shared `StellaWordmark`.** It selects the official Arabic
  wordmark for the Arabic interface and the Latin wordmark elsewhere so
  every surface uses the same artwork. Never mirror the symbol or lettering.
  Never type the wordmark as text. [review]

## Look at the Render

Lint and tests prove nothing banned was written; they say nothing
about whether the screen is good. Before calling UI done, capture it
with `bun run agent:drive` (see the `dev` skill): `snap <route>` at
the default desktop size and again with `--viewport 390x844`, then a
`run` flow that switches to `ar`. Judge the screenshots,
not the code: you wrote the code, so you read your intentions into it.
A problem visible in a screenshot is real whatever the code says.

Before sharing a picture, cover everything except names, values and
buttons. If the choice is still clear, cut the spare prose. Explain a role
inside its menu and a consequence in the confirmation, where it affects
the decision. Keep essential warnings visible. [review]

1. **The layout.** Run the seven passes in “Review the rendered interface”
   in `.ai/shared/modules/frontend.md`.

2. **The newcomer.** Give the picture alone, without its route or the
   code, to a reviewer who plays a senior partner: excellent at law, no
   interest in software. They answer four questions in their own words.
   What is this page? What is it worth to me? What do I click next?
   Which words did I not understand? A wrong or slow answer is a fault
   of the page. Start with a plain name and one visible action. Add one
   sentence only if the purpose is still unclear. In pictures and on empty
   pages, mark sample names, amounts and dates as examples so they cannot
   be mistaken for someone else's file.

Write the findings down the way a designer would tell a colleague:
"the row's secondary line starts 8px left of its title", not "could
be more polished". Fix in this order, because later items cannot
rescue earlier ones: hierarchy (one dominant thing per region),
composition (edges, spacing, holes), typography, colour, detail
(states, focus, alignment), motion. Re-shoot and look again; stop
after three rounds and say plainly what still falls short.

## Anti-Patterns

Keep narrative prose below 80 characters per line through the Prose component; code, tables, editors and other task-shaped surfaces are exempt.

Explicit list of patterns that AI agents tend to generate and
that do not belong in a professional legal workspace. Each began as a
reasonable idea and became a tell by being produced by default,
without a reason.

Removing a tell is half the job. A screen stripped of ornament with
nothing in its place reads as unfinished; fill the space with the
content itself (larger, complete, specific), not with another
ornament.

- **No emojis in the product UI.** Use Lucide icons or semantic
  status colours instead. [review]
- **No "AI aesthetic" chrome:** purple/blue neon glows, pulsing
  gradient borders, holographic effects. Stella's AI features
  should feel like native tools, not a tech demo. Reserve badges for
  states that change a decision, such as an overdue deadline. Keep
  matter numbers and dates as plain text. Avoid repeating a status with a dot, icon and label.
  Keep essential labels and accessible names. Ask an independent reviewer
  to look at screenshots, including long translations. Can a first-time user
  predict the next action? What can disappear without losing meaning? [review]
- **No centred hero sections** in application views. Heroes
  belong on marketing pages; app screens use content-first
  layouts. [review]
- **No generic three-equal-cards grids.** If content genuinely
  comes in threes, fine; but don't default to `grid-cols-3` as
  the go-to layout. Prefer asymmetric grids, two-column splits,
  or list views that match the data shape. Group related fields with
  spacing before adding a card around each field. [review]
- **Suggest a real choice.** Examples and suggestions should offer
  something beyond what the product already does. Otherwise they imply
  people have to ask for a default. [review]
- **No filler copy.** Never use "Lorem ipsum", "John Doe",
  "Acme Corp", "99.99%", or similar placeholder text in
  committed UI. Use realistic legal-domain examples (matter
  names, party names, deadlines) or leave the slot empty with
  a proper empty state. [review]
- **No stock copy.** Write plain, specific microcopy: no "Elevate",
  "Seamless", "Unleash", "Revolutionize", "Supercharge"; no "not
  just X, it's Y"; no "Get
  started" or "Learn more" labels (name what the button does); no
  exclamation marks in success messages; no "Oops!" errors (say what
  failed and what to do next); English headings and labels use
  sentence case, not Title Case, and each translation follows its
  own locale's capitalization. [review]
- **No decorative scroll indicators** (bouncing chevrons,
  "Scroll to explore" text). If content scrolls, the scrollbar
  is sufficient affordance. [review]
- **No custom cursors or pointer overrides** beyond the standard
  `pointer` for interactive elements. [review]
