import { describe, expect, test } from "bun:test";

import { US_REGULATION_PARTS } from "../src/us-regulation-parts";
import {
  digestOfParts,
  partsOfSections,
  sectionsOfStructure,
  titlesOfFiles,
} from "./us-regulation-parts";

describe("sectionsOfStructure", () => {
  test("names the sections at any depth and leaves out reserved ones", () => {
    expect(
      sectionsOfStructure({
        type: "title",
        identifier: "48",
        children: [
          {
            type: "part",
            identifier: "31",
            children: [
              { type: "section", identifier: "31.205-41", reserved: false },
              { type: "section", identifier: "31.205-9", reserved: true },
            ],
          },
          { type: "section", identifier: "32.1", reserved: false },
          { type: "appendix", identifier: "Appendix A to Part 32" },
        ],
      }),
    ).toEqual(["31.205-41", "32.1"]);
  });
});

describe("partsOfSections", () => {
  test("one dashed section in force makes its part one with dashes", () => {
    const plain = Array.from(
      { length: 400 },
      (_, index) => `60.${String(index + 1)}`,
    );
    expect(partsOfSections(plain)).toMatchObject({
      never: "60",
      sometimes: "",
    });
    expect(partsOfSections([...plain, "60.5-1"])).toMatchObject({
      never: "",
      sometimes: "60",
    });
  });

  test("a heading over several sections is no dash of theirs", () => {
    expect(partsOfSections(["721.10-721.12"])).toEqual({
      never: "721",
      sometimes: "",
      certain: "",
    });
  });

  test("a section is certain where its digits run on and no range ends there", () => {
    expect(
      partsOfSections([
        "404.1545",
        "240.10b-5",
        "31.205-42",
        "31.205-41",
        "31.205-41a",
        "15.300-8",
        "15.308",
        "1.61-2T",
        "1.71-2T",
        "1.72",
        "86.1811-11",
      ]),
    ).toEqual({
      never: "404",
      sometimes: "1 14 16 55 154",
      certain: "1.61-2T 31.205-41,41a,42",
    });
  });
});

describe("the committed parts", () => {
  test("state their date and the digest of what they hold and how it was derived", () => {
    const { date, digest, titles } = US_REGULATION_PARTS;
    expect(date).toMatch(/^\d{4}-\d\d-\d\d$/u);
    expect(digestOfParts(titles)).toBe(digest);
    expect(
      digestOfParts(titles, (sections) => ({
        ...partsOfSections(sections),
        certain: "",
      })),
    ).not.toBe(digest);
  });

  test("hold every title in order but the reserved one", () => {
    expect(Object.keys(US_REGULATION_PARTS.titles).map(Number)).toEqual(
      Array.from({ length: 50 }, (_, at) => at + 1).filter(
        (title) => title !== 35,
      ),
    );
  });
});

describe("titlesOfFiles", () => {
  const names = Object.keys(US_REGULATION_PARTS.titles).map(
    (title) => `title-${title}.json`,
  );

  test("orders the titles whatever order the directory gives", () => {
    expect(titlesOfFiles([...names.toReversed(), "notes.txt"])).toEqual(
      names.map((name) => ({ title: Number(/\d+/u.exec(name)?.[0]), name })),
    );
  });

  test("fails where a title is missing", () => {
    expect(() =>
      titlesOfFiles(
        names.filter((name) => name !== "title-48.json" && name !== names[0]),
      ),
    ).toThrow("No structure for title 1, 48");
  });
});
