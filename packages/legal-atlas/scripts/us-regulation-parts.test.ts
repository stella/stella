import { describe, expect, test } from "bun:test";

import { US_REGULATION_PARTS } from "../src/us-regulation-parts";
import {
  digestOfParts,
  partsOfFile,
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
  test("holds the dashed sections and the ones that print like a range", () => {
    expect(
      partsOfSections([
        "404.1545",
        "240.10",
        "240.10b-5",
        "240.10a-10b",
        "240.15c2-11",
        "31.205-42",
        "31.205-41",
        "31.205-41a",
        "15.300-8",
        "15.308",
        "1.401(k)-1",
        "240.11a1-1(T)",
        "1.61-2T",
        "1.71-2T",
        "1.72",
        "86.1811-11",
        "721.10-721.12",
      ]),
    ).toEqual({
      sections: 17,
      parts: "1 14 16 55 154 164 317",
      dashed:
        "1.401(k)-1 1.61-2T 1.71-2T 15.300-8 31.205-41,41a,42 86.1811-11 240.10a-10b 240.10b-5 240.11a1-1(T)",
      ranges: "1.71-2T 15.300-8 240.10a-10b",
    });
  });
});

describe("partsOfFile", () => {
  const sections = (count: number) => ({
    type: "title",
    identifier: "48",
    children: Array.from({ length: count }, (_, at) => ({
      type: "section",
      identifier: `31.${String(at + 1)}`,
    })),
  });
  const file = {
    title: 48,
    name: "title-48.json",
    before: 100,
    fewerSections: "refused",
  } as const;

  test("fails where the file is another title's, or has no section", () => {
    expect(() =>
      partsOfFile({ ...file, title: 47, structure: sections(100) }),
    ).toThrow("title-48.json is not the structure of title 47");
    expect(() => partsOfFile({ ...file, structure: sections(0) })).toThrow(
      "title-48.json has no section in force",
    );
  });

  test("more than 2 % fewer sections need the flag", () => {
    expect(partsOfFile({ ...file, structure: sections(98) }).sections).toBe(98);
    const structure = sections(97);
    expect(() => partsOfFile({ ...file, structure })).toThrow(
      "title-48.json has 97 sections, the committed list 100",
    );
    expect(
      partsOfFile({ ...file, structure, fewerSections: "accepted" }).sections,
    ).toBe(97);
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
        ranges: "",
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
