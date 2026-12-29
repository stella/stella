import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  E_SBIRKA_ANCHORS,
  MAGYAR_KOZLONY_ANCHORS,
  PL_SEJM_ANCHORS,
} from "@stll/legal-ast/statute-anchor-scheme";
import { assertProperty } from "@stll/property-testing";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  type JurisdictionProfile,
  provisionProfileProblems,
  readableProfile,
} from "./provision-citation-profile";
import type { SubdivisionPath } from "./provision-citation-resolve";
import {
  readAnchorCitation,
  readSectionSubdivisions,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import { SK_PROFILE } from "./sk-provision-citation-profile";

const TODAY = "2026-10-14";

/**
 * A profile in the Polish manner over the Czech one: a code's `§` inside
 * an article, a regulation's `§` at the top, inserted passages and points,
 * superscript articles, and two constructed abbreviations.
 */
const POLISH_STYLE = readableProfile({
  ...CZ_PROFILE,
  citationTerms: {
    section: "§",
    article: "art.",
    paragraph: "§",
    subsection: "ust.",
    letter: "lit.",
    point: "pkt",
  },
  sectionTerms: [
    { text: "art.", unit: "article" },
    { text: "§", unit: "section" },
  ],
  subdivisionTerms: [
    { text: "§", level: "paragraph", after: ["article"] },
    { text: "ust.", level: "subsection" },
    { text: "pkt", level: "point" },
    { text: "lit.", level: "letter" },
    { text: "zd.", level: "sentence" },
  ],
  subdivisionOrder: ["paragraph", "subsection", "point", "letter", "sentence"],
  levelValues: {
    subsection: { shape: "digits-suffix" },
    point: { shape: "digits-suffix" },
  },
  sectionNumberShapes: ["superscript"],
  enumerationConnectors: ["i", "oraz"],
  rangeConnectors: [],
  aliases: [
    {
      spellings: ["k.t."],
      identifier: { number: 10, year: 2001, collection: "Dz. U." },
      unit: "article",
    },
    {
      spellings: ["r.t."],
      identifier: { number: 20, year: 2002, collection: "Dz. U." },
    },
  ],
  titles: [],
  anchor: PL_SEJM_ANCHORS,
});

/** A profile in the Hungarian manner: codes numbered per book, capital suffixes. */
const HUNGARIAN_STYLE = readableProfile({
  ...CZ_PROFILE,
  sectionNumberShapes: ["book-colon", "slash-capital"],
  aliases: [
    {
      spellings: ["Ptk."],
      identifier: { number: 5, year: 2013, collection: "torveny" },
    },
  ],
  titles: [],
  anchor: MAGYAR_KOZLONY_ANCHORS,
});

const read = (
  profile: ReturnType<typeof readableProfile>,
  text: string,
  context: "typed-citation" | "prose" = "prose",
) => {
  const result = resolveProvisionCitationWithProfile({
    text,
    profile,
    citedOn: TODAY,
    context,
  });
  if (result.status !== "resolved") {
    return result.status;
  }
  const { anchor, citation, workIdentifier } = result;
  return {
    anchor,
    citation,
    readBack: readAnchorCitation(profile, { anchor, workIdentifier }),
  };
};

describe("a paragraph inside an article", () => {
  test("`§` straight after an article's number is its paragraph", () => {
    expect(read(POLISH_STYLE, "art. 98 § 1 k.t.")).toEqual({
      anchor: "arti_98-para_1",
      citation: "art. 98 § 1 10/2001 Dz. U.",
      readBack: "art. 98 § 1 10/2001 Dz. U.",
    });
  });

  test("`§` anywhere else opens a section", () => {
    expect(read(POLISH_STYLE, "§ 14 ust. 3 pkt 2 r.t.")).toEqual({
      anchor: "para_14-pass_3-pint_2",
      citation: "§ 14 ust. 3 pkt 2 20/2002 Dz. U.",
      readBack: "§ 14 ust. 3 pkt 2 20/2002 Dz. U.",
    });
    expect(read(POLISH_STYLE, "art. 98 ust. 1 § 2 k.t.")).toBe(
      "multiple_provisions",
    );
    expect(read(POLISH_STYLE, "§ 2 § 3 r.t.")).toBe("multiple_provisions");
  });

  test("a subdivision reader given no unit reads no paragraph", () => {
    expect(readSectionSubdivisions("§ 1", POLISH_STYLE)).toBeNull();
    const subdivisions = readSectionSubdivisions(
      "§ 1",
      POLISH_STYLE,
      "article",
    );
    const subdivisionPath: SubdivisionPath | undefined = subdivisions?.value;
    expect(subdivisionPath).toEqual({
      paragraph: "1",
      subsection: null,
      letter: null,
      point: null,
    });
  });
});

describe("section designators", () => {
  test.each([
    "art. 385¹ § 1 k.t.",
    "art. 385[1] § 1 k.t.",
    "art. 385^1 § 1 k.t.",
  ])("%s typed as a citation is the superscript article", (text) => {
    expect(read(POLISH_STYLE, text, "typed-citation")).toEqual({
      anchor: "arti_385_1-para_1",
      citation: "art. 385¹ § 1 10/2001 Dz. U.",
      readBack: "art. 385¹ § 1 10/2001 Dz. U.",
    });
  });

  test("a superscript printed flat is read as the number it shows", () => {
    expect(read(POLISH_STYLE, "art. 3851 k.t.")).toEqual({
      anchor: "arti_3851",
      citation: "art. 3851 10/2001 Dz. U.",
      readBack: "art. 3851 10/2001 Dz. U.",
    });
  });

  test("a profile without the superscript shape reads none", () => {
    expect(read(readableProfile(CZ_PROFILE), "§ 5¹ o. s. ř.")).toBe(
      "no_provision",
    );
  });

  test("a book and a capital suffix", () => {
    expect(read(HUNGARIAN_STYLE, "§ 6:519 Ptk.")).toEqual({
      anchor: "sz_6:519",
      citation: "§ 6:519 5/2013 torveny",
      readBack: "§ 6:519 5/2013 torveny",
    });
    expect(read(HUNGARIAN_STYLE, "§ 263/A odst. 2 Ptk.")).toEqual({
      anchor: "sz_263/A-bek_2",
      citation: "§ 263/A odst. 2 5/2013 torveny",
      readBack: "§ 263/A odst. 2 5/2013 torveny",
    });
  });
});

describe("value spellings", () => {
  test("an inserted passage and point", () => {
    expect(read(POLISH_STYLE, "art. 10 ust. 2a pkt 5a lit. b) k.t.")).toEqual({
      anchor: "arti_10-pass_2a-pint_5a-lett_b",
      citation: "art. 10 ust. 2a pkt 5a lit. b) 10/2001 Dz. U.",
      readBack: "art. 10 ust. 2a pkt 5a lit. b) 10/2001 Dz. U.",
    });
  });

  test("a Roman subsection reads as its number", () => {
    const roman = readableProfile({
      ...CZ_PROFILE,
      levelValues: { subsection: { shape: "digits-suffix", roman: true } },
    });
    expect(read(roman, "§ 5 odst. IV o. s. ř.")).toMatchObject({
      anchor: "par_5-odst_4",
    });
  });

  test("a numbered item where letters stand, and the closers stated", () => {
    const numbered = readableProfile({
      ...CZ_PROFILE,
      levelValues: {
        letter: { shape: "letters-or-digits", closers: [")", "/"] },
      },
    });
    expect(read(numbered, "§ 5 písm. 26 o. s. ř.")).toMatchObject({
      anchor: "par_5-pism_26",
    });
    expect(read(numbered, "§ 5 písm. b/ o. s. ř.")).toMatchObject({
      anchor: "par_5-pism_b",
    });
  });
});

describe("profile problems of this shape", () => {
  test.each([
    [
      "a paragraph in a scheme without one",
      {
        ...CZ_PROFILE,
        subdivisionTerms: [
          ...CZ_PROFILE.subdivisionTerms,
          { text: "§", level: "paragraph", after: ["article"] },
        ],
        anchor: E_SBIRKA_ANCHORS,
      },
      'subdivisionTerms: "§" names a paragraph the anchor scheme has no kind for',
    ],
    [
      "a paragraph read after no unit",
      {
        ...CZ_PROFILE,
        subdivisionTerms: [{ text: "§", level: "paragraph" }],
        anchor: PL_SEJM_ANCHORS,
      },
      'subdivisionTerms: "§" names a paragraph read other than straight after an article',
    ],
    [
      "a blank closer",
      {
        ...CZ_PROFILE,
        levelValues: { letter: { shape: "letters", closers: [""] } },
      },
      "levelValueClosers: a blank spelling",
    ],
  ] as const satisfies readonly (readonly [
    string,
    JurisdictionProfile,
    string,
  ])[])("%s is a problem", (_name, profile, problem) => {
    expect(provisionProfileProblems(profile)).toContain(problem);
  });
});

const anchorOrStatus = (
  profile: ReturnType<typeof readableProfile>,
  text: string,
) => {
  const result = read(profile, text);
  return typeof result === "string" ? result : result.anchor;
};

describe("review examples", () => {
  test("a capital suffix is the publisher's capital, however typed after a slash", () => {
    expect(anchorOrStatus(HUNGARIAN_STYLE, "§ 263/A Ptk.")).toBe("sz_263/A");
    expect(anchorOrStatus(HUNGARIAN_STYLE, "§ 263/a Ptk.")).toBe("sz_263/A");
    expect(anchorOrStatus(HUNGARIAN_STYLE, "§ 263A Ptk.")).toBe("no_provision");
    expect(
      readAnchorCitation(HUNGARIAN_STYLE, {
        anchor: "sz_263/a",
        workIdentifier: "5/2013 torveny",
      }),
    ).toBeNull();
  });

  test("an anchor form the profile states no shape for is not read", () => {
    const czech = readableProfile(CZ_PROFILE);
    for (const anchor of ["par_6:48", "par_385_1", "par_72A"]) {
      expect(
        readAnchorCitation(czech, { anchor, workIdentifier: "1/2000 Sb." }),
      ).toBeNull();
    }
    expect(
      readAnchorCitation(POLISH_STYLE, {
        anchor: "arti_6:48",
        workIdentifier: "10/2001 Dz. U.",
      }),
    ).toBeNull();
  });

  const roman = readableProfile({
    ...CZ_PROFILE,
    levelValues: { subsection: { shape: "digits-suffix", roman: true } },
  });

  test.each(["IIV", "IL", "VX", "IIIIII", "civil"])(
    "%s is not a Roman subsection",
    (value) => {
      expect(anchorOrStatus(roman, `§ 5 odst. ${value} o. s. ř.`)).not.toMatch(
        /odst_/u,
      );
    },
  );

  test("a Roman hundred reads back and resolves again to itself", () => {
    const first = read(roman, "§ 5 odst. C o. s. ř.");
    expect(first).toMatchObject({
      anchor: "par_5-odst_100",
      readBack: "§ 5 odst. 100 99/1963 Sb.",
    });
    expect(anchorOrStatus(roman, "§ 5 odst. 100 o. s. ř.")).toBe(
      "par_5-odst_100",
    );
    expect(anchorOrStatus(roman, "§ 5 odst. 2 v o. s. ř.")).toBe(
      "par_5-odst_2",
    );
  });

  test("a stated closer joins the multiple-provision checks and the citation", () => {
    const slashed = readableProfile({
      ...CZ_PROFILE,
      levelValues: { letter: { shape: "letters", closers: ["/"] } },
    });
    expect(read(slashed, "§ 5 písm. a/ o. s. ř. a b/ o. s. ř.")).toBe(
      "multiple_provisions",
    );
    expect(read(slashed, "§ 5 písm. a/ o. s. ř.")).toMatchObject({
      anchor: "par_5-pism_a",
      citation: "§ 5 písm. a/ 99/1963 Sb.",
    });
  });
});

describe("designator separators", () => {
  test.each([
    [
      "an empty book separator",
      { bookSeparator: "", suffixSeparator: "/", superscriptSeparator: "_" },
      "anchor: bookSeparator must be a single mark",
    ],
    [
      "a separator that is a letter",
      { bookSeparator: "b", suffixSeparator: "/", superscriptSeparator: "_" },
      "anchor: bookSeparator must be a single mark",
    ],
    [
      "the scheme's segment separator",
      { bookSeparator: "-", suffixSeparator: "/", superscriptSeparator: "_" },
      "anchor: bookSeparator meets the scheme's segment separator",
    ],
    [
      "two parts sharing a separator",
      { bookSeparator: ":", suffixSeparator: ":", superscriptSeparator: "_" },
      "anchor: two designator separators are the same",
    ],
  ] as const)("%s is refused", (_name, sectionDesignator, problem) => {
    expect(
      provisionProfileProblems({
        ...CZ_PROFILE,
        sectionNumberShapes: ["book-colon", "slash-capital", "superscript"],
        anchor: { ...MAGYAR_KOZLONY_ANCHORS, sectionDesignator },
      }),
    ).toContain(problem);
  });

  test("a paragraph read after a section is refused", () => {
    expect(
      provisionProfileProblems({
        ...CZ_PROFILE,
        subdivisionTerms: [
          { text: "§", level: "paragraph", after: ["section"] },
        ],
        anchor: PL_SEJM_ANCHORS,
      }),
    ).toContain(
      'subdivisionTerms: "§" names a paragraph read other than straight after an article',
    );
  });

  test("every designator a profile's shapes allow reads back to itself", async () => {
    const books = readableProfile({
      ...HUNGARIAN_STYLE,
      sectionNumberShapes: ["book-colon", "slash-capital", "superscript"],
    });
    await assertProperty(
      "every designator a profile's shapes allow reads back to itself",
      fc.property(
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        fc.integer({ min: 1, max: 9999 }),
        fc.option(fc.constantFrom("A", "B", "G", "Z"), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }),
        (book, section, suffix, superscript) => {
          const workIdentifier = "5/2013 torveny";
          const parts = [
            book === undefined ? "" : `${String(book)}:`,
            String(section),
            suffix === undefined ? "" : `/${suffix}`,
            superscript === undefined ? "" : `_${String(superscript)}`,
          ].join("");
          const anchor = `sz_${parts}`;
          const printed = readAnchorCitation(books, { anchor, workIdentifier });
          expect(printed).not.toBeNull();
        },
      ),
    );
  });
});

