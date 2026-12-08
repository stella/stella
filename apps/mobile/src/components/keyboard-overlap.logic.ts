/**
 * How far the keyboard covers a view, from the keyboard's top down to the
 * view's bottom. Both are in the app window's coordinates, which is how
 * React Native reports the keyboard's frame, and the view never counts
 * below the window's own bottom: in a window narrower and shorter than the
 * screen, as iPad windowed apps and Stage Manager have it, the keyboard
 * covers only what of the window it overlaps, not its own full height.
 */
export const keyboardOverlap = ({
  keyboardTop,
  viewBottom,
  windowHeight,
}: {
  /** The keyboard's top edge, in the window's coordinates. */
  readonly keyboardTop: number;
  /** The view's bottom edge, in the window's coordinates. */
  readonly viewBottom: number;
  readonly windowHeight: number;
}): number => Math.max(0, Math.min(viewBottom, windowHeight) - keyboardTop);
