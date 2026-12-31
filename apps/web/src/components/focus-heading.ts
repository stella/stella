/**
 * Moves focus to a message's heading once it stands in place of a page, so it
 * is read out and the reader is not left on a control that is gone.
 */
export const focusHeading = (heading: HTMLHeadingElement | null) => {
  heading?.focus({ preventScroll: true });
};
