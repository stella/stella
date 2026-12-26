const SCROLL_STYLE_ATTRIBUTE = "data-test-scroll-styles";

// Tests load no stylesheet, so a scroller computes `overflow: visible` there.
// The drag auto-scroller reads that as an element that cannot scroll, and
// logs the element, which prints the DOM graph around it.
const SCROLL_STYLES = ".overflow-auto { overflow-x: auto; overflow-y: auto; }";

/**
 * Gives the running test's document the rule Tailwind emits for
 * `overflow-auto`, so scrollers compute as they do in the app. A test may
 * replace its document or its head, so this runs before every test.
 */
export const installScrollStyles = () => {
  if (typeof document === "undefined") {
    return;
  }
  if (document.head.querySelector(`[${SCROLL_STYLE_ATTRIBUTE}]`) !== null) {
    return;
  }
  const style = document.createElement("style");
  style.setAttribute(SCROLL_STYLE_ATTRIBUTE, "");
  style.textContent = SCROLL_STYLES;
  document.head.append(style);
};
