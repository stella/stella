import { describe, expect, test } from "bun:test";

import { dashedSectionsOfPart, isOwnDash } from "./us-regulation-dashes";
import { rangeEndAfterDash } from "./us-regulation-range-end";

describe("dashedSectionsOfPart", () => {
  test("tells the parts of a title apart", () => {
    for (const [title, part, dashes] of [
      [20, "404", "never"],
      [48, "31", "sometimes"],
      [48, "1404", "sometimes"],
      [26, "16A", "sometimes"],
      [38, "0", "sometimes"],
      [1, "0", "unlisted"],
      [20, "9404", "unlisted"],
      [35, "1", "unlisted"],
    ] as const) {
      expect([title, part, dashedSectionsOfPart(title, part)]).toEqual([
        title,
        part,
        dashes,
      ]);
    }
  });
});

describe("rangeEndAfterDash", () => {
  test("puts the digits after a dash in the place of the last ones", () => {
    for (const [near, tail, end] of [
      ["1545", "46", "1546"],
      ["1545", "46a", "1546"],
      ["100", "05", "105"],
      ["9", "12", "12"],
      ["15c2", "11", "15c11"],
      ["13d", "102", "102"],
      ["1545", "45", null],
      ["1545", "41", null],
      ["10b", "5", null],
      ["401(k)", "1", null],
    ] as const) {
      expect([near, tail, rangeEndAfterDash(near, tail)]).toEqual([
        near,
        tail,
        end,
      ]);
    }
  });
});

describe("isOwnDash", () => {
  test("holds where no range can end, or the list has the section and not the end", () => {
    for (const [title, part, near, tail, own] of [
      [17, "240", "10b", "5", true],
      [48, "31", "205", "41", true],
      // 31.203 is a section as 31.201-3 is.
      [48, "31", "201", "3", false],
      [49, "178", "340", "343", false],
    ] as const) {
      expect([
        `${part}.${near}-${tail}`,
        isOwnDash({ title, part, near, tail }),
      ]).toEqual([`${part}.${near}-${tail}`, own]);
    }
  });
});
