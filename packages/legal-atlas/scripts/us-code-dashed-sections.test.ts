import { describe, expect, test } from "bun:test";

import { DASHED_LIKE_A_RANGE } from "../src/us-code-dashed-sections";
import {
  letteredBaseOf,
  readDashedSections,
  readsAsRange,
} from "./us-code-dashed-sections";

const title = (...addresses: readonly string[]): string =>
  `<uscDoc><meta><docPublicationName>Online@119-154</docPublicationName></meta>${addresses
    .map(
      (address, index) =>
        `<section style="-uslm-lc:I80" id="id${String(index)}" identifier="${address}"><num/></section>`,
    )
    .join("")}</uscDoc>`;

describe("readDashedSections", () => {
  test("a repealed run and a shared heading give each of their sections", () => {
    const read = readDashedSections(
      title(
        "/us/usc/t42/s5714–21...5714–25",
        "/us/usc/t42/s5714–41 /us/usc/t42/s5715",
        "/us/usc/t42/s1331–32a...1331–32c",
        "/us/usc/t42/s2000e–17",
        "/us/usc/t42a/s5714–22",
      ),
    );
    expect(read.releasePoint).toBe("119-154");
    expect(read.sections.map(({ section }) => section)).toEqual([
      "5714-21",
      "5714-22",
      "5714-23",
      "5714-24",
      "5714-25",
      "5714-41",
      "1331-32a",
      "1331-32b",
      "1331-32c",
    ]);
    expect(read.letteredBases).toEqual([{ title: "42", section: "2000e" }]);
  });

  test("a title without its release point says so", () => {
    expect(readDashedSections("<uscDoc/>")).toEqual({
      releasePoint: null,
      sections: [],
      letteredBases: [],
    });
  });
});

describe("the committed list", () => {
  test("names its release point and holds only what the range rule would misread", () => {
    expect(DASHED_LIKE_A_RANGE.releasePoint).toMatch(/^\d{3}-\d+$/u);
    const sections = Object.values(DASHED_LIKE_A_RANGE.sections).flat();
    expect(sections.filter((section) => !readsAsRange(section))).toEqual([]);
    const bases = Object.values(DASHED_LIKE_A_RANGE.letteredBases).flat();
    // Some tail of two digits closes a range from the bare number.
    expect(
      bases.filter((base) => letteredBaseOf(`${base}-99`) === null),
    ).toEqual([]);
    expect(sections.length * bases.length).toBeGreaterThan(0);
  });
});
