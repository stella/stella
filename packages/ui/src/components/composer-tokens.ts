// The composer's tokens as plain strings, with no React or DOM: the web's
// composer (./composer.tsx) and the mobile app's both read them, so the two
// boxes cannot drift apart.

/**
 * The tokens a composer's paint shares: the box, its text, its round
 * controls, its text region's cap and the rows beside it. The box's layout
 * (where the text sits, where the controls sit, when it switches between
 * the two) is not a token: it belongs to `ComposerFrame` (./composer-frame.tsx
 * and its React Native twin ./composer-frame.native.tsx), and every composer
 * renders through it, so no surface can lay text and controls out by hand.
 */

/** Shared responsive size for the two round controls flanking a composer. */
export const COMPOSER_CONTROL_BUTTON_SIZE = "icon-sm" as const;

/** The bordered box: background, radius, border, colour transition. The
 *  radius is the docked bar's original `rounded-2xl`: at the compact row's
 *  stature it reads as a soft pill, which is the shape the composers were
 *  meant to unify on. */
export const COMPOSER_BOX_CLASS = "bg-background rounded-2xl border";

/**
 * Background for chrome floating over a document page (the docked composer,
 * the suggestion stepper, preset chips). In light mode the rendered page
 * reads as white paper in every accent palette, while `--popover` follows
 * the palette (Flexoki `#fffcf0`, Nord `#eceff4`): solid but visibly
 * hue-tinted against the document. These surfaces are anchored to the
 * document instead: white in light; in dark the page follows the theme, so
 * the popover token stays correct.
 */
export const DOC_FLOAT_SURFACE_CLASS =
  "[--doc-float-surface:var(--color-white)] dark:[--doc-float-surface:var(--popover)] bg-(--doc-float-surface)";

/**
 * The most a composer's text region grows to before it scrolls: 16 lines of
 * the web's `leading-5`, 320 points on a phone. Both `ComposerFrame`
 * renderers cap their text region with it; the controls and the attachments
 * sit outside the region, so they stay put while the text scrolls.
 */
export const COMPOSER_TEXT_REGION_MAX_HEIGHT_CLASS = "max-h-80";

/**
 * Text stature of the editor and every placeholder painted over it. Phones
 * get 16px, like every field (`text-base sm:text-sm`): iOS zooms the page
 * into a focused field with smaller text. The line stays `leading-5`, which
 * the bar's 44px row is built on.
 */
export const COMPOSER_TEXT_CLASS = "text-base leading-5 sm:text-sm";

/**
 * One line of a phone composer's text, in points: the line of the native
 * field's `text-base`, which a thumb-sized composer uses where the web's
 * reads `text-sm`. The native `Textarea` sets it and the native
 * `ComposerFrame` measures the text against it.
 */
export const COMPOSER_NATIVE_LINE_HEIGHT = 24;

/**
 * The round, foreground-filled primary control at the action row's end:
 * the chat's send/stop/retry button and the law home's submit. `size-7`
 * pins the circle to the (+) trigger's diameter at every breakpoint
 * (`icon-sm` alone is 32px below `sm`), so a row's two round ends match.
 */
export const COMPOSER_SEND_BUTTON_CLASS =
  "bg-foreground text-background hover:bg-foreground/90 size-7 shrink-0 rounded-full";

/**
 * A picker in the status row under the box (the chat's matter picker, the
 * law home's scope and jurisdiction): quiet text with a hover surface, so
 * the row stays subordinate to the box above it.
 */
export const COMPOSER_PICKER_TRIGGER_CLASS =
  "text-muted-foreground hover:text-foreground hover:bg-accent inline-flex min-w-0 shrink items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs";

/**
 * The slim status row under a composer box (`ComposerStatusRow`), with a
 * middle slot: three columns whose sides share the remaining width, so the
 * middle stays centred. A loading view draws the row from the same class.
 */
export const COMPOSER_STATUS_ROW_CENTERED_CLASS =
  "text-muted-foreground @container mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 px-1 text-xs";

/** The status row without a middle slot: a start cluster and an end slot. */
export const COMPOSER_STATUS_ROW_CLASS =
  "text-muted-foreground mt-1.5 flex items-center justify-between gap-2 px-1 text-xs";
