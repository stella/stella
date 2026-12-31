// Nearest scrollable ancestor of an element: the real scroll viewport for an
// IntersectionObserver root, a drag or a reveal. `null` means the browser
// viewport.
export const getScrollableAncestor = (
  element: HTMLElement,
): HTMLElement | null => {
  let current = element.parentElement;
  while (current) {
    const { overflowY } = getComputedStyle(current);
    if (overflowY === "auto" || overflowY === "scroll") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
};
