// Enter and exit motion for the overlays @stll/ui paints. Travel (a scale or a
// translate between `data-starting-style`/`data-ending-style` and the open
// state) runs only under `motion-safe`; when the reader asks for reduced motion
// the overlay keeps its opacity fade and nothing moves. The owner is split by
// surface (overlay-motion.ts for anchored popups, overlay-motion-dialog.ts,
// overlay-motion-toast.ts) so a surface's stylesheet scan only pulls in the
// classes it renders. overlay-motion.test.ts keeps enter/exit travel classes
// out of every other file in the package.

/**
 * Narrows a popup's transition to its opacity under reduced motion, so a state
 * that still shifts it (a dialog stepping back behind a nested one) changes
 * without travel while the fade keeps its duration and easing.
 */
export const FADE_ONLY_WHEN_REDUCED = "motion-reduce:transition-opacity";

/** Popover, tooltip, preview card and other popups tied to an anchor. */
export const ANCHORED_POPUP_MOTION = {
  /** Popover, tooltip, preview card: scales from its anchor both ways. */
  popup: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98`,
  /** Anchored popup that scales in from its anchor and closes at once. */
  enter: `${FADE_ONLY_WHEN_REDUCED} motion-safe:data-starting-style:scale-98`,
  /**
   * Cancels `anchoredPopupEnter`'s scale for a popup whose content must keep
   * its size while it opens (a date grid whose cells would shrink below their
   * touch size).
   */
  enterUnscaled: "motion-safe:data-starting-style:scale-100",
} as const;
