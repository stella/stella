import { describe, expect, test } from "bun:test";

import { blankBesideDots } from "./blank-after-name";

/** Letters of one width, laid out from the box's left or right edge. */
const letters = (count: number, width: number, from: "left" | "right") =>
  Array.from({ length: count }, (_, index) =>
    from === "left"
      ? { left: index * width, right: (index + 1) * width }
      : { left: 100 - (index + 1) * width, right: 100 - index * width },
  );

const box = { left: 0, right: 100 };

describe("the blank after a shortened name", () => {
  test("is what is left between the last whole letter with its dots and the box", () => {
    // 100 less 12 for the dots holds eight letters of 10.5 (84), so 4 stay.
    expect(
      blankBesideDots({
        box,
        dots: 12,
        letters: letters(20, 10.5, "left"),
        rowEnd: "right",
      }),
    ).toBe(4);
  });

  test("is measured from the right in a right-to-left row", () => {
    expect(
      blankBesideDots({
        box,
        dots: 12,
        letters: letters(20, 10.5, "right"),
        rowEnd: "left",
      }),
    ).toBe(4);
  });

  test("is none where the dots stand at the other side than the arrow", () => {
    expect(
      blankBesideDots({
        box,
        dots: 12,
        letters: letters(20, 10.5, "left"),
        rowEnd: "left",
      }),
    ).toBe(0);
  });

  test("is none for a name that fits", () => {
    expect(
      blankBesideDots({
        box,
        dots: 12,
        letters: letters(9, 10.5, "left"),
        rowEnd: "right",
      }),
    ).toBe(0);
  });
});
