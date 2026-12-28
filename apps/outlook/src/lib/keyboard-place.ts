/**
 * Gives the keyboard to what took the place of the control just pressed. Only
 * when that control is gone and the pane still has the keyboard: someone who
 * went on typing in Outlook, or elsewhere in the pane, is left alone.
 */
export const keepKeyboardPlace = (element: HTMLElement | null): void => {
  if (
    element !== null &&
    document.hasFocus() &&
    document.activeElement === document.body
  ) {
    element.focus({ preventScroll: true });
  }
};