describe("second review examples", () => {
  test("a bracket or caret superscript in prose abstains", () => {
    expect(read(POLISH_STYLE, "art. 385[1] k.t.")).toBe("no_provision");
    expect(read(POLISH_STYLE, "art. 385^1 § 1 k.t.")).toBe("no_provision");
    expect(
      read(POLISH_STYLE, "art. 385[1] k.t.", "typed-citation"),
    ).toMatchObject({ anchor: "arti_385_1" });
  });

  test.each([
    ["CZE", "§ 385[1] o. s. ř.", "multiple_provisions"],
    ["CZE", "§ 385^1 o. s. ř.", "multiple_provisions"],
    ["CZE", "§ 385¹ o. s. ř.", "no_provision"],
    ["CZE", "§ 385[1] odst. 1 o. s. ř.", "multiple_provisions"],
    ["CZE", "§ 5 odst. 2[3] o. s. ř.", "multiple_provisions"],
    ["SVK", "§ 385[1] OSP", "multiple_provisions"],
    ["SVK", "§ 385^1 OSP", "multiple_provisions"],
    ["SVK", "§ 385¹ OSP", "no_provision"],
    ["SVK", "§ 385[1] odst. 1 OSP", "multiple_provisions"],
    ["SVK", "§ 5 odst. 2[3] OSP", "multiple_provisions"],
  ] as const)(
    "%s %s reads as before this change, in either context",
    (jurisdiction, text, recorded) => {
      const profile = readableProfile(
        jurisdiction === "CZE" ? CZ_PROFILE : SK_PROFILE,
      );
      expect(read(profile, text)).toBe(recorded);
      expect(read(profile, text, "typed-citation")).toBe(recorded);
    },
  );

  const romanPoint = readableProfile({
    ...CZ_PROFILE,
    levelValues: {
      subsection: { shape: "digits-suffix", roman: true },
      point: { shape: "digits", roman: true, closers: ["."] },
    },
  });

  test.each([
    ["§ 5 odst. D o. s. ř.", /odst_/u],
    ["§ 5 odst. M o. s. ř.", /odst_/u],
    ["§ 5 odst. 1 bod v o. s. ř.", /bod_5/u],
    ["§ 5 odst. 1 bod mix o. s. ř.", /bod_/u],
  ])("%s is not read as a Roman number", (text, notAnchor) => {
    expect(anchorOrStatus(romanPoint, text)).not.toMatch(notAnchor);
  });

  test("a Roman number reads in capitals or with its closer", () => {
    expect(anchorOrStatus(romanPoint, "§ 5 odst. IV o. s. ř.")).toBe(
      "par_5-odst_4",
    );
    expect(anchorOrStatus(romanPoint, "§ 5 odst. 1 bod iv. o. s. ř.")).toBe(
      "par_5-odst_1-bod_4",
    );
    expect(anchorOrStatus(romanPoint, "§ 5 odst. CCCXCIX o. s. ř.")).toBe(
      "par_5-odst_399",
    );
  });

  test("a letter that is also a Roman numeral stays a letter in lower case", () => {
    const romanLetters = readableProfile({
      ...CZ_PROFILE,
      levelValues: {
        letter: { shape: "letters", closers: [")"], roman: true },
      },
    });
    expect(anchorOrStatus(romanLetters, "§ 5 písm. c o. s. ř.")).toBe(
      "par_5-pism_c",
    );
    expect(anchorOrStatus(romanLetters, "§ 5 písm. C o. s. ř.")).toBe(
      "par_5-pism_100",
    );
  });

  test("a multi-character designator separator is refused", () => {
    expect(
      provisionProfileProblems({
        ...CZ_PROFILE,
        sectionNumberShapes: ["book-colon", "slash-capital"],
        anchor: {
          ...MAGYAR_KOZLONY_ANCHORS,
          sectionDesignator: {
            bookSeparator: ":",
            suffixSeparator: "::",
            superscriptSeparator: "_",
          },
        },
      }),
    ).toContain("anchor: suffixSeparator must be a single mark");
  });

  test("a printed citation resolves to the provision it was printed from", async () => {
    const books = readableProfile({
      ...HUNGARIAN_STYLE,
      sectionNumberShapes: ["book-colon", "slash-capital", "superscript"],
    });
    await assertProperty(
      "a printed citation resolves to the provision it was printed from",
      fc.property(
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        fc.integer({ min: 1, max: 9999 }),
        fc.option(fc.constantFrom("A", "B", "G", "Z"), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }),
        (book, section, suffix, superscript) => {
          const anchor = `sz_${[
            book === undefined ? "" : `${String(book)}:`,
            String(section),
            suffix === undefined ? "" : `/${suffix}`,
            superscript === undefined ? "" : `_${String(superscript)}`,
          ].join("")}`;
          const printed = readAnchorCitation(books, {
            anchor,
            workIdentifier: "5/2013 torveny",
          });
          expect(printed).not.toBeNull();
          const again = resolveProvisionCitationWithProfile({
            text: (printed ?? "").replace("5/2013 torveny", "Ptk."),
            profile: books,
            citedOn: TODAY,
            context: "typed-citation",
          });
          expect(
            again.status === "resolved" ? again.anchor : again.status,
          ).toBe(anchor);
        },
      ),
    );
  });
});
