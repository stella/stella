# @stll/ui

## 0.149.0

### Minor Changes

- [#14141](https://github.com/stella/stella/pull/14141) [`b8b5355`](https://github.com/stella/stella/commit/b8b535596ac7cba793dc7963c33a00ec0211b6d8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `LinkedInLogoIcon` to the brand icons and use the original artwork proportions for `XLogoIcon`.

## 0.148.0

### Minor Changes

- [#14102](https://github.com/stella/stella/pull/14102) [`607501e`](https://github.com/stella/stella/commit/607501ebd498030a7fbde1a8d3c43563cfae3934) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `scrollbar-persistent` class: the subtle scroll bar, drawn for as long as the content overflows instead of only while it scrolls. Firefox follows the system setting, and Safari on iOS has no lasting bar. Add `scrollEdgeFadeOf`, which measures the edge fade without writing it. The edge fade's `--scroll-fade-*` properties no longer inherit, so a change restyles the scroller alone.

- [#14111](https://github.com/stella/stella/pull/14111) [`069e755`](https://github.com/stella/stella/commit/069e755469a0592d13277bf54799ebcb00fc848d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A button action of `@stll/ui/rows` and a suggestion block of `DayCalendar` take an optional `disabledReason`: set, pressing them does nothing and they say why on hover and to a screen reader. The `selection` of an `ItemRow` takes `disabled`.

- [#14095](https://github.com/stella/stella/pull/14095) [`2aa2805`](https://github.com/stella/stella/commit/2aa28056206416625d080f77e8225943d32d21f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Return the focus near a deleted item once its confirm dialog is gone. `useFocusAfterDialog` from `@stll/ui/alert-dialog` does the same for a dialog of your own.

### Patch Changes

- [#13946](https://github.com/stella/stella/pull/13946) [`22905d0`](https://github.com/stella/stella/commit/22905d0b8965d7b6ea7e1fb7fab3e784ef579b87) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Leave room in `HorizontalScroller` for the focus ring of its items, and drop its controls once the content fits without them.

## 0.147.0

### Minor Changes

- [#13956](https://github.com/stella/stella/pull/13956) [`7549120`](https://github.com/stella/stella/commit/754912040d4ab6e9eb08a7f1012775b8d05cd0ee) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ExternalLinkIcon` is removed from `@stll/ui/icons`. Choose by what the control does:

  - It leaves the app (another website, another program, the system's settings): `LeavesAppMark` from `@stll/ui/leaves-app-mark`. It mirrors itself under RTL and fits wherever an icon is passed as a value.
  - `LeavesAppIcon` in `@stll/ui/icons` is the bare arrow behind that mark, for a renderer that has to mirror it by its own means; `LEAVES_APP_DRAWING` from `@stll/ui/leaves-app-drawing` holds the view box and stroke it is drawn with.
  - It opens a page of the app in a new browser tab: `NewTabIcon` from `@stll/ui/icons`, with "new tab" in the control's spoken name.
  - It opens inside the app: an arrow through `DirectionalIcon`, `PanelRightIcon` for the side panel, or `Maximize2Icon` for the full view.

- [#14036](https://github.com/stella/stella/pull/14036) [`41e3a44`](https://github.com/stella/stella/commit/41e3a44b91c8c11ec1e870861fb4a09ddcec1fcf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Sheet` takes `onOpenChangeComplete` on React Native too, called once the sheet has left the screen.

- [#14043](https://github.com/stella/stella/pull/14043) [`5c6cfe1`](https://github.com/stella/stella/commit/5c6cfe1c6684cb86f81e83c4a7fe045e3db48d58) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the speech dots at one brightness through short pauses, and keep the shape of each finished bar while it moves along. A reading of `recentSpeech` now gives the levels of all columns with `bars(columns, still)`, oldest first; `at(position, still)` and `dim` are gone.

- [#13871](https://github.com/stella/stella/pull/13871) [`ccdafa2`](https://github.com/stella/stella/commit/ccdafa26bafae10327bbec046c296a1d823ed270) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `focusUnlessWriting` focuses a control that appears unasked, unless the person is writing. `SPEECH_TO_FIELD` marks controls of a running dictation.

- [#14085](https://github.com/stella/stella/pull/14085) [`2247ec1`](https://github.com/stella/stella/commit/2247ec1dca3bd380f5fabc1e714bb57a69fba4d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `useWholeCommitOnChange(key)`: a component that stays mounted while what it edits changes finishes that commit, passive effects included, before the browser handles another event.

- [#13981](https://github.com/stella/stella/pull/13981) [`802a0c0`](https://github.com/stella/stella/commit/802a0c00162bb3447707b30f178d789bb3261475) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SheetPopup` takes `entrance="none"` for a sheet that is open when its page appears: it stands there from the first frame instead of sliding in over the page.

### Patch Changes

- [#14012](https://github.com/stella/stella/pull/14012) [`c5d8cd1`](https://github.com/stella/stella/commit/c5d8cd1ffc30d2e2a37e33e8661eff1c0d66af89) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the height of a decision bar while it measures its row, and let `focusUnlessWriting` take focus options.

- [#14096](https://github.com/stella/stella/pull/14096) [`bb75251`](https://github.com/stella/stella/commit/bb75251a74d02bdece5fa8ee4d762f196f24ac1c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `focusUnlessWriting` leaves the focus alone while a dialog or menu is open over the control.

## 0.146.0

### Minor Changes

- [#13834](https://github.com/stella/stella/pull/13834) [`9b32e01`](https://github.com/stella/stella/commit/9b32e013f4304c2468bcd95a31d9117d7495a190) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `RowsGridSkeleton` (from `@stll/ui/rows-shell`) draws a `RowsGrid` before its data on the same lines, so the rows stay where they are. A disabled column of `RowsGrid` opens its reason from its label (`DottedDetail`) instead of saying it beside the labels, where a long reason pushed the rows down on a phone. `DottedDetail` takes `reach="line"` for a word alone in a line that is 44px tall on touch. An empty composer `Textarea` keeps its placeholder on one line and ends it in "…". The loading box of `LandingBoxPending` has the height of the loaded one on touch.

- [#13937](https://github.com/stella/stella/pull/13937) [`1fc9f31`](https://github.com/stella/stella/commit/1fc9f31ec9817cefd3d8587712930ef7489c6a95) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Inline `ColorPickerContent` accepts `size="sm"` for compact swatches. To enable the colour field and hex input, pass translated labels and the last custom colour (`lastValue`, initially `null`) in `custom`. Use `custom.finalFocus` to return focus to an active editor. Existing callers keep their preset choices.

### Patch Changes

- [#13834](https://github.com/stella/stella/pull/13834) [`9b32e01`](https://github.com/stella/stella/commit/9b32e013f4304c2468bcd95a31d9117d7495a190) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SearchFieldFace` has the height of `SearchField` on wide touch screens, so a page does not move when the field replaces it. Pressing the clear button of `SearchField` leaves the focus in the field.

- [#13933](https://github.com/stella/stella/pull/13933) [`beaba9f`](https://github.com/stella/stella/commit/beaba9fa1f65fb9de9ef07c1573c5a25d129576f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Selected text leaves out the letter in a matter icon

## 0.145.0

### Minor Changes

- [#13716](https://github.com/stella/stella/pull/13716) [`b26e2d0`](https://github.com/stella/stella/commit/b26e2d0c9863846852fe8895d40b5ff258f8b61b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Share recent speech levels and their canvas display across dictation controls.

- [#13879](https://github.com/stella/stella/pull/13879) [`b8660c2`](https://github.com/stella/stella/commit/b8660c26d6c313a665aac9f1330d90e7676ec69a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow a native dotted detail to replace a short caption with its full explanation when opened.

- [#13870](https://github.com/stella/stella/pull/13870) [`bef6ab7`](https://github.com/stella/stella/commit/bef6ab701b92aeb7d311766dd2dde65f57432fb2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a settings size for native dotted details and shared phone settings text sizes.

- [#13915](https://github.com/stella/stella/pull/13915) [`ea69bc7`](https://github.com/stella/stella/commit/ea69bc7c3e62c19711107dc17d75cfb4fc1b675d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep a list from scrolling sideways on touch screens when its rows are buttons, or are covered by one.

- [#13850](https://github.com/stella/stella/pull/13850) [`de8d434`](https://github.com/stella/stella/commit/de8d4344e43f6b2da1d6193197d628ea3cbb3041) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add explicit `theme` and `scale` options to `paintSpeech` and remove the unused `--dictation-wave-1` through `--dictation-wave-9` and `--dictation-silent` theme tokens.

- [#13889](https://github.com/stella/stella/pull/13889) [`c9ab064`](https://github.com/stella/stella/commit/c9ab06403acc55c815709ed74972346e34c361f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `createObservedSystem` to `@stll/ui/effects-dom`: `useObservedValue` also observes a system outside the DOM, which it stands for

- [#13849](https://github.com/stella/stella/pull/13849) [`3bb861a`](https://github.com/stella/stella/commit/3bb861a382f04a8f5e63520d4441ac5ada15c127) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `--muted-subtle`, `--border-subtle`, and `--ring-soft` to `@stll/ui/theme.css` and replace hand-thinned neutral utility copies with the shared tokens.

- [#13811](https://github.com/stella/stella/pull/13811) [`f566397`](https://github.com/stella/stella/commit/f5663972dd7894ce93d98b6e83ae00a37ed8ac36) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/motion-theme.css` registers the shared easing curves (`--ease-out`, `--ease-in-out`, `--ease-spring`, `--ease-smooth`) once for both `@stll/ui/theme.css` and standalone Tailwind entries, and `@stll/ui/motion` exports `EASE_OUT_CURVE` for JS animation APIs.

- [#13852](https://github.com/stella/stella/pull/13852) [`ed9e865`](https://github.com/stella/stella/commit/ed9e8651e4b95b2fbd9445ced9a89613461c7a83) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `CappedItems` accepts `expansion`, so a caller can hold whether all rows are open. `shownCappedItems` returns the rows it draws.

- [#13873](https://github.com/stella/stella/pull/13873) [`0610631`](https://github.com/stella/stella/commit/0610631dbd705ff311e1eb9e5aac3923bf09ef16) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DestructiveConfirmDialog` and `DestructiveActionConfirmation` require `phrase`, which says where the text to type stands: `in-title` for a name in the dialog's title, `in-label` for a fixed word, a short sentence or a count in the field's label. It replaces `nameCopyInTitle`. An address, an id or a code is never typed: `DestructiveConfirm` asks there. The Copy control stands beside the text, and the empty field shows it as a hint that a screen reader does not repeat. `autoFocus` on `DestructiveActionConfirmation` starts the typing where the field appears at a later step of a dialog; on a touch screen the dialog takes the focus. `description` is optional on both dialogs, and a closing dialog keeps its words and its field; `DestructiveActionConfirmation` no longer takes `description`, `placeholder`, `fieldClassName` or `inputClassName`. A `DestructiveConfirm` that a key opens through `open` starts on Cancel on a touch screen too.

### Patch Changes

- [#13855](https://github.com/stella/stella/pull/13855) [`6047c02`](https://github.com/stella/stella/commit/6047c02cb9b539fd6db56ddcf7a5bc644f0b21c4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DurationField` shows its reading in words where it adds to the typed text. Screen readers get the reading in both cases. The line below the field stays free unless `readingSpace` is `released`.

- [#13895](https://github.com/stella/stella/pull/13895) [`df8401f`](https://github.com/stella/stella/commit/df8401f3b8d4b9eca9d3711dd5b012308eaef716) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Center the unsaved changes hint across the dialog and balance its text on narrow screens.

- [#13809](https://github.com/stella/stella/pull/13809) [`4f6d966`](https://github.com/stella/stella/commit/4f6d966842b7ca04d2276bec14a6562499908646) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Scroll a long confirmation above its buttons, so the choices stay in reach on a small screen.

- [#13802](https://github.com/stella/stella/pull/13802) [`9d70a23`](https://github.com/stella/stella/commit/9d70a23e303d68dc243e8139f5d079346091f35c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Initials in small user circles, symbols on inactive inspector tabs, long case codes and the `display` text variant use the shared text sizes. `@stll/ui/text-scale-theme.css` also sets `--avatar-initials-2xs` and `--avatar-initials-xs`.

- [#13896](https://github.com/stella/stella/pull/13896) [`87e3fd5`](https://github.com/stella/stella/commit/87e3fd55d97e7d7f9aa1b4ee0c6a648824bd84fd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show reorder handles when a row is hovered, focused with the keyboard or dragged. Touch screens keep the handles visible.

## 0.144.0

### Minor Changes

- [#13751](https://github.com/stella/stella/pull/13751) [`834b521`](https://github.com/stella/stella/commit/834b5219271dd73acd4488b30851f960a1525f8a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/shadows-theme.css` registers the shared shadow tokens (`shadow-float`, `shadow-popup`, `before:shadow-edge`, `inset-shadow-edge`) and `cn()` merges custom shadow utilities cleanly.

- [#13697](https://github.com/stella/stella/pull/13697) [`d9e5630`](https://github.com/stella/stella/commit/d9e5630e3bf6f2c323999d45efb60b53f61d0550) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DestructiveConfirmDialog` takes `children`, shown above the name field, and `disabledReason`, which keeps the action off and says why. When the action settles with `keep-open`, the focus goes to the name field. `nameCopyInTitle` is for a title that holds the whole name: it renders a Copy control right after the title, and the field no longer repeats the name. `notice` stands above the buttons. The native `Input` takes a `ref`.

- [#13725](https://github.com/stella/stella/pull/13725) [`430b02a`](https://github.com/stella/stella/commit/430b02affc5e106450e88ace55f434327c64fe97) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/soft-surface.css` defines every see-through surface: `soft-surface`, `soft-band`, `soft-solid`, `soft-veil` and `soft-scrim`. It is solid where the browser cannot blur, on paper and when less transparency is asked for.

- [#13686](https://github.com/stella/stella/pull/13686) [`650243c`](https://github.com/stella/stella/commit/650243c063ec97a5e9b1e19c8bdd838d6db06bd2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DisclosureChevron` marks content that expands in place: it points at the text's end while closed and down while open. `AccordionTrigger` uses it. An empty `ComposerFrame` no longer scrolls by a pixel.

- [#13782](https://github.com/stella/stella/pull/13782) [`9b6da4a`](https://github.com/stella/stella/commit/9b6da4a625bbaee1335482c23ed925f7c8da3762) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/text-scale-theme.css` registers the shared text-size tokens (`text-2xs`, `text-3xs`, `text-desc`) once for both `@stll/ui/theme.css` and standalone Tailwind entries.

- [#13780](https://github.com/stella/stella/pull/13780) [`3c4defa`](https://github.com/stella/stella/commit/3c4defa6fa80fa476c671267552cac197307fccf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an optional `interactive` prop to `SetupStage` so pointer clicks can reach an active practice scene without exposing the stage to assistive technology.

- [#13697](https://github.com/stella/stella/pull/13697) [`d9e5630`](https://github.com/stella/stella/commit/d9e5630e3bf6f2c323999d45efb60b53f61d0550) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The native `Button` takes `maxLabelScale`, how far a person's text size may grow its label. The native `SheetPopup` takes `enabled`, so that a sheet's own panel can make room for the keyboard.

- [#13775](https://github.com/stella/stella/pull/13775) [`47cdbba`](https://github.com/stella/stella/commit/47cdbbae2bfc6e7b747db60b8787f80ed51ae43e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DialogProvider` takes `renderCopy`, the app's own Copy control. A confirmation that shows the text to type puts it beside that text, and a copy moves the focus to the field. `DestructiveConfirmDialog` opens with the focus in the field; on a touch screen, on the dialog.

### Patch Changes

- [#13768](https://github.com/stella/stella/pull/13768) [`5c2ca97`](https://github.com/stella/stella/commit/5c2ca97f438a9fb42f20b4ea6aaf5254e9825c8c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Register `@stll/ui` named text sizes (`text-2xs`, `text-3xs`, `text-desc`) in `cn()` and `Text` (React Native) so text sizes merge by name without conflicting with text colours.

- [#13763](https://github.com/stella/stella/pull/13763) [`cc8aaa2`](https://github.com/stella/stella/commit/cc8aaa26150d9e1a49788a782c038eefe321f79b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `RowsGrid` shows why a column cannot change beside the column labels, so the rows start at the same place with and without a reason.

- [#13582](https://github.com/stella/stella/pull/13582) [`12e10e0`](https://github.com/stella/stella/commit/12e10e09af549672ed3f9752bfc8743ac13ffc25) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the theme tokens of the floating dictation bar: its fixed dark surface, its text and the waveform colours.

- [#13718](https://github.com/stella/stella/pull/13718) [`db6c46b`](https://github.com/stella/stella/commit/db6c46b3c1b01891c8d238fa6a6de0aeff454705) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow DecisionBar to show Cancel while the main action is unavailable.

- [#13727](https://github.com/stella/stella/pull/13727) [`901dcc8`](https://github.com/stella/stella/commit/901dcc88001300837a3e0bc98dcd488cec69fb3a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The native `Input` takes a `ref`, so a screen can focus the field.

- [#13692](https://github.com/stella/stella/pull/13692) [`063ee9d`](https://github.com/stella/stella/commit/063ee9dcfdb8f6e3911c280383f887c714376fde) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Close the composer picker's menu once an option is chosen, and name the current choice to screen readers

- [#13783](https://github.com/stella/stella/pull/13783) [`c9a7f7c`](https://github.com/stella/stella/commit/c9a7f7ca1fd199dfc74b71183060091e73661760) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The simple destructive confirmation starts on Cancel.

## 0.143.0

### Minor Changes

- [#13680](https://github.com/stella/stella/pull/13680) [`e1a902b`](https://github.com/stella/stella/commit/e1a902be32700f4c2cafb26a785b434de3a6fd7a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Share microphone level adjustment and speech meter colors across recording controls.

- [#13498](https://github.com/stella/stella/pull/13498) [`0c48a39`](https://github.com/stella/stella/commit/0c48a392ba86f01d2e2c849502cd8d8e1bfd76a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Provide a notice target above the footer of the active dialog or sheet. Remove the toast options `data.actionPlacement` and `action.alternative`. Use the page notice for session choices.

- [#13695](https://github.com/stella/stella/pull/13695) [`e7e2b7f`](https://github.com/stella/stella/commit/e7e2b7ff30850692da4720b2c9aeb540181a9869) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A sheet without a footer shows the page notice below its header, and content as tall as the sheet makes room for it. `useDialogNoticePlace` says where the notice stands.

### Patch Changes

- [#13670](https://github.com/stella/stella/pull/13670) [`4f0bcd9`](https://github.com/stella/stella/commit/4f0bcd92271423e15c72fc6943738690bc2df1bd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep tooltips closed when a pointer action moves focus. Keyboard navigation and hover still show the label.

- [#13659](https://github.com/stella/stella/pull/13659) [`67eba44`](https://github.com/stella/stella/commit/67eba446ce31d2175e5b2ffbebb790fc2ca8d9a2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep toast messages readable by placing longer actions below the text when space is limited.

- [#13706](https://github.com/stella/stella/pull/13706) [`baa2c03`](https://github.com/stella/stella/commit/baa2c030243b8789e5c559834e5656125eb40602) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add Disclosure for a single expandable section with a native summary.

- [#13671](https://github.com/stella/stella/pull/13671) [`20b5b1e`](https://github.com/stella/stella/commit/20b5b1e243784afdf8d4dc6810265b8d1a22a2ab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Deletion confirmations accept names copied with directional formatting controls. The name must remain nonempty and match exactly, including case and spaces.

- [#13687](https://github.com/stella/stella/pull/13687) [`e14a3c0`](https://github.com/stella/stella/commit/e14a3c00dfd1a51c2a60350557d815049e934ee6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Text cut with an ellipsis keeps the start of a name that reads in the other direction than the page.

## 0.142.0

### Minor Changes

- [#13585](https://github.com/stella/stella/pull/13585) [`011dac8`](https://github.com/stella/stella/commit/011dac8ed06e1626a09dcaea8ac2940eacdbe8ca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SkillMark` and `Avatar` (including `ReviewAuthorAvatar`) accept `size="prose"` to scale with the running text around them.

- [#13316](https://github.com/stella/stella/pull/13316) [`e6f441f`](https://github.com/stella/stella/commit/e6f441f3aa131049f58bd8b618b9c67d905cce0b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a horizontal day calendar timeline with independent overlapping ranges and pointer and keyboard editing.

- [#13486](https://github.com/stella/stella/pull/13486) [`9cbe1c7`](https://github.com/stella/stella/commit/9cbe1c7da949a57359c54cb99b799d92fc020d97) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` no longer exports `AlarmClockIcon`, which nothing in the workspace draws any more.

- [#13296](https://github.com/stella/stella/pull/13296) [`ec9f45d`](https://github.com/stella/stella/commit/ec9f45dd92b3cdce21282995b4850109c369a0c0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep a trailing control beside a native dotted label while its explanation opens below the row.

- [#13511](https://github.com/stella/stella/pull/13511) [`742c0eb`](https://github.com/stella/stella/commit/742c0ebcb7a1dfa967f7283ae79db10db55f179c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let a landing row turn off its built-in text hint.

- [#13305](https://github.com/stella/stella/pull/13305) [`77ad62c`](https://github.com/stella/stella/commit/77ad62c57ae0a9be04330164fe8ecd61356d0894) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The single-line class in `TRUNCATED_TEXT_LINES_CLASS` now includes `leading-normal` to leave room for accents and descenders in tables, lists and toolbars.

- [#13272](https://github.com/stella/stella/pull/13272) [`522fc6e`](https://github.com/stella/stella/commit/522fc6e0806e8e8e0f7c3f678699c71410a82f7b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `Quote` from `@stll/ui/prose` and show matter icons and solid fills on day calendar entries.

- [#13284](https://github.com/stella/stella/pull/13284) [`217111f`](https://github.com/stella/stella/commit/217111ff605ef5efb4dd5bb6fd7b7caea14925d1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace the single `@stll/ui/dotted-detail` entry with default and React Native exports at the same import path. The default export condition still provides `DottedDetail` and `DOTTED_DETAIL_RULE_CLASS`. React Native provides `DottedDetail` with a tap to reveal or hide the explanation in place.

- [#13486](https://github.com/stella/stella/pull/13486) [`9cbe1c7`](https://github.com/stella/stella/commit/9cbe1c7da949a57359c54cb99b799d92fc020d97) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Date fields can hand their unaccepted text to the host with `onDraftTextChange` and open with it again through `draftText`.

- [#13479](https://github.com/stella/stella/pull/13479) [`c753190`](https://github.com/stella/stella/commit/c753190e5eb6d3296db8fc71678a401f9e7e58de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the sign-in methods available on an installation. The CLI explains when signing in through an organization limits the permissions an app can request and how to connect again.

  DialogProvider now accepts an optional holdDirtyForm callback so an app can keep a dialog open while it contains unsaved changes.

- [#13248](https://github.com/stella/stella/pull/13248) [`d0d10d4`](https://github.com/stella/stella/commit/d0d10d4a7f7fd11639904e90214be41372db1917) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a structured option to DottedDetail so readers can navigate lists item by item. Plain text continues to describe the card when it opens.

- [#13630](https://github.com/stella/stella/pull/13630) [`c9424a5`](https://github.com/stella/stella/commit/c9424a5714a38dbd55aa671992f943bda43a7a4d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `BidiText` covers names rendered as elements. `isolateText`, for a name inside one plain string, is not part of `@stll/ui`, `@stll/ui/bidi-text` or `@stll/ui/components/bidi-text`.

- [#13542](https://github.com/stella/stella/pull/13542) [`c236e37`](https://github.com/stella/stella/commit/c236e37adbb0a776b34f4015425340b2c1518ba7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ListItemTitle` has a `control` variant for a name that is a control of its own, such as a dotted detail. The control cuts its own text, and its focus ring stays whole. The card of `DottedDetail` wraps a long name without spaces.

### Patch Changes

- [#13512](https://github.com/stella/stella/pull/13512) [`77b61a0`](https://github.com/stella/stella/commit/77b61a094970e7b82d911df088ccef0d4f50201f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep an action beside a short title as the title is edited.

- [#13606](https://github.com/stella/stella/pull/13606) [`e4bd590`](https://github.com/stella/stella/commit/e4bd59066ef46c3958aa8a63d390575ed07d26e7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Dialogs load the scrollable notification stack with the viewport. Pages without an open dialog skip its size and scroll listeners.

- [#13543](https://github.com/stella/stella/pull/13543) [`7b4ae9a`](https://github.com/stella/stella/commit/7b4ae9a1d12c1e83b477c2c795e430879303ea84) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align truncated titles containing an isolated label with the start of right-to-left rows.

- [#13575](https://github.com/stella/stella/pull/13575) [`cac90de`](https://github.com/stella/stella/commit/cac90de2ba03776a08dfbea2ff1295497fd7a0a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Phone lists keep their rounded corners around filled rows, and a group's control stays on the heading's line.

- [#13502](https://github.com/stella/stella/pull/13502) [`52b9269`](https://github.com/stella/stella/commit/52b92697605c7cf0b56e9c468167c9889b9a179f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the end of long account labels visible in older WebViews.

- [#13577](https://github.com/stella/stella/pull/13577) [`9cf87bd`](https://github.com/stella/stella/commit/9cf87bdec8e497833c62c20627a6e9fc166323f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A small `Select` shows its value at the text size of the other small fields, and a `Textarea` placeholder has the colour of an `Input` placeholder.

- [#13493](https://github.com/stella/stella/pull/13493) [`1da1447`](https://github.com/stella/stella/commit/1da14475ead2042b9515da6563b250362f421d91) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Give short settings labels with supporting text more room for their selected value on narrow screens.

- [#13525](https://github.com/stella/stella/pull/13525) [`58bb270`](https://github.com/stella/stella/commit/58bb2709fefad17b266a07b3c4bf37183424e900) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show a draft notice above the web composer and share the outline treatment with the anonymized state.

- [#13536](https://github.com/stella/stella/pull/13536) [`f0cb714`](https://github.com/stella/stella/commit/f0cb714a934207f45eaede313082961cc90f729e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep decision buttons together and put the primary action first when the controls stack.

- [#13614](https://github.com/stella/stella/pull/13614) [`66bfa0d`](https://github.com/stella/stella/commit/66bfa0d516401f434d3bd611b4288b7cd4a15069) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow a notice to place its action below the text while a second choice loads.

- [#13534](https://github.com/stella/stella/pull/13534) [`efd8d8c`](https://github.com/stella/stella/commit/efd8d8c9e457424d4f24f2ad2eed705b9964b8fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A sidebar row's action stands beside its badge, and a long name truncates before both.

- [#13509](https://github.com/stella/stella/pull/13509) [`785316a`](https://github.com/stella/stella/commit/785316a3358c67b331a4fe2aa0aedd4cf66b7f48) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A native `Button`'s own `className` replaces the shared classes it conflicts with, as on the web.

## 0.141.0

### Minor Changes

- [#13313](https://github.com/stella/stella/pull/13313) [`18e6b63`](https://github.com/stella/stella/commit/18e6b6336d8879ff9af01c330784b809cc3443ad) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add provider and service marks for settings lists.

- [#13340](https://github.com/stella/stella/pull/13340) [`d8b8692`](https://github.com/stella/stella/commit/d8b86921f694dd91b41414d4879c0ed887a6d1f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Render the wordmark in the interface language on web and native screens.

- [#13455](https://github.com/stella/stella/pull/13455) [`ea27d96`](https://github.com/stella/stella/commit/ea27d96c4b9072a22da754feae52f66d2d2c21d3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show the lone item of a row action menu as its own button.

### Patch Changes

- [#13455](https://github.com/stella/stella/pull/13455) [`ea27d96`](https://github.com/stella/stella/commit/ea27d96c4b9072a22da754feae52f66d2d2c21d3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Size the comment card's avatar to the author line and center it there.

- [#13455](https://github.com/stella/stella/pull/13455) [`ea27d96`](https://github.com/stella/stella/commit/ea27d96c4b9072a22da754feae52f66d2d2c21d3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep a disabled item row's text at full strength and show its reason under the title.

- [#13419](https://github.com/stella/stella/pull/13419) [`cb3e340`](https://github.com/stella/stella/commit/cb3e340e9068206837438bb4cdbe44992ebc2677) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep pickers beside their labels in narrow desktop settings windows.

## 0.140.0

### Minor Changes

- [#13303](https://github.com/stella/stella/pull/13303) [`2185113`](https://github.com/stella/stella/commit/2185113b07079e1f3cb4e8b9f9bac2bf5829bb8f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a `flush` variant to `TabsList` that aligns tab labels with the content edge and underlines the active label.

- [#13310](https://github.com/stella/stella/pull/13310) [`0239f23`](https://github.com/stella/stella/commit/0239f2338b3ecc1425a531d77d1d15ec8bbef955) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `control="value"` on a settings row to keep a short value beside its name on narrow screens. Select and combobox triggers support `variant="row"` and popover triggers support `appearance="row"` for a trailing value.

- [#13276](https://github.com/stella/stella/pull/13276) [`4a7e9f7`](https://github.com/stella/stella/commit/4a7e9f751fa18c4fd44eb33d2ee7bd24390c8e5f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Date picker triggers can highlight a date due today with the optional `isToday` prop. Use `showChevron` to place a chevron inside the trigger. An overdue date keeps its existing tone.

  Headings can use ordinary line breaks with `balance={false}` to match an inline editor.

### Patch Changes

- [#13322](https://github.com/stella/stella/pull/13322) [`8061cce`](https://github.com/stella/stella/commit/8061cce589ca13df1935a1247584ea548270ee52) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let dotted explanations inherit the colour and weight of the surrounding text.

- [#13280](https://github.com/stella/stella/pull/13280) [`354cb8e`](https://github.com/stella/stella/commit/354cb8e7c0838ae959c5090297995f959c22492b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Give transparent rows a temporary card surface while dragging with ReorderHandle. Preserve row colours and restore the resting appearance when the gesture ends.

- [#13395](https://github.com/stella/stella/pull/13395) [`8deee6a`](https://github.com/stella/stella/commit/8deee6a9fbb4fec438fd6c5db2ec2603124323ec) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `lucide-react` to `1.96.0`.

- [#13306](https://github.com/stella/stella/pull/13306) [`5960cfe`](https://github.com/stella/stella/commit/5960cfe77e9ac56b3acb16ed305fd6e7e26094bf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Make arrow keys follow the reading direction set by `dir` on `Tabs`.

- [#13346](https://github.com/stella/stella/pull/13346) [`8779434`](https://github.com/stella/stella/commit/8779434589f8f16c104c9f3242423fb8c173a1ad) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use the settings row title colour for labels that open additional details.

- [#13291](https://github.com/stella/stella/pull/13291) [`b98312e`](https://github.com/stella/stella/commit/b98312e9744fa46af0f000bf5005498a7941167a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `lucide-react` to `1.95.0` and `@ag-ui/core` to `1.0.7`.

## 0.139.0

### Minor Changes

- [#13218](https://github.com/stella/stella/pull/13218) [`804ce36`](https://github.com/stella/stella/commit/804ce360aece6992f59ade88cd53ffd62b87a84b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `ReorderList` and `ReorderHandle` from `@stll/ui/reorder-handle` for lists that support drag, keyboard and menu moves.

## 0.138.0

### Minor Changes

- [#13135](https://github.com/stella/stella/pull/13135) [`21efe66`](https://github.com/stella/stella/commit/21efe66b87d9ed0daaf58c908f3fdb31bfe354bf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Choose how editable date fields interpret a missing year with `yearlessDate`. The default picks the nearest occurrence. Fields can also choose the next or latest occurrence, or the first day matching the input on or after a range start.

## 0.137.0

### Minor Changes

- [#12982](https://github.com/stella/stella/pull/12982) [`24f1b57`](https://github.com/stella/stella/commit/24f1b57aff5e477cc0fd2ef8a2fc990c6ea423b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - On the phone, `ListItemContent` takes `unread`: a dot beside the first line of the name, in the gap before it, so the name keeps its edge. A date beside the name stands on that line too, also when the name takes a second one.

- [#13038](https://github.com/stella/stella/pull/13038) [`94ecd44`](https://github.com/stella/stella/commit/94ecd44e3693bcc876258ca0f6d6fbf79272c989) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `DurationField`, one field for a duration typed as people write it (`1:30`, `1.5`, `1h30`, `90 min`), with what was understood shown in words. A clock button opens hours and minutes in two boxes that write into the same text.

- [#13168](https://github.com/stella/stella/pull/13168) [`687a155`](https://github.com/stella/stella/commit/687a1559428f568a631ec6443a6ee8189a7e3895) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `isDisabledControl` from `@stll/ui/disabled-control` in DOM tests to check both native and focusable disabled buttons.

- [#13094](https://github.com/stella/stella/pull/13094) [`c104c14`](https://github.com/stella/stella/commit/c104c148f97ed7bc3ad6826e72949b0b36398159) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let people type a regional date, today or tomorrow in a form date field, or choose a day from the calendar. Show the month in words and keep invalid text in place for correction. Use `focusDateDraft` for actions outside a form that need to wait for a valid date.

- [#13039](https://github.com/stella/stella/pull/13039) [`e604991`](https://github.com/stella/stella/commit/e6049910b21cefc123301e4bfcc99fcf153aa8aa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `unavailable` surface to `ListItem`, for a pressable row that is disabled for now.

- [#13151](https://github.com/stella/stella/pull/13151) [`96e1735`](https://github.com/stella/stella/commit/96e1735c6a4f1b72812d14159ad00492cf1fec15) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a reader variant to Heading for legal document titles.

- [#13014](https://github.com/stella/stella/pull/13014) [`628e5c9`](https://github.com/stella/stella/commit/628e5c963c86f15baa6d690497b1f5250a039350) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ViewToolbarChips` holds a view's active filters, sorts and grouping: beside the controls in a wide row, on a line of its own in a narrow one. `SortChips` and `SortChipsFace` take `addSort="elsewhere"` for a host that offers new sorts in its own menu.

- [#13039](https://github.com/stella/stella/pull/13039) [`e604991`](https://github.com/stella/stella/commit/e6049910b21cefc123301e4bfcc99fcf153aa8aa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `useCloseTab` from `@stll/ui/outcome-screen`, for a page that ends a flow in its own layout and still closes its tab.

- [#13032](https://github.com/stella/stella/pull/13032) [`5d83e70`](https://github.com/stella/stella/commit/5d83e7039561f584928a83936065813064c36197) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow the skill update command to set an icon. Export `SkillMark` from `./skill-mark`, the shared icon names and checks from `./skill-icon`, and the corresponding line icons from `./icons`.

### Patch Changes

- [#12994](https://github.com/stella/stella/pull/12994) [`9295169`](https://github.com/stella/stella/commit/929516912440e081bd9d9b3802a2cf2cb6513327) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show the secondary action of a review notice when it has no main action.

## 0.136.0

### Minor Changes

- [#12906](https://github.com/stella/stella/pull/12906) [`e136c17`](https://github.com/stella/stella/commit/e136c1759a628e70deeeea9f6a9de5e9179358d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `notificationSnapshot` takes the key of an item and lists an item once when a later page repeats it.

- [#12935](https://github.com/stella/stella/pull/12935) [`869d3d5`](https://github.com/stella/stella/commit/869d3d5606e3c151623963d5787ebc41540d58b4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `./list` renders on React Native: `ListSurface`, `ListGroupHeader`, `ListGroupAction`, `ListItem`, `ListItemMedia`, `ListItemContent` and `ListLead` draw every list on the phone in the web's bordered row, and `listPlace` says which part of the surface a row draws. On the phone, the `section` text is the size of a list's heading and the `title` text is large and light.

- [#12907](https://github.com/stella/stella/pull/12907) [`28c7fcf`](https://github.com/stella/stella/commit/28c7fcfc2f26c645f32031a650ea6c02b0df42db) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `BellOffIcon`.

- [#12940](https://github.com/stella/stella/pull/12940) [`90b20b1`](https://github.com/stella/stella/commit/90b20b1422f53533e8019b639d2a2e67d17a717a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SetupFooter` draws the arrow of its way back itself, so `back` takes no `icon`.

- [#12862](https://github.com/stella/stella/pull/12862) [`ff707f3`](https://github.com/stella/stella/commit/ff707f36f4626c7fa74782f918fe11b53639bfe6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ListSurface`, the list's surface for a leading line over rows or a table.

- [#12908](https://github.com/stella/stella/pull/12908) [`a72da97`](https://github.com/stella/stella/commit/a72da977c346bcf6c3cc5b36a45f711d579908eb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` exports `ZoomInIcon`.

- [#12880](https://github.com/stella/stella/pull/12880) [`31ff8d4`](https://github.com/stella/stella/commit/31ff8d423d19ff9c848f1c47e3ee8e05c58537a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InputOTPGroup` takes `size="field"`: its boxes fill the column at the height of a large field. `useScreenHeight` returns what a phone's keyboard leaves of the screen.

- [#12862](https://github.com/stella/stella/pull/12862) [`ff707f3`](https://github.com/stella/stella/commit/ff707f36f4626c7fa74782f918fe11b53639bfe6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `disabledReason` moves from `EntityActionsButton` to `EntityActions`, so while an object is busy its "…" button, right-click and the context-menu key all stay closed, and a list that is already open closes. Pass the reason to `EntityActions` instead of the button.

- [#12910](https://github.com/stella/stella/pull/12910) [`28775a3`](https://github.com/stella/stella/commit/28775a33940fd86ef1442aff48432d244ae67390) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `StepProgress` steps can be opened with `onOpen`, and `StepProgressFace` draws them for a loading view; `Steps` loses its `progress` variant and `Step` its `status`.

- [#12879](https://github.com/stella/stella/pull/12879) [`c0d3b29`](https://github.com/stella/stella/commit/c0d3b29d3f491a1bdedae8cf4396df3e496112af) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The theme no longer defines `--error-gradient-end`; no page uses it. `AccordionTrigger` takes `align="center"` for a lone disclosure under centred content.

### Patch Changes

- [#12724](https://github.com/stella/stella/pull/12724) [`a2780c9`](https://github.com/stella/stella/commit/a2780c9d523995366a3485e84cdfde01a93babca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A `Sheet` that opens from the inline end fills the screen on a phone.

- [#12906](https://github.com/stella/stella/pull/12906) [`e136c17`](https://github.com/stella/stella/commit/e136c1759a628e70deeeea9f6a9de5e9179358d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The notification panel fits a phone's width.

- [#12921](https://github.com/stella/stella/pull/12921) [`9a8ba52`](https://github.com/stella/stella/commit/9a8ba520cf26c2d93edef978a9cd32e6a4482b67) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A `PopoverPanel` or `PopoverPopup` placed inside a popover's own popup adds its content to that popup.

## 0.135.0

### Minor Changes

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `PopoverTrigger` takes `appearance="field"`: the box of a form field that opens the popover.

- [#12770](https://github.com/stella/stella/pull/12770) [`de9cdd1`](https://github.com/stella/stella/commit/de9cdd1bb9148275b760cf1655a8ef7049ffce20) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The theme no longer defines the `category-tile` utility.

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SettingsRow` takes `control`: `fill` gives a field, or a value with its action, its own full line in a narrow window; a title without a description leaves a short action on its line.

- [#12827](https://github.com/stella/stella/pull/12827) [`8033a4b`](https://github.com/stella/stella/commit/8033a4b23a8760840ef449e129faab0233c3fb94) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The outline rail shows a panel for a single heading, and marks an entry a model wrote through its `ai` label and the host's `renderAiMark`. A host can open the same panel from a control of its own through `Trigger`, and the arrow keys, Home and End move along the panel's entries. Opened that way, the panel hangs under the control's bar; either way it is as tall as its entries. `AttributedName` and `nameWithAuthor` hand out a heading's words only together with who wrote them, and the rail names every control of such an entry with its author. Entry ids must be unique: they key the rows, so focus stays on an entry while others arrive around it.

- [#12815](https://github.com/stella/stella/pull/12815) [`b44abc2`](https://github.com/stella/stella/commit/b44abc20fc56b989658de32845944524c4fe4a9d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `RowsSection` names its section at the size `SettingsSection` does. `RowsPage` is removed from `@stll/ui/rows` and `@stll/ui/rows-shell`: a page draws its own heading above its sections. In a narrow window a field or a picker in a settings row takes the row's whole width, and `SelectRow` draws its menu as wide and as tall as a text field. `LinkRow` can be the app's own link (`link`) and wraps a long value, and `RowsSkeleton` draws one at rest. `@stll/ui/icons` no longer lists `FlaskConicalIcon`.

- [#12743](https://github.com/stella/stella/pull/12743) [`c363a9b`](https://github.com/stella/stella/commit/c363a9b3807c0362b9bd74d7a5863744136d34a1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LandingLayout` takes `scrolls="page"` for columns whose lists grow with the page, and an opened `CappedItems` always offers the way back.

- [#12770](https://github.com/stella/stella/pull/12770) [`de9cdd1`](https://github.com/stella/stella/commit/de9cdd1bb9148275b760cf1655a8ef7049ffce20) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The `sm` tab strip is as tall as the `sm` search field at every width. `ToggleGroup` takes an `appearance`: `strip` draws a filter over a list like that tab strip.

- [#12743](https://github.com/stella/stella/pull/12743) [`c363a9b`](https://github.com/stella/stella/commit/c363a9b3807c0362b9bd74d7a5863744136d34a1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `CappedItems`, which shows a list's first rows and one row for the rest. Small headings, sheet labels and tabs no longer draw their text in capitals.

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ListDayHeading`, the strip that names the day in a list that runs by day, and draw the captions of `DateRangeFilter` as `Label variant="muted"` does.

- [#12761](https://github.com/stella/stella/pull/12761) [`2d03fec`](https://github.com/stella/stella/commit/2d03fec98d4631ae7bef6a71a45c44c4ff42270b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Added `DottedDetail`: words with a light dotted underline that open a small card on a resting pointer, a tap, Enter or Space. `AiLabel` uses it, takes a `title` and an optional `explanation` shown before the disclosure; `TooltipFactTrigger` is gone from `@stll/ui`, `@stll/ui/tooltip` and `@stll/ui/components/tooltip`, use `DottedDetail` instead.

- [#12739](https://github.com/stella/stella/pull/12739) [`cac6433`](https://github.com/stella/stella/commit/cac643342ec16ba0c0c1eaf21eee8ebce510561e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ReviewCommentCard` takes `onEdit` and `editLabel`, a button to change the comment beside the one that deletes it.

- [#12734](https://github.com/stella/stella/pull/12734) [`d9bb7fc`](https://github.com/stella/stella/commit/d9bb7fceb289638c5b0648dee2cc4c5c4413775c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `primaryLoading` to `SplitButton`: the primary action shows the button's own loader while it runs.

- [#12805](https://github.com/stella/stella/pull/12805) [`82b5ab3`](https://github.com/stella/stella/commit/82b5ab36ce5de7e9da343ba14120080e59f6033a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `MenuRadioGroup` passes `onValueChange` the type of its `value`.

### Patch Changes

- [#12674](https://github.com/stella/stella/pull/12674) [`f776206`](https://github.com/stella/stella/commit/f7762063c8019bdf9c0492f9813448ed1026fd36) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Notices stand at the top while a dialog, alert dialog or sheet is open, and the surface keeps room for them.

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LabelFace` draws the `muted` caption as well, so a filter bar keeps its captions while it loads.

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep room above and below a field trigger's value when it wraps to more than one line.

- [#12827](https://github.com/stella/stella/pull/12827) [`8033a4b`](https://github.com/stella/stella/commit/8033a4b23a8760840ef449e129faab0233c3fb94) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `OutlineRail` places its ticks again when the content inside its scroll container changes size.

- [#12740](https://github.com/stella/stella/pull/12740) [`6565a7b`](https://github.com/stella/stella/commit/6565a7bd9cde402415cf9ff0978e85ccbbe938b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A settings row keeps its title and line at the row's start edge in every reading direction.

## 0.134.0

### Minor Changes

- [#12703](https://github.com/stella/stella/pull/12703) [`0065988`](https://github.com/stella/stella/commit/0065988b33a4384cf912b53e2333dcdb38a82649) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Button` takes `enterSends`: while Enter in the field beside it would send what is written, the button ends in the Enter arrow (an icon button shows it as its icon) and announces the shortcut. `Kbd` draws Enter as `↵`, which has no emoji form.

- [#12630](https://github.com/stella/stella/pull/12630) [`b5b7f12`](https://github.com/stella/stella/commit/b5b7f122ecb5c543a8dfc2083df941d74d81a6e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A toast's `action` takes an `alternative`: a second button beside the first, for a message with two ways to go on. Using either one uses up both.

- [#12710](https://github.com/stella/stella/pull/12710) [`2ea9c7c`](https://github.com/stella/stella/commit/2ea9c7cdaefc5efd4e938ff4ab8f5dd994404c63) Thanks [@jan-kubica](https://github.com/jan-kubica)! - One palette, the sky palette, replaces the Nord and Flexoki themes: eight colours in light and dark, each with a tint, soft, main and text step. `ColorPicker` offers those and gray, without a free colour field; `HexColorPicker` is gone. The options of a list can also be red, amber or green, which are the status colours (`OPTION_PRESETS`, `optionColors`). `paletteColorOf` says which palette colour an older name paints.

  Removed from `@stll/ui`: the entrypoints `./hex-color-picker` and `./components/hex-color-picker` with `HexColorPicker`, `HexColorPickerLabels` and `HexColorPickerProps`; the exports `./color-picker#ColorPickerLabels`, `./components/color-picker#ColorPickerLabels`, `./color-picker#DefaultColorName` and `./components/color-picker#DefaultColorName` (use `PresetColorName`).

- [#12622](https://github.com/stella/stella/pull/12622) [`8c98d78`](https://github.com/stella/stella/commit/8c98d782ec2aeb6aae0a532ecfe7a17ceba90eae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `Heading`, which owns the size and weight of every heading. The inspector's tab row draws the same strip as `Tabs`, and the selected tab moves faster.

### Patch Changes

- [#12692](https://github.com/stella/stella/pull/12692) [`93a6811`](https://github.com/stella/stella/commit/93a6811e9de25b5563ac3bd5aabc66b5cac4d45d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A toast raised while the first page mounts is shown once the provider listens.

- [#12720](https://github.com/stella/stella/pull/12720) [`577ef0d`](https://github.com/stella/stella/commit/577ef0d5a568d46cfcd27d8f36930254bafe892f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh icon, chat link parsing and fuzzy matching dependencies.

## 0.133.0

### Minor Changes

- [#12558](https://github.com/stella/stella/pull/12558) [`b728cda`](https://github.com/stella/stella/commit/b728cda9eca159faac531da7bacf432f875b551e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A settings section's name stands a size above its rows, and its description takes a line of its own under the name and the action.

- [#12405](https://github.com/stella/stella/pull/12405) [`b70ab46`](https://github.com/stella/stella/commit/b70ab461a098e8cdca6ef85093c6485b7e826243) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `useClockReading` in `@stll/ui/effects` returns what a function makes of the current time, such as a calendar day, and redraws only when that answer changes. `useNow` also updates when the window regains focus.

- [#12553](https://github.com/stella/stella/pull/12553) [`c788f1b`](https://github.com/stella/stella/commit/c788f1bba538c53128be78cff46f1e7b3728ce57) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SetupDocument` can end with its marked clause: `clauseAfter` is optional.

- [#12576](https://github.com/stella/stella/pull/12576) [`6daf8e9`](https://github.com/stella/stella/commit/6daf8e9fb8d14a52c57557a892f52333c139958e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LandingLayout` keeps one or two columns to the width of the box above them; three still take the full width. `LandingEmpty` is a plain line without a dashed frame.

- [#12524](https://github.com/stella/stella/pull/12524) [`99f78e6`](https://github.com/stella/stella/commit/99f78e6ae8044ab9aee9e268e63524c18a2a75bd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ReviewDecisionActions` takes an `acceptDisabledReason`: accepting is off and says why, while the way out stays open.

- [#12522](https://github.com/stella/stella/pull/12522) [`35da9a2`](https://github.com/stella/stella/commit/35da9a27d673f0ba0778ca38b96bc224222f4ff8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `FindInTableIcon`, a lens over lines of text, for finding a word in the table on screen.

- [#12488](https://github.com/stella/stella/pull/12488) [`568aa35`](https://github.com/stella/stella/commit/568aa350fbc1d762699d53407a1fc5ed21fbbe91) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep every sidebar entry in place between the icon rail and the open sidebar: rows keep their height, group labels keep their room, and labels and badges fade in once there is space. `NotificationBellTrigger` and `NotificationPanel` take a `placement`: an icon in a `toolbar`, or a named row in the `sidebar`.

### Patch Changes

- [#12508](https://github.com/stella/stella/pull/12508) [`d8410d6`](https://github.com/stella/stella/commit/d8410d6416de2ddf3c4f34fc4f701c294fc43550) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/theme.css` ships with every stylesheet it imports, at the path it imports it from.

## 0.132.0

### Minor Changes

- [#12361](https://github.com/stella/stella/pull/12361) [`2f7b89c`](https://github.com/stella/stella/commit/2f7b89cc459f3e614556f7d6c3d364a441c46b11) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ScrollAreaContent` tells a scroll area when its content grows, so its fading edge and its thumb follow.

- [#12441](https://github.com/stella/stella/pull/12441) [`8ca627f`](https://github.com/stella/stella/commit/8ca627fcace54af72830584b4d3bf7ae8fb13ef5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the parts every setup screen is built from: `setup-frame` (the title with its reason, and the brand's glass a picture stands on), `setup-screen` (a footer with one main action), `setup-choice` (one question with a few answers that each say what they mean), `setup-stage` (the pieces of a picture of the product), `setup-cover` and `setup-arrival` (the first screen of a narrow surface and its picture, on the web and in React Native), `icon-row` (the one row for features, apps and permissions) and `setup-screen-checks`, which measures a rendered setup screen in a Playwright test.

  Removed from `./icons`: `CornerDownLeftIcon` and `TerminalIcon`.

- [#12422](https://github.com/stella/stella/pull/12422) [`eeff341`](https://github.com/stella/stella/commit/eeff341ad807b3d07c78bbba4c6ffedbfd71f042) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InlineRenameInput` requires an `aria-label`: it replaces the text it renames,
  so nothing else names the field.

- [#12457](https://github.com/stella/stella/pull/12457) [`b645657`](https://github.com/stella/stella/commit/b645657d7b084771530f1a94c82e2200b311305f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ReviewCommentNote` takes a `quote` shown above its text, and sets the text in the foreground colour.

### Patch Changes

- [#12442](https://github.com/stella/stella/pull/12442) [`8d115af`](https://github.com/stella/stella/commit/8d115af0b106fa37929a527bbda04fff3019af79) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let `useKeyedState` start over for any replaced resource, not only a ref

- [#12458](https://github.com/stella/stella/pull/12458) [`7a416de`](https://github.com/stella/stella/commit/7a416debc675bc74f867596c6f48d0a11d3b3a7f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep every line of a dialog title clear of the close button in the corner

## 0.131.0

### Minor Changes

- [#12431](https://github.com/stella/stella/pull/12431) [`71c028c`](https://github.com/stella/stella/commit/71c028cce1e51449b40362455972b3134b5e5d2b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InputOTP` requires an `aria-label`, so every one-time code input has a name.

### Patch Changes

- [#12424](https://github.com/stella/stella/pull/12424) [`3d920f8`](https://github.com/stella/stella/commit/3d920f84cad3f20db088111deafe0db98f6580e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A tooltip stays closed when the menu, popover or dialog its trigger opened hands the focus back, so the next Escape goes to the page. Hovering the trigger or tabbing to it still opens the tooltip.

## 0.130.0

### Minor Changes

- [#12404](https://github.com/stella/stella/pull/12404) [`c332cb9`](https://github.com/stella/stella/commit/c332cb947aa4cf87b115c91d54d1e12d221e4c04) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DialogPopup`, `AlertDialogPopup`, `SheetPopup` and `CommandDialogPopup` report an error when they open without a name: a title component inside, or an `aria-label`. `DialogTitle` takes `size="sm"` for a dialog whose form starts right under its title.

## 0.129.0

### Minor Changes

- [#12362](https://github.com/stella/stella/pull/12362) [`2f85b53`](https://github.com/stella/stella/commit/2f85b5313c86ea7ab9756bc6ce20b3b45e91a2da) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `FlutedGlass` draws the brand's glass by itself, without `darkSrc` and `lightSrc`, and `fluted-glass-artwork` exports the same drawing as SVG for pages and images outside React.

- [#12328](https://github.com/stella/stella/pull/12328) [`a89bc45`](https://github.com/stella/stella/commit/a89bc454da9af2a899e5d85a6a89c2f8730cfeb3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `fluted-glass`, `step-progress` and `sidebar-preview-frame`, the parts a setup screen is built from, and a `text` variant of the select trigger: the current value as a row's quiet second line that opens the list.

- [#12385](https://github.com/stella/stella/pull/12385) [`640b441`](https://github.com/stella/stella/commit/640b441f062b46d26ea93c81b82d68047e9a6f3d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `BrandOpening` shows the brand's glass, its logo and one sentence before the first step of an app or an add-in, and leaves by itself.

- [#12339](https://github.com/stella/stella/pull/12339) [`b5f3b0c`](https://github.com/stella/stella/commit/b5f3b0cee24231249ccac67cff93dc62c63c373d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DestructiveConfirm` asks once before one item is deleted. It runs the action
  once, stays open while it is pending, and shows a failure in the dialog.

### Patch Changes

- [#12380](https://github.com/stella/stella/pull/12380) [`114a08c`](https://github.com/stella/stella/commit/114a08c3f2f11c4bf59ae68da0dcdd8bc0481206) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the ellipsis and the end of a middle-truncated name visible at any width

## 0.128.0

### Minor Changes

- [#12323](https://github.com/stella/stella/pull/12323) [`64dc56b`](https://github.com/stella/stella/commit/64dc56b7b60edffc5f915024190ba3120cdd949e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SplitButton` takes `surface="hosted"` for a menu its caller places and closes, and `primaryTooltip` for an action whose visible text alone would surprise. `variant="ghost"` draws it as one of the ghost buttons of a bar, without an outline of its own.

## 0.127.0

### Minor Changes

- [#12249](https://github.com/stella/stella/pull/12249) [`bd8d142`](https://github.com/stella/stella/commit/bd8d14230014c493bda889e1cc14e64ca302fdb1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A closing menu leaves the focus in a field that took it meanwhile, also when its `finalFocus` names another element. Add `isEditableEventTarget` at `@stll/ui/editable-target`.

- [#12248](https://github.com/stella/stella/pull/12248) [`52d036a`](https://github.com/stella/stella/commit/52d036a09d300a1ba37ead58343f24fa71af5a90) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Button` takes `focusRing="container"` for a target whose container shows its focus.

- [#12263](https://github.com/stella/stella/pull/12263) [`1a00bd9`](https://github.com/stella/stella/commit/1a00bd9f963a2ecb489b656e6c3a796d82a14654) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ReviewOutOfDateNotice` takes a `secondaryAction` that stands before its main action.

- [#12263](https://github.com/stella/stella/pull/12263) [`1a00bd9`](https://github.com/stella/stella/commit/1a00bd9f963a2ecb489b656e6c3a796d82a14654) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `EntityActionsButton` takes `size="sm"` to stand as high as the small buttons beside it.

- [#12244](https://github.com/stella/stella/pull/12244) [`0d72184`](https://github.com/stella/stella/commit/0d7218489cd404e6399923203bbecc5bed27071d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark the chosen `choice-card` label with a two-pixel blue border from the new `--choice-border` token, and ring the card while its control has keyboard focus.

## 0.126.0

### Minor Changes

- [#12149](https://github.com/stella/stella/pull/12149) [`dd42370`](https://github.com/stella/stella/commit/dd4237017bbae9d13f3563da8e184202ed9f436c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ComboboxInput` selects the text of a chosen value when a single-select field gets focus, so typing replaces the choice.

## 0.125.2

### Patch Changes

- [#12167](https://github.com/stella/stella/pull/12167) [`fb27972`](https://github.com/stella/stella/commit/fb2797272cbe0b3056a998e70c9a3ec50961cb6d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the arrow and text tool icons.

## 0.125.1

### Patch Changes

- [#12028](https://github.com/stella/stella/pull/12028) [`f6527a1`](https://github.com/stella/stella/commit/f6527a13f9c13a114f9f297cadb886a83bbfeeed) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `lucide-react` to `1.93.0`.

## 0.125.0

### Minor Changes

- [#12120](https://github.com/stella/stella/pull/12120) [`5dded1a`](https://github.com/stella/stella/commit/5dded1a20594eaab95ad63eee2273f665ea36951) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SkillIcon` draws a graduation cap, separate from the case-law book. `@stll/ui/icons` no longer exports the plain `GraduationCapIcon` and `BookOpenCheckIcon`; use `SkillIcon`.

## 0.124.7

### Patch Changes

- [#12084](https://github.com/stella/stella/pull/12084) [`f0923fc`](https://github.com/stella/stella/commit/f0923fc874f4d8dab9cd47dc694cbcb0f7e55e70) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Open an empty date picker at the nearest calendar boundary when today falls outside the allowed range. Keep keyboard focus on the same day.

## 0.124.6

### Patch Changes

- [#11930](https://github.com/stella/stella/pull/11930) [`0dddcf5`](https://github.com/stella/stella/commit/0dddcf53dcfa86de14f0aea7669f355abf361ff0) Thanks [@dependabot](https://github.com/apps/dependabot)! - Refresh Lucide icons, drag autoscroll, and chat link parsing dependencies.

## 0.124.5

### Patch Changes

- [#11849](https://github.com/stella/stella/pull/11849) [`d170022`](https://github.com/stella/stella/commit/d170022e35eed739c2329e67382d6850796e2490) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve decimal padding and CLI example lengths while avoiding unnecessary allocations when measuring textarea placeholders.

## 0.124.4

### Patch Changes

- [#11720](https://github.com/stella/stella/pull/11720) [`2aad2bb`](https://github.com/stella/stella/commit/2aad2bb6cf7c9672904677c34ae0995e43490265) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the global PDF.js text layer and measurement canvas styles now that the viewer manages text layout directly.

## 0.124.3

### Patch Changes

- [#11860](https://github.com/stella/stella/pull/11860) [`157300f`](https://github.com/stella/stella/commit/157300fd7dbdbc9e89fdb454fe4d9326ab606bd0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Grouped search fields keep the search icon clear of the reset button when the query direction changes.

## 0.124.2

### Patch Changes

- [#11725](https://github.com/stella/stella/pull/11725) [`c28a4f0`](https://github.com/stella/stella/commit/c28a4f067429c28194b718def0f480ac9b369f2a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh fuzzy search, DOCX processing, link detection and icon dependencies. The UI packages now require @atlaskit/pragmatic-drag-and-drop 4.0.1 or later within version 4.

## 0.124.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.124.0

### Minor Changes

- [#11641](https://github.com/stella/stella/pull/11641) [`52f2ea8`](https://github.com/stella/stella/commit/52f2ea8d2efd5209055d3e49955dac263f42713d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose DialogPopupSurface for dialogs that already supply a portal and backdrop.

- [#11656](https://github.com/stella/stella/pull/11656) [`c0a6c8f`](https://github.com/stella/stella/commit/c0a6c8fdb9e0c79c9e611c5ae083920ae4b6f186) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `useKeyedState` setters stay stable for one continuous visit to a key. Changing the key creates a new setter and retires earlier setters, even when returning to the same key. Include the setter in subscription dependencies so listeners follow key changes. Pass `[key, stableRef]` to reset when either the record or its resource reference changes.

## 0.123.0

### Minor Changes

- [`0f4b9ab`](https://github.com/stella/stella/commit/0f4b9ab16bc7e2e439f369d1fa8b129280f2aa8b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace the `input-otp` dependency in `@stll/ui/input-otp` with an internal accessible implementation, and remove the unused `@dnd-kit`-based sortable kanban helpers (`KanbanSortableBoard`, `useKanbanSortable`, `useKanbanSortableSensors`, `useKanbanDropTarget`, `getKanbanHorizontalEdge`, and the `sortable` prop on `KanbanVirtualCell`) in favor of the Pragmatic Drag and Drop helpers (`registerKanbanCardDrag`, `registerKanbanBoardAutoScroll`).

## 0.122.0

### Minor Changes

- [#11599](https://github.com/stella/stella/pull/11599) [`d8a0864`](https://github.com/stella/stella/commit/d8a0864df63f12f1a86cae01eb4e73408519b372) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an optional `submitting` prop to `DialogFormState` to keep guarded dialogs open until their form submission settles.

- [#11596](https://github.com/stella/stella/pull/11596) [`fa7eb50`](https://github.com/stella/stella/commit/fa7eb5011643dd0117d4362038a11367e7264d1d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Inline class joining (`cx`/`cn`) and variant composition (`cva`/`VariantProps`), dropping `clsx` and `class-variance-authority`, and export `useDebouncedCallback` and `useDebouncedValue` from `@stll/ui/effects`.

## 0.121.0

### Minor Changes

- [#11478](https://github.com/stella/stella/pull/11478) [`333b930`](https://github.com/stella/stella/commit/333b930fb4044d8ac9c49c16648ce66c1da384d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ReviewCommentNote` and `ReviewCommentActions` for comments on selected text. Use `COMMENT_MARK` to draw the same dotted underline on text and editor overlays.

## 0.120.0

### Minor Changes

- [#11481](https://github.com/stella/stella/pull/11481) [`26961a7`](https://github.com/stella/stella/commit/26961a758f775335a585179418f8f6c7215b2b0b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `SKELETON_ROW_KEYS` from `@stll/ui/skeleton` so loading lists can use the same stable row keys as table placeholders.

## 0.119.0

### Minor Changes

- [#11375](https://github.com/stella/stella/pull/11375) [`45c8262`](https://github.com/stella/stella/commit/45c8262573c7f2dc03d55136abb6fe42551013d8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let an item row carry a labelled selection checkbox for sections that act on several rows at once, and draw no empty surface for a rows section that has no rows yet.

- [#11347](https://github.com/stella/stella/pull/11347) [`1734570`](https://github.com/stella/stella/commit/1734570af8b153cf54dc0251af6f49ac69094bd6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Move the notification bell trigger and history panel into the design system. Keep row rendering and read actions in the application and distinguish filtered pages, exhausted history and retryable failures.

- [#11283](https://github.com/stella/stella/pull/11283) [`1193c4e`](https://github.com/stella/stella/commit/1193c4e222904e950f235e2a8ece7ca067b2aa7b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `useObservedPixels` to `@stll/ui/effects-dom`: a measured rectangle keeps its last value until one differs by a whole CSS pixel. `useElementSize` uses it.

- [#11394](https://github.com/stella/stella/pull/11394) [`f817485`](https://github.com/stella/stella/commit/f817485cfefb37907648c66bf37c4b736bf5aebf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add inline text fields, selectable items, link actions and brand marks to grouped rows. Export loading layouts from `@stll/ui/rows-shell`.

- [#11212](https://github.com/stella/stella/pull/11212) [`d0af980`](https://github.com/stella/stella/commit/d0af9803e944dec693263adb1134a84fb362e12e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Organization settings report `notificationDetailsHidden`: whether notification emails and push alerts leave out the item's name and who caused it. `@stll/ui` rows gain `RowsGrid` and `GridRow`, a section whose rows each turn on one box per column.

- [#11320](https://github.com/stella/stella/pull/11320) [`a2a4e21`](https://github.com/stella/stella/commit/a2a4e218444690723b88319d927aa4b4153c7868) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace the unconditional exports at `@stll/ui/brand-icons` and `@stll/ui/components/brand-icons` with default and React Native renderers. Both include Apple, Google and Microsoft sign-in icons. The default renderer retains the existing web icons and adds Okta.

### Patch Changes

- [#11322](https://github.com/stella/stella/pull/11322) [`39139b2`](https://github.com/stella/stella/commit/39139b2d29a5d0554cc8fab90e5ede40b501b6e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show a focus ring when navigating to the color picker's hex field with the keyboard.

- [#11370](https://github.com/stella/stella/pull/11370) [`c7de3f3`](https://github.com/stella/stella/commit/c7de3f399caad0b9b70df0842d60dd869ae3d8f9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align sortable headings with their column values in both reading directions, including while rows load.

- [#11238](https://github.com/stella/stella/pull/11238) [`e9ed15a`](https://github.com/stella/stella/commit/e9ed15aaacf405afe30da08ce4c58c2104614fe4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep a calendar time at the end of a day that ends between two slots in place when it snaps again, and match a French establishment by exactly the SIRET that was queried.

## 0.118.0

### Minor Changes

- [#11180](https://github.com/stella/stella/pull/11180) [`578826e`](https://github.com/stella/stella/commit/578826ede799caf9fe7d420ac792a0b20c888996) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/rows`: grouped item rows with media, a trailing value and actions, sections with a count and a header action, an inline panel and an empty state. Export `AppWindowIcon`.

## 0.117.1

### Patch Changes

- [#11139](https://github.com/stella/stella/pull/11139) [`ec2c170`](https://github.com/stella/stella/commit/ec2c1706a697b4e56c6f381de27f802f9b9ce541) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align compact command search icons and spacing with command results. Position preview cards on the popup layer above floating controls.

- [#11124](https://github.com/stella/stella/pull/11124) [`ce1149a`](https://github.com/stella/stella/commit/ce1149ad1124949b0141aae782ca0e084eb3c5ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `valibot` to `1.6.0`, `lucide-react` to `1.89.0` and `use-intl` to `4.16.1`.

## 0.117.0

### Minor Changes

- [#11097](https://github.com/stella/stella/pull/11097) [`a5a080a`](https://github.com/stella/stella/commit/a5a080a0fe1555e12477b0327f56b3e4954c52ff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `DocumentRailReference` for two-line case and statute numbers.

## 0.116.0

### Minor Changes

- [#11041](https://github.com/stella/stella/pull/11041) [`95f7cab`](https://github.com/stella/stella/commit/95f7cab30cef64d8fe84130ca9d0560295cadd05) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `@stll/ui/matter-option-label` and `@stll/ui/matter-picker-popover` for rendering aligned matter option rows and searchable matter pickers across apps.

## 0.115.1

### Patch Changes

- [#10862](https://github.com/stella/stella/pull/10862) [`725c52a`](https://github.com/stella/stella/commit/725c52ac630928e36a3e3c5e7e5a6c84a2ded8b3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Index Kanban board matrix columns and lanes by value once instead of rescanning axes per row.

## 0.115.0

### Minor Changes

- [#10943](https://github.com/stella/stella/pull/10943) [`d8f44b9`](https://github.com/stella/stella/commit/d8f44b9dab4ce09f6b76303890c0b205dd5c0fcc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `@stll/ui/dialog-context` (`DialogProvider`, `useDialogLabels`, `DialogLabels`) and `@stll/ui/sidebar-sizing` (`SIDEBAR_WIDTH_PX`, `SIDEBAR_WIDTH_ICON_PX`) as lightweight leaf entrypoints so consumers can read dialog label context and sidebar width constants without importing `@base-ui/react/dialog` or the full sidebar implementation.

## 0.114.0

### Minor Changes

- [#10914](https://github.com/stella/stella/pull/10914) [`cbf1810`](https://github.com/stella/stella/commit/cbf18106cd67c5e00f4905b4f583b41527dcd784) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `KANBAN_CARD_DRAG_MIME`, exported from `@stll/ui` and `@stll/ui/kanban`, is renamed `KANBAN_CARD_DRAG_MIME_TYPE`, matching the `*_MIME_TYPE` naming of every other MIME type constant.

## 0.113.0

### Minor Changes

- [#10784](https://github.com/stella/stella/pull/10784) [`3c3ec7c`](https://github.com/stella/stella/commit/3c3ec7c3f60857ca2787ce2be500e21048a64e66) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Badge` takes `tone="media"` for a label drawn on a picture (a file's format on its preview): opaque, so the image behind never shows through. `BadgeTone` gains `"media"`. A `Button` with `focusRing="inside"` now draws its ring as an inset outline, which paints above the button's content, so an image filling the button no longer hides it.

## 0.112.0

### Minor Changes

- [#10785](https://github.com/stella/stella/pull/10785) [`33d1b72`](https://github.com/stella/stella/commit/33d1b723f724d4b6a3a0218b4bce737224e08ea4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TextMark` takes a `tint` variant: a lighter wash than `fill`, for words that carry something beside them (a comment), deepening when matched and ringed when active. A matched mark now also covers one under the pointer.

- [#10781](https://github.com/stella/stella/pull/10781) [`7934513`](https://github.com/stella/stella/commit/7934513c4476a389887a79815be8020b8c353585) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/action-row`: `ActionRow` sets one density (type size, control height, inset, icon size, gap) for a row of small actions and status text at every breakpoint, through `ActionRowGroup`, `ActionRowButton`, `ActionRowMeta` and `ActionRowSeparator`; `EntityActionsButton` takes the row's metrics inside one. `@stll/ui/text` gains a `meta` role for quiet labels.

## 0.111.0

### Minor Changes

- [#10681](https://github.com/stella/stella/pull/10681) [`272f707`](https://github.com/stella/stella/commit/272f707b2d6ec145cd22898567946780becda96b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - On web, `Button` takes `pressableWhenDisabled`: a disabled button with a `disabledReason` (or a tooltip) still reads as unavailable, with the reason as its tooltip and accessible description, but its pointer and key handlers run, for a control whose press is the way out of its disabled state. A loading button never takes presses.

### Patch Changes

- [#10671](https://github.com/stella/stella/pull/10671) [`b5bfe76`](https://github.com/stella/stella/commit/b5bfe76dc13c5fd798ea35bede3dde4b5a87e270) Thanks [@jan-kubica](https://github.com/jan-kubica)! - An input inside `InputGroup` is padded on every side that has no inline addon, so its text no longer sits on the border next to a lone trailing or leading addon. Search inputs keep the start padding that clears their icon. Small-size addon padding now follows the input's own size, not a small ancestor such as a small dialog.

- [#10715](https://github.com/stella/stella/pull/10715) [`47bf451`](https://github.com/stella/stella/commit/47bf451f03541c0ab4db2f3cc075c8cf8e9339da) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Size prose court badges in `em` units and align document identity badges to the text baseline.

- [#10515](https://github.com/stella/stella/pull/10515) [`9ed1ed1`](https://github.com/stella/stella/commit/9ed1ed1cb7ed92a61c8397c532ddf5a79bfdaa48) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `lucide-react` to `1.87.0`.

## 0.110.0

### Minor Changes

- [#10405](https://github.com/stella/stella/pull/10405) [`3930bd6`](https://github.com/stella/stella/commit/3930bd63a2cfaefc54df599c73e2c03bbff03761) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Label gains `variant="choice-row"`: a checkbox row at the menu list's density, the metric `Button size="row"` uses, for filter lists that sit among menu rows.

### Patch Changes

- [#10405](https://github.com/stella/stella/pull/10405) [`3930bd6`](https://github.com/stella/stella/commit/3930bd63a2cfaefc54df599c73e2c03bbff03761) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ButtonTextRun` no longer presses when the reader drags over its words to select them; a click without a drag and a key press still do.

## 0.109.0

### Minor Changes

- [#10387](https://github.com/stella/stella/pull/10387) [`4e48d6f`](https://github.com/stella/stella/commit/4e48d6faec24f8bcfab799ccc68095fff0161a62) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` no longer exports `SearchXIcon`, which nothing draws any more.

- [#10480](https://github.com/stella/stella/pull/10480) [`1610020`](https://github.com/stella/stella/commit/1610020f111023d09173ee8f5e06aa3c7c928ddd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `getLocaleWeekInfo` returns its own `LocaleWeekInfo` type (`firstDay` and `weekend`) instead of `Intl.WeekInfo`, and reads the locale API only when it exists.

### Patch Changes

- [#10384](https://github.com/stella/stella/pull/10384) [`5d60de5`](https://github.com/stella/stella/commit/5d60de5b4b52ee7f9d5fb09f2dc349688fa3adff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Secondary text reaches 4.5:1 contrast in every palette. Text no longer uses the `foreground-subtle` or `foreground-disabled` attenuations outside disabled states, and the theme's muted text colours are adjusted where they fell short on cards, sidebars and hover surfaces (foreground-muted is 62% of the foreground by default and 78% in the light and dark Nord palettes, whose ladder is respaced; muted-foreground changes in the default dark, Flexoki and Nord palettes). A selected date-picker day outside the allowed range stays legible.

## 0.108.1

### Patch Changes

- [#10388](https://github.com/stella/stella/pull/10388) [`cb61c82`](https://github.com/stella/stella/commit/cb61c820a37a2395cea78ed28a47a0c485468bc7) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `lucide-react` to `1.86.0`.
  Update `tailwind-merge` to `^3.7.3`.
  Update `tldts` to `7.6.4`.

## 0.108.0

### Minor Changes

- [#10403](https://github.com/stella/stella/pull/10403) [`db769b3`](https://github.com/stella/stella/commit/db769b37ac9970ec543433bf0113d48b0427c396) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `EntityActionsButton` takes an optional `disabledReason`: when set, the actions trigger is disabled and states the reason.

### Patch Changes

- [#10350](https://github.com/stella/stella/pull/10350) [`91892f7`](https://github.com/stella/stella/commit/91892f7dd3bd31a794f4cfb877ec4d03d72ba2da) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Modal backdrops (dialog, alert dialog, sheet and command dialog) cover the page under iOS Safari's translucent toolbars: on iOS WebKit they are `absolute` against the body, which the theme now makes `position: relative`. A textarea's border grows with a long placeholder in WebKit, its wrapper being an inline grid rather than an inline flex box. Pressing a composer's action button or a status-row button while typing keeps the text focused, so a phone's keyboard stays up; buttons that open a menu or another popup still take the focus.

## 0.107.0

### Minor Changes

- [#10286](https://github.com/stella/stella/pull/10286) [`aa1174e`](https://github.com/stella/stella/commit/aa1174eddee2142ca82d0386fff4b56204b84a76) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Dialogs, alert dialogs, sheets, toasts, popovers, tooltips and preview cards only scale or slide in and out when the reader has not asked for reduced motion; with `prefers-reduced-motion: reduce` they fade. A swiped toast still follows the gesture. The new `@stll/ui/overlay-motion` entry exports `OVERLAY_MOTION_CLASS_NAMES`, the one source of overlay enter and exit motion classes.

## 0.106.0

### Minor Changes

- [#10269](https://github.com/stella/stella/pull/10269) [`fc9ffa9`](https://github.com/stella/stella/commit/fc9ffa90fe0a8ae70af9f1bc8dc8edbed80431b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The sign-in tint `--auth-gradient-end` follows the local time of day when the root carries `data-sky` (`dawn`, `golden` or `dusk`); without it the daytime tint shows. The new `@stll/ui/auth-sky.logic` entry exports the phases, the local hour each starts at and `authSkyPhaseAt(hour)`.

- [#10270](https://github.com/stella/stella/pull/10270) [`654ef33`](https://github.com/stella/stella/commit/654ef33a87d33db3ffe46d63ea0b1efa1df85ceb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SplitButton` takes `menuDisabledReason`: a disabled menu trigger stays focusable and shows why it cannot open, the same way a disabled primary action shows its `disabledReason`.

- [#10290](https://github.com/stella/stella/pull/10290) [`b4c47ae`](https://github.com/stella/stella/commit/b4c47ae4779457dd42d2226c3f74fc4b1106ec69) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Primitives take their accessible names from the consumer instead of fixed English text. `ComboboxInput` requires `triggerLabel` while its trigger shows and `clearLabel` with `showClear`; `ComboboxChip` requires `removeLabel`; `SheetPopup` requires `closeLabel` unless `showCloseButton={false}`; `ToastProvider` requires `closeLabel`; `Pagination` and `Breadcrumb` require `aria-label`, and `PaginationPrevious` and `PaginationNext` require `label`. `ColorPicker`, `ColorPickerContent` and `HexColorPicker` take a `labels` object in place of `moreLabel`, a shown "no color" button takes `clearLabel`, `ColorPicker` requires `presets`, and `DEFAULT_PRESETS` entries carry a `name` for the consumer to label.

### Patch Changes

- [#10284](https://github.com/stella/stella/pull/10284) [`49f0288`](https://github.com/stella/stella/commit/49f0288f9227748def5de136d3ce9b9caaff0569) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A switch-style `MenuCheckboxItem` slides its thumb toward the inline end in right-to-left locales, the same way `Switch` does, and a press stretches the thumb into the track in both directions.

- [#10191](https://github.com/stella/stella/pull/10191) [`1287a17`](https://github.com/stella/stella/commit/1287a17812c38cb920779c8e0b03eb0ef53437f5) Thanks [@dependabot](https://github.com/apps/dependabot)! - Install tldts 7.6.3, temporal-polyfill 1.0.9 and lucide-react 1.84.0.

## 0.105.0

### Minor Changes

- [#9998](https://github.com/stella/stella/pull/9998) [`1b87efd`](https://github.com/stella/stella/commit/1b87efdc44a8b9138cd2c0dd1257012de345d040) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/sideways-scroller` with the attribute that marks a box built to scroll sideways; tab strips and the subgroup kanban board carry it. A list group's header action wraps under its heading, and its controls wrap within the row, when they do not fit beside it.

### Patch Changes

- [#10149](https://github.com/stella/stella/pull/10149) [`1074ab7`](https://github.com/stella/stella/commit/1074ab73335a8bc9931f90afaafadd17521e3987) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InlineRenameInput` keeps its text at the interface's inline start whatever the text's direction, so a Latin name in a right-to-left interface stays where the title it replaces sat.

- [#10159](https://github.com/stella/stella/pull/10159) [`2836e2c`](https://github.com/stella/stella/commit/2836e2c155d11d5ecd4d780cc9fdfdab930bd54b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Depend on `@stll/docx-core` 0.52.2 and `lucide-react` 1.78.0.

- [#9782](https://github.com/stella/stella/pull/9782) [`45b674c`](https://github.com/stella/stella/commit/45b674c629061f313f5c499d9c04e222dd97f584) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Install lucide-react 1.80.0.

## 0.104.0

### Minor Changes

- [#10105](https://github.com/stella/stella/pull/10105) [`b631e5a`](https://github.com/stella/stella/commit/b631e5a49b23bfab65d5342eec5578f7814d3f89) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ContactMark` from `@stll/ui/contact-mark` draws a contact beside its name: initials on a neutral tile, a circle for a person and a rounded square for an organization, with a React Native renderer. A person is marked by first and last name with titles dropped, an organization by its first two words with the legal form dropped; a name without letters or digits shows the type's glyph.

- [#10063](https://github.com/stella/stella/pull/10063) [`0c55d1f`](https://github.com/stella/stella/commit/0c55d1fbc913e6092e77625510b661b3566044c2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Give every control one coarse-pointer touch reach, at most 2px past its box on every side, from the new `@stll/ui/touch-target` export (`TOUCH_TARGET_CLASS`, `TOUCH_TARGET_REACH_PX`), so a control's touch area never covers a neighbouring control. `BUTTON_BASE_CLASS`, `FIELD_TRIGGER_CLASS_NAME` and `KANBAN_CHROME_TOGGLE_COARSE_TARGET_CLASS` now compose it, and plain buttons draw it too. An `icon-2xs` button is drawn at 24px under a coarse pointer. `@stll/ui/tap-targets` gives browser tests `findTapCollisions` and `expectDisjointTapTargets`.

- [#10104](https://github.com/stella/stella/pull/10104) [`3f52b3b`](https://github.com/stella/stella/commit/3f52b3beda035d86398ee389195913577f206133) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `Sparkline` (`@stll/ui/sparkline`), a small line of activity over time with a light fill under it, in the muted text colour. An all-zero series draws a fainter flat line, and the time axis mirrors in right-to-left layouts.

- [#9996](https://github.com/stella/stella/pull/9996) [`6820bd6`](https://github.com/stella/stella/commit/6820bd62adbb4a2366467df443d15c75d5e0312b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `TOOLBAR_ROW_TEXT` to `@stll/ui/layout-tokens`, the one type size of the breadcrumb and the view tabs, so view tabs read at the breadcrumb's size on phones too. On phones, only the view tab that carries an action menu keeps room for it; from `sm` up every tab still does. `WorkspaceViewTabFace` takes `actionSpace` and `WorkspaceViewSwitcherFace` takes `actionMenus` in place of `reserveActionSpace`.

- [#10130](https://github.com/stella/stella/pull/10130) [`35b7dd7`](https://github.com/stella/stella/commit/35b7dd78a8980f438f2c4d89dc84a03566939e15) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `COMPOSER_TEXT_CLASS` sets the composer's text in 16px below the `sm` breakpoint, like every other field, so iOS no longer zooms the page when the composer takes focus. The composer placeholder stops at the text's end inset instead of running to the box's edge. In an iPhone browser tab, `--safe-area-bottom` is `0px`: the browser's toolbar already covers the home indicator.

### Patch Changes

- [#10102](https://github.com/stella/stella/pull/10102) [`175277c`](https://github.com/stella/stella/commit/175277c116d03eb0286ad85c8c005bd1b6f307c1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship the third-party notices for the Arabic fold tables, the hex color picker and the ref composition helpers.

## 0.103.0

### Minor Changes

- [#10091](https://github.com/stella/stella/pull/10091) [`a6083d7`](https://github.com/stella/stella/commit/a6083d7eae73d29131c943d587c467d11eedc8cf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tabs take `size="sm"` for compact rows, and the compact search field now matches the height of the row it sits in. List lines align with their neighbours in right-to-left layouts.

## 0.102.0

### Minor Changes

- [#10028](https://github.com/stella/stella/pull/10028) [`4c073a3`](https://github.com/stella/stella/commit/4c073a38c885544d116c3cfa1ed8d048117001db) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A toast's action now runs once and closes its toast, with focus moving on as it does when the toast is dismissed. A toast that reports a running job can keep itself open with `action.resultReportedInToast`, and the caller writes the action's result into the same toast. Toast options no longer take `actionProps`: pass `action: { label, onClick }`, or `action: undefined` to clear one.

## 0.101.0

### Minor Changes

- [#10019](https://github.com/stella/stella/pull/10019) [`09bac4c`](https://github.com/stella/stella/commit/09bac4ca89d724d2c741d34321b3b5ac5e1a2902) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Form` takes `layout="sections"` for a form around a dialog's or sheet's header, panel and footer (no space between them, and the body shrinks so it scrolls), and `layout="inline"` wraps onto the next line when the width runs out. `Field` takes the `layout` (`stack`, `inline`) and `density` (`default`, `snug`) that `FieldFace` already had, from the same classes, and `FormFace` in `@stll/ui/control-face` draws a pending form's box from the form's own classes. `className` on `Form` and `Field` is a string that only places them. `formVariants` is no longer exported from `@stll/ui`, `@stll/ui/form` or `@stll/ui/components/form`.

## 0.100.1

### Patch Changes

- [#10016](https://github.com/stella/stella/pull/10016) [`e1d646f`](https://github.com/stella/stella/commit/e1d646fa539801bca533b752dcdc12516e8bb8b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the landing shell's stacked column within its container when a card holds text that does not wrap.

## 0.100.0

### Minor Changes

- [#10005](https://github.com/stella/stella/pull/10005) [`759879c`](https://github.com/stella/stella/commit/759879c7f3eb2ec3e6f69ca00ccc629947914069) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `SsoIcon`, `SharedWithOrganizationIcon`, `BusinessRegistryIcon`, `SecurityIcon`, `AnonymizationIcon` and `HideIcon` to `@stll/ui/icons`. `@stll/ui/icons` no longer exports `Building2Icon`, `ShieldIcon` or `EyeOffIcon`: import the entry that names the meaning instead. The secret input's hide toggle draws `HideIcon`. A copy button's labels now sit at the inline start of their shared cell, so the copied label stays beside its check. The contacts feature preview draws the company building glyph.

## 0.99.0

### Minor Changes

- [#9958](https://github.com/stella/stella/pull/9958) [`f22e2ae`](https://github.com/stella/stella/commit/f22e2aed49bd883e1bad88a7b9e90cbfffcc1529) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Share toolbar chip styling across filter, select and sort controls. Keep the add-view control next to the last visible view tab while reserving space for it when the strip overflows.

- [#9962](https://github.com/stella/stella/pull/9962) [`01c7b7d`](https://github.com/stella/stella/commit/01c7b7d9fdb8662d5171e682b90c535c9d3f4c68) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show matters as accessible letter tiles on web and native. Pass the matter name alongside its ID and colour when rendering a specific matter with `MatterIcon`.

### Patch Changes

- [#9991](https://github.com/stella/stella/pull/9991) [`6119d04`](https://github.com/stella/stella/commit/6119d043a07862e068e3dc10d90b07a25c4aabbb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let a text field's typing surface stretch across its control instead of taking a percentage height, so the text stays centred when the control grows to its coarse-pointer height. A `size="sm"` `SearchField` keeps its compact height on narrow screens, so it sits in a toolbar row beside `xs` buttons; the default size still grows to 44px there.

## 0.98.0

### Minor Changes

- [#9983](https://github.com/stella/stella/pull/9983) [`2484058`](https://github.com/stella/stella/commit/2484058feb6395d3f318149de5abf91efa5fb047) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/orientation-gate`: `OrientationGate` asks a phone held upright to turn sideways, centred in the area it fills, with an animated rotate hint (still under reduced motion) and a button that shows the content upright anyway; `@stll/ui/orientation-gate-face` draws the same prompt for a loading view. `ViewToolbarChrome` fades an edge its controls continue past. The view switcher's tab labels, tab actions, overflow menu and add control sit on the row's centre line with the toolbar controls beside them.

- [#9985](https://github.com/stella/stella/pull/9985) [`eaf2412`](https://github.com/stella/stella/commit/eaf2412306f9be0131e74e4ba2bca976da9351bd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - On a coarse pointer, `SplitButton`'s chevron keeps the 44px touch height in a 24px column, and an icon-only primary half keeps its glyph beside the chevron. `ScrollArea` with `axis="vertical"` now locks the horizontal axis over the primitive's inline overflow style.

## 0.97.0

### Minor Changes

- [#9960](https://github.com/stella/stella/pull/9960) [`b6d8c20`](https://github.com/stella/stella/commit/b6d8c204f15953cd2bd3608cd537a376bc7e099e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support empty task names in the task command and render unnamed tasks with a localized label in the shared UI.

## 0.96.0

### Minor Changes

- [#9959](https://github.com/stella/stella/pull/9959) [`8860e10`](https://github.com/stella/stella/commit/8860e1070f98cbeebc61f1874e7691c7a6658212) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep kanban cells neutral at rest, use a compact add-card button, and show lane column counts when the cards are collapsed. Pass `uncategorizedLabel` to `buildKanbanBoardMatrix` as a function of the grouping property ID.

### Patch Changes

- [#9980](https://github.com/stella/stella/pull/9980) [`bc62905`](https://github.com/stella/stella/commit/bc6290522e4a7da6a56d5d8a6adf4681a7a8e798) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep empty kanban cells without an add action transparent at rest while preserving their drop area and drag-over feedback.

## 0.95.0

### Minor Changes

- [#9939](https://github.com/stella/stella/pull/9939) [`83ddfa0`](https://github.com/stella/stella/commit/83ddfa02f137a1851f0180821ae0a9d112a4ec6c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ChoiceFace` draws one row of a list of choices as `Label`'s `choice` variant does, for a pending list whose options wait on data.

## 0.94.0

### Minor Changes

- [#9870](https://github.com/stella/stella/pull/9870) [`b29734c`](https://github.com/stella/stella/commit/b29734c175cbeb8023585d1899df5ee06184f75d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ListItem` takes `layout="wrap"` for a row with several actions: when the text and the actions do not fit side by side, the actions move under the text and wrap among themselves.

### Patch Changes

- [#9934](https://github.com/stella/stella/pull/9934) [`e443f07`](https://github.com/stella/stella/commit/e443f07f19341a79c9bc1a472498657ccae886b2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Textarea` with `maxRows` now also keeps the lines its placeholder is written on as its minimum height (never more than `maxRows`), so a placeholder with more lines than `rows` stays inside the field.

## 0.93.1

### Patch Changes

- [#9663](https://github.com/stella/stella/pull/9663) [`ccec094`](https://github.com/stella/stella/commit/ccec094af05d5e333ec7b6badbb7b988c0564562) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Textarea` with `maxRows` now keeps `rows` lines as its minimum height (never more than `maxRows`), so an empty field that grows with its content shows its whole placeholder.

## 0.93.0

### Minor Changes

- [#9845](https://github.com/stella/stella/pull/9845) [`f1737ec`](https://github.com/stella/stella/commit/f1737ec93e2e707379cfd2724c781b6cb159e787) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `overlap-stack` (with `overlap-stack-<n>`) lays out overlapping round items cut out of each other by a mask, so the gap holds on any surface. The outline rail's faces use it, and the outcome screen's badge is cut out of its tile and connector instead of ringed in the page colour.

## 0.92.0

### Minor Changes

- [#9800](https://github.com/stella/stella/pull/9800) [`684c8e0`](https://github.com/stella/stella/commit/684c8e0f7f5398b728ee4822ab130bc02027f37f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DateRangeFilter` takes `orientation="horizontal"` to lay the from and to bounds side by side.

### Patch Changes

- [#9791](https://github.com/stella/stella/pull/9791) [`164c5dc`](https://github.com/stella/stella/commit/164c5dcfd507aee3a45bfe4ee85299403e00eaae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Install tailwind-merge 3.7.1. `PopoverTitle` takes `size="sm"`, a small title with its own line height. `Kbd` and `DocumentIdentityBadge` drop a `leading-*` class their own size already replaced, and the court badge inside `DocumentIdentityBadge` keeps its inherited line height at the narrow size; rendering is unchanged.

## 0.91.0

### Minor Changes

- [#9568](https://github.com/stella/stella/pull/9568) [`8b35843`](https://github.com/stella/stella/commit/8b3584382e97b6a3c4c80436f849d42eb9384740) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/effects-refs` adds `useComposedRefs`: one ref callback for several refs that keeps its identity while the refs do, so React does not detach and re-attach every member on each render the way a `composeRefs(...)` call during render does.

### Patch Changes

- [#9549](https://github.com/stella/stella/pull/9549) [`3762bf8`](https://github.com/stella/stella/commit/3762bf8c0652749952f215af3e86010237338984) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `KanbanVirtualCell` measures its pinned action with `useLayoutMeasurement` instead of writing the height from its own layout effect. Rows still rest under the action from the first paint, and the reach drops to zero when the action closes the cell. No entrypoint changes.

- [#9587](https://github.com/stella/stella/pull/9587) [`2c8afcc`](https://github.com/stella/stella/commit/2c8afccef1e41d1829a69a75575615329137f564) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Components that sync with the DOM, timers or controllers (kanban boards, outline rail, copy button, color picker, facet bar, workspace shell, outcome screen, run-state mark) reach React effects through the `@stll/ui/effects` wrappers. Behaviour is unchanged.

- [#9574](https://github.com/stella/stella/pull/9574) [`98bdc5c`](https://github.com/stella/stella/commit/98bdc5c5baa038b6f1bcdfca24e38038f4bee0e5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - OutlineRail and ScrollToTop take their tick positions and visibility from the observed-value hook, measured before the first paint and again on resize and scroll.

- [#9583](https://github.com/stella/stella/pull/9583) [`7655d51`](https://github.com/stella/stella/commit/7655d51a49597eecd510b5b212ce8ab8bc88cc61) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TabsList` reaches its pre-paint work through the sanctioned effect hooks; behaviour and timing are unchanged.

## 0.90.1

### Patch Changes

- [#9551](https://github.com/stella/stella/pull/9551) [`9f5cd23`](https://github.com/stella/stella/commit/9f5cd23d8f35f2f5843895b8b19a32513d07f2c0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `useInlineOverflow`, `OutlineRail` and `DialogFormState` reach their pre-paint work through the sanctioned effect hooks; behaviour and timing are unchanged.

## 0.90.0

### Minor Changes

- [#9541](https://github.com/stella/stella/pull/9541) [`4d9d313`](https://github.com/stella/stella/commit/4d9d3134c132a0b3c005588624a0dd4096a1f358) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/effects-dom` keeps React state from the DOM without effect loops: `useObservedValue` (the primitive, with an equality guard and a breaker for layout feedback), `useLayoutMeasurement`, `useElementSize`, `useIntersecting` and a shared, reference-counted `useObjectUrl`. `@stll/ui/effects` adds `useNow`, one shared clock per interval.

- [#9493](https://github.com/stella/stella/pull/9493) [`e034ab2`](https://github.com/stella/stella/commit/e034ab28a81e2cfba784c523e00eb20ca17f3b12) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendarBlock` gains the `scheduled` kind, drawn as an outline, and `DayCalendarColumn` gains an optional `narrow` width, so planned time can be drawn beside recorded time in `@stll/ui/day-calendar`. Code that switches over every block kind needs a case for it. No entrypoint is removed.

- [#9499](https://github.com/stella/stella/pull/9499) [`f51823e`](https://github.com/stella/stella/commit/f51823ed31394c53538533189b9284af3e484cb0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ComposerFrame` (`@stll/ui/composer-frame`): the one composer box, which owns its layout. A compact composer is one bar while its text fits a line, then the text across the box over a control row once it needs a second line, and back to the bar only when the draft is empty; a large one is always text over the control row. The text grows to 320px and then scrolls in its own region, with the scroll area's edge scrollbar and fades, outside the controls and the attachments. The layout tokens (`COMPOSER_COMPACT_ROW_CLASS`, `COMPOSER_COMPACT_TEXT_CELL_CLASS`, `COMPOSER_LARGE_TEXT_WELL_CLASS`, `COMPOSER_LARGE_EDITOR_CLASS`, `COMPOSER_LARGE_ACTION_ROW_CLASS`, `COMPOSER_LEADING_GROUP_CLASS`, `COMPOSER_PLACEHOLDER_CLASS`, `COMPOSER_BOX_FOCUS_CLASS`, `COMPOSER_BOX_ANONYMIZED_CLASS`) and `ComposerPlaceholder` are no longer exported; `@stll/ui/composer` no longer re-exports `COMPOSER_BOX_CLASS`. `DOC_FLOAT_SURFACE_CLASS` moves to `@stll/ui/composer-tokens`. `Textarea`'s `composer` appearance no longer sets a height floor: the frame does.

- [#9500](https://github.com/stella/stella/pull/9500) [`2902ea2`](https://github.com/stella/stella/commit/2902ea2475ee03df9c16889783684686a56ca2f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the React Native `ComposerFrame` (`@stll/ui/composer-frame` on native) with the web frame's prop contract: one bar while the text fits a line, then the text across the box over a control row, back to the bar only when the draft is empty. Web and native share one layout state machine and one 320 cap token (`COMPOSER_TEXT_REGION_MAX_HEIGHT_CLASS`). The native `Textarea` takes `appearance="composer"`, which grows to the frame's cap and scrolls itself.

- [#9529](https://github.com/stella/stella/pull/9529) [`bc0782b`](https://github.com/stella/stella/commit/bc0782b934613f4d8f84d27eb8830f9de8780ed9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The sanctioned React effect hooks are exported from `@stll/ui/effects`: `useMountEffect`, `useExternalSyncEffect`, `useLayoutSyncEffect` and `useMountLayoutEffect` for syncing with systems outside React, `useLatest` and `useLatestCallback` for reading the latest committed value or callback (`useLatestCallback` keeps one identity whether or not the React Compiler runs), `useIsMounted` and `useHasMounted` for mount state, and `useKeyedState` for local state that starts over when a key changes. `@stll/ui/use-latest` now resolves to the same module.

- [#9475](https://github.com/stella/stella/pull/9475) [`be9916a`](https://github.com/stella/stella/commit/be9916ac9072029fc77096077be4ce01d7ee0ef3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendarBlock` gains the `unrecorded` kind, drawn hatched, for time that should have been recorded and was not. Code that switches over every block kind needs a case for it. No entrypoint is removed.

- [#9443](https://github.com/stella/stella/pull/9443) [`b135cba`](https://github.com/stella/stella/commit/b135cbac718fc41005de7c88cb91878ac588f747) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `MenuRadioItem` takes `appearance="segment"`, which lays a group's choices out as one segmented control: the chosen one is raised and no check mark is drawn.

### Patch Changes

- [#9434](https://github.com/stella/stella/pull/9434) [`e335127`](https://github.com/stella/stella/commit/e335127269927db46c6035451c66d782ef3af5bc) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - `FileAudioIcon` marks an audio file.

- [#9520](https://github.com/stella/stella/pull/9520) [`611c27e`](https://github.com/stella/stella/commit/611c27ee631640a3826786e5da7bc734d6d563df) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Switch` draws on as a green track and off as a grey track, both under a white thumb, from the new `--switch-track`, `--switch-track-checked` and `--switch-thumb` theme tokens (`bg-switch-track*`, `bg-switch-thumb`). Each track stands at least 3:1 against the page, cards and popovers in every palette. `SwitchFace` and the native `Switch` use the same tokens.

- [#9521](https://github.com/stella/stella/pull/9521) [`353fefb`](https://github.com/stella/stella/commit/353fefbfd02ba80646edff6738ad364384d0df51) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SettingsRow` starts its footer on the title's edge when the row has media, so every line of the row's text shares one start edge, and takes an optional `target`: the row then carries `data-settings-target`, can take focus from script, and is marked while `data-highlighted` is set, for a settings link that brings it into view.

- [#9535](https://github.com/stella/stella/pull/9535) [`3493d33`](https://github.com/stella/stella/commit/3493d33c38d730aaa95c8ca624b9a54fdea3d23c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `SidebarProvider`, `DetailsGrid`, `EntityActions`, the native `Sheet` and `ConditionBuilder` keep their context values stable across renders, so a re-render of the provider no longer re-renders every consumer in an app that does not use the React Compiler.

## 0.89.2

### Patch Changes

- [#9430](https://github.com/stella/stella/pull/9430) [`60de427`](https://github.com/stella/stella/commit/60de42771f3d41f9e2849c923a17075a1871c93c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LandingLayout` keeps the hero at its own height: a box that grows past the fold pushes the columns down instead of being clipped.

## 0.89.1

### Patch Changes

- [#9417](https://github.com/stella/stella/pull/9417) [`fa3daba`](https://github.com/stella/stella/commit/fa3daba452c3192e68d62bd997cfe4145fa2ca6d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ClaudeLogoIcon`, `GeminiLogoIcon` and `AntigravityLogoIcon` draw the official marks in their brand colours.

## 0.89.0

### Minor Changes

- [#9387](https://github.com/stella/stella/pull/9387) [`8560c3c`](https://github.com/stella/stella/commit/8560c3c53934377d434c41270ace8fe175f0190a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add optional `render` prop and portalled context menu to `EntityActions` so table rows can host row actions with valid `<tbody>` markup.

- [#9390](https://github.com/stella/stella/pull/9390) [`1642faf`](https://github.com/stella/stella/commit/1642faf23e5cf48f6cf3c719c9b251ac786c8d5e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `disabledReason` tooltip support to `Switch` and `SwitchField`.

## 0.88.0

### Minor Changes

- [#9187](https://github.com/stella/stella/pull/9187) [`1ab906c`](https://github.com/stella/stella/commit/1ab906cc4ad7916de5ef21284416343ea2e2810c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add P7S and XAdES document marks shared by web and native renderers.

## 0.87.0

### Minor Changes

- [#9294](https://github.com/stella/stella/pull/9294) [`1798f66`](https://github.com/stella/stella/commit/1798f6615a61ddf02e091d925269ed735bef75fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared web and native document mark for Outlook mailboxes (`.pst`).

## 0.86.0

### Minor Changes

- [#9226](https://github.com/stella/stella/pull/9226) [`b280d21`](https://github.com/stella/stella/commit/b280d21b8b6bc7149a342a08f2d78036f1099186) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export OpenAI, Claude, Gemini, and Antigravity brand icons from `@stll/ui/brand-icons`.

## 0.85.0

### Minor Changes

- [#9275](https://github.com/stella/stella/pull/9275) [`e1d953a`](https://github.com/stella/stella/commit/e1d953a644572aabd221066d6b567d05f17cbb5b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared web and native document mark for mailboxes (`.mbox`).

### Patch Changes

- [#9265](https://github.com/stella/stella/pull/9265) [`6bc0546`](https://github.com/stella/stella/commit/6bc0546997b8d2bec84322aebee4c8249415af63) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `@ag-ui/core` to `1.0.5`.
  Update `tldts` to `7.5.4`.
  Update `lucide-react` to `1.74.0`.

## 0.84.1

### Patch Changes

- [#9245](https://github.com/stella/stella/pull/9245) [`98abe28`](https://github.com/stella/stella/commit/98abe2841a69b052cdfd34cfd8e42fe5d7a53105) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep a gutter between body columns of a compact table, as its header already has.

## 0.84.0

### Minor Changes

- [#9242](https://github.com/stella/stella/pull/9242) [`06795f2`](https://github.com/stella/stella/commit/06795f299fc300e130bd3c92a749e01ecf4c0853) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared web and native document mark for ZIP archives.

## 0.83.0

### Minor Changes

- [#9240](https://github.com/stella/stella/pull/9240) [`10ef464`](https://github.com/stella/stella/commit/10ef464329c555633c59a8307bbd6bf85e22fe5a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared web and native document marks for WordPerfect, Works, Pages, Numbers, web archive and EPUB files, and export `DOCUMENT_MARK_KINDS`.

## 0.82.0

### Minor Changes

- [#9231](https://github.com/stella/stella/pull/9231) [`39eabb8`](https://github.com/stella/stella/commit/39eabb8eee2640bdda32e928239460602aefc23b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `formatFileSize` writes sizes under 1 kB with the long, plural-aware unit ("333 bytes", "333 bajtů") instead of the short English unit, which has no plural ("333 byte"). Larger sizes keep the short units.

  The `format` argument now receives `unitDisplay: "long"` for bytes, so a formatter passed in must accept `"long" | "short"`.

## 0.81.1

### Patch Changes

- [#9232](https://github.com/stella/stella/pull/9232) [`76bd78b`](https://github.com/stella/stella/commit/76bd78b75de4b4179f90bc3a89d4187ead4bd174) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Count which inline-overflow items fit in the same commit that renders the row, so the first paint never shows items past its edge.

## 0.81.0

### Minor Changes

- [#9186](https://github.com/stella/stella/pull/9186) [`9db6ee1`](https://github.com/stella/stella/commit/9db6ee1cbde7b4e6b85210e46bf93c705034e64b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Give P7M, ASiC-E, ASiC-S, BDOC, UYAP and OFD files document marks of their own, each the format's page in its colour with its tag.

- [#9193](https://github.com/stella/stella/pull/9193) [`94387e7`](https://github.com/stella/stella/commit/94387e7ca464e5f26cf95913f20b0a4a503b79b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/inline-overflow` holds the policy that decides which items of a single-line row fit and which move into a trailing "show more" menu (`resolveInlineOverflow`, `splitInlineOverflow`), and `@stll/ui/use-inline-overflow` measures a row for it. `InspectorFacetBar` runs on them. `WorkspaceViewSwitcher` takes a required `overflowLabel` and moves the views that do not fit into a menu after the tabs, keeping the active or renamed view on screen, instead of scrolling the tabs; the strip's add control no longer draws a divider.

- [#9185](https://github.com/stella/stella/pull/9185) [`7192259`](https://github.com/stella/stella/commit/7192259afbb8e3e3ffbbb906b9be3129e1ab3882) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared document marks for Hungarian e-akta dossiers and Slovak ZEPf containers.

- [#9202](https://github.com/stella/stella/pull/9202) [`f55e84a`](https://github.com/stella/stella/commit/f55e84a17a4847c2d6722799990f5932fdd7b004) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add document marks for Slovak XAdES_ZEP envelopes and Hungarian e-akta delivery receipts.

- [#9157](https://github.com/stella/stella/pull/9157) [`62c29aa`](https://github.com/stella/stella/commit/62c29aa31dfa732c9962227ae90b54ccb4bddbd6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendarColumn` gains a `pending` variant that shimmers at known ranges and takes no selection; a one-line block shows its caption whole or not at all. `MATTER_SWATCHES` no longer includes `--option-red`, so a matter without a stored colour is never drawn in the error colour.

- [#9189](https://github.com/stella/stella/pull/9189) [`b0f575f`](https://github.com/stella/stella/commit/b0f575f1ef2b403299e222e2dc21293b916785c7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared web and native document marks for structured invoice and XML files.

## 0.80.1

### Patch Changes

- [#9117](https://github.com/stella/stella/pull/9117) [`ecc187e`](https://github.com/stella/stella/commit/ecc187e85fe3cd60d2ba579af7ecbbfa41185102) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the smartphone and tablet icons, which name a signed-in device's kind.

## 0.80.0

### Minor Changes

- [#9081](https://github.com/stella/stella/pull/9081) [`d357728`](https://github.com/stella/stella/commit/d357728224fb93f2fda81a1fb619a2f6f7fe5557) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Buttons expose the disabled reason as an accessible description and retain keyboard focus when it changes. A disabled inline text run requires a reason. File, search, and secret inputs accept a localized `disabledReason` for their action buttons. Split buttons use `primaryDisabledReason` for their primary action. Review controls use `disabledReason`, `applyingReason`, or `actionDisabledReason` to explain pending and restricted decisions.

  Condition builder labels now include `noFields` and `groupFull` to explain why a condition or group cannot be added.

## 0.79.0

### Minor Changes

- [#9091](https://github.com/stella/stella/pull/9091) [`2d31b6d`](https://github.com/stella/stella/commit/2d31b6d446bf6c1a38c09d27d0b56456dcbed015) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/settings` holds the pieces settings pages are composed from: `SettingsSection` (a title, one quiet line and an optional trailing action over one list surface), `SettingsRow` (an optional media tile, a title, one secondary line and a trailing control; `interaction="label"` makes the row's text the label of its switch or checkbox), `SettingsPanel` (a form or other content on the same surface) and `settingsRowIds`. It imports no Base UI, so a pending view can draw it. `ListGroupTitle` takes `tone="destructive"`, and `ListGroupAction` and `ListItemMedia` move to `@stll/ui/list-shell`; `@stll/ui/list` still exports both.

## 0.78.0

### Minor Changes

- [#9097](https://github.com/stella/stella/pull/9097) [`b6194a7`](https://github.com/stella/stella/commit/b6194a73bae3624e7afb0f8a6b21ac9facdb97f8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `inspectorPaneWidthCss`, the docked inspector pane's width rule as CSS for a frame drawn before the viewport is known.

## 0.77.1

### Patch Changes

- [#9071](https://github.com/stella/stella/pull/9071) [`d35cd3c`](https://github.com/stella/stella/commit/d35cd3ce9faba8a766dfd58b1e71681838cc10b0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The composer status row declares the `composer-status` container, so controls in it can compact by the row's width, and its end slot can shrink instead of overflowing.

## 0.77.0

### Minor Changes

- [#9011](https://github.com/stella/stella/pull/9011) [`ebe8ae8`](https://github.com/stella/stella/commit/ebe8ae88a7847490bc6d40153ab3a80a97cebc4e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose lightweight horizontal detail rows and a callback outcome layout for pages that reserve their content before account data or tab actions are available.

- [#8989](https://github.com/stella/stella/pull/8989) [`be836e0`](https://github.com/stella/stella/commit/be836e098b22eb7fc70661f150c0dfc11c6a3220) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow table skeleton columns to share responsive cell classes and render custom placeholders. Table and list skeleton bars now use inline markup inside phrasing elements.

- [#9079](https://github.com/stella/stella/pull/9079) [`e7a4e0c`](https://github.com/stella/stella/commit/e7a4e0c73395c7481f051aefb03a2306bbf1f5ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Button` takes a `disabledReason`: while the button is disabled it becomes the tooltip and the button stays hoverable and focusable, so a disabled control can say why it cannot act.

- [#9028](https://github.com/stella/stella/pull/9028) [`10a2406`](https://github.com/stella/stella/commit/10a2406e96662f08eb556a0155676732d511cdfc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ButtonFace` draws every button size, the menu row (`size="row"`) included, so a loading view can draw a sidebar's filter rows where the buttons will land. `BUTTON_SIZE_CLASS_NAMES` holds every size's metrics.

- [#9014](https://github.com/stella/stella/pull/9014) [`c3b4e95`](https://github.com/stella/stella/commit/c3b4e95a62d63062c0013dc3d8c8fbb79c6d3cbf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `FieldFace` and `FieldDescriptionFace` to the control faces, drawn from the same classes as `Field` and `FieldDescription`.

- [#9017](https://github.com/stella/stella/pull/9017) [`25a0c38`](https://github.com/stella/stella/commit/25a0c386561c724d1c7cc0100c7a0a08c2e39b24) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the width every kanban board column takes (`KANBAN_COLUMN_WIDTH_CLASS`) from `@stll/ui/kanban-column-header-shell`, so a loading view can lay its column headers out where the board will. `WorkspaceViewSwitcherFace` takes an optional `renderName` for a tab name the caller draws itself.

- [#9005](https://github.com/stella/stella/pull/9005) [`47c898e`](https://github.com/stella/stella/commit/47c898e35450bb16260efaef0bf1144cd59a355d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose a kanban board's card frame, column header row and column grouping through their own entry points (`@stll/ui/kanban-card-shell`, `@stll/ui/kanban-column-header-shell` and `@stll/ui/kanban-grouping`), so a loading view can lay out a board's columns without the board.

- [#8948](https://github.com/stella/stella/pull/8948) [`846c016`](https://github.com/stella/stella/commit/846c016a47690b5c6c88db2f78881aa68758668a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared document mark for ASiC-E and ASiC-S files.

- [#8943](https://github.com/stella/stella/pull/8943) [`036acf9`](https://github.com/stella/stella/commit/036acf965aae01184cee165c28dd8d7c0a4443b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a P7M document mark shared by web and native renderers.

- [#8966](https://github.com/stella/stella/pull/8966) [`6d0d7f7`](https://github.com/stella/stella/commit/6d0d7f79e8792da0ef60232ce75cf98b6ee204b0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared web and native document marks for UYAP and OFD files.

- [#9005](https://github.com/stella/stella/pull/9005) [`47c898e`](https://github.com/stella/stella/commit/47c898e35450bb16260efaef0bf1144cd59a355d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add loading faces for a select trigger and a segmented icon toggle to `@stll/ui/control-face`, and for the view filter button and chip to `@stll/ui/view-toolbar-shell`, each built from the same classes as the control it stands in for. Add `@stll/workspace-ui/sorts-face`, the sort chips' loading face.

### Patch Changes

- [#8997](https://github.com/stella/stella/pull/8997) [`37117f6`](https://github.com/stella/stella/commit/37117f6e007640ac3eeff769935081020d49ad74) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `tldts` to `7.5.3`.
  Update `lucide-react` to `1.73.0`.

- [#9044](https://github.com/stella/stella/pull/9044) [`4a564f6`](https://github.com/stella/stella/commit/4a564f686b8ee215910fcfa46860fb2e1f06086b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Sortable table heads no longer cut a label by the sort button's padding when the column has room for it.

## 0.76.0

### Minor Changes

- [#8956](https://github.com/stella/stella/pull/8956) [`86022ca`](https://github.com/stella/stella/commit/86022ca85d6a2d92a262628f29d720d5a0e1eb03) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an inline skeleton for use inside text and controls. Support shared layout and size options on button and input faces, and expose the shared one-time-code group and slot face through `@stll/ui/input-otp-face`.

- [#8930](https://github.com/stella/stella/pull/8930) [`f8831e4`](https://github.com/stella/stella/commit/f8831e47629b27bdcaf4041f19b8196b6d30dab5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/control-face` draws the faces of controls for a loading view, from the classes the real controls are built from: `ButtonFace` (and `buttonFaceClassName` for a face a caller restyles), `InputFace`, `SplitButtonFace` and `FaceLabelPending`, a bar where a control's label waits on data. The button's size and variant classes move to `button-classes.ts`, which `Button` builds its variants from, and the split button's part classes are shared the same way. `@stll/ui/list-shell` holds the grouped list's group, header, title and surface with no popup, so a pending view can import it; `@stll/ui/list` re-exports them. It adds `ListItemSkeleton`, a row's placeholder at `ListItem` geometry, and `ListGroupTitlePending`. The composer tokens add `COMPOSER_STATUS_ROW_CENTERED_CLASS` and `COMPOSER_STATUS_ROW_CLASS`, which `ComposerStatusRow` renders from.

- [#8905](https://github.com/stella/stella/pull/8905) [`3d7121a`](https://github.com/stella/stella/commit/3d7121a5dfe6b34b74729dea7157b33f0a5d171a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `CourtBadge` and `DocumentIdentityBadge` take `size="prose"` for a badge inside running text: it uses the text's own face with tabular numbers instead of the monospaced face badges keep in columns.

- [#8906](https://github.com/stella/stella/pull/8906) [`b261ece`](https://github.com/stella/stella/commit/b261ece00959cc1349dec67471de4b46e2009fec) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` adds `FollowUpIcon`, the arrow that leads a suggested next question under an answer.

- [#8869](https://github.com/stella/stella/pull/8869) [`6709183`](https://github.com/stella/stella/commit/67091834bf8af1291247c7be3f5540d311167ead) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/landing-shell` holds the landing's layout and sections without the row text, so a pending view can import it cheaply; `@stll/ui/landing` re-exports it. It adds pending pieces on the landing's own geometry: `LandingRowsPending` (placeholder rows on a `LandingItemText` row's lines, optionally announced as a busy region), `LandingSectionHeadingPending` and `LandingBoxPending` (the hero box, built from the composer tokens).

- [#8958](https://github.com/stella/stella/pull/8958) [`1f24eba`](https://github.com/stella/stella/commit/1f24eba240c916800932ff33c288521f32b539e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/table-shell` for rendering table headers, cells, and skeleton rows before interactive controls mount. The existing table entry point continues to expose sortable headers and truncated cells.

- [#8960](https://github.com/stella/stella/pull/8960) [`e82f6b6`](https://github.com/stella/stella/commit/e82f6b6a289f2a9e6d01f60b5f7cacb29ce57d1c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/control-face` adds the faces a settings form's loading view needs: `FieldTriggerFace` (a select's or a field combobox's trigger), `CheckboxFace`, `SwitchFace`, `TabsFace` (a `default` tab strip) and `LabelFace` (a field's caption). Each is drawn from the classes its control renders, which move into `label-classes.ts`, `toggle-classes.ts` and `tabs-classes.ts`; `Label`, `Checkbox`, `Switch` and `Tabs` build from the same strings byte for byte. `ListGroupTitlePending` draws its bar with `InlineSkeleton`, so it may sit inside a heading or paragraph. `FrameTitle` takes `tone="destructive"` for a danger zone's title. `@stll/ui/list-shell` now holds `ListGroupDescription`, which `@stll/ui/list` re-exports.

- [#8963](https://github.com/stella/stella/pull/8963) [`c2cddf2`](https://github.com/stella/stella/commit/c2cddf2c635ac648c258913fc9c51d2d4fa9d225) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/table-shell` adds a sortable head's face for a loading view: `SortableHeadFace` (the label in the sort button's face and the arrow in its slot, with no behaviour), `TableHeadLabel`, `SortDirectionIcon`, `ariaSortOf`, `sortableHeadButtonClassName`, `HEAD_CONTENT_CLASS` and `SORT_ICON_SLOT_CLASS`. `SortableHead` in `@stll/ui/table` is built from the same pieces, so both phases share one set of classes. `InputFace` takes a `fieldClassName` for the line its placeholder sits on.

- [#8934](https://github.com/stella/stella/pull/8934) [`f6360bf`](https://github.com/stella/stella/commit/f6360bff82e3a13fcaa16dc85db2097f1300c9c9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a ZFO document mark for Czech data-box files.

- [#8892](https://github.com/stella/stella/pull/8892) [`efaf23f`](https://github.com/stella/stella/commit/efaf23fe907e7596cc676851985b4a90f9882e57) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Table` takes a `prose` density for tables of sentences read across columns (ruled columns and rows, padded cells set from the top, a quiet header in normal weight, an opaque sticky header) and a `cellText` prop (`wrap` or `single-line`) for how its cells set long text. `@stll/ui/icons` exports `ChartColumnIcon`, `ChartLineIcon`, `ChartNoAxesColumnIcon`, `ChartPieIcon` and `ChartScatterIcon`.

- [#8963](https://github.com/stella/stella/pull/8963) [`c2cddf2`](https://github.com/stella/stella/commit/c2cddf2c635ac648c258913fc9c51d2d4fa9d225) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Light modules for loading views drawn before the page mounts. `@stll/ui/truncated-text-face` holds `TruncatedTextFace` and the line classes `TruncatedText` is built from, with no tooltip or popover. `@stll/ui/view-toolbar-shell` holds `ViewChromeBar` and `ViewToolbarChrome`, which `@stll/ui/view-toolbar` re-exports. `@stll/workspace-ui/view-strip` holds the view strip, its tab face and `WorkspaceViewSwitcherFace`, whose tab names are now faces with no hint; `@stll/workspace-ui/view-switcher-face` re-exports them beside `WorkspaceViewTabName`. A strip's `direction` is optional and follows the document when left out.

### Patch Changes

- [#8880](https://github.com/stella/stella/pull/8880) [`1f4ee37`](https://github.com/stella/stella/commit/1f4ee37011a600e45f2c4b4204ac25688e5a372f) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `tldts` to `7.5.2`.
  Update `lucide-react` to `1.72.0`.
  Update `use-intl` to `4.15.1`.

## 0.75.0

### Minor Changes

- [#5749](https://github.com/stella/stella/pull/5749) [`9083d12`](https://github.com/stella/stella/commit/9083d12e2b853c009066c81117fea294e3b548dc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Move inspector width persistence to the host application. Supply `initialWidth` for the server snapshot and `onWidthChange` to persist completed resizes; the hook no longer accepts `storageKey` or reads browser storage. Remove the browser-storage width helpers.

  Expose `@stll/ui/pane-width` for width constants and calculations without importing inspector components.

- [#8891](https://github.com/stella/stella/pull/8891) [`9e0fd52`](https://github.com/stella/stella/commit/9e0fd526ef113a0ccf90546b8ef92ea5fff36318) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TooltipPopup` takes an `anchor`, so a wide trigger can place its popup beside the part it explains. `List` draws its hairline between rows wrapped in `EntityActions` too.

- [#7420](https://github.com/stella/stella/pull/7420) [`0dad4da`](https://github.com/stella/stella/commit/0dad4da417b4a99c6141363e2c05a757a314fb72) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add React Native renderers beside the web components a phone needs: `Button`, `Text` (new, a role-based text primitive on both platforms), `Loader`, `Input`, `Textarea`, `Switch`, `Sheet`, `Separator`, `MatterIcon` and `StellaWordmarkLatin`. Each export resolves to its native renderer under the `react-native` condition and to the web renderer everywhere else, and both read one shared contract (`<component>.shared.ts`: props, variant tokens, sizes). React Native, uniwind, react-native-svg and lucide-react-native are optional peer dependencies that only the native renderers import.

  `@stll/ui/components/stella-mark` now resolves to a native `StellaMark` under the `react-native` condition as well; the web export is unchanged.

- [#8846](https://github.com/stella/stella/pull/8846) [`e8aa798`](https://github.com/stella/stella/commit/e8aa7988f19952963102e45c4a95af1005045437) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `WorkspaceShell` takes an optional `skipToContentLabel`. When set, the shell renders a visually hidden skip link as its first tab stop that moves focus to the main region. `WorkspaceFrame` passes it through in the `host-responsive` composition.

### Patch Changes

- [#8618](https://github.com/stella/stella/pull/8618) [`e229034`](https://github.com/stella/stella/commit/e22903462cf3734c29b0a97f2f48dc3023e758c8) Thanks [@dependabot](https://github.com/apps/dependabot)! - Ship with the refreshed catalog dependencies: lucide-react 1.71.0 for `@stll/ui` and use-intl 4.14.10 for `@stll/workspace-ui`.

- [#8870](https://github.com/stella/stella/pull/8870) [`54d4095`](https://github.com/stella/stella/commit/54d409572d79298687864e424ed8dd555ea075e2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` exports `AccessibilityIcon`.

- [#8893](https://github.com/stella/stella/pull/8893) [`7c534ed`](https://github.com/stella/stella/commit/7c534ed29c09e58efc43fcb3d985941eb52e12b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TableChart` draws the bars of several series side by side in one group per category, labelling each category once.

## 0.74.0

### Minor Changes

- [#8710](https://github.com/stella/stella/pull/8710) [`d8eea73`](https://github.com/stella/stella/commit/d8eea7352a0a6cdeac6498e6231a17818e8cd2d2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a composer appearance to Textarea that shares the large composer editor typography and geometry without field chrome.

- [#8720](https://github.com/stella/stella/pull/8720) [`f6d0e9c`](https://github.com/stella/stella/commit/f6d0e9c9d9966961d52a3d8038a253193632ef2b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add HighlightedTextarea with shared highlighted text layers and native editing, synchronized scrolling, and inherited direction.

  Preserve Field label, value, disabled-state and ref ownership in Textarea and HighlightedTextarea. Keep highlighted scroll layers aligned through trailing blank lines and reserved scrollbar gutters, with a visible keyboard focus indicator.

- [#8662](https://github.com/stella/stella/pull/8662) [`b1ce389`](https://github.com/stella/stella/commit/b1ce389d73729179bd174166e78499310331479e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `OutcomeScreen` (`@stll/ui/outcome-screen`), the one screen a finished flow shows. The CLI's browser sign-in page is now rendered from it.

- [#8706](https://github.com/stella/stella/pull/8706) [`6359411`](https://github.com/stella/stella/commit/6359411768fbe352d04d63ead41386de9e70137b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `OutcomeScreen` lists what a flow connected (`details`) and can offer a command to run (`command`). The CLI's browser sign-in page names the signed-in account and organization, and a failed sign-in shows `stella auth login` to try again.

- [#8736](https://github.com/stella/stella/pull/8736) [`b9120cd`](https://github.com/stella/stella/commit/b9120cd4f32b6019e3e1db42309ac50960badf2f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a controlled cell appearance to Checkbox that owns row-label reveal, first-line alignment, and the full selection hit area while preserving the default appearance.

  Expose the shared table first-line layout contract through the table entry point so row content and selection controls derive alignment from one definition.

### Patch Changes

- [#8742](https://github.com/stella/stella/pull/8742) [`178d3f9`](https://github.com/stella/stella/commit/178d3f9f9007de5933b40fd76f8bbaaf65ad089f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let open Collapsible content, hanging controls, and focus rings extend beyond the panel. Use an opacity-only opening reveal with immediate layout changes and closing, preserving hidden-until-found and reduced-motion behavior.

## 0.73.0

### Minor Changes

- [#8654](https://github.com/stella/stella/pull/8654) [`501e484`](https://github.com/stella/stella/commit/501e48459f95e38d4594eff47b6daf2040380582) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `MoveToSideIcon`, the side panel with a chevron pointing into it, for sending a view into the side panel, so it no longer draws the same glyph as the panel that shows or hides the side panel.

- [#8672](https://github.com/stella/stella/pull/8672) [`64d8cfd`](https://github.com/stella/stella/commit/64d8cfd04b20823f8f8ceabb9dbd0d79bf76ee66) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add caption appearance to menu and popover triggers and an inspector-row button size with the pane's fixed row rhythm. Caption controls retain their compact visible box while providing a coarse-pointer touch target.

- [#8608](https://github.com/stella/stella/pull/8608) [`c6f510f`](https://github.com/stella/stella/commit/c6f510fb3b4fe3ebcb8a3c761d623dd13cc53c63) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the composer Button variant and fixed 28px icon-round size to both web and native renderers so chat, search, and assistant surfaces select the shared primary action through Button props.

## 0.72.0

### Minor Changes

- [#8425](https://github.com/stella/stella/pull/8425) [`c115c6c`](https://github.com/stella/stella/commit/c115c6cf21780277c98908cbd26a8bb5f279591f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` no longer exports `ColumnsIcon`: its last use is gone, and the plain re-export list holds only the icons the workspace draws. Import it from `lucide-react` if you still need it.

- [#8415](https://github.com/stella/stella/pull/8415) [`7b112d3`](https://github.com/stella/stella/commit/7b112d309728e72aa60d00c8c5d120f83aff698c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `EditPagesIcon` names the glyph for opening a document's pages to reorder, rotate, crop or delete them, and replaces `FilePenLineIcon`, which `@stll/ui/icons` no longer exports. `SplitButton` draws both halves in the foreground colour of other ghost buttons.

- [#8523](https://github.com/stella/stella/pull/8523) [`f6326a3`](https://github.com/stella/stella/commit/f6326a3fbfbbdadaa8839b122e162249ea42ec54) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/file-size` formats a byte count in the reader's locale (`formatFileSize`, with a `use-intl` formatter) and picks its decimal unit (`getFileSizeDisplay`), for the web and the phone alike.

### Patch Changes

- [#8413](https://github.com/stella/stella/pull/8413) [`7600aee`](https://github.com/stella/stella/commit/7600aee38e07fc7f5956849dd6619e547f3fe400) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InlineRenameInput` keeps its 10ch floor in a fixed length that a row sized from its content measures, so a short field no longer takes width from the text beside it when it opens.

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the supported chart, editor, icon, and styling dependency versions.

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.

- [#8387](https://github.com/stella/stella/pull/8387) [`617b308`](https://github.com/stella/stella/commit/617b308dc6d81b9d5cfb15395de717419afcff99) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the cloud icon from `@stll/ui/icons`.

## 0.71.0

### Minor Changes

- [#8366](https://github.com/stella/stella/pull/8366) [`7ac6369`](https://github.com/stella/stella/commit/7ac63690af36c69a3e80e14ebf738a911fbb578d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ButtonTextRun` takes `variant="plain"` for a run of prose whose text mark draws its own line; the default `link` variant is unchanged.

### Patch Changes

- [#8367](https://github.com/stella/stella/pull/8367) [`64b1a13`](https://github.com/stella/stella/commit/64b1a130fc710feaeb068e9f971a035b237b7eb0) Thanks [@shanehobson](https://github.com/shanehobson)! - `HorizontalScroller` places its previous and next arrows beside the row instead of on top of it, so an arrow no longer covers an item. An arrow that cannot scroll takes no room.

- [#8348](https://github.com/stella/stella/pull/8348) [`7e56257`](https://github.com/stella/stella/commit/7e5625775367ae55b8719fe9a7dabbd79edc9688) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `IdentityText` opens the full name beside the clipped one instead of above it, so the popup never covers the row above in a list.

## 0.70.0

### Minor Changes

- [#7621](https://github.com/stella/stella/pull/7621) [`010b3cb`](https://github.com/stella/stella/commit/010b3cb50b5f12466dcc81ba387a4765cb1184ce) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep text that does not fit inside its container, and show the whole of it on hover, focus or tap only where it is actually cut.

  `@stll/workspace-ui/field-value` no longer exports `getIntClassName`: numeric field values render through `NumericFieldText`, which cuts them with `TruncatedText`.

  `@stll/ui` widens `TruncatedText` (more `lines` values and a `hint` switch) and changes `COMPOSER_PLACEHOLDER_CLASS`; the composer placeholder renders through the new `ComposerPlaceholder`.

- [#8294](https://github.com/stella/stella/pull/8294) [`8997182`](https://github.com/stella/stella/commit/899718207e93ac2ed8cab63ea022f595d5b5ad02) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ViewChromeBar`, the row that holds a view switcher and its `ViewToolbarChrome` on one line at every width. `ViewToolbarChrome` no longer wraps: it keeps the end of the row and scrolls horizontally once it outgrows two thirds of it.

### Patch Changes

- [#8329](https://github.com/stella/stella/pull/8329) [`53ddfb1`](https://github.com/stella/stella/commit/53ddfb1619d4b2d41e5cdc4fd88699a5077e8606) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DocumentIdentityBadge` statute and case-number labels are named by their full form (`role="img"`, `aria-label`), so assistive technology reads `262/2006` even when a narrow slot shows `262/06`.

## 0.69.0

### Minor Changes

- [#8264](https://github.com/stella/stella/pull/8264) [`a168fa2`](https://github.com/stella/stella/commit/a168fa2b2fcd5ac1f63b0d47f4f4ecfe9f3dc0e7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendar` blocks take a `tooltip` of `{ type: "text", content }` or `{ type: "actions", content }`. An actions tooltip opens as a popover on hover, focus or press, so its buttons can be reached by pointer and keyboard, and stays open after a press inside it until it is dismissed; keys and presses inside it no longer start a range selection.

- [#8267](https://github.com/stella/stella/pull/8267) [`7f4b66d`](https://github.com/stella/stella/commit/7f4b66d3518d62c6da22fbfb89517ef8c14ec40b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendar` paints a `topic` tone from a separate low-chroma set (`--topic-*` tokens), so time no matter claimed never shares a matter's colour.

- [#8275](https://github.com/stella/stella/pull/8275) [`e7d8040`](https://github.com/stella/stella/commit/e7d80400c14af980d49c15ca0555e21bc8e78534) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `RunStateMark` (`@stll/ui/run-state-mark`) draws where a run of work stands: a bold warning `!` while it waits on the reader, `StatusMark`'s turning ring while it works. It has a React Native renderer under the `react-native` export condition.

### Patch Changes

- [#8265](https://github.com/stella/stella/pull/8265) [`c98d90f`](https://github.com/stella/stella/commit/c98d90f08913deef444adcc8e821f16ecd9ce7f6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A day calendar block too short for two lines ends its title in an ellipsis; its caption gives way first. Each block is a size container, so a title can adapt to the block's width with a container query.

- [#8282](https://github.com/stella/stella/pull/8282) [`fdc86ae`](https://github.com/stella/stella/commit/fdc86ae113bd086fda0d174b200f59dce7abeaa1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ReviewDecisionActions` takes `emphasis="quiet"` for a list of items whose one accent is a batch action. `ListItemTitle` gains a `statement` variant (a sentence clamped to two lines) and `ListItemDescription` a `paragraph` variant (two lines).

## 0.68.0

### Minor Changes

- [#7423](https://github.com/stella/stella/pull/7423) [`5afd089`](https://github.com/stella/stella/commit/5afd0899278f2dd459ad8789b7d8b94d6e1de2c5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Accordion` now keeps closed panels as `hidden="until-found"` by default, so find-in-page reaches their content (pass `hiddenUntilFound={false}` to unmount them), and `AccordionTrigger` gains a `trailing` slot for status text before its chevron.

- [#7450](https://github.com/stella/stella/pull/7450) [`faad54b`](https://github.com/stella/stella/commit/faad54bc23ee324f40fbcffa36094197fd2a0b1d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Button gains `variant="plain"` (a box-less click target whose look is its content, keeping the disabled disposition, tooltip and focus ring, with `shape` for the ring's outline), `variant="muted-destructive"`, `size="inline"` (an action inside a line of text; an underlined link when no variant is given), `size="icon-2xs"`, a `selected` prop with a selected treatment distinct from hover in every variant, and `focusRing="inside"` for targets inside clipping containers. Hover no longer paints a selected button. Accordion gains `size="sm"` and `AccordionTrigger variant="muted"`, Label gains `variant="choice"` and `"choice-card"`, and DetailsGrid gains `variant="list"` and `orientation`. Label also gains `variant="muted"`; Form takes `layout` (`stack` | `inline`) and `density` (`default` | `snug` | `compact`); Input and Textarea take `inline` (one shared borderless-field class), Textarea takes `fieldSizing="fixed"`; NumberInput takes `suffix` and reads as a spin button with its bounds. DESIGN.md lists one name per concept.

### Patch Changes

- [#7924](https://github.com/stella/stella/pull/7924) [`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update compatible runtime dependencies: `@stll/time` 0.4.2, `temporal-polyfill` 1.0.6, `lucide-react` 1.65.0, Tiptap 3.32.1 and the MCP client 2.4.0.

- [#7987](https://github.com/stella/stella/pull/7987) [`26a454c`](https://github.com/stella/stella/commit/26a454c7de75da7fabf3ac4c7746e68f09bdb1a1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InputGroupAddon` no longer focuses its input when a press lands inside a menu or popover opened from the addon.

- [#6940](https://github.com/stella/stella/pull/6940) [`704ca22`](https://github.com/stella/stella/commit/704ca22912cd096ae056e181286e4a7aefc03064) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Corner radii name a scale step: bare `rounded` is now `rounded-sm`, and the checkbox, segmented toggle and input-group keycap use scale steps instead of pixel radii. `--radius` is 0.5rem. Light text is neutral-900, dark muted text neutral-400, and sidebar text is stronger in both themes.

  `@stll/workspace-ui`: `./field-value#getIntClassName` returns the kanban class string with `rounded-sm` in place of `rounded`, so its literal return type changes.

- [#7194](https://github.com/stella/stella/pull/7194) [`e06b815`](https://github.com/stella/stella/commit/e06b81538abe018cd8015a5ba2732e84981ff9a2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - View toolbars never grow past their container on a small screen, so controls past the edge are scrolled to rather than clipped. Sortable table heads stay inside the table's edge.

## 0.67.0

### Minor Changes

- [#7934](https://github.com/stella/stella/pull/7934) [`4c623bb`](https://github.com/stella/stella/commit/4c623bbc19a13167e06f819783849e10c8cbddc0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ColorPicker` takes its popover trigger as `trigger`, a single element that becomes the trigger itself instead of being wrapped in a second button. `children` is removed; pass `nativeButton={false}` when the trigger is not a native `<button>`.

- [#7630](https://github.com/stella/stella/pull/7630) [`61932c3`](https://github.com/stella/stella/commit/61932c325b3ce81881dbd917961a301891b7d949) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `EntityActions` and `EntityActionsButton` (`@stll/ui/entity-actions`): an object's actions from one list, opened by its "…" button and by right-click with the same items. Shift + right-click, editable text, links and selected text keep the native menu, and a nested object answers before the one around it. `@stll/ui/native-context-menu` exports the predicates, including the narrower one a desktop webview applies. `ContextMenuActionItems` (`@stll/ui/context-menu`) renders an action list inside any menu popup.

- [#7985](https://github.com/stella/stella/pull/7985) [`fa90f18`](https://github.com/stella/stella/commit/fa90f18c69c45e42359e2c5dc2e4511bf69466df) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `portraits` and `portraitCredit` to `OutlineItem`: the people an outline entry is about. The tick stays a tick and shows them in a card on hover or focus, the panel row shows their faces, and such an entry stays on the rail however dense the outline gets.

- [#7437](https://github.com/stella/stella/pull/7437) [`b137d1b`](https://github.com/stella/stella/commit/b137d1b048e6d36123ba60d24ab99baaf8208de7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/kbd` (key caps that spell modifiers for the reader's platform, hydration-safe), used by `MenuShortcut` and a new `TooltipPopup` `shortcut` prop. Add `MenuLinkItem`. A loading `Button` keeps its width. `Textarea` takes `maxRows` and `showCount`. `DetailsGrid` takes `orientation="auto"` (by container width) and `labelWidth`, and an item with no value draws a dash.

### Patch Changes

- [#7285](https://github.com/stella/stella/pull/7285) [`50c904c`](https://github.com/stella/stella/commit/50c904c50877280367403165f00ef5d92663b23c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The theme defines `--auth-gradient-end`, `--error-gradient-end` and `--shadow-tint`, and a `category-tile` utility that colours a tile from its `--cat-hue`.

## 0.66.0

### Minor Changes

- [#7897](https://github.com/stella/stella/pull/7897) [`21f18d7`](https://github.com/stella/stella/commit/21f18d7eae6c328149c77ebf2a1baff624de33c6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendar` blocks take a `topic` tone: a lighter tint from the matter palette, keyed by a stable topic key and drawn without a matter's edge. `mixed` blocks no longer draw diagonal stripes.

- [#7899](https://github.com/stella/stella/pull/7899) [`e5ee9a9`](https://github.com/stella/stella/commit/e5ee9a9c120441b0bea4476df78e1432ace3146d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `TimeField` and `TimeFieldGroup` (`@stll/ui/time-field`): a wall-clock time to the minute as hour and minute selects in the locale's own clock and numerals. Fields in one `TimeFieldGroup` share a grid, so their labels, hours and minutes line up; in a narrow container each label moves above its selects, which never shrink below their value. The date picker's time row now uses it.

- [#7619](https://github.com/stella/stella/pull/7619) [`254bf05`](https://github.com/stella/stella/commit/254bf058b481c2ea137f8e37664a37b80c537190) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `AnimatedPreview` (`@stll/ui/animated-preview`): a frame of ordered stages that cross-fade into each other once or in a loop, nestable inside a stage, with `AnimatedPreviewMotion` for a carry gesture and `AnimatedPreviewCard` for a hover and focus preview that describes its trigger. Reduced motion shows the final stage statically; the styles ship through `@stll/ui/theme.css`, and `@stll/ui/use-prefers-reduced-motion` exports the preference hook.

- [#7867](https://github.com/stella/stella/pull/7867) [`72b68c8`](https://github.com/stella/stella/commit/72b68c8fc423618a9e060ead157dc3f2f30e1583) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `DocumentMark` (`@stll/ui/document-mark`), a file format's mark (PDF, Word, Excel, PowerPoint, RTF, ODT, ODS, CSV, Markdown) drawn from one artwork source, with a React Native renderer under the `react-native` condition.

## 0.65.1

### Patch Changes

- [#7424](https://github.com/stella/stella/pull/7424) [`e4bc679`](https://github.com/stella/stella/commit/e4bc6799a53b00d27ab230163c5a10b9a68236e7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A bare `CollapsibleTrigger` (plain text, no `render`) now gets the 44px touch target under a coarse pointer, the same hit area `Button` adds.

## 0.65.0

### Minor Changes

- [#7816](https://github.com/stella/stella/pull/7816) [`b94d282`](https://github.com/stella/stella/commit/b94d282e58eb483f7abf6cc7e81b859c7709ce3b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `DictateIcon`, the microphone for dictating a message.

## 0.64.0

### Minor Changes

- Add a searchable court-tier filter and a touch-size button variant. Preserve control labels inside fields and minimum touch targets across font sizes.

- Add `MiddleTruncate` (`@stll/ui/middle-truncate`): one line of text that, when it does not fit, keeps its end and cuts its middle after a whole character, with the ellipsis flush against both sides. The tail starts on a word when one lies within reach of the cut, cuts never split a grapheme, and the cut follows the text direction.

## 0.63.0

### Minor Changes

- Add `BrowserControlIcon` to `@stll/ui/icons`: a browser window for stella acting in the user's own browser, distinct from the globe used for web search and page fetches.

- Remove the `reading`, `readingStrong`, `readingEmphasis` and `readingStrongEmphasis` text roles and the serif and italic text faces.

- Separator adds `ResizeSeparator`, a focusable strip that resizes the column beside it by pointer and arrow keys, and the sidebar adds `SidebarIdentityButton` for the footer's sign-in trigger.

## 0.62.0

### Minor Changes

- [#7422](https://github.com/stella/stella/pull/7422) [`1a9cfef`](https://github.com/stella/stella/commit/1a9cfefef3dffb7d7dd7b719b274a3a17038a7d3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/collapsible` (`Collapsible`, `CollapsibleTrigger`, `CollapsiblePanel`) for a single disclosure, with the accordion's height motion and closed content kept findable by find-in-page. `Accordion` now keeps closed panels as `hidden="until-found"` by default (pass `hiddenUntilFound={false}` to unmount them), and `AccordionTrigger` gains a `trailing` slot for status text before its chevron.

- [#7417](https://github.com/stella/stella/pull/7417) [`2d19088`](https://github.com/stella/stella/commit/2d19088ff7e50ef7c05626cb0acea99d833ee040) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Table gains `density="compact"` for small reading tables: cells at text leading with no side padding, wrapping values, rows that do not highlight, and a row header that reads as the row's first cell. SearchField's clear button is unavailable while the field is disabled.

- [#7434](https://github.com/stella/stella/pull/7434) [`d9f4906`](https://github.com/stella/stella/commit/d9f49066d72b5e611e7ab38b3d041a87bb252d28) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/toggle` (a Button that stays pressed) and `@stll/ui/toggle-group` (a segmented tray of toggles for filter tabs, view modes and density, with the chosen item raised). `SegmentedIconToggle` is now an icon `ToggleGroup` with the same API. `Switch` takes `size` (`sm` | `default`), and `SwitchField` is a setting row (label, optional description, switch) whose whole row flips the switch.

### Patch Changes

- [#7774](https://github.com/stella/stella/pull/7774) [`adf1c80`](https://github.com/stella/stella/commit/adf1c80ebf26167d25ca898c5a84ab2ec7f3f7df) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `BidiText`, `IdentityText` and `InspectorTitle` render text without directional controls, and `stripDirectionalControls` is exported for text that leaves the page.

- [#7765](https://github.com/stella/stella/pull/7765) [`8c6d81b`](https://github.com/stella/stella/commit/8c6d81bce91505c9adb7a4ce110e59ca9f14d995) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A button no longer grows past its container. A one-line text label is cut with an ellipsis, and the button keeps its whole text as its accessible name; `layout="wrap"` keeps a label on several lines instead.

- [#7778](https://github.com/stella/stella/pull/7778) [`9a630f2`](https://github.com/stella/stella/commit/9a630f22434730827a062f801da6dba99c1ff470) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `FacetBar` exposes its chips as a tab list with the active facet selected.

- [#7435](https://github.com/stella/stella/pull/7435) [`d606df6`](https://github.com/stella/stella/commit/d606df66432d07b47ffac383ef63489f7a3d881f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Form` documents how browser validation and server `errors` reach a field's `FieldError` (and why validation stays on submit), and exports a `FormErrors` type for the server error map.

- [#7775](https://github.com/stella/stella/pull/7775) [`18d7fab`](https://github.com/stella/stella/commit/18d7fabf3c8b36d91f3520e327a4ebae17f5cee0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TabsList` scrolls its active tab back into view when the strip is narrowed after mount.

- [#7690](https://github.com/stella/stella/pull/7690) [`e88b3ff`](https://github.com/stella/stella/commit/e88b3fff72fa8bcf7c81a66c54b58c425ab1fee7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use built-ins supported by the desktop's minimum WebView for calendar sorting and inline reordering.

## 0.61.0

### Minor Changes

- [#7433](https://github.com/stella/stella/pull/7433) [`a2ff7a7`](https://github.com/stella/stella/commit/a2ff7a75f1f1f0d1cc9e64517449fe2462a2e636) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Button gains `variant="plain"` (a box-less click target whose look is its content, keeping the disabled disposition, tooltip and focus ring, with `shape` for the ring's outline), `variant="muted-destructive"`, `size="inline"` (a short action inside a line of text; an underlined link when no variant is given), `ButtonTextRun` (a long reference that wraps with the prose around it), `size="icon-2xs"`, a `selected` prop with a selected treatment distinct from hover in every variant, and `focusRing="inside"` for targets inside clipping containers. Hover no longer paints a selected button. Accordion gains `size="sm"` and `AccordionTrigger variant="muted"`, Label gains `variant="choice"` and `"choice-card"`, and DetailsGrid gains `variant="list"` and `orientation`. Label also gains `variant="muted"`; Form takes `layout` (`stack` | `inline`) and `density` (`default` | `snug` | `compact`); Input and Textarea take `inline` (one shared borderless-field class), Textarea takes `fieldSizing="fixed"`; NumberInput takes `suffix` and reads as a spin button with its bounds. DESIGN.md lists one name per concept.

## 0.60.0

### Minor Changes

- [#7202](https://github.com/stella/stella/pull/7202) [`ac06603`](https://github.com/stella/stella/commit/ac06603f5b187b45bc1ca741cf9d2496959eab5a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Restore the public sortable Kanban interaction layer used by external consumers. Preserve keyboard navigation through virtual rows and empty matrix cells, identity-bound touch dragging, drag previews, settled drop targets, and collapsed-band peeking alongside the current board primitives.

- [#7605](https://github.com/stella/stella/pull/7605) [`92038d5`](https://github.com/stella/stella/commit/92038d59d484f5f59e36fa35e297cc19bf3e6e2c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a field variant to ComboboxTrigger that uses the shared form-control appearance and accommodates wrapping selected labels.

- [#7573](https://github.com/stella/stella/pull/7573) [`8f35c0f`](https://github.com/stella/stella/commit/8f35c0f990c12833a18adf4cdb86a69b3681acdc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendar` blocks shorter than one label line (`DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX`) draw their surface only; their accessible label and tooltip still carry them.

- [#7573](https://github.com/stella/stella/pull/7573) [`8f35c0f`](https://github.com/stella/stella/commit/8f35c0f990c12833a18adf4cdb86a69b3681acdc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DayCalendar` entries take a `suggestion` state: a lighter, dashed block rendered as a button that calls the block's `onActivate` without starting a range selection. Any block can carry a `tooltip`.

### Patch Changes

- [#7354](https://github.com/stella/stella/pull/7354) [`a8532a0`](https://github.com/stella/stella/commit/a8532a054628dc979e3bc7e48d807cb44e2d66b2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a wrapping Button layout that grows with multi-line labels at every breakpoint.

- [#7702](https://github.com/stella/stella/pull/7702) [`496eff7`](https://github.com/stella/stella/commit/496eff74a703471be2b2075d24c2e78159e2bc57) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DatePickerPopover` takes a `triggerLabel` that replaces the formatted date in its trigger.

## 0.59.1

### Patch Changes

- [#7301](https://github.com/stella/stella/pull/7301) [`db3c4a8`](https://github.com/stella/stella/commit/db3c4a84467e039acf34f980a5418b35db6c2454) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A scroll area's viewport is the containing block of what is positioned inside it, so an absolutely positioned descendant, such as a visually hidden label, stays inside the scroll instead of giving an ancestor a scrollbar of its own.

## 0.59.0

### Minor Changes

- [#7305](https://github.com/stella/stella/pull/7305) [`92f36ca`](https://github.com/stella/stella/commit/92f36ca0d250a034df4624bab82b173618020099) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `TooltipFactTrigger` to `@stll/ui/tooltip`: an inline fact whose dotted underline opens a tooltip on hover or focus, keeping the colour and weight of the text it wraps.

### Patch Changes

- [#7575](https://github.com/stella/stella/pull/7575) [`9921a8c`](https://github.com/stella/stella/commit/9921a8c5bd913959aedeb011652319b3da45e4aa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `StellaMark` gains a React Native renderer (`@stll/ui/stella-mark` resolves to it under `react-native`), drawn from the same paths as the web's.

## 0.58.0

### Minor Changes

- [#7347](https://github.com/stella/stella/pull/7347) [`d75e2c0`](https://github.com/stella/stella/commit/d75e2c0cca2ee7a0e9411a2a8754a046110cdad7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add nonfocusable context-menu anchors and full-name disclosure for clipped identity text. Preserve nested sidebar action boundaries and give sort controls a dedicated accessible label contract.

- [#7542](https://github.com/stella/stella/pull/7542) [`e2e9d3d`](https://github.com/stella/stella/commit/e2e9d3d9718707b190c09db77c63f1c9ee9136a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `DayCalendar` (`@stll/ui/day-calendar`): a vertical one-day calendar with caller-defined columns of time blocks (segments, merged `mixed` runs and entries in a matter or neutral tone), a 15, 30 or 60 minute grid, range selection by pointer drag or keyboard, a caller panel anchored beside the selected range, a now-line and locale-formatted hour labels. A `locked` column paints fixed placeholder bars behind a caller action and takes no blocks. `@stll/ui/day-calendar.logic` exports the day bounds, time-to-pixel mapping, snapping, overlap lanes and `mergeShortSegments`.

### Patch Changes

- [#7351](https://github.com/stella/stella/pull/7351) [`ed2a1a6`](https://github.com/stella/stella/commit/ed2a1a6c7d277f9c87034b3dd35b67042da9df05) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep empty inline rename inputs wide enough to edit within their column.

## 0.57.0

### Minor Changes

- [#7547](https://github.com/stella/stella/pull/7547) [`414be5f`](https://github.com/stella/stella/commit/414be5f89e3e8e8b8c2b53cc91e8417329418f4f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Import the calendar from `@stll/ui/calendar-primitives`, `@stll/ui/resource-calendar` or `@stll/ui/resource-calendar.logic`; the `@stll/ui/calendar` barrel is removed.

## 0.56.0

### Minor Changes

- [#7419](https://github.com/stella/stella/pull/7419) [`5f8488b`](https://github.com/stella/stella/commit/5f8488bae2460f50d2be4f5023849d65bdb27f1e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/badge` (status and type labels in the list status tones plus `info`, `xs`/`sm`, optional dot) and `@stll/ui/truncated-text` (ellipsis text that shows its full content in a tooltip only when it is actually cut, with a tap popover on touch). `TooltipProvider` now opens tooltips after 300ms by default and keeps Base UI's warm window between adjacent triggers.

- [#7429](https://github.com/stella/stella/pull/7429) [`cd9dee0`](https://github.com/stella/stella/commit/cd9dee042a40d9994f2a1bc909631f67b161935d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DialogPopup` takes `size` (`sm` | `default` | `lg` | `xl`) for its width (a caller's own `max-w-*` still wins; below `sm` the bottom-sheet and fullscreen layouts lift it). The unsaved-changes guard now holds back every user dismissal (a click outside, a close or cancel button, Escape) once with a hint before discarding, and the hint names the gesture: `DialogLabels` gains a required `unsavedChangesClose` for pointer dismissals.

- [#7415](https://github.com/stella/stella/pull/7415) [`58dfdd9`](https://github.com/stella/stella/commit/58dfdd95556ac4cd2a8b4ea8fb7255f465077564) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add React Native renderers beside the web components a phone needs: `Button`, `Text` (new, a role-based text primitive on both platforms), `Loader`, `Input`, `Textarea`, `Switch`, `Sheet`, `Separator`, `MatterIcon` and `StellaWordmarkLatin`. Each export resolves to its native renderer under the `react-native` condition and to the web renderer everywhere else, and both read one shared contract (`<component>.shared.ts`: props, variant tokens, sizes). React Native, uniwind, react-native-svg and lucide-react-native are optional peer dependencies that only the native renderers import.

- [#7451](https://github.com/stella/stella/pull/7451) [`d40c675`](https://github.com/stella/stella/commit/d40c675550c00678dd3763c2a0a6faf953276377) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `scroll-edge-fade`: a mask that fades a horizontal scroller's edges while content continues past them. `HorizontalScroller` uses it in place of its background-coloured gradient overlays, so its fade works over any background.

- [#7426](https://github.com/stella/stella/pull/7426) [`43aa0c5`](https://github.com/stella/stella/commit/43aa0c584bf62fc2805627eb6ae8dfb39395051d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Table heads and cells take `align` (`start` | `center` | `end`) and `numeric` (tabular numerals, set to the end unless `align` says otherwise), plus `tone`, `truncate` and `flush` cells, a card `inset`, `scroll="parent"` and sticky or muted headers. `SortableHead` sorts through a muted `Button`, so it gets the design system's hover, focus ring and touch target; in a numeric column its arrow sits before the label.

### Patch Changes

- [#7414](https://github.com/stella/stella/pull/7414) [`5cd5fc7`](https://github.com/stella/stella/commit/5cd5fc79a4bd906e988f470b2ce47dd94f52e103) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship the coss ui license notice with the package.

- [#7443](https://github.com/stella/stella/pull/7443) [`ac83ccd`](https://github.com/stella/stella/commit/ac83ccdf2a88f07a256c125556577059e39a93a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Install lucide-react 1.61.0.

- [#7196](https://github.com/stella/stella/pull/7196) [`de3dbc9`](https://github.com/stella/stella/commit/de3dbc9c40e2cd37da7a2fe7251009ad64340f20) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show sidebar menu actions and inspector resize grips on coarse-pointer devices.

## 0.55.1

### Patch Changes

- [#6894](https://github.com/stella/stella/pull/6894) [`32cafef`](https://github.com/stella/stella/commit/32cafefeeae7289d6757ed82a22727190a4b46a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh third-party dependencies to their latest minor and patch releases.

- [#7409](https://github.com/stella/stella/pull/7409) [`3de86b1`](https://github.com/stella/stella/commit/3de86b150597e60512d88f053b2ee0c2a9969bbf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve source word breaks in quoted legal text while wrapping oversized tokens in narrow readers and citation cards.

## 0.55.0

### Minor Changes

- [#7254](https://github.com/stella/stella/pull/7254) [`b1db339`](https://github.com/stella/stella/commit/b1db33914f1bd2cb04d1760ffd8ff1a222c806c2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/composer-tokens`: the composer's class tokens (`COMPOSER_BOX_CLASS`, `COMPOSER_SEND_BUTTON_CLASS`, ...) in a module with no React or DOM, so a native app can style its composer with the same classes. `@stll/ui/composer` re-exports them unchanged.

- [#7322](https://github.com/stella/stella/pull/7322) [`5e31c64`](https://github.com/stella/stella/commit/5e31c6433b4bf3400ebb7d137d137e81e419b236) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DocumentIdentityBadge` takes a `caseNumber` identity: a decision named by its case number, drawn as the same width-aware label a statute number uses, with a closing four-digit year cut to two digits in the short form (`25 Cdo 1234/19`).

- [#7299](https://github.com/stella/stella/pull/7299) [`cd78348`](https://github.com/stella/stella/commit/cd7834897fba75056fa30f8351ccc42dd46a16a0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `PreviewPane` takes `overflow="scroll"`: the box keeps its size and scrolls its content vertically instead of clipping it, for previews of text the reader may need to the last line. The default, `clip`, keeps the previous behaviour.

### Patch Changes

- [#7336](https://github.com/stella/stella/pull/7336) [`9c0ea0e`](https://github.com/stella/stella/commit/9c0ea0e95c1e9f9edc9ffaa84cb18e4c43a85d8b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Button can render as unavailable (dimmed, `aria-disabled`, still focusable) while its click and keyboard handlers keep running, so a control can explain why it is unavailable.

- [#6965](https://github.com/stella/stella/pull/6965) [`df53905`](https://github.com/stella/stella/commit/df5390529e1e6bc783d2e442b57bb959ad8acadd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Apply sidebar surface props to the mobile popup and expose its inner panel.

## 0.54.1

### Patch Changes

- [#7228](https://github.com/stella/stella/pull/7228) [`0cfacbc`](https://github.com/stella/stella/commit/0cfacbc4492650dd7ee6c2516de51e5e64aa0c82) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Settled toasts take their own dismissal timing: a loading toast updated to success, error or cancelled no longer keeps the loading toast's infinite lifetime, unless the update names a timeout itself.

## 0.54.0

### Minor Changes

- [#7176](https://github.com/stella/stella/pull/7176) [`dd1480b`](https://github.com/stella/stella/commit/dd1480bd335acd79fe88484b69416410c215786c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DialogPopup` (and `CommandDialogPopup`) replace the `bottomStickOnMobile` boolean with `mobileLayout`: `DIALOG_MOBILE_LAYOUT.bottomSheet` (the default, as before), `centered` (what `bottomStickOnMobile={false}` did) or the new `fullscreen`, which fills the viewport inside the safe areas below `sm`.

- [#7132](https://github.com/stella/stella/pull/7132) [`58b429b`](https://github.com/stella/stella/commit/58b429b124f1a5ff110e20b31a0f8fc6143c8e65) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `PanelTrigger` is the toolbar toggle for a panel docked at either edge (`side="left" | "right"`). `SidebarTrigger` renders the left one, so a host's opposite-edge panel toggle draws the same button and icon size as a mirror image.

### Patch Changes

- [#7097](https://github.com/stella/stella/pull/7097) [`276fe8f`](https://github.com/stella/stella/commit/276fe8f46a263509a6e864505a9bdd75ffa75f56) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Button` turns `aria-label` or `title` into a tooltip only at an icon size; a text-size button gets one only from an explicit `tooltip`. Overlay triggers (`PopoverTrigger`, `MenuTrigger`, dialog, sheet and alert-dialog triggers and closes) no longer derive a tooltip from their own label; rendered as an icon `Button`, they hand it the label.

- [#7144](https://github.com/stella/stella/pull/7144) [`051ed71`](https://github.com/stella/stella/commit/051ed716e83bcc8d822317735bef0b06cd7cd6a0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LandingLayout` scrolls as one page in a single column: its sections take their rows' height instead of splitting the height left under the hero, which on a phone left each column a sliver shorter than one row under its scroll fade. Side by side, the columns still scroll on their own.

- [#7122](https://github.com/stella/stella/pull/7122) [`85a8893`](https://github.com/stella/stella/commit/85a88937362ad495f74f167b557250608862b77d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ScrollArea` sizes its viewport with flex instead of a percentage height, so an area inside a column bounded only by a max-height scrolls within it instead of growing past it.

- [#7172](https://github.com/stella/stella/pull/7172) [`106c7d6`](https://github.com/stella/stella/commit/106c7d6e21e240156f8d98305315cb5fe1ed1a84) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `TabsList` scrolls only along its own axis and clips the other, so a horizontal strip can no longer be dragged up and down on touch screens when a tab or action is slightly taller than the strip.

- [#7094](https://github.com/stella/stella/pull/7094) [`0d610b6`](https://github.com/stella/stella/commit/0d610b62b0101f921a36b37439a0406a40db8797) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `lucide-react` 1.59.0, the version the document editor depends on, so applications resolve one copy of the icon set.

## 0.53.0

### Minor Changes

- [#6972](https://github.com/stella/stella/pull/6972) [`4dde81d`](https://github.com/stella/stella/commit/4dde81dd999d620a00b9000f0d8431b9e4d5ae98) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `KanbanCardShell` takes `selected` and `onSelectionClick`: a selected card draws the selection ring, and a Cmd/Ctrl- or Shift-click reports its modifiers instead of opening the card. `registerKanbanCardDrag` takes `getDragPreview` to draw a custom preview, such as a stack for several cards. Cards and column headers carry `data-kanban-card` and `data-kanban-column-header` markers.

- [#7056](https://github.com/stella/stella/pull/7056) [`c89ddbb`](https://github.com/stella/stella/commit/c89ddbb42c973e447f05dcf0f30c124b7462824b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove `useComboboxFilter`. Its `Intl.Collator` match compares equal-length windows (`strasse` never finds `Straße`) and depends on the runtime locale; pass a `filter` built on `createSearchQueryMatcher` from `@stll/text-normalize/search-query-matcher` instead.

- [#7071](https://github.com/stella/stella/pull/7071) [`7746519`](https://github.com/stella/stella/commit/774651920e9c2c16bdb352a117b2a51f21e35cc5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` no longer re-exports `ClipboardPasteIcon`, `Loader2Icon`, `LoaderIcon`, `NetworkIcon` and `PresentationIcon`, which no source imports.

### Patch Changes

- [#6823](https://github.com/stella/stella/pull/6823) [`48c0025`](https://github.com/stella/stella/commit/48c002525572684e4c8e96ad50eec065313295b0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DetailsGrid` keeps one column's width inside a popover or another box sized by its content.

- [#7010](https://github.com/stella/stella/pull/7010) [`e4836e1`](https://github.com/stella/stella/commit/e4836e18472a659a03e9e7d80156685739ce3aed) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InlineRenameInput` sets `enterKeyHint="done"` by default, so touch keyboards label Enter as the commit key; callers can still override it.

- [#7017](https://github.com/stella/stella/pull/7017) [`b942114`](https://github.com/stella/stella/commit/b9421146019be23569fb7f3cba3b8f094422d7a3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The outline rail renders only the rows whose entry, active state or hover state changed, keeps an unchanged entry's row when the items are rebuilt, and keeps a branch the reader closed closed across such a rebuild.

## 0.52.1

### Patch Changes

- [#6864](https://github.com/stella/stella/pull/6864) [`b2bb897`](https://github.com/stella/stella/commit/b2bb8971aba3fddfed38914067e14c5041f19a8f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - An error toast with only a title closes on its own after 8 seconds and shows the countdown line; an error with a description, rich content or an action still stays until dismissed.

## 0.52.0

### Minor Changes

- [#6309](https://github.com/stella/stella/pull/6309) [`4fe45ad`](https://github.com/stella/stella/commit/4fe45ad8fc654bb759207c22008d38bc15344091) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Steps` renders an ordered sequence as a semantic list, numbered by the list itself.

## 0.51.0

### Minor Changes

- [#6672](https://github.com/stella/stella/pull/6672) [`281665b`](https://github.com/stella/stella/commit/281665baa193e2ab2b3acba0da3a259ec16a770a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `MenuPreviewLayout` takes `previewWidth: "remaining"` for a menu whose width is set from outside: the preview takes the width the options leave and is hidden below 10rem, so it never paints past the menu. The default, `"fixed"`, keeps the fixed-width pane.

- [#6488](https://github.com/stella/stella/pull/6488) [`a765cda`](https://github.com/stella/stella/commit/a765cdaeb5718de31b707958364dfde7b6c98594) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose controlled browser time for component and integration tests.

- [#5825](https://github.com/stella/stella/pull/5825) [`2dd1699`](https://github.com/stella/stella/commit/2dd16994dfba74f35540d47b1582e428ba7b4bc1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `textMarkBoxClass` draws a text mark as a box over painted text, such as a PDF page, where no text decoration reaches the words: the hue, wash and ring of `textMarkClass`, with a line variant as the box's edge.

- [#6110](https://github.com/stella/stella/pull/6110) [`85a56db`](https://github.com/stella/stella/commit/85a56dbbf73156b5b7e4a0e37c73db382aa02ada) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `useInspectorPaneWidth` takes its storage through an injected `persistence` option (`InspectorPaneWidthPersistence`); `parsePersistedPaneWidth`, `readStoredWidth` and `writeStoredWidth` are removed.

### Patch Changes

- [#6758](https://github.com/stella/stella/pull/6758) [`7835dfd`](https://github.com/stella/stella/commit/7835dfd514ad56fce2a4f00fd4bf0bd522188d34) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `LandingLayout` and `LandingSection` leave a 4px inset inside their scroll viewports, so the box's outer halo and a row's focus ring are no longer clipped at the sides.

## 0.50.2

### Patch Changes

- [#6204](https://github.com/stella/stella/pull/6204) [`81f8075`](https://github.com/stella/stella/commit/81f80750038583d4b7377622cc93108c4c7c89ab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Adds `HorizontalScroller`: a horizontal scroll area with a visible scrollbar, edge fades, previous and next buttons, vertical-wheel scrolling and focus scroll-into-view.

## 0.50.1

### Patch Changes

- [#6447](https://github.com/stella/stella/pull/6447) [`c2289c3`](https://github.com/stella/stella/commit/c2289c387f5e59f6b5248a99325d69e5fd84b2cc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow landing row icons to grow to fit court abbreviations.

## 0.50.0

### Minor Changes

- [#5903](https://github.com/stella/stella/pull/5903) [`8cb7fd4`](https://github.com/stella/stella/commit/8cb7fd43886be0ef8dc9be107eafac32613d504a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Name the copy glyph by meaning: `CopyToClipboardIcon` (drawn only by `CopyButton`), `CopyFromMenuIcon` and `DuplicateIcon` replace the plain `CopyIcon` export. `CopyButton` takes a `labelClassName` for its visible label, and `useCopyConfirmation` exposes its in-place confirmation for copy controls that cannot be a glyph button.

- [#6664](https://github.com/stella/stella/pull/6664) [`ae6605a`](https://github.com/stella/stella/commit/ae6605a93f22d05aab53205059032237f0e1cbd8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add start alignment to select triggers and remove inner horizontal padding from unstyled inputs.

- [#6572](https://github.com/stella/stella/pull/6572) [`c48136a`](https://github.com/stella/stella/commit/c48136ad775ad38e1e7f4a9ca91caa485e827952) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/ui/icons` no longer exports `BotIcon`. Use `AiActionIcon` for something the AI does and `CpuIcon` for models and providers.

### Patch Changes

- [#6203](https://github.com/stella/stella/pull/6203) [`ab74b25`](https://github.com/stella/stella/commit/ab74b2560766d05d67c302c4b81639351ef33a64) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A host can trigger the copy button confirmation from outside its own click with `useCopiedFeedback` and `CopyFeedback`.

## 0.49.4

### Patch Changes

- [#6589](https://github.com/stella/stella/pull/6589) [`2a2225a`](https://github.com/stella/stella/commit/2a2225ad2fe786c32d74335505b64a26560a2e89) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Scroll areas capped with a max height now scroll inside the cap instead of growing past it.

- [#6507](https://github.com/stella/stella/pull/6507) [`da8acf8`](https://github.com/stella/stella/commit/da8acf8bb696689ab5f17f50a000ff647b17cdda) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Loader` draws a plain spinner for busy controls and rows; `LoaderState` keeps the Stella mark for empty regions.

## 0.49.3

### Patch Changes

- [#6583](https://github.com/stella/stella/pull/6583) [`85cae51`](https://github.com/stella/stella/commit/85cae51c030a8fbb6421dd13456001dd5a9dcdde) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The outline rail opens its panel when the pointer rests on the tick strip, not the moment it crosses it.

## 0.49.2

### Patch Changes

- [#6512](https://github.com/stella/stella/pull/6512) [`0bf6d20`](https://github.com/stella/stella/commit/0bf6d20b7a8225cc3cc27a933d2e09608b31dc8c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A toast that closes on its own shows a faint countdown line that holds while the toast is hovered, focused or the window is in the background; the same plain message raised again refreshes the toast on screen instead of stacking a copy.

## 0.49.1

### Patch Changes

- [#6437](https://github.com/stella/stella/pull/6437) [`bbede41`](https://github.com/stella/stella/commit/bbede4118c2a62a39bb4a709ef51f4545de7055e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Prose` accepts `tone` and `size` variants for muted and small narrative copy.

## 0.49.0

### Minor Changes

- [#6310](https://github.com/stella/stella/pull/6310) [`f68baf7`](https://github.com/stella/stella/commit/f68baf7f2240db328e62201120dde71f3baf2b7b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Prose` sets an 80-character measure for narrative text.

### Patch Changes

- [#6206](https://github.com/stella/stella/pull/6206) [`6787bf4`](https://github.com/stella/stella/commit/6787bf4a6e33a5fa97538d91428d928ffffaabc8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The floating outline opens from its tick strip (hover, focus or tap) and no longer draws a toggle button; Escape closes it and returns focus to the tick.

## 0.48.0

### Minor Changes

- [#5823](https://github.com/stella/stella/pull/5823) [`ed25af1`](https://github.com/stella/stella/commit/ed25af1211e6e5f091842ddf553f2795f5c16622) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `textMarkHighlightRule` takes a `variant` and every state, so a line mark (underline, dotted, wavy, strike) can be drawn through the CSS Custom Highlight API as well as a fill.

## 0.47.1

### Patch Changes

- [#5740](https://github.com/stella/stella/pull/5740) [`39eac6e`](https://github.com/stella/stella/commit/39eac6e360d0e4bbe23f61c6970ade7852f3927d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A destructive confirm dialog stays open when its confirm settles to `"keep-open"`, and a host-responsive workspace frame may omit its end dock.

## 0.47.0

### Minor Changes

- [#5914](https://github.com/stella/stella/pull/5914) [`55d62c9`](https://github.com/stella/stella/commit/55d62c989b81bf063cc4cef899aae4a3efe00077) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `StatusMark`, `SwapText` and `AnimatedCount`. `ListGroupCount` now takes its count through a `count` prop.

## 0.46.0

### Minor Changes

- [#5768](https://github.com/stella/stella/pull/5768) [`4a9c808`](https://github.com/stella/stella/commit/4a9c808a3c3d68cfcc53496913c3a531c8bcfe94) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared chat link detection, inline link chips and composer/markdown adapters, with bundled site icons and a local proxy-image seam. Export the X brand icon.

- [#5486](https://github.com/stella/stella/pull/5486) [`1b7773e`](https://github.com/stella/stella/commit/1b7773effd472e11422bc82d0d417fdf22ce9ff1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export shared matter icons and colour utilities.

- [#5623](https://github.com/stella/stella/pull/5623) [`ad3cd0a`](https://github.com/stella/stella/commit/ad3cd0a68ebcb2bee63dc8a8d12a0fb3c9783975) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a deterministic SVG table chart with bar, line, pie, and scatter presentations, accessible summaries, theme tokens, and locale-aware numbers.

### Patch Changes

- [#5680](https://github.com/stella/stella/pull/5680) [`eac3ba7`](https://github.com/stella/stella/commit/eac3ba744bf28f96adcec06a6ebc9edf6b60d1c1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `AiLabel`, an inline mark for generated content that opens a short disclosure in a popover. Case-law analysis reads now return `aiDisclosure` with the analysis, the sentence to show beside it.

- [#5646](https://github.com/stella/stella/pull/5646) [`4479e67`](https://github.com/stella/stella/commit/4479e67c3290234e3a73fc307b213eb061f74870) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Pad edge-attached surfaces (workspace shell, rails, sheets, bottom-stuck dialogs, toasts) with the device safe-area insets, contain overscroll in shared scrollers, keep long-press from selecting control labels, use a strong ease-out for entering and exiting motion, and give `Button` a short press scale while it is enabled.

## 0.45.0

### Minor Changes

- [#5033](https://github.com/stella/stella/pull/5033) [`9da3cbb`](https://github.com/stella/stella/commit/9da3cbb84db47b67b93fcd3b6f327ba3eb739baf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a compact size option to accordion triggers and panels for dense inspector lists.

- [#5347](https://github.com/stella/stella/pull/5347) [`c7f973a`](https://github.com/stella/stella/commit/c7f973adced14ab6250f4a0edfa553303998bc27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an `inline` size to `CourtBadge` for a chip that sits inside a line of small text without making it taller.

- [#5404](https://github.com/stella/stella/pull/5404) [`4e86d4d`](https://github.com/stella/stella/commit/4e86d4deb48c5f0d9a2bcb6e454afdd34e78a788) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared date-range filter with inclusive calendar bounds, inline typed-date validation, and focus handoff from the start date to the end date. Date pickers support controlled opening and an optional future-date limit while retaining immediate single-date selection.

- [#5402](https://github.com/stella/stella/pull/5402) [`70a05b2`](https://github.com/stella/stella/commit/70a05b2dabd5bc7bb2422b2d0ae21e1c718c6974) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared document identity badge for responsive statute numbers, court chips and unknown documents.

- [#5593](https://github.com/stella/stella/pull/5593) [`fb4de95`](https://github.com/stella/stella/commit/fb4de9573ae022e1c006c81fff9022aa97e45ec1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the shared word diff helper through `@stll/ui/review-word-diff` for review and provision history views.

### Patch Changes

- [#5475](https://github.com/stella/stella/pull/5475) [`3000990`](https://github.com/stella/stella/commit/3000990a7130ed52723e5fb1b4ece25bf5f42427) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the shared Switch primitive for desktop and web settings.

- [#5494](https://github.com/stella/stella/pull/5494) [`15e1b82`](https://github.com/stella/stella/commit/15e1b82218dd6447eaba4df106f7d3585e9b6775) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Honor embedded outline panels and rails, keep disclosure targets separate from ticks, and reserve measured docked-composer space.

- [#5648](https://github.com/stella/stella/pull/5648) [`a8c77be`](https://github.com/stella/stella/commit/a8c77be4ed683ad5d91d843220ddd1eb51486370) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Landing section headings read as headings above their rows.

- [#5647](https://github.com/stella/stella/pull/5647) [`ebfe05e`](https://github.com/stella/stella/commit/ebfe05e6b528df99966f4a8e3ac1bec9be1eb778) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Menu popups accept `viewportClassName` for the scrolling list inside them, and a `header` pinned above that list.

- [#5695](https://github.com/stella/stella/pull/5695) [`0c55af7`](https://github.com/stella/stella/commit/0c55af71de6f04e11217bad1706b149736a8639b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Sheets sit on the shared dialog overlay layer, so an open sheet covers floating pane chrome such as a docked composer.

- [#5379](https://github.com/stella/stella/pull/5379) [`f01d3ab`](https://github.com/stella/stella/commit/f01d3ab91b22613acfd563e5df9ffa6129b19bd5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the duplicate magnifier from SearchField, retaining the search icon supplied by Input.

## 0.44.1

### Patch Changes

- [#5244](https://github.com/stella/stella/pull/5244) [`b225fd8`](https://github.com/stella/stella/commit/b225fd8575d7896a11ae2c644201f7920e03cd9b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add shared chart palette tokens for theme-aware generated views.

## 0.44.0

### Minor Changes

- [#5201](https://github.com/stella/stella/pull/5201) [`2718337`](https://github.com/stella/stella/commit/2718337304469b3c4e0d0304a15b9864c70a2aa9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a decorative Loader variant for labelled controls and use the shared Loader in Button and Toast loading states.

- [#5318](https://github.com/stella/stella/pull/5318) [`f5e1e2b`](https://github.com/stella/stella/commit/f5e1e2bf6a143f0556647d5ac6f5a5f71c1f931a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/inline-reorder` and `@stll/ui/inline-drop-indicator` for reordering a horizontal row of items by closest edge. `@stll/workspace-ui` now uses them for view tabs and no longer exports `reorderWorkspaceViewIds`, `toWorkspaceViewDropPosition` or the `./view-switcher-logic` entry point.

- [#5175](https://github.com/stella/stella/pull/5175) [`84d35ae`](https://github.com/stella/stella/commit/84d35ae3c652403524ea11ebba22e40d8949c929) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use updated Pragmatic drag and drop dependencies and public entry points.

## 0.43.0

### Minor Changes

- [#4940](https://github.com/stella/stella/pull/4940) [`83b4487`](https://github.com/stella/stella/commit/83b44876fe05b865329a622176ee8fd8fc51a4d8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add form dirtiness signals and a shared dialog Escape policy: unchanged dialogs close immediately; changed dialogs show a localized discard hint before a second Escape closes them.

- [#4905](https://github.com/stella/stella/pull/4905) [`bf6a6a3`](https://github.com/stella/stella/commit/bf6a6a3e2f27df61169ddaabf85d3392dde5d222) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add semantic DetailsGrid and DetailsItem primitives with container-responsive columns, aligned labels, and full-width facts.

- [#5038](https://github.com/stella/stella/pull/5038) [`598f3c4`](https://github.com/stella/stella/commit/598f3c44be0666ebca901a214e4fbf5bed547d3d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a shared split button with independent actions, accessible menu navigation, and quiet hover chrome.

- [#4907](https://github.com/stella/stella/pull/4907) [`b982f7f`](https://github.com/stella/stella/commit/b982f7fbbc86741e6d9df68a7da46bfaa5be669e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `ToolbarIconAction`, an icon-only toolbar button whose label is its tooltip and accessible name.

### Patch Changes

- [#5066](https://github.com/stella/stella/pull/5066) [`e571295`](https://github.com/stella/stella/commit/e57129541729f01b92c5c64fbb2e3451507a4e7a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an inline rename field that keeps the surrounding title typography and sizes to its text.

- [#5123](https://github.com/stella/stella/pull/5123) [`684f296`](https://github.com/stella/stella/commit/684f2963fdfab360198780bfcc0b188c5692b913) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let an inline rename field fill its row instead of sizing to its text.

- [#5006](https://github.com/stella/stella/pull/5006) [`7bb8e47`](https://github.com/stella/stella/commit/7bb8e47bc85fad689ff939399eb5f553e65b1f54) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Focus the selected or current day when opening a date picker and keep field trigger text on one line.

## 0.42.1

### Patch Changes

- [#4853](https://github.com/stella/stella/pull/4853) [`e3c7e1c`](https://github.com/stella/stella/commit/e3c7e1c53cd393918a75af4c8a0a9e559908814e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Menu rows (item, checkbox, radio, submenu trigger) take a 44px minimum height under a coarse pointer.

## 0.42.0

### Minor Changes

- [#4763](https://github.com/stella/stella/pull/4763) [`019d735`](https://github.com/stella/stella/commit/019d735308d3baec6d4143c61b3b5a5e38fe8ce9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DatePickerPopover` gains localizable accessible labels (`dialogLabel`, `previousMonthLabel`, `nextMonthLabel`, `previousYearLabel`, `nextYearLabel`, `previousDecadeLabel`, `nextDecadeLabel`, `timeLabel`), `disabled`, `className`, `hideClear`, a bordered `variant="field"` trigger, `size="touch"` for 44px cells under a coarse pointer, and `mode="date-time"`, which reads and writes a zone-less `YYYY-MM-DDTHH:mm` value. Defaults keep the existing behaviour.

## 0.41.1

### Patch Changes

- [#4528](https://github.com/stella/stella/pull/4528) [`8e5a77d`](https://github.com/stella/stella/commit/8e5a77d0c78131dd1551b8be3480901e14488aa1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Landing column headings use sentence case, and row text lines up with the heading label.

## 0.41.0

### Minor Changes

- [#4504](https://github.com/stella/stella/pull/4504) [`9669e8a`](https://github.com/stella/stella/commit/9669e8acbb6460e3fbf32478eb0dd2c0a0c1c185) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `DatePickerPopover` gains localizable accessible labels (`dialogLabel`, `previousMonthLabel`, `nextMonthLabel`, `previousYearLabel`, `nextYearLabel`, `previousDecadeLabel`, `nextDecadeLabel`, `timeLabel`), `disabled`, `className`, `hideClear`, a bordered `variant="field"` trigger, `size="touch"` for 44px cells under a coarse pointer, and `mode="date-time"`, which reads and writes a zone-less `YYYY-MM-DDTHH:mm` value. Defaults keep the existing behaviour.

## 0.40.2

### Patch Changes

- [#4527](https://github.com/stella/stella/pull/4527) [`7511562`](https://github.com/stella/stella/commit/75115627f781b29b63f3dc7cd92ae82506a89367) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `MenuPopup` accepts a `collisionAvoidance` prop for its positioner.

- [#4505](https://github.com/stella/stella/pull/4505) [`20902c2`](https://github.com/stella/stella/commit/20902c2f6c7adc4899504538e2ce701b51eb08e5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare React type packages as optional peers so isolated and global-store installs resolve React types.

## 0.40.1

### Patch Changes

- [#4500](https://github.com/stella/stella/pull/4500) [`986bac7`](https://github.com/stella/stella/commit/986bac7ed65df97e8ecb980733a36763807e8bbb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `typedCharacter` (`@stll/ui/typed-character`), which returns the character a keystroke typed across keyboard layouts.

## 0.40.0

### Minor Changes

- [#4359](https://github.com/stella/stella/pull/4359) [`96a31ab`](https://github.com/stella/stella/commit/96a31abbb7f6ddae0aa4c1ea857559b714190ff1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `CopyButton`, which confirms a copy in place; semantic `NewChatIcon` and `AddCommentIcon`; and a centered slot in `ComposerStatusRow`.

## 0.39.0

### Minor Changes

- [#4339](https://github.com/stella/stella/pull/4339) [`8c81796`](https://github.com/stella/stella/commit/8c81796e512762094793acc16eb13f3e49c7cc61) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the unused sortable Kanban layer: `KanbanSortableBoard`, `useKanbanSortable`, `KanbanDragHandle` and the `sortable` prop of `KanbanVirtualCell` are no longer exported.

- [#4358](https://github.com/stella/stella/pull/4358) [`deb3ce4`](https://github.com/stella/stella/commit/deb3ce49c36f89c6371731d6706e777ad8fbed3b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `CopyButton`, which confirms a copy in place; semantic `NewChatIcon` and `AddCommentIcon`; and a centered slot in `ComposerStatusRow`.

## 0.38.0

### Minor Changes

- [#4262](https://github.com/stella/stella/pull/4262) [`3f1bdaf`](https://github.com/stella/stella/commit/3f1bdafb817d599f49d21c5d853ea76720278236) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add grouped list and search field components.

### Patch Changes

- [#4283](https://github.com/stella/stella/pull/4283) [`f215762`](https://github.com/stella/stella/commit/f2157623605b1a08efbed05866773da8b8618d93) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `WorkspaceShell` keeps a single divider under its top bar: the content slot drops the top border of its first child.

## 0.37.1

### Patch Changes

- [#3897](https://github.com/stella/stella/pull/3897) [`0072c40`](https://github.com/stella/stella/commit/0072c406d9d6b5af94cc49704e02797870770c2a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The sidebar exports `useSidebarLayout()` (`"rail"` or `"full"`) and `sidebarIdentityTriggerClassName(layout)`, one geometry for an avatar trigger in the footer: centred in the collapsed desktop rail, full size in the expanded sidebar and the mobile sheet.

## 0.37.0

### Minor Changes

- [#4067](https://github.com/stella/stella/pull/4067) [`8b243c4`](https://github.com/stella/stella/commit/8b243c4aadc1b002c6b5978046f2991b7eaa4de2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ui/icons`, one module for every icon, with semantic entries such as `SkillIcon` and `AiActionIcon`. `@stll/chat` and `@stll/workspace-ui` import their icons from it.

## 0.36.0

### Minor Changes

- [#3976](https://github.com/stella/stella/pull/3976) [`0dcdbf1`](https://github.com/stella/stella/commit/0dcdbf12af4bfcd80dfc9d3863258455580ad612) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `TextMark` and `textMarkClass` (`@stll/ui/text-mark`): one inline mark for words in running text, with `fill`, `underline`, `dotted`, `wavy` and `strike` variants, semantic and option-palette tones, and `rest`, `matched` and `active` states. `SEARCH_HIT_MARK`, `SEARCH_HIT_DESCENDANT_MARK_CLASS` and `textMarkHighlightRule` carry the search-hit mark to pre-highlighted markup and the CSS Custom Highlight API.

## 0.35.0

### Minor Changes

- [#3931](https://github.com/stella/stella/pull/3931) [`9d57661`](https://github.com/stella/stella/commit/9d576613d04dd842c18c3074baf7c9f30927deeb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `--ease-spring` and `--ease-smooth` easing tokens (`ease-spring`, `ease-smooth` utilities). The toast entry uses `--ease-smooth`, the button loading spinner fades and scales in, and both respect `prefers-reduced-motion`.

## 0.34.6

### Patch Changes

- [#3893](https://github.com/stella/stella/pull/3893) [`9a272b8`](https://github.com/stella/stella/commit/9a272b879e97db76224c82ceff72705678001d77) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Component hover, focus and selection colours, borders and shadows change instantly; remaining component motion animates transform and opacity only.

## 0.34.5

### Patch Changes

- [#3855](https://github.com/stella/stella/pull/3855) [`87d7e83`](https://github.com/stella/stella/commit/87d7e83e147338c5450be4e3db0904873c862d16) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow values with type guards instead of type assertions, and give internal CLI helpers names that describe what they hold. `mapEntityStatus` now reads only the codes its mapping declares, so an inherited object key maps to `unknown`.

## 0.34.4

### Patch Changes

- [#3744](https://github.com/stella/stella/pull/3744) [`de044f5`](https://github.com/stella/stella/commit/de044f5f0c926a7b7b722fd588e24c845a48c64d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the inspector layout tokens as `@stll/ui/layout-tokens`, and export the shared field-value parts (`formatIntFieldValue`, `PersonAvatar`, `PendingSkeleton`, the empty, error, unsupported and clip renderers, and the select and int styling helpers) from `@stll/workspace-ui/field-value`.

- [#3733](https://github.com/stella/stella/pull/3733) [`baf3942`](https://github.com/stella/stella/commit/baf3942ca885c16b7b9542f3cc2fb8b1e8a15f84) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invalid input now raises a tagged error (`ChatAnonInputLimitError` in anonymize-chat) or a `Panic` (resource calendar) instead of a native `RangeError` or `TypeError`.

- [#3754](https://github.com/stella/stella/pull/3754) [`6b7dcc2`](https://github.com/stella/stella/commit/6b7dcc2aa330b863c8638497f5e463aa776480f4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Template and capability commands advertise the input bounds and defaults the server already enforced. `DestructiveConfirmDialog` reports an unexpected confirm rejection instead of dropping it.

## 0.34.3

### Patch Changes

- [#3728](https://github.com/stella/stella/pull/3728) [`0d6bd5a`](https://github.com/stella/stella/commit/0d6bd5abf19cf86f71a6dd71ad9c39b3435fd8f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow optional values before they reach rendered text and messages. The outline rail no longer draws a tick for a heading whose id matches an object prototype key.

## 0.34.2

### Patch Changes

- [#3689](https://github.com/stella/stella/pull/3689) [`d25a637`](https://github.com/stella/stella/commit/d25a6371bde1ab91a28550a84a25fd5188e8a677) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep workspace inspector rails flush with the viewport when overlays lock document scrolling.

## 0.34.1

### Patch Changes

- [#3629](https://github.com/stella/stella/pull/3629) [`fb26894`](https://github.com/stella/stella/commit/fb26894adbb0596be16e30c17b293f41058fe518) Thanks [@dependabot](https://github.com/apps/dependabot)! - Raise the `@tanstack/react-virtual` peer dependency floor used by `@stll/ui`.

## 0.34.0

### Minor Changes

- [#3559](https://github.com/stella/stella/pull/3559) [`49b0423`](https://github.com/stella/stella/commit/49b04238ec5fd6e369b037edd732f56e0d12de62) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `openFilePicker` (`@stll/ui/file-picker`) opens the browser file chooser from any handler without an `<input type="file">` in the tree, so surfaces no longer carry a hidden input, a ref, or the value reset that lets the same file be picked twice. `FileInput` now uses it and renders no native input; `onFileChange` receives a `File` and is not called when the chooser is dismissed.

### Patch Changes

- [#3561](https://github.com/stella/stella/pull/3561) [`528c647`](https://github.com/stella/stella/commit/528c647d8822c7b701e6ecb4f5ed637cd83f48ff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Restrict component transitions to compositable properties while preserving deliberate box-size motion.

- [#3593](https://github.com/stella/stella/pull/3593) [`2c53e9f`](https://github.com/stella/stella/commit/2c53e9fba0b5607f3d90c0c4456db5d0ee5a5d21) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose stable semantic metadata for selectable inspector, toolbar, and workspace-view controls.

## 0.33.1

### Patch Changes

- [#3539](https://github.com/stella/stella/pull/3539) [`c40f24f`](https://github.com/stella/stella/commit/c40f24f61f7a5f000ab1728b28af473c26950baa) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `tailwind-merge` to `^3.7.0`.

## 0.33.0

### Minor Changes

- [#3584](https://github.com/stella/stella/pull/3584) [`7b059b3`](https://github.com/stella/stella/commit/7b059b3856829ee676a73125d766c8b9c15f71fb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Button` and `CommandItem` gain a `row` size built from one shared metric, and `MenuSection` owns the inset, heading and row stack of a titled group of menu rows, so sibling lists in one panel share a density.

## 0.32.0

### Minor Changes

- [#3578](https://github.com/stella/stella/pull/3578) [`123956f`](https://github.com/stella/stella/commit/123956f16ae7504a8a523c2831a59d9b55ca750e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tooltips render on the transient popup layer, so a tooltip opened from a dialog covers it. `TooltipPopup` no longer accepts `layer` and `Button` no longer accepts `tooltipLayer`.

## 0.31.0

### Minor Changes

- [#3551](https://github.com/stella/stella/pull/3551) [`708194f`](https://github.com/stella/stella/commit/708194f5132bb512d9aae6441d3cdb52bf984a08) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `FileInput` picks a single file behind a translated `Button` and shows the chosen name, replacing the browser's untranslatable "Choose file" chrome. `Input` no longer accepts `type="file"`.

## 0.30.0

### Minor Changes

- [#3546](https://github.com/stella/stella/pull/3546) [`b983020`](https://github.com/stella/stella/commit/b983020612e73f9039b869c629c9a2dd412f17cd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Select lists open upward when the trigger sits at the bottom of the viewport instead of landing off screen. `SelectPopup` no longer accepts `collisionAvoidance`; collision handling is Base UI's dropdown default for every select.

## 0.29.2

### Patch Changes

- [#3497](https://github.com/stella/stella/pull/3497) [`4ae60ab`](https://github.com/stella/stella/commit/4ae60ab4ca96d6c2e84f454e28e5e04511d9eb99) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Court badges: the apex weight is an edge, not a block of inverted ink

## 0.29.1

### Patch Changes

- [#3477](https://github.com/stella/stella/pull/3477) [`26ecb15`](https://github.com/stella/stella/commit/26ecb155f894000172424d27d2e30d38f88288c3) Thanks [@dependabot](https://github.com/apps/dependabot)! - Require `@tanstack/react-virtual` 3.14.12 or newer for the virtualized UI components.

## 0.29.0

### Minor Changes

- [#3453](https://github.com/stella/stella/pull/3453) [`15b8cb3`](https://github.com/stella/stella/commit/15b8cb3b3ea8acbf7a99dca23751709aed7c852e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `muted` and `destructive-ghost` Button variants and the `text-2xs` and `text-3xs` theme tokens. `buttonVariants` and `buttonAccessibleDisabledClass` now export from `@stll/ui/button`; the `@stll/ui/button-variants` entry is gone.

- [#3453](https://github.com/stella/stella/pull/3453) [`15b8cb3`](https://github.com/stella/stella/commit/15b8cb3b3ea8acbf7a99dca23751709aed7c852e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `PopoverPopup` takes a `padding` prop (`none`, `xs`, `sm`, `md`, `default`) for its viewport instead of callers reaching into the `popover-viewport` slot. `SelectTrigger size="sm"` and `Button size="sm"` render small text themselves. Theme tokens `shadow-floating` and `shadow-floating-ring` replace inline shadow recipes.

## 0.28.2

### Patch Changes

- [#3461](https://github.com/stella/stella/pull/3461) [`4cd7250`](https://github.com/stella/stella/commit/4cd725073dd7db4f0874040482bdd513cc92bcb2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `ScrollArea` takes an `axis` prop, so a surface whose inline size belongs to the reader can refuse the horizontal axis.

## 0.28.1

### Patch Changes

- [#3448](https://github.com/stella/stella/pull/3448) [`08d97f9`](https://github.com/stella/stella/commit/08d97f95cc33fb11dab29a05a1eeb235f3c8945a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Court badges: larger, higher-contrast abbreviations with room for diacritics

## 0.28.0

### Minor Changes

- [#3435](https://github.com/stella/stella/pull/3435) [`79b2d6f`](https://github.com/stella/stella/commit/79b2d6f8aa38df700555a2cdaa796af36c536433) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add agenda-kind filters and shared view-toolbar and Kanban proposal primitives. Expose cross-matter saved-view operations through the generated CLI capability tree. Replace view-switcher `renderActions` with `actionMenu`, which owns the vertical menu trigger. Hide redundant empty-lane counts and let empty Kanban cells scroll with the board.

## 0.27.3

### Patch Changes

- [#3396](https://github.com/stella/stella/pull/3396) [`3cee5ea`](https://github.com/stella/stella/commit/3cee5eab989c3966ed440749f7d5bfc6f1c66ee7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `chrome-raised` overlay layer, one step above `chrome`, for in-pane controls that float over the docked composer. The composer's veil blurs what lies beneath it, so a control in the same band stayed sharp only when it happened to mount after the composer.

## 0.27.2

### Patch Changes

- [#3352](https://github.com/stella/stella/pull/3352) [`b6b1677`](https://github.com/stella/stella/commit/b6b167764508d6a6956e014659a1a123769468a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `CourtBadge`, a monospace chip for a court's abbreviation. It is weighted rather than coloured — solid ink, tinted, outlined, dashed — so the chip reads the same to a monochrome or colour-blind reader, and it is drawn beside the court's name rather than instead of it.

- [#3366](https://github.com/stella/stella/pull/3366) [`da29d32`](https://github.com/stella/stella/commit/da29d326346708632bfcf35afdae7c821e9e0655) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let the control wrapper own an `Input`'s height. The element no longer states a height of its own at any size: it fills the control and keeps its line box as a `min-h-*` floor, so a height passed in `className` reaches the text and the caret instead of leaving them at the top of a taller box while the search icon centres on it.

## 0.27.1

### Patch Changes

- [#3354](https://github.com/stella/stella/pull/3354) [`19b1db8`](https://github.com/stella/stella/commit/19b1db8e9abf8697a94be987a5b5261c77d4dd7a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Render `OutlineRail` rows in the regular foreground rather than a muted grey, and let an entry ask for `secondary` emphasis so a caller that ranks its entries can step the near-misses back. Keep a controlled active row scrolled into view while the panel is open, and forward a wheel the panel cannot consume to the document behind it, so an outline with nothing to scroll no longer swallows the gesture. Mirror the disclosure chevron under RTL while it is collapsed, and mark the active row with `aria-current`.

## 0.27.0

### Minor Changes

- [#3338](https://github.com/stella/stella/pull/3338) [`c39769f`](https://github.com/stella/stella/commit/c39769fb528e2b195b127bf64a7f9c42520747b8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove `InspectorTabs`, `InspectorTabList`, `InspectorTab` and `InspectorTabPanel`. The tabbed inspector had no consumer; the docked inspector (`Inspector`, `InspectorDock`, `InspectorRail`) is the shape in use. A general tab strip is still `Tabs` from `@stll/ui/tabs`.

  Give the `md` layout switch a single definition. `useIsMobile` read `768` px from `window.innerWidth` while the removed tabs read `(min-width: 48rem)` through `matchMedia`, so the two could disagree. The hook now uses the rem query that the `md:` utilities themselves compile to, read through `matchMedia`, which does not count a classic scrollbar the way `innerWidth` does. At a 16px root font size the behaviour is unchanged.

## 0.26.5

### Patch Changes

- [#3309](https://github.com/stella/stella/pull/3309) [`cd800f5`](https://github.com/stella/stella/commit/cd800f5d45775061e030356c7938519657a35c53) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let `InspectorDock` say where it is mounted, so a dock that a page hangs inside the content column paints above the shell's sticky top bar instead of behind it. Clamp a dragged pane width to the pane's own bounds before it is kept, so a drag past either bound is remembered as that bound rather than reset to the default on the next load.

## 0.26.4

### Patch Changes

- [#3289](https://github.com/stella/stella/pull/3289) [`7da4d12`](https://github.com/stella/stella/commit/7da4d12d1e4b5b518fb9d28ee12c28fb5b47eecc) Thanks [@dependabot](https://github.com/apps/dependabot)! - Require `@tanstack/react-virtual` 3.14.11 or newer for the virtualized UI components.

## 0.26.3

### Patch Changes

- [#3270](https://github.com/stella/stella/pull/3270) [`f43eeec`](https://github.com/stella/stella/commit/f43eeecc7013b0deec45f6dbf272abe3da58b813) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A loading button shows only its loader, so a button with its own leading icon no longer spins two icons at once.

## 0.26.2

### Patch Changes

- [#3215](https://github.com/stella/stella/pull/3215) [`e87ce5f`](https://github.com/stella/stella/commit/e87ce5fd3bef938f09fb1db1aae950955ed5919c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep inspector rail scrollbars from narrowing the icon column and show a clear
  resize grip on hover or focus without changing its layout width.

## 0.26.1

### Patch Changes

- [#3141](https://github.com/stella/stella/pull/3141) [`088e15d`](https://github.com/stella/stella/commit/088e15d2cb4c37a1b7f7e5380bbca62ab1704ce2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use Temporal for calendar calculations and wall clocks, with a native implementation when available and a bundled fallback otherwise. Preserve serialized timestamps and existing Date-based library interfaces.

## 0.26.0

### Minor Changes

- [#3134](https://github.com/stella/stella/pull/3134) [`8668780`](https://github.com/stella/stella/commit/8668780fbc7ba60ecf40806c79d2b5f6ef1a6b87) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add inline color swatches with an optional custom-color popover, and preserve Escape dismissal from the custom hex input.

## 0.25.2

### Patch Changes

- [#3103](https://github.com/stella/stella/pull/3103) [`60b7e0f`](https://github.com/stella/stella/commit/60b7e0fc3428f1131519c8834c613cef3094a9df) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Tooltip` and `Popover` keep their popup in normal flow (`relative!`) and size the positioner to it on both axes (`w-max max-w-(--available-width)`, no `--positioner-height`). Base UI's popup viewport writes `position: absolute` inline on the popup for `side="top"` and `side="left"` to anchor size transitions; an out-of-flow popup contributes nothing to a `max-content` positioner, so every tooltip (default `side="top"`) positioned a 0px-wide box: the popup started at the anchor's centre instead of being centred on it, collision shifting never engaged, and a tooltip near the inline end painted past the viewport edge and widened the document.

## 0.25.1

### Patch Changes

- [#2939](https://github.com/stella/stella/pull/2939) [`b36e13f`](https://github.com/stella/stella/commit/b36e13ff49aef6d4fbfd2f476fbad4f3307e975e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align workspace view tabs with their toolbar and keep action space stable while switching views. Use the subtle scrollbar treatment for inspector content and rail scrolling.

- [#2947](https://github.com/stella/stella/pull/2947) [`6f86823`](https://github.com/stella/stella/commit/6f86823e5e9eb4f2b2a8027a021063b909ca44e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Exhaustiveness checks panic instead of returning the unhandled value, and a
  fallback after the assertion counts as returning it.

- [#2974](https://github.com/stella/stella/pull/2974) [`2ad98a4`](https://github.com/stella/stella/commit/2ad98a402e65877a433eb5061a05f4338b807b38) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Exhaustive switches panic on an impossible state instead of rendering a fallback.

## 0.25.0

### Minor Changes

- [#2932](https://github.com/stella/stella/pull/2932) [`56d9efa`](https://github.com/stella/stella/commit/56d9efa4e9c7a958ec2163b3336de494d14ae89e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A kanban band caption now reads as the parent of the columns it groups: its
  line stands on the same row height as the column headers and sets the band's
  name a step heavier than a column title, instead of a shorter line with a
  smaller label that left a group looking subordinate to its own columns. Folded,
  the band's vertical caption keeps that weight.
  `KANBAN_BAND_CAPTION_ROW_HEIGHT` is now the chrome row height.

  A column title also stays readable while its column scrolls past: the swatch,
  the name and the count hold the visible inline edge of a board scrolled
  sideways until the column itself is gone, so the cards under it are never left
  unlabelled. The title travels only as far as the row's own controls, which stay
  at the end of the row, and takes no surface of its own, so the accent a caller
  washes a header cell with goes on painting under it.

  A card's pinned identity row takes a stacking layer, so the positioned controls
  a card carries lower in its own body no longer paint over the name of the card
  they belong to while it scrolls out. The shell's hover actions share that layer
  and still win on tree order; a caller anchoring its own always-visible overlay
  to the same corner now needs a layer of its own.

  `WorkspaceShell` pins its top bar at the new `SHELL_CHROME_LAYER_CLASS_NAME`
  (`z-30`), above the sticky chrome a view pins inside the shell's own scroller.
  A board's header sits at `z-20` and its lane rows at `z-10`; when the shell's
  content column rather than the board is the scroll container, the two used to
  tie on z-index and paint order decided which one covered the other.

### Patch Changes

- [#2930](https://github.com/stella/stella/pull/2930) [`1623392`](https://github.com/stella/stella/commit/1623392d12744ae00bea7f585bed27074dfc9416) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A kanban card's hover-revealed actions no longer sit in the way while they are
  hidden. They took pointer events at rest and stayed visible on pointers that
  cannot hover, which left a small dead zone in the corner of every card: on a
  touch device a press there reached the actions instead of the card, so it never
  started the card's drag. Each pointer now has its own way to them — hover, tab,
  or, for a finger, opening the card, whose actions stay out while it is active.

## 0.24.0

### Minor Changes

- [#2915](https://github.com/stella/stella/pull/2915) [`45b6897`](https://github.com/stella/stella/commit/45b68970d4973ec35676b6c3b4e7ed5e41ff48d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Kanban board chrome now reads as one tight stack of rows: the column headers
  and every lane's own row share an exported height, and a lane's row is pinned
  on both axes, so its name and what each of its columns holds stay readable all
  the way down the lane. Bands keep their caption at the visible edge while the
  board scrolls sideways, cards can reveal their actions on hover, and the "add a
  card" row is drawn as the card it adds.

- [#2918](https://github.com/stella/stella/pull/2918) [`abe4ff7`](https://github.com/stella/stella/commit/abe4ff770b4efcf1d193e960e5b4d5575bfc11fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A workspace frame that describes neither an end rail nor an inspector now mounts no end dock at all, so its content area runs to the inline-end edge instead of reserving an empty 48px rail.

## 0.23.1

### Patch Changes

- [#2900](https://github.com/stella/stella/pull/2900) [`1e78a6a`](https://github.com/stella/stella/commit/1e78a6abf67d0d4a87015b1db1e86bda34b4f596) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A virtualized cell measures its pinned action before the first paint, so a card's sticky identity row rests under it from the first frame.

## 0.23.0

### Minor Changes

- [#2894](https://github.com/stella/stella/pull/2894) [`ad8ee17`](https://github.com/stella/stella/commit/ad8ee1726c7246487733c3c54653efef49e4573c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A card taller than the board it scrolls through keeps saying which card it is. `KanbanCardShell` takes a `stickyHeader` slot: whatever identifies the card (a code, a title) leads the card, pins under the chrome above it while the rest of the card passes behind it, and releases where the card ends, so the next card's row takes over. The slot is marked `data-kanban-card-sticky-header=""`, repaints the card's own surface over the card's own divider weight, and a card given none renders exactly as before. `KanbanVirtualCell` composes the offset the row rests at: the board's own `KANBAN_STICKY_TOP_VAR` plus the measured height of the cell's pinned action, published per row as `KANBAN_CARD_STICKY_TOP_VAR` (`--kanban-card-sticky-top`) with the virtualizer's own translation taken back out, since a transform between a sticky box and its scroll container is resolved in the translated space.

### Patch Changes

- [#2893](https://github.com/stella/stella/pull/2893) [`35dbb71`](https://github.com/stella/stella/commit/35dbb7146e3214fc99be568c5aa0b06bb8149e2a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Correct invalid utility classes in dialog, input, scroll, and toast primitives.

## 0.22.0

### Minor Changes

- [#2889](https://github.com/stella/stella/pull/2889) [`a7ffd5e`](https://github.com/stella/stella/commit/a7ffd5eadeb4f09e859bb9d0daf95a2ad7bc1a01) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A lane's controls stay reachable while its cells scroll. `KanbanSubgroupBoard` measures its sticky header block and publishes the reach on its scroll container as `KANBAN_STICKY_TOP_VAR` (`--kanban-sticky-top`), so anything that must stay readable rests just under the header and releases where its lane ends. `KanbanVirtualCell` takes `footerPlacement="sticky-start"`, which leads the rows with the `footer` and pins it there instead of closing the cell with it (marked `data-kanban-cell-footer="sticky-start"`, repainting the cell's own surface, accent wash included, over an opaque base so cards pass behind it), and the new `KanbanCollapsedBandCaption` keeps a folded band's name and count in view down a lane hundreds of cards tall. A cell that keeps its own bounded scroll surface is its own scroll container, where the board's header offset means nothing: reset the variable on such a cell so its action rests at the cell's own top.

### Patch Changes

- [#2887](https://github.com/stella/stella/pull/2887) [`f38684c`](https://github.com/stella/stella/commit/f38684c842ac1dd7dca0897a3afa56c80c202e48) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `Popover` and `Tooltip` size their positioner to the rendered popup (`w-max`, still capped by `max-w-(--available-width)`) instead of to `--positioner-width`, and pass an 8px `collisionPadding`. Base UI writes `--positioner-width` from the popup payload, so a popup whose content grew from local state (a picker view swapping to a wide editor view) left the positioner at the old width; Base UI positions and collision-tests the positioner, so `shift()` saw no overflow while the popup rendered wider and ran past the viewport edge. `max-content` also tracks `--popup-width` as it interpolates, so payload transitions keep animating their width and no longer need the variable on the positioner.

## 0.21.0

### Minor Changes

- [#2871](https://github.com/stella/stella/pull/2871) [`c15d115`](https://github.com/stella/stella/commit/c15d1159d9f211d5ac6ce460b3254d927a9f1bc1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - - `@stll/ui/context-menu`: the right-click `ContextMenu` (actions with icons, submenus, separators, a `checked` mark, and `closeOnClick` for toggles) moves from the app into the kit.
  - `SidebarMenuButton` `size="rail"` centres its icon while the sidebar is collapsed: the label leaves the flow instead of only fading out.
  - `KanbanSubgroupBoard` spends one row on an open lane's chrome instead of two: the per-column count row now renders only while a lane is collapsed (an open lane shows its cells, and a folded band's slot carries its own count), and the header and lane paddings tighten.

## 0.20.0

### Minor Changes

- [#2843](https://github.com/stella/stella/pull/2843) [`d5170f5`](https://github.com/stella/stella/commit/d5170f5ea212deee686d5d8d6bfa0a431e2657d6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `InspectorEntityTab` (a rail tab for an open entity: the active tab's icon or a short glyph for every inactive one, with a tooltip and a middle-click close) and its `entityTabGlyph` helper, plus `InspectorFacetBar` (the inspector's overflow-aware row of facet chips) to `@stll/ui/inspector`, so a host can render the same open-entity rail and facet row without rebuilding them locally.

- [#2850](https://github.com/stella/stella/pull/2850) [`1943eed`](https://github.com/stella/stella/commit/1943eed7b652379b67522905518f06b4cd771e36) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an optional `accent` prop to `KanbanVirtualCell` (`@stll/ui/kanban`) so a host can carry a column's option colour onto the cell surface itself, not just its header swatch. With no `accent`, the surface renders exactly as before. With an `accent`, the resting surface gets a faint colour-derived tint, and while `active` is also set (a card dragged over the cell) the tint strengthens into an accent-coloured wash and ring, replacing the generic highlight instead of layering under it.

- [#2845](https://github.com/stella/stella/pull/2845) [`9dd7ff4`](https://github.com/stella/stella/commit/9dd7ff4554ffafc615f5495fd340619576c7a589) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a generic, host-agnostic sidebar shell at `@stll/ui/sidebar`: `SidebarProvider`/`useSidebar` (controlled or uncontrolled open state, mobile sheet, icon-collapse), `Sidebar`, `SidebarHeader`/`Content`/`Footer`/`Separator`, the `SidebarGroup*` family, the `SidebarMenu*` family (with a tooltip shown only while collapsed), `SidebarInset`, `SidebarRail`, `SidebarTrigger`, and the `SIDEBAR_WIDTH_PX`/`SIDEBAR_WIDTH_ICON_PX` size constants.

- [#2854](https://github.com/stella/stella/pull/2854) [`47d3d57`](https://github.com/stella/stella/commit/47d3d5741d51d8b4e70f34cd7ab4535deb12fd0d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `WorkspaceFrame`'s described composition can now render its navigation through the sidebar shell from `@stll/ui/sidebar`. Pass `navigation.sidebar` to get the same collapsible sidebar Stella's own app uses: a header row at toolbar height with a brand slot and a collapse toggle, the described items as sidebar menu buttons with labels while expanded and tooltips while collapsed, and the footer slot below. `open`, `onOpenChange`, `defaultOpen`, and `forceCollapsed` pass through to the sidebar provider so the host owns persistence. Without `navigation.sidebar`, the frame renders the application rail exactly as before.

  `WorkspaceViewSwitcher`'s strip is now one toolbar row (`TOOLBAR_ROW_HEIGHT`), the same height as the frame's top bar and a kanban column header, instead of taking its height from the tabs inside it.

  `SidebarMenuButton` gains `size="rail"`: a 44px target while expanded and while collapsed to the icon rail, for a sidebar that stands in for the application rail.

  `@stll/ui/sidebar` types the custom properties it sets on a local style type instead of a package-private module augmentation, so a consumer compiling the module from source no longer fails on `--sidebar-width`.

## 0.19.0

### Minor Changes

- [#2837](https://github.com/stella/stella/pull/2837) [`df70e4e`](https://github.com/stella/stella/commit/df70e4ee1031c6488686ffe82594e3cb026c5193) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `composer` module (the composer box tokens, `ComposerStatusRow`, `ComposerPicker`, and the send-button and picker-trigger classes) and the `landing` module (`LandingLayout`, `LandingGreeting`, `LandingSection` and its rows), so every home screen and composer surface renders one shell instead of copying its classes.

### Patch Changes

- [#2840](https://github.com/stella/stella/pull/2840) [`b08e83e`](https://github.com/stella/stella/commit/b08e83e935a5078f2b5a771a72c5a8c13750e3d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A folded kanban band peeks open only while a card is being dragged over it: a plain hover, a column reorder drag, or any other native drag passing over the board no longer opens it, and a board that drives its own drag-and-drop (for example dnd-kit) can now report its drag directly to open the peek instead of relying on native drag events.

- [#2842](https://github.com/stella/stella/pull/2842) [`d751a9c`](https://github.com/stella/stella/commit/d751a9c92ae4f3a6d746b4141e4fe178d49bbfca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The kanban column header takes the shared chrome row height so column tops align with the rows above them.

## 0.18.0

### Minor Changes

- [#2829](https://github.com/stella/stella/pull/2829) [`6fb442a`](https://github.com/stella/stella/commit/6fb442ad7da2a21f7540e06029086bd04ee559a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `chip` Button size (a 28px pill at every breakpoint, for chip rows beside a composer) and the `scrollbar-none` utility (a scroll container with no scrollbar and no reserved track). Remove the `scrollbar-hover` utility, which had no remaining consumer.

### Patch Changes

- [#2832](https://github.com/stella/stella/pull/2832) [`af89254`](https://github.com/stella/stella/commit/af89254e3173eec3551f027f12fe1490624670b5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A kanban band folded from its caption no longer peeks straight back open under the resting pointer, and a peeked band stays open while the pointer moves between its caption and its columns instead of folding and reopening on every crossing.

## 0.17.1

### Patch Changes

- [#2805](https://github.com/stella/stella/pull/2805) [`3804984`](https://github.com/stella/stella/commit/380498454502c3593e8c2c84b070c6edaee24321) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Kanban column bands take a caption's height, not a panel's. The band line is
  one 28px row (toggle, swatch, name, count) over a hairline instead of a boxed
  header, bands no longer stretch to the tallest one, and a folded band shows
  only its toggle in that line while its name is set vertically in the narrow
  column body over the count. A folded band peeks open on pointer movement
  inside its slot rather than on entering it, so a band folded under a resting
  pointer stays folded; while it peeks, its caption keeps reporting the band
  collapsed and the toggle pins it open instead of closing it again.

## 0.17.0

### Minor Changes

- [#2794](https://github.com/stella/stella/pull/2794) [`6e437b5`](https://github.com/stella/stella/commit/6e437b5eca2beba037c380a8a7475055df41c0f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Kanban column bands: a select property's options can belong to named groups,
  and the board shows a group's columns under one band header that folds into a
  single narrow lane.

  - `@stll/workspace-model`: `WorkspacePropertyOptionGroup`, `groups` on a
    select definition and `groupId` on an option, plus
    `resolveWorkspacePropertyOptionGroups`, which lays options out by group in
    sort order and reports an undeclared or split group instead of repairing it.
  - `@stll/ui/kanban`: `KanbanColumnBand` on `KanbanGroupOption` and
    `KanbanGroup`; `resolveKanbanColumnBands` (contiguous runs, rejects a band
    that resumes after another column); `KanbanColumnBandHeader`; and
    `KanbanSubgroupBoard` renders band headers over banded columns, folds a
    collapsed band into one slot per row whose hidden cells stay reachable
    through `renderCollapsedBandCell`, peeks a folded band open while a pointer
    rests on it, and accepts controlled collapse through `isBandCollapsed` /
    `onBandCollapsedChange`. The column width and gap are now exported
    constants.
  - `@stll/workspace-ui`: saved view state `version: 2` adds
    `group.collapsedBands`; `normalizeKanbanSavedViewState` lifts a version 1
    state; `presentKanbanBoard` returns the presented `bands` with the view's
    fold applied; `createWorkspaceKanbanSchema` carries an option's `band`
    through to its column.

## 0.16.1

### Patch Changes

- [#2786](https://github.com/stella/stella/pull/2786) [`0aeaa0f`](https://github.com/stella/stella/commit/0aeaa0f1fab5c562d153dce4338e2c039afb86b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `InspectorDock` keeps the permanent rail on the pane's inline-start edge, the
  same order as the workspace inspector panel. Collapsed, the rail is still the
  whole dock on the viewport edge; expanded, the pane now opens beyond the rail
  instead of between the content and the rail, so the rail's tabs and toggle
  stay beside the content they describe.

## 0.16.0

### Minor Changes

- [#2770](https://github.com/stella/stella/pull/2770) [`baa8677`](https://github.com/stella/stella/commit/baa86771abbe8e7f50d1ced611a434328a478b3c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `KanbanCellAction`, the shared full-width ghost row that ends a kanban cell with its add action, so every board renders the same footer.

### Patch Changes

- [#2769](https://github.com/stella/stella/pull/2769) [`0e93dee`](https://github.com/stella/stella/commit/0e93deec1bcf1284fe6b61fe24dde916ee53b29d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep combobox, select, and menu item content inside the popup: the content track now shrinks below its content so truncating children clip instead of widening the item.

## 0.15.0

### Minor Changes

- [#2750](https://github.com/stella/stella/pull/2750) [`0751826`](https://github.com/stella/stella/commit/0751826516062111ad9491b95aaad9ee86878a36) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a numeric input with separate editable and canonical values, and keep portal-backed select surfaces readable under dark color schemes.

### Patch Changes

- [#2754](https://github.com/stella/stella/pull/2754) [`23c39cf`](https://github.com/stella/stella/commit/23c39cf74812da26020e97b7c9a9ce12259ea707) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Render Kanban boards without a subgroup as a single row of typed cells.

## 0.14.0

### Minor Changes

- [#2733](https://github.com/stella/stella/pull/2733) [`e1f2d5c`](https://github.com/stella/stella/commit/e1f2d5c72d266783f757bc0f99c17719f9798dd0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a descriptor-driven workspace frame that owns application navigation and inspector chrome.

### Patch Changes

- [#2732](https://github.com/stella/stella/pull/2732) [`81da3b3`](https://github.com/stella/stella/commit/81da3b39ec8044e9398ee4c01f7bbbdd9a36de36) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose each Kanban swimlane cell's row count to the typed render-cell
  primitive, including explicit zero counts for empty intersections. Add typed
  terminal destination columns to the matrix and drop intent contract.

## 0.13.0

### Minor Changes

- [#2695](https://github.com/stella/stella/pull/2695) [`5a4fa91`](https://github.com/stella/stella/commit/5a4fa911178e25717079e00d048d3a38daf50e7b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow sortable Kanban boards to configure mouse drag activation distance while preserving the default touch and keyboard behavior.

## 0.12.1

### Patch Changes

- [#2661](https://github.com/stella/stella/pull/2661) [`fb97db5`](https://github.com/stella/stella/commit/fb97db59eb4756fd6b0bd82ce42c3016d6946d66) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep flex-based route content stretched inside the workspace shell scroller.

- [#2668](https://github.com/stella/stella/pull/2668) [`e72a4f2`](https://github.com/stella/stella/commit/e72a4f277e6bf76b558d8f5f1bf4db286fc18929) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the responsive action toolbar for compact workspace controls and allow
  single-purpose shells to omit a compact navigation trigger.

## 0.12.0

### Minor Changes

- [#2635](https://github.com/stella/stella/pull/2635) [`88bf7fb`](https://github.com/stella/stella/commit/88bf7fb898ece322c3b7d2aa015dcb7b5d1da8a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a card drag surface that preserves embedded controls and scrolling while supporting whole-card drag activation.

- [#2573](https://github.com/stella/stella/pull/2573) [`0b7892b`](https://github.com/stella/stella/commit/0b7892bd9b3b440db2da3604ca05c806d458e98f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let virtual Kanban cells own typed scroll-element drop targets and their sortable context. Add two-axis keyboard navigation, explicit item or handle activation, outside-board cancellation, overlay stacking, and pointer/touch auto-scroll defaults.

### Patch Changes

- [#2639](https://github.com/stella/stella/pull/2639) [`58c51a3`](https://github.com/stella/stella/commit/58c51a3018ca64ed898e1598b1daba6fe7a71bc8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Drop a Kanban drag on the cell or item the pointer, touch, or keyboard actually reached. dnd-kit computes collisions while rendering but publishes the resulting drop target a render later, and resolves a drop from that published value; because a single move produces a single render, a drag that ended right after its last move landed the item on the previous target. Every board sensor now waits for the published target to match the computed collision before ending the drag.

  Keyboard navigation to a row a virtual cell has not mounted yet is held to the same rule: ending while that row is still being scrolled into view waits for it rather than committing the row the drag had left, and cancels instead of dropping somewhere the user never navigated to if the board cannot reach it.

- [#2642](https://github.com/stella/stella/pull/2642) [`00bd34d`](https://github.com/stella/stella/commit/00bd34d7b6d4204749730813ae2cde4a2e82047e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Restore keyboard card dragging and preserve nested control input events.

## 0.11.1

### Patch Changes

- [#2589](https://github.com/stella/stella/pull/2589) [`1e696fb`](https://github.com/stella/stella/commit/1e696fbccf05cd26b899c161952c81ae323c4b80) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep Select's derived label callback stable across parent renders.

## 0.11.0

### Minor Changes

- [#2596](https://github.com/stella/stella/pull/2596) [`c56a0c7`](https://github.com/stella/stella/commit/c56a0c7e97ef276b1353a7621e4658b2d9f2ada0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Make responsive navigation ownership explicit in `WorkspaceShell`, with a shell-managed compact sheet contract for hosts that do not already provide responsive navigation.

## 0.10.0

### Minor Changes

- [#2594](https://github.com/stella/stella/pull/2594) [`37b6437`](https://github.com/stella/stella/commit/37b64377f9806be3da0a9cf9b33e7b984e46ed1a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace the partial application frame with a complete fixed-viewport workspace shell and permanent typed end rail. This pre-1.0 breaking minor requires navigation, sticky top chrome, and an inline-end dock; chat must be wired or explicitly unavailable.

## 0.9.1

### Patch Changes

- [#2561](https://github.com/stella/stella/pull/2561) [`12c66de`](https://github.com/stella/stella/commit/12c66de9a101424ff6b93f8fc8359ebcc5f18e33) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve a board's group identifier union through grouping, saved-view, picker, and atomic drop-intent APIs.

## 0.9.0

### Minor Changes

- [#2533](https://github.com/stella/stella/pull/2533) [`e25afb5`](https://github.com/stella/stella/commit/e25afb5a513b7dc76d8ad692245af452685c4eff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add typed Group and Sub-group board matrices, reusable swimlane and virtual-cell renderers, atomic drop intents, and persisted board-presentation adapters.

## 0.8.0

### Minor Changes

- [#2551](https://github.com/stella/stella/pull/2551) [`7c0d6fb`](https://github.com/stella/stella/commit/7c0d6fb9003b917202449450bdfd7362d4089bfb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add reusable inspector tabs and compact application rails that share stella's dock sizing, scroll ownership, and sidebar control rhythm.

- [#2528](https://github.com/stella/stella/pull/2528) [`9c2cc2d`](https://github.com/stella/stella/commit/9c2cc2daff89dda2cc2508e2c1dca6bde834dc57) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export a shared ordered control-size contract and use it consistently across text inputs, textareas, selects, comboboxes, and command inputs.

### Patch Changes

- [#2538](https://github.com/stella/stella/pull/2538) [`a4062b2`](https://github.com/stella/stella/commit/a4062b260031fe8fda587ea7e8bf2e2841349523) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow application shell content to shrink within its flex layout.

## 0.7.0

### Minor Changes

- [#2524](https://github.com/stella/stella/pull/2524) [`746d6f3`](https://github.com/stella/stella/commit/746d6f3ecee8e92aa433bc4b30c5507ed5e3bb53) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the shared review chrome: status badge, severity dot, decision actions, comment card, author avatar, out-of-date notice, and diff text.

- [#2530](https://github.com/stella/stella/pull/2530) [`62e2d3e`](https://github.com/stella/stella/commit/62e2d3eda8809f5cd6996cb6e3b1515cd18da1f2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an `ApplicationShell` primitive for application navigation, page chrome, and optional inspector layouts.

## 0.6.0

### Minor Changes

- [#2502](https://github.com/stella/stella/pull/2502) [`26acf32`](https://github.com/stella/stella/commit/26acf32c18edbcd71ebc3f29ba2999676bc90390) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add accessible sortable-board primitives with pointer, touch, and keyboard input support.

- [#2431](https://github.com/stella/stella/pull/2431) [`7f66d10`](https://github.com/stella/stella/commit/7f66d10919fee6037d16fac69a1dff08125cffb8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `Loader` and `LoaderState` primitives for indeterminate loading states, and restore bordered inspector rail tabs.

## 0.5.2

### Patch Changes

- [#2412](https://github.com/stella/stella/pull/2412) [`e152e00`](https://github.com/stella/stella/commit/e152e00d04ec923758e5cece8033c46f87469c48) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Render inspector rail tabs as canonical square active chips.

## 0.5.1

### Patch Changes

- [#2345](https://github.com/stella/stella/pull/2345) [`3bf2e63`](https://github.com/stella/stella/commit/3bf2e63080436a16dad0a46958049850ec5831c4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `use-latest` export; migrate internal render-body ref mirrors to it so affected components stay React Compiler-compatible.

## 0.5.0

### Minor Changes

- [#2327](https://github.com/stella/stella/pull/2327) [`f43667b`](https://github.com/stella/stella/commit/f43667bfa8dccca5f4c4e622bf6f80972ed349d6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an entity-agnostic data-table renderer with empty, loading, and accessible row-action states.

## 0.4.0

### Minor Changes

- [#2300](https://github.com/stella/stella/pull/2300) [`77825df`](https://github.com/stella/stella/commit/77825dfdee54a9d3b065afa3b5504aaa55050bd8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export entity-agnostic calendar primitives and a resource calendar with half-open date-range placement.

- [#2297](https://github.com/stella/stella/pull/2297) [`d2dcd0f`](https://github.com/stella/stella/commit/d2dcd0f1df22dffc91ba779e6c278b18825f1932) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the kanban card drag lifecycle and horizontal board auto-scroll from
  `@stll/ui/kanban`. Card payloads and drop persistence stay with the application;
  the package owns the shared drag preview and overflow-boundary behaviour. The
  Atlaskit v3 is a peer contract, so drag sources, targets, and monitors share one
  adapter instance.

## 0.3.0

### Minor Changes

- [#2266](https://github.com/stella/stella/pull/2266) [`5388db6`](https://github.com/stella/stella/commit/5388db63ae1c431da728845f4ae5d1f89f927e18) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the kanban board's grouping and the option-colour token.

  `@stll/ui/kanban` carries the board's column resolution and its two pieces of
  chrome. A board's columns come from a schema the caller supplies: the properties
  it may group by, plus built-in group resolvers for columns that come from
  somewhere other than a property. The module reads nothing off a row, so what a
  row is stays entirely with the caller. Alongside it, `KanbanCardShell` holds the
  card's border, hover lift, active ring and drag wrapper, and
  `KanbanColumnHeader` holds the header row's rhythm; a card that opens nothing
  gets neither a button role nor a tab stop.

  `@stll/ui/option-color` is the colour token user-chosen options are stored as:
  one of sixteen named presets resolving to the theme's `--option-*` custom
  properties, or a hex string resolving to a `color-mix` against the current
  background. The indirection is what keeps a stored colour theme-aware, and the
  resolver had been written out twice outside the package.

- [#2276](https://github.com/stella/stella/pull/2276) [`2f7f773`](https://github.com/stella/stella/commit/2f7f773f8b9c0a14511a796a40821a35943b3b13) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the data table's column schema.

  `@stll/ui/data-table` describes what a table's columns are, independent of how
  they draw: an ordered list of descriptors, each with an id, a label, a starting
  width, its capabilities (sort, hide, resize, pin) and an emphasis. Nothing in it
  looks inside a descriptor's render payload, so a caller keeps its own
  exhaustively checked union there and the schema stays free of any idea about
  what a row holds.

  Two rules belong to the schema rather than to a renderer: a column that cannot
  be hidden stays visible whatever the stored hidden list says, so a stale list
  cannot strand a table without its selection column; and `duplicateColumnIds`
  reports a repeated id, which would otherwise drop a column silently because the
  table keys by id.

### Patch Changes

- [#2272](https://github.com/stella/stella/pull/2272) [`794eca0`](https://github.com/stella/stella/commit/794eca0b7d4d615d78f899b1629eff21831bd530) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Outline rail entries take an optional `title`, rendered after a non-truncating label; `meta` stays right-pinned. The tooltip shows both.

- [#2271](https://github.com/stella/stella/pull/2271) [`314a468`](https://github.com/stella/stella/commit/314a4685593298e63f017c466125b7348f9f9858) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Toggling an outline rail branch keeps the toggled row where it was instead of re-pinning it to its sticky offset.

## 0.2.0

### Minor Changes

- [#2260](https://github.com/stella/stella/pull/2260) [`9c7604a`](https://github.com/stella/stella/commit/9c7604a144b2566b0b27b0d81ba6c2d2cd63f213) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish the design system as a versioned package with an explicit export map.

  `@stll/ui` was a private workspace whose `exports` were wildcards over `./src`,
  so nothing checked that a module belonged in the design system: the boundary
  between reusable primitive and application code was a convention. It now
  declares one flat subpath per module — `@stll/ui/button`, `@stll/ui/use-mobile`,
  `@stll/ui/utils`, `@stll/ui/inspector` — plus `sideEffects: false` and peer
  dependencies on React, Base UI, and Tailwind, and builds with tsdown to one
  output module per source module with declarations.

  The grouped subpaths `@stll/ui/components/<name>`, `@stll/ui/hooks/<name>`, and
  `@stll/ui/lib/<name>` are deprecated. They still resolve to the same modules
  and will be removed after this minor.

  `@stll/ui/theme.css` is now the only stylesheet the package exports: the token
  map, the palettes, the base layer, and the custom utilities. No compiled CSS
  ships, and each application owns its own Tailwind entry rather than importing a
  repository-specific one from the package. The dockable inspector pane is a
  module of the package (`@stll/ui/inspector`) rather than markup and arithmetic
  spread across route files.
