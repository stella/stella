// Dialog, alert dialog and sheet motion and their shared backdrop; see
// overlay-motion.ts for the motion rules.

import { FADE_ONLY_WHEN_REDUCED } from "./overlay-motion";

const SHEET_SIDE_MOTION = {
  "block-end":
    "motion-safe:data-ending-style:translate-y-8 motion-safe:data-starting-style:translate-y-8",
  "block-start":
    "motion-safe:data-ending-style:-translate-y-8 motion-safe:data-starting-style:-translate-y-8",
  "inline-start":
    "motion-safe:data-ending-style:-translate-x-8 motion-safe:data-starting-style:-translate-x-8 motion-safe:rtl:data-ending-style:translate-x-8 motion-safe:rtl:data-starting-style:translate-x-8",
  "inline-end":
    "motion-safe:data-ending-style:translate-x-8 motion-safe:data-starting-style:translate-x-8 motion-safe:rtl:data-ending-style:-translate-x-8 motion-safe:rtl:data-starting-style:-translate-x-8",
} as const;

/**
 * Below `sm` a bottom-sheet or fullscreen dialog pins its opacity to hide it
 * behind a nested dialog, which outranks the popup's own fade, so the fade is
 * restated for that width when the reader asks for reduced motion.
 */
const SMALL_SCREEN_REDUCED_FADE =
  "max-sm:motion-reduce:data-ending-style:opacity-0 max-sm:motion-reduce:data-starting-style:opacity-0";

export const DIALOG_MOTION = {
  /** Dialog and alert dialog popup: a slight scale, a lift when nested. */
  popup: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98 motion-safe:data-nested:data-ending-style:translate-y-8 motion-safe:data-nested:data-starting-style:translate-y-8`,
  /** A dialog pinned to the bottom edge below `sm` rises from it. */
  bottomSheet: `max-sm:motion-safe:data-ending-style:translate-y-4 max-sm:motion-safe:data-starting-style:translate-y-4 ${SMALL_SCREEN_REDUCED_FADE}`,
  /** A dialog that fills the screen below `sm` fades there. */
  fullscreen: SMALL_SCREEN_REDUCED_FADE,
  /** Sheet popup: slides in from the edge it is attached to. */
  sheetPopup: FADE_ONLY_WHEN_REDUCED,
  sheetSide: SHEET_SIDE_MOTION,
} as const;

/**
 * The dimmed layer behind every modal surface: dialog, alert dialog, sheet
 * and the command dialog (which renders through the dialog).
 *
 * iOS Safari 26 paints the page under its translucent toolbars, and a
 * `fixed` layer there stops at the toolbar edge, so after a dismissal the
 * page can stay clipped above it. On iOS WebKit (the only engine with
 * `-webkit-touch-callout`) the backdrop is `absolute` against the body,
 * which theme.css makes `position: relative`, so it spans the whole document
 * and with it the area under the toolbars; `min-h-dvh` keeps a body shorter
 * than the screen covered.
 */
export const MODAL_BACKDROP_CLASS_NAME =
  "fixed inset-0 min-h-dvh bg-black/32 backdrop-blur-sm transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0 supports-[-webkit-touch-callout:none]:absolute";
