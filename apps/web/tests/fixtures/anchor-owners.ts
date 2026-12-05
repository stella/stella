import { selectionAnchorsFrom } from "../../src/components/legal-reader/annotations/selection-anchor";

/**
 * The selectable text each anchored element owns. Duplicate host anchors are
 * legal, so every element is selected on its own rather than keyed by anchor.
 */
export const anchorOwnersOf = (root: HTMLElement, selection: Selection) =>
  [...root.querySelectorAll<HTMLElement>("[data-anchor]")].map((element) => {
    const anchorId = element.dataset["anchor"] ?? "";
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    return {
      anchorId,
      id: element.getAttribute("id"),
      text:
        selectionAnchorsFrom(selection, root).find(
          ({ blockAnchorId }) => blockAnchorId === anchorId,
        )?.quote ?? "",
    };
  });
