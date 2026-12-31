/**
 * How far, at most, a control's touch area reaches past its own box under a
 * coarse pointer, on every side: half the 4px gap between the controls of
 * the densest row. Two controls 4px apart therefore never reach over each
 * other's face, in either direction of writing, so a tap on a control's
 * edge always reaches that control and never its neighbour. Every control
 * that draws a coarse-pointer hit area takes it from here.
 */
export const TOUCH_TARGET_REACH_PX = 2;

/**
 * The coarse-pointer hit area of a control: an invisible `::after` that
 * covers the control's box and reaches `TOUCH_TARGET_REACH_PX` past its
 * padding edge on every side (past a 1px border, 1px), so it is centred on
 * the control whatever its size or the line's direction. The control must be
 * positioned (`relative`) for the area to follow it. A small control relies
 * on its row's spacing, not on its own reach, for a finger's room (WCAG 2.5.8
 * spacing).
 *
 * A control that fills the width it is given (`w-full`), or covers the row
 * that holds it (`inset-0`, or `after:inset-0` from the row's title), is wide
 * enough without the reach, which would widen the list it scrolls in: it
 * reaches up and down only.
 */
export const TOUCH_TARGET_CLASS =
  "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-0.5 pointer-coarse:not-[.inset-0,.w-full,[class~='after:inset-0']]:after:-inset-x-0.5";

/**
 * The same hit area drawn behind a group's own contents, for a control that
 * holds other controls (a field with its buttons): the contents keep their
 * own taps and the area takes only the reach around them. The group must
 * start a stacking context (`isolate`) so the area stays above what is
 * behind the group.
 */
export const TOUCH_TARGET_BEHIND_CLASS = `${TOUCH_TARGET_CLASS} pointer-coarse:after:-z-10`;
