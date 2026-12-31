export const CUT_TEXT_SELECTOR = "[data-slot=truncated-text]";
const DOTS = "…";

/**
 * How much blank a shortened name leaves between its dots and the end of its
 * box, in pixels: the browser drops the whole letter that no longer fits, so
 * the box ends up to a letter after what is drawn. Zero for a name that fits
 * and for one that more text follows.
 */
export const blankAfterName = (name: Element): number => {
  const cut = name.matches(CUT_TEXT_SELECTOR)
    ? name
    : [...name.querySelectorAll(CUT_TEXT_SELECTOR)].at(-1);
  if (
    cut === undefined ||
    cut.scrollWidth <= cut.clientWidth ||
    hasTextAfter(name, cut)
  ) {
    return 0;
  }
  const pen = document.createElement("canvas").getContext("2d");
  if (pen === null) {
    return 0;
  }
  pen.font = getComputedStyle(cut).font;
  const row = name.parentElement ?? name;
  return blankBesideDots({
    box: cut.getBoundingClientRect(),
    dots: pen.measureText(DOTS).width,
    letters: letterBoxes(cut),
    rowEnd: getComputedStyle(row).direction === "rtl" ? "left" : "right",
  });
};

type Span = Pick<DOMRect, "left" | "right">;

/**
 * On a zoomed page two boxes that share an edge report it a rounding apart. Less
 * than the 1/64 px the browser lays out in: it drops a letter that is one over.
 */
const SAME_EDGE_PX = 0.01;

type BlankBesideDotsOptions = {
  box: Span;
  /** The width of the dots. */
  dots: number;
  /** Where every letter is laid out, also those the dots replace. */
  letters: readonly Span[];
  /** The side the arrow stands at. */
  rowEnd: "left" | "right";
};

/**
 * The dots stand where the letters run over the box. In a right-to-left row
 * that may be the side away from the arrow, which then has no blank beside it.
 */
export const blankBesideDots = ({
  box,
  dots,
  letters,
  rowEnd,
}: BlankBesideDotsOptions): number => {
  const fromStart = ({ left, right }: Span) =>
    rowEnd === "left" ? box.right - left : right - box.left;
  const width = box.right - box.left;
  const ends = letters.map(fromStart);
  if (!ends.some((end) => end > width + SAME_EDGE_PX)) {
    return 0;
  }
  const room = width - dots;
  let drawn = 0;
  for (const end of ends) {
    if (end <= room + SAME_EDGE_PX && end > drawn) {
      drawn = end;
    }
  }
  // The first letter always stays, and the dots after it are cut instead.
  return drawn === 0 ? 0 : Math.max(0, Math.round(room - drawn));
};

const hasTextAfter = (name: Element, cut: Element): boolean => {
  if (name === cut) {
    return false;
  }
  const rest = document.createRange();
  rest.setStartAfter(cut);
  rest.setEndAfter(name);
  return rest.toString() !== "";
};

const letterBoxes = (cut: Element): Span[] => {
  const boxes: Span[] = [];
  const texts = document.createTreeWalker(cut, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
    const length = node.textContent?.length ?? 0;
    for (let index = 0; index < length; index += 1) {
      const letter = document.createRange();
      letter.setStart(node, index);
      letter.setEnd(node, index + 1);
      boxes.push(letter.getBoundingClientRect());
    }
  }
  return boxes;
};
