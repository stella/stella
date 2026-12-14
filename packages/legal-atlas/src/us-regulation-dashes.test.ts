import { describe, expect, test } from "bun:test";

import { dashedSectionInForce, isRegulationPart } from "./us-regulation-dashes";
import { rangeEndAfterDash } from "./us-regulation-range-end";

describe("the sections in force", () => {
  test("name the parts of a title", () => {
    for (const [title, part, inForce] of [
      [20, "404", true],
      [26, "16A", true],
      [1, "0", false],
      [20, "9404", false],
      [35, "1", false],
    ] as const) {
      expect([title, part, isRegulationPart(title, part)]).toEqual([
        title,
        part,
        inForce,
      ]);
    }
  });

  test("tell a dashed section from one that prints like a range", () => {
    for (const [title, section, reading] of [
      [17, "240.10b-5", "alone"],
      [48, "31.205-41", "alone"],
      [48, "1404.804-70", "alone"],
      // 31.203 is a section as 31.201-3 is.
      [48, "31.201-3", "range"],
      [49, "178.340-343", "none"],
      [17, "240.10a-10b", "none"],
      [12, "563.18-2", "none"],
      [26, "1.401(k)-1", "none"],
      [35, "1.1-1", "none"],
    ] as const) {
      expect([section, dashedSectionInForce(title, section)]).toEqual([
        section,
        reading,
      ]);
    }
  });
});

describe("rangeEndAfterDash", () => {
  test("puts the digits after a dash in the place of the last ones", () => {
    for (const [near, digits, end] of [
      ["1545", "46", "1546"],
      ["1545", "45", "1545"],
      ["100", "05", "105"],
      ["9", "12", "12"],
      ["340", "343", "343"],
      ["1545", "41", null],
      ["18", "2", null],
    ] as const) {
      expect([near, digits, rangeEndAfterDash(near, digits)]).toEqual([
        near,
        digits,
        end,
      ]);
    }
  });
});
