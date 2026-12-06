// Enter and exit motion for every overlay @stll/ui paints: dialogs, alert
// dialogs, sheets, toasts and anchored popups. Travel (a scale or a translate
// between `data-starting-style`/`data-ending-style` and the open state) runs
// only under `motion-safe`; when the reader asks for reduced motion the overlay
// keeps its opacity fade and nothing moves. overlay-motion.test.ts keeps
// enter/exit travel classes out of every other file in the package, so a new
// overlay takes its motion from here.

/**
 * Narrows a popup's transition to its opacity under reduced motion, so a state
 * that still shifts it (a dialog stepping back behind a nested one) changes
 * without travel while the fade keeps its duration and easing.
 */
const FADE_ONLY_WHEN_REDUCED = "motion-reduce:transition-opacity";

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

export const OVERLAY_MOTION_CLASS_NAMES = {
  /** Dialog and alert dialog popup: a slight scale, a lift when nested. */
  dialogPopup: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98 motion-safe:data-nested:data-ending-style:translate-y-8 motion-safe:data-nested:data-starting-style:translate-y-8`,
  /**
   * A dialog pinned to the bottom edge below `sm` rises from it. Its opacity is
   * pinned there to hide it behind a nested dialog, which outranks the popup's
   * own fade, so the fade that replaces the rise is restated for that width.
   */
  dialogBottomSheet:
    "max-sm:motion-safe:data-ending-style:translate-y-4 max-sm:motion-safe:data-starting-style:translate-y-4 max-sm:motion-reduce:data-ending-style:opacity-0 max-sm:motion-reduce:data-starting-style:opacity-0",
  /** Sheet popup: slides in from the edge it is attached to. */
  sheetPopup: FADE_ONLY_WHEN_REDUCED,
  sheetSide: SHEET_SIDE_MOTION,
  /** Popover, tooltip, preview card: scales from its anchor both ways. */
  anchoredPopup: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98`,
  /** Anchored popup that scales in from its anchor and only fades out. */
  anchoredPopupEnter: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-starting-style:scale-98`,
  /**
   * Cancels `anchoredPopupEnter`'s scale for a popup whose content must keep
   * its size while it opens (a date grid whose cells would shrink below their
   * touch size).
   */
  anchoredPopupEnterUnscaled: "motion-safe:data-starting-style:scale-100",
  /** Stacked toast: transform, opacity and height normally; a fade only when reduced. */
  toastFadeOnlyWhenReduced:
    "motion-reduce:transition-opacity motion-reduce:data-starting-style:opacity-0",
  /** Stacked toast enter from, and plain exit towards, its screen edge. */
  toastTravel: [
    "motion-safe:data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--toast-inset)))]",
    "motion-safe:data-[position*=bottom]:data-starting-style:transform-[translateY(calc(100%+var(--toast-inset)))]",
    "motion-safe:data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateY(calc(100%+var(--toast-inset)))]",
  ].join(" "),
  /**
   * A swiped toast leaves in the direction the reader's finger threw it,
   * starting from where the finger let go (`--toast-swipe-movement-*`). The
   * reader drives that movement, so it is not gated on `motion-safe`; under
   * reduced motion the transform is not transitioned and the toast leaves at
   * once.
   */
  toastSwipeExit: [
    "data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
    "data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
    "data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]",
    "data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]",
    "data-expanded:data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
    "data-expanded:data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
    "data-expanded:data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]",
    "data-expanded:data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]",
  ].join(" "),
} as const;
