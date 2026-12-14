import { describe, expect, test } from "bun:test";

import { decodeSections, encodeSections } from "../src/us-code-section-codec";
import { US_CODE_SECTIONS } from "../src/us-code-sections";
import {
  digestOfTitles,
  readTitleSections,
  sectionsOfRun,
  titleOfFile,
  titlesOfFiles,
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
});

describe("the files of a release point", () => {
  const names = Object.keys(US_CODE_SECTIONS.titles).map(
    (number) => `usc${number.padStart(2, "0")}.xml`,
  );

  test("are one for every title but the reserved one, in order", () => {
    expect(
      titlesOfFiles([...names.toReversed(), "usc53.xml", "usc05A.xml"]).map(
        ({ name }) => name,
      ),
    ).toEqual(names);
    expect(() =>
      titlesOfFiles(names.filter((name) => name !== "usc42.xml")),
    ).toThrow("No file for title 42");
  });

  test("hold sections of the title they are named for", () => {
    const xml = title("/us/usc/t42/s1983");
    expect(titleOfFile({ title: 42, name: "usc42.xml" }, xml)).toEqual({
      releasePoint: "119-154",
      held: "1983",
    });
    expect(() => titleOfFile({ title: 41, name: "usc41.xml" }, xml)).toThrow(
      "usc41.xml holds title 42",
    );
    expect(() =>
      titleOfFile({ title: 42, name: "usc42.xml" }, title()),
    ).toThrow("usc42.xml has no sections");
    expect(() =>
      titleOfFile({ title: 42, name: "usc42.xml" }, "<uscDoc/>"),
    ).toThrow("usc42.xml states no release point");
  });
});

describe("the sections as held", () => {
  test("a section is held by what it adds to the one before it", () => {
    const sections =
      "1 2 3 3a 4 * 6 7-1 8 9 2000e 2000e-1 2000f 2000 1981 1981a 1982";
    const held = encodeSections(sections.split(" "));
    expect(held).toBe("1~2 a 1 * 2 1-1 1~1 1991e e-1 f 0 =1981 a 1");
    expect(decodeSections(held).join(" ")).toBe(sections);
  });

  test("every committed title reads back as it is held", () => {
    for (const [number, held] of Object.entries(US_CODE_SECTIONS.titles)) {
      expect([number, encodeSections(decodeSections(held))]).toEqual([
        number,
        held,
      ]);
    }
  });
});

describe("the committed sections", () => {
  test("state their release point and the digest of what they hold", () => {
    expect(US_CODE_SECTIONS.releasePoint).toMatch(/^\d{3}-\d+$/u);
    expect(digestOfTitles(US_CODE_SECTIONS.titles)).toBe(
      US_CODE_SECTIONS.digest,
    );
  });
});
