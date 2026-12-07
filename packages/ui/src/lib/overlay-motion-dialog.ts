// Dialog, alert dialog and sheet motion; see overlay-motion.ts for the rules.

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

export const DIALOG_MOTION = {
  /** Dialog and alert dialog popup: a slight scale, a lift when nested. */
  popup: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98 motion-safe:data-nested:data-ending-style:translate-y-8 motion-safe:data-nested:data-starting-style:translate-y-8`,
  /**
   * A dialog pinned to the bottom edge below `sm` rises from it. Its opacity is
   * pinned there to hide it behind a nested dialog, which outranks the popup's
   * own fade, so the fade that replaces the rise is restated for that width.
   */
  bottomSheet:
    "max-sm:motion-safe:data-ending-style:translate-y-4 max-sm:motion-safe:data-starting-style:translate-y-4 max-sm:motion-reduce:data-ending-style:opacity-0 max-sm:motion-reduce:data-starting-style:opacity-0",
  /** Sheet popup: slides in from the edge it is attached to. */
  sheetPopup: FADE_ONLY_WHEN_REDUCED,
  sheetSide: SHEET_SIDE_MOTION,
} as const;
