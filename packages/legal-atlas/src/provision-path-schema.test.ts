import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import {
  MAGYAR_KOZLONY_ANCHORS,
  PL_SEJM_ANCHORS,
} from "@stll/legal-ast/statute-anchor-scheme";
import { assertProperty } from "@stll/property-testing";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  type ReadableProfile,
  readableProfile,
} from "./provision-citation-profile";
import { ADMITTED_PROVISION_PROFILES } from "./provision-citation-profiles";
import { resolveProvisionCitation } from "./provision-citation-resolve";
import {
  checkProvisionPathWithProfile,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import {
  decodeProvisionSelection,
  encodeProvisionSelection,
  type ProvisionSelectionData,
  provisionSelectionSchema,
  readCanonicalRoman,
} from "./provision-path-schema";

const TODAY = "2026-10-14";
const CZECH = ADMITTED_PROVISION_PROFILES.CZE;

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
  ],
  subdivisionOrder: ["paragraph", "subsection", "point", "letter", "sentence"],
  levelValues: { point: { shape: "digits-suffix" } },
  sectionNumberShapes: ["superscript"],
  enumerationConnectors: ["i"],
  rangeConnectors: [],
  aliases: [
    {
      spellings: ["k.t."],
      identifier: { number: 10, year: 2001, collection: "Dz. U." },
      unit: "article",
    },
  ],
  titles: [],
  anchor: PL_SEJM_ANCHORS,
});

const HUNGARIAN_STYLE = readableProfile({
  ...CZ_PROFILE,
  sectionNumberShapes: ["book-colon", "slash-capital"],
  levelValues: { subsection: { shape: "digits-suffix", roman: true } },
  aliases: [
    {
      spellings: ["Ptk."],
      identifier: { number: 5, year: 2013, collection: "torveny" },
    },
  ],
  titles: [],
  anchor: MAGYAR_KOZLONY_ANCHORS,
});

const selectionOf = (
  profile: ReadableProfile,
  text: string,
): ProvisionSelectionData | null => {
  const read = resolveProvisionCitationWithProfile({
    text,
    profile,
    citedOn: TODAY,
    context: "typed-citation",
  });
  if (read.status !== "resolved") {
    return null;
  }
  const {
    status: _status,
    work: _work,
    workIdentifier: _workIdentifier,
    anchor: _anchor,
    citation: _citation,
    ...path
  } = read;
  return { ...path, sentence: null, openEnded: false };
};

/** Encode, then read back through the schema and the profile's check. */
const roundTrip = (
  profile: ReadableProfile,
  selection: ProvisionSelectionData,
) => {
  const encoded = encodeProvisionSelection(selection);
  const parsed = v.parse(provisionSelectionSchema, JSON.parse(encoded));
  const { sentence: _sentence, openEnded: _openEnded, ...path } = parsed;
  const checked = checkProvisionPathWithProfile(profile, path);
  return {
    encoded,
    again: encodeProvisionSelection(parsed),
    checked: checked.isOk() ? "ok" : checked.error.reason,
  };
};

describe("canonical Roman numerals", () => {
  test.each([
    ["IV", 4],
    ["iv", 4],
    ["IX", 9],
    ["XL", 40],
    ["CCCXCIX", 399],
  ] as const)("%s is %d", (value, number) => {
    expect(readCanonicalRoman(value)).toBe(number);
  });

  test.each(["IIV", "IL", "VX", "IIIIII", "D", "M", "CD", "civil", "", "4"])(
    "%s is not one",
    (value) => {
      expect(readCanonicalRoman(value)).toBeNull();
    },
  );
});

