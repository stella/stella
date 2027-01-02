/** Held columns as wide as this leave too little of the others to read. */
const MAX_HELD_SHARE = 0.4;

export type HeldColumns = {
  held: "both" | "first" | "none";
  heldWidth: number;
  /** Where the second column stays: at the first one's edge. */
  secondStart: number;
};

export const NONE_HELD: HeldColumns = {
  held: "none",
  heldWidth: 0,
  secondStart: 0,
};

/** Rounded down: a gap between two held columns would show what is under. */
const widthOfColumn = (box: HTMLElement, column: 1 | 2): number =>
  Math.floor(
    box
      .querySelector(`[data-reader-held-column="${column}"]`)
      ?.getBoundingClientRect().width ?? 0,
  );

/** Which columns stay in view while the box scrolls, and how wide they are. */
export const heldColumnsOf = (box: HTMLElement): HeldColumns => {
  const room = box.clientWidth * MAX_HELD_SHARE;
  const first = widthOfColumn(box, 1);
  if (first === 0 || first > room) {
    return NONE_HELD;
  }
  const second = widthOfColumn(box, 2);
  return second > 0 && first + second <= room
    ? { held: "both", heldWidth: first + second, secondStart: first }
    : { held: "first", heldWidth: first, secondStart: first };
};

/** The fade beside the columns that stay, as wide as `2rem` in reader.css. */
export const HELD_FADE_PX = 32;

type RevealInTableOptions = {
  /** What the words to show stand in. */
  element: Element;
  /** Where those words are drawn now. */
  rect: DOMRect;
  behavior: ScrollBehavior;
};

/**
 * Moves a wide table in its own box until `rect` stands in the middle of the
 * part that no held column covers. Words in a held column are always in view.
 * Does nothing outside a table.
 */
export const revealInTable = ({
  behavior,
  element,
  rect,
}: RevealInTableOptions): void => {
  const box = element.closest<HTMLElement>("[data-reader-table]");
  if (box === null) {
    return;
  }
  const { held, heldWidth } = heldColumnsOf(box);
  const column = element.closest<HTMLElement>("[data-reader-held-column]")
    ?.dataset["readerHeldColumn"];
  if (
    (held !== "none" && column === "1") ||
    (held === "both" && column === "2")
  ) {
    return;
  }
  const { left, width } = box.getBoundingClientRect();
  const covered = held === "none" ? 0 : heldWidth + HELD_FADE_PX;
  const middle =
    left +
    (getComputedStyle(box).direction === "rtl"
      ? (width - covered) / 2
      : (width + covered) / 2);
  // Counted from where the box stands, so it holds in a right-to-left table
  // too, whose positions are negative.
  box.scrollTo({
    behavior,
    left: box.scrollLeft + (rect.left + rect.width / 2) - middle,
  });
};
