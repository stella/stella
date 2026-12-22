import { describe, expect, test } from "bun:test";

import { isUsCodeWork } from "./us-code-citations";
import { decodeSections, UNCOUNTED_SECTIONS } from "./us-code-section-codec";
import { sectionsOfRange, US_CODE_SECTION_LIST } from "./us-code-section-list";
import { US_CODE_SECTIONS } from "./us-code-sections";

const between = (title: number, from: string, to: string, maxSections = 50) => {
  const range = sectionsOfRange({ title, from, to, maxSections });
  return range.type === "listed" ? range.sections.join(" ") : range.type;
};

describe("the sections of the Code", () => {
  test("a range runs over the sections printed between its ends", () => {
    expect(between(42, "1981", "1983")).toBe("1981 1981a 1982 1983");
    expect(between(28, "1331", "1332")).toBe("1331 1332");
    expect(between(42, "2000e-15", "2000e-17")).toBe(
      "2000e-15 2000e-16 2000e-16a 2000e-16b 2000e-16c 2000e-17",
    );
  });

  test("the bound counts both ends", () => {
    expect(between(42, "1981", "1983", 4)).toBe("1981 1981a 1982 1983");
    expect(between(42, "1981", "1983", 3)).toBe("wide");
    expect(between(29, "1001", "1461")).toBe("wide");
  });

  test("an end the title does not print, or a run it does not count, gives none", () => {
    expect(between(41, "601", "613")).toBe("unlisted");
    expect(between(42, "1983", "1981")).toBe("unlisted");
    expect(between(60, "1", "2")).toBe("unlisted");
    // `343a...343c-1` is printed by its two ends.
    expect(between(7, "343a", "343c-1")).toBe("unlisted");
  });

  test("names printed sections, and every one of them is a work", () => {
    expect(US_CODE_SECTION_LIST.names(43, "270-3")).toBe(true);
    expect(US_CODE_SECTION_LIST.names(28, "2201-02")).toBe(false);
    expect(US_CODE_SECTION_LIST.names(99, "1")).toBe(false);
    expect(US_CODE_SECTION_LIST.insertsAfter(42, "2000e")).toBe(true);
    expect(US_CODE_SECTION_LIST.insertsAfter(42, "1983a")).toBe(false);
    const misformed = Object.entries(US_CODE_SECTIONS.titles).flatMap(
      ([title, held]) =>
        decodeSections(held).filter(
          (section) =>
            section !== UNCOUNTED_SECTIONS &&
            !isUsCodeWork({ code: "usc", title: Number(title), section }),
        ),
    );
    expect(misformed).toEqual([]);
  });
});
