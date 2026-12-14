import { describe, expect, test } from "bun:test";

import { US_CODE_DASHED_SECTIONS } from "../src/us-code-dashed-sections";
import { US_CODE_SECTIONS } from "../src/us-code-sections";
import {
  dashedTitlesOf,
  digestOfTitles,
  encodeSections,
  readTitleSections,
  sectionsOfRun,
} from "./us-code-sections";

const title = (...addresses: readonly string[]): string =>
  `<uscDoc><meta><docPublicationName>Online@119-154</docPublicationName></meta>${addresses
    .map(
      (address, index) =>
        `<section style="-uslm-lc:I80" id="id${String(index)}" identifier="${address}"><num/></section>`,
    )
    .join("")}</uscDoc>`;

describe("readTitleSections", () => {
  test("keeps the printed order, each section once, and no appendix", () => {
    expect(
      readTitleSections(
        title(
          "/us/usc/t42/s2000e–17",
          "/us/usc/t42/s5714–41 /us/usc/t42/s5715",
          "/us/usc/t42/s1331...1333",
          "/us/usc/t42/s1331",
          "/us/usc/t42a/s5714–22",
        ),
      ),
    ).toEqual({
      releasePoint: "119-154",
      title: "42",
      sections: ["2000e-17", "5714-41", "5715", "1331", "1332", "1333"],
    });
  });

  test("a title without its release point says so", () => {
    expect(readTitleSections("<uscDoc/>")).toEqual({
      releasePoint: null,
      title: null,
      sections: [],
    });
  });

  test("a run under one heading is counted through where it can be", () => {
    for (const [first, last, sections] of [
      ["270-1", "270-3", "270-1 270-2 270-3"],
      ["1331-32a", "1331-32c", "1331-32a 1331-32b 1331-32c"],
      ["1445", "1445-2", "1445 1445-1 1445-2"],
      ["300y", "300bb", "300y 300z 300aa 300bb"],
      ["343", "343b", "343 343a 343b"],
      ["343a", "343c-1", "343a * 343c-1"],
      ["2a", "4a", "2a * 4a"],
    ] as const) {
      expect([first, sectionsOfRun(first, last).join(" ")]).toEqual([
        first,
        sections,
      ]);
    }
  });

  test("numbers in a row are held by their ends", () => {
    expect(
      encodeSections(["1", "2", "3", "3a", "4", "*", "6", "7-1", "8"]),
    ).toBe("1~3 3a 4 * 6 7-1 8");
  });
});

describe("the committed sections", () => {
  test("state their release point and the digest of what they hold", () => {
    expect(US_CODE_SECTIONS.releasePoint).toMatch(/^\d{3}-\d+$/u);
    expect(digestOfTitles(US_CODE_SECTIONS.titles)).toBe(
      US_CODE_SECTIONS.digest,
    );
  });

  test("give the dashed ones a page reads without them", () => {
    const dashed: Record<string, string> = US_CODE_DASHED_SECTIONS.titles;
    expect(dashed).toEqual(dashedTitlesOf(US_CODE_SECTIONS.titles));
  });
});