describe("a Czech selection", () => {
  test("encodes to one canonical string and decodes to itself", () => {
    const read = resolveProvisionCitation({
      text: "§ 52 odst. 1 písm. g) zákoníku práce",
      profile: CZECH,
      citedOn: TODAY,
    });
    expect(read.status).toBe("resolved");
    const selection: ProvisionSelectionData = {
      unit: "section",
      section: 52,
      sectionSuffix: null,
      subsection: "1",
      letter: "g",
      point: null,
      sentence: null,
      openEnded: false,
    };
    const encoded = encodeProvisionSelection(selection);
    expect(encoded).toBe(
      '{"unit":"section","section":52,"sectionSuffix":null,"subsection":"1","letter":"g","point":null,"sentence":null,"openEnded":false}',
    );
    const decoded = decodeProvisionSelection(CZECH, encoded);
    expect(decoded.isOk() ? decoded.value : decoded.error).toEqual(selection);
  });

  const base: ProvisionSelectionData = {
    unit: "section",
    section: 5,
    sectionSuffix: null,
    subsection: null,
    letter: null,
    point: null,
    sentence: null,
    openEnded: false,
  };

  test.each([
    ["not JSON", "{", "malformed"],
    [
      "keys out of order",
      '{"section":5,"unit":"section","sectionSuffix":null,"subsection":null,"letter":null,"point":null,"sentence":null,"openEnded":false}',
      "malformed",
    ],
    [
      "an unknown key",
      encodeProvisionSelection(base).replace(
        '"openEnded":false',
        '"openEnded":false,"x":1',
      ),
      "malformed",
    ],
    [
      "an optional key set to null",
      encodeProvisionSelection(base).replace(
        '"sectionSuffix":null',
        '"sectionSuffix":null,"book":null',
      ),
      "malformed",
    ],
    [
      "a book",
      encodeProvisionSelection({ ...base, book: "6" }),
      "undeclared-book",
    ],
    [
      "a superscript",
      encodeProvisionSelection({ ...base, sectionSuperscript: "1" }),
      "undeclared-superscript",
    ],
    [
      "a capital suffix",
      encodeProvisionSelection({ ...base, sectionSuffix: "A" }),
      "suffix-case",
    ],
    [
      "a paragraph",
      encodeProvisionSelection({ ...base, paragraph: "1" }),
      "undeclared-paragraph",
    ],
    [
      "a numbered letter",
      encodeProvisionSelection({ ...base, letter: "26" }),
      "value-shape",
    ],
    [
      "a Roman subsection",
      encodeProvisionSelection({ ...base, subsection: "IV" }),
      "value-shape",
    ],
  ])("%s is refused, not coerced", (_name, raw, reason) => {
    const decoded = decodeProvisionSelection(CZECH, raw);
    expect(decoded.isErr() ? decoded.error.reason : "accepted").toBe(reason);
  });
});

describe("every path the engine produces", () => {
  test.each([
    [
      "Czech",
      readableProfile(CZ_PROFILE),
      "§ 5 odst. 2a písm. ch) bod 3 o. s. ř.",
    ],
    ["Polish-style", POLISH_STYLE, "art. 385¹ § 1 k.t."],
    ["Polish-style", POLISH_STYLE, "art. 10 ust. 2 pkt 5a lit. b) k.t."],
    ["Hungarian-style", HUNGARIAN_STYLE, "§ 6:519 odst. IV Ptk."],
    ["Hungarian-style", HUNGARIAN_STYLE, "§ 263/A Ptk."],
  ] as const)("%s: %s round-trips", (_name, profile, text) => {
    const selection = selectionOf(profile, text);
    expect(selection).not.toBeNull();
    if (selection !== null) {
      const { encoded, again, checked } = roundTrip(profile, selection);
      expect(checked).toBe("ok");
      expect(again).toBe(encoded);
    }
  });

  test("encode then decode is the identity over generated citations", () => {
    assertProperty(
      "provision selections round-trip through their canonical encoding",
      fc.property(
        fc.integer({ min: 1, max: 999 }),
        fc.option(fc.constantFrom("A", "B", "Z"), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 30 }), { nil: undefined }),
        (section, suffix, book, subsection) => {
          const text = [
            "§",
            `${book === undefined ? "" : `${String(book)}:`}${String(section)}${suffix === undefined ? "" : `/${suffix}`}`,
            subsection === undefined ? "" : `odst. ${String(subsection)}`,
            "Ptk.",
          ]
            .filter((part) => part !== "")
            .join(" ");
          const selection = selectionOf(HUNGARIAN_STYLE, text);
          expect(selection).not.toBeNull();
          if (selection !== null) {
            const { encoded, again, checked } = roundTrip(
              HUNGARIAN_STYLE,
              selection,
            );
            expect(checked).toBe("ok");
            expect(again).toBe(encoded);
          }
        },
      ),
    );
  });

  test("a path the profile cannot spell is refused", () => {
    const czech = readableProfile(CZ_PROFILE);
    assertProperty(
      "paths with parts a profile does not state are refused",
      fc.property(
        fc.integer({ min: 1, max: 999 }),
        fc.constantFrom(
          { book: "6" },
          { sectionSuperscript: "2" },
          { paragraph: "1" },
          { sectionSuffix: "Q" },
        ),
        (section, extra) => {
          const path = {
            unit: "section" as const,
            section,
            sectionSuffix: null,
            subsection: null,
            letter: null,
            point: null,
            ...extra,
          };
          expect(checkProvisionPathWithProfile(czech, path).isErr()).toBe(true);
        },
      ),
    );
  });
});
