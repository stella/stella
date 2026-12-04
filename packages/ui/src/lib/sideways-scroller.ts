// A phone is narrow enough that anything wider than its box makes the box
// scroll sideways. The phone layout check (apps/web/e2e/helpers/phone-layout.ts)
// reports every box that does, so its content wraps or stacks instead. A box
// built to scroll sideways says so: an `overflow-x-auto` class names that
// axis alone, and a box that cannot carry one (a tab strip, a board that
// scrolls both ways) carries this attribute.

export const SIDEWAYS_SCROLLER_ATTRIBUTE = "data-scrolls-sideways";

/** Spread onto a box whose content is meant to scroll sideways. */
export const SIDEWAYS_SCROLLER_PROPS = {
  [SIDEWAYS_SCROLLER_ATTRIBUTE]: "",
} as const;
