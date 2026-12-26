import { panic, type Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  MAGYAR_KOZLONY_ANCHORS,
  PL_SEJM_ANCHORS,
  statuteSectionDesignatorOf,
} from "@stll/legal-ast/statute-anchor-scheme";
import { assertProperty } from "@stll/property-testing";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import { PROVISION_CITATION_GRAMMARS } from "./provision-citation-grammars";
import {
  levelValueOf,
  type ReadableProfile,
  readableProfile,
  type SubdivisionLevel,
  subdivisionOrderOf,
} from "./provision-citation-profile";
import { ADMITTED_PROVISION_PROFILES } from "./provision-citation-profiles";
import {
  checkProvisionPathWithProfile,
  checkProvisionSelectionWithProfile,
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import * as entry from "./provision-path-schema";
import {
  checkProvisionSelection,
  decodeProvisionSelection,
  decodeProvisionSelectionWire,
  encodeProvisionSelection,
  encodeProvisionSelectionWire,
  MAX_STORED_SELECTION_BYTES,
  type ProvisionSelectionData,
  type ProvisionSelectionDecodeError,
  type ProvisionSelectionEncodeError,
  provisionSelectionSchema,
  readCanonicalRoman,
} from "./provision-path-schema";

const TODAY = "2026-10-14";
const CZECH = ADMITTED_PROVISION_PROFILES.CZE;
const SLOVAK = ADMITTED_PROVISION_PROFILES.SVK;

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

/** A selection's path and what a citation adds, from any reader's output. */
const selectionFrom = ({
  unit,
  section,
  sectionSuffix,
  book,
  sectionSuperscript,
  paragraph,
  subsection,
  letter,
  point,
  sentence = null,
  openEnded = false,
}: Omit<ProvisionSelectionData, "sentence" | "openEnded"> & {
  sentence?: string | null;
  openEnded?: boolean;
}): ProvisionSelectionData => ({
  unit,
  section,
  sectionSuffix,
  ...(book === undefined ? {} : { book }),
  ...(sectionSuperscript === undefined ? {} : { sectionSuperscript }),
  ...(paragraph === undefined ? {} : { paragraph }),
  subsection,
  letter,
  point,
  sentence,
  openEnded,
});

/** What the single-citation resolver emits for a text: one path, or none. */
const resolverReads =
  (profile: ReadableProfile) =>
  (text: string): ProvisionSelectionData[] => {
    const read = resolveProvisionCitationWithProfile({
      text,
      profile,
      citedOn: TODAY,
      context: "typed-citation",
    });
    return read.status === "resolved" ? [selectionFrom(read)] : [];
  };

/**
 * What a jurisdiction's extraction grammar emits for a text: every located
 * citation, every label provision, and the text read as one reference.
 */
const grammarReads =
  (jurisdiction: "CZE" | "SVK") =>
  (text: string): ProvisionSelectionData[] => {
    const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
    const parsed = grammar.parseReference(text);
    return [
      ...grammar
        .locateAbbreviatedProvisions(text)
        .map(({ reference }) => reference),
      ...grammar.readLabelProvisions(text),
      ...(parsed === null ? [] : [parsed]),
    ].map(selectionFrom);
  };

/** The selection the resolver reads from one Czech citation. */
const selectionOf = (text: string): ProvisionSelectionData | null =>
  resolverReads(CZECH)(text).at(0) ?? null;

/** An envelope around any payload, keys in the order given: what storage may hold. */
const stored = (
  selection: unknown,
  envelope: { version?: unknown; kind?: unknown; extra?: unknown } = {},
) =>
  JSON.stringify({
    version: 1,
    kind: "section-path",
    ...envelope,
    selection,
  });

const outcome = (
  result:
    | Result<unknown, ProvisionSelectionDecodeError>
    | Result<unknown, ProvisionSelectionEncodeError>,
) => {
  if (result.isOk()) {
    return "ok";
  }
  const { error } = result;
  return error.reason === "unknown-variant"
    ? error.reason
    : error.problem.reason;
};

/**
 * The plain selection a decode or a check returned: a profile-checked value
 * holds its selection behind `value`, and has no fields of its own to
 * compare.
 */
const plain = (value: unknown): unknown =>
  typeof value === "object" && value !== null && "value" in value
    ? value.value
    : value;

/** A result's value or its error, compared as plain data. */
const valueOrError = (result: Result<unknown, unknown>): unknown =>
  result.isOk() ? plain(result.value) : result.error;

const BASE: ProvisionSelectionData = {
  unit: "section",
  section: 5,
  sectionSuffix: null,
  subsection: null,
  letter: null,
  point: null,
  sentence: null,
  openEnded: false,
};

/** A part present one time in `every`, else nothing. */
const now = (arbitrary: fc.Arbitrary<string>, every: number) =>
  fc.oneof(
    { weight: every - 1, arbitrary: fc.constant("") },
    { weight: 1, arbitrary },
  );

/** One of a list, or nothing where the list is empty. */
const oneOf = (items: readonly string[]): fc.Arbitrary<string | null> =>
  items.length === 0 ? fc.constant(null) : fc.constantFrom(...items);

/** Digits as a court may print them: mostly small, sometimes long, now and then zero-padded. */
const printed = (long: fc.Arbitrary<number>) =>
  fc
    .tuple(
      fc.oneof(
        { weight: 6, arbitrary: fc.integer({ min: 0, max: 30 }) },
        { weight: 3, arbitrary: fc.integer({ min: 0, max: 9999 }) },
        { weight: 1, arbitrary: long },
      ),
      fc.integer({ min: 0, max: 3 }),
    )
    .map(([value, pad]) => `${pad === 0 ? "0" : ""}${String(value)}`);

/** A value number, sometimes past what the resolver reads (the grammar reads it). */
const printedNumber = printed(fc.integer({ min: 10_000, max: 99_999_999 }));

/** A section number, up to the five digits a citation prints. */
const printedSectionNumber = printed(fc.integer({ min: 10_000, max: 99_999 }));

/** A level's value in the spellings its shape, closers and Roman flag allow. */
const printedValue = (
  profile: ReadableProfile,
  level: SubdivisionLevel,
): fc.Arbitrary<string> => {
  const { shape, closers = [], roman = false } = levelValueOf(profile, level);
  const letters = fc.constantFrom("a", "b", "ch", "G", "z", "ca");
  const digits = {
    digits: printedNumber,
    "digits-suffix": fc
      .tuple(printedNumber, fc.constantFrom("", "", "a", "B"))
      .map(([number, suffix]) => `${number}${suffix}`),
    "digits-raised-letter-run": fc
      .tuple(
        printedNumber,
        fc.constantFrom("", "", "¹", "¹²"),
        fc.constantFrom("", "", "a", "BA", "zfma"),
      )
      .map(([number, index, suffix]) => `${number}${index}${suffix}`),
    letters,
    "letters-or-digits": fc.oneof(letters, printedNumber),
    "digits-or-words": printedNumber,
  }[shape];
  const value = roman
    ? fc.oneof(digits, fc.constantFrom("IV", "XII", "iv", "CCC"))
    : digits;
  return fc
    .tuple(value, oneOf(["", ...closers]))
    .map(([spelled, closer]) => `${spelled}${closer ?? ""}`);
};

/** A section designator in the shapes the profile declares. */
const printedSection = (profile: ReadableProfile): fc.Arbitrary<string> => {
  const shapes = new Set(profile.sectionNumberShapes);
  const { suffixAfterSuperscript } = statuteSectionDesignatorOf(profile.anchor);
  return fc
    .record({
      book: shapes.has("book-colon")
        ? fc.option(
            printedNumber.map((book) => `${book.slice(0, 2)}:`),
            {
              nil: "",
            },
          )
        : fc.constant(""),
      number: printedSectionNumber,
      suffix: shapes.has("slash-capital")
        ? fc.constantFrom("", "", "/A", "/b")
        : fc.constantFrom("", "", "a", "B"),
      superscript: shapes.has("superscript")
        ? fc.constantFrom("", "", "¹", "⁰²", "¹²")
        : fc.constant(""),
    })
    .map(({ book, number, suffix, superscript }) =>
      suffixAfterSuperscript === true
        ? `${book}${number}${superscript}${suffix}`
        : `${book}${number}${suffix}${superscript}`,
    );
};

/**
 * Citation texts in a profile's own words: a section or article term, the
 * designator, the levels in the profile's order, then coordination, a
 * range, a sentence, `and following`, and an act the profile names for
 * that unit.
 */
const printedCitation = (
  profile: ReadableProfile,
  acts: Readonly<Record<"section" | "article", readonly string[]>>,
): fc.Arbitrary<string> =>
  fc
    // A unit the profile names an act for, then one of its terms.
    .constantFrom(
      ...(["section", "article"] as const).filter(
        (unit) => acts[unit].length > 0,
      ),
    )
    .chain((unit) =>
      fc.constantFrom(
        ...profile.sectionTerms.filter(
          (spec) => spec.unit === unit && spec.text !== "§§",
        ),
      ),
    )
    .chain(({ text: term, unit }) => {
      const levels = subdivisionOrderOf(profile).filter(
        (level) => level !== "sentence",
      );
      const levelPart = (level: SubdivisionLevel) => {
        const terms = profile.subdivisionTerms
          .filter(
            (spec) =>
              spec.level === level &&
              (spec.after === undefined || spec.after.includes(unit)),
          )
          .map((spec) => spec.text);
        return terms.length === 0
          ? fc.constant("")
          : now(
              fc
                .tuple(fc.constantFrom(...terms), printedValue(profile, level))
                .map(([levelTerm, value]) => `${levelTerm} ${value}`),
              2,
            );
      };
      const sentenceTerms = profile.subdivisionTerms
        .filter(({ level }) => level === "sentence")
        .map(({ text }) => text);
      const lastLevel = levels.at(-1) ?? "subsection";
      return fc
        .record({
          section: printedSection(profile),
          levels: fc.tuple(...levels.map(levelPart)),
          coordinated: now(
            fc
              .tuple(
                oneOf([",", ...profile.enumerationConnectors]),
                printedValue(profile, lastLevel),
              )
              .map(([joint, value]) => `${joint ?? ","} ${value}`),
            5,
          ),
          range: now(
            fc
              .tuple(oneOf(profile.rangeConnectors), printedNumber)
              .map(([joint, value]) =>
                joint === null ? "" : `${joint} ${value}`,
              ),
            5,
          ),
          sentence: now(
            fc
              .tuple(
                oneOf(sentenceTerms),
                fc.oneof(
                  oneOf(Object.keys(profile.ordinalWords)),
                  // Mostly the one or two digits a grammar reads.
                  printed(fc.integer({ min: 100, max: 999 })).map((number) =>
                    number.slice(0, 3),
                  ),
                ),
              )
              .map(([sentenceTerm, value]) =>
                sentenceTerm === null || value === null
                  ? ""
                  : `${sentenceTerm} ${value}`,
              ),
            3,
          ),
          andFollowing: now(
            oneOf(profile.andFollowingMarkers).map((marker) => marker ?? ""),
            5,
          ),
          // A bare path, with no act, is what a label or a typed reference reads.
          act: fc.oneof(
            { weight: 7, arbitrary: oneOf(acts[unit]).map((act) => act ?? "") },
            { weight: 1, arbitrary: fc.constant("") },
          ),
        })
        .map((parts) =>
          [
            term,
            parts.section,
            ...parts.levels,
            parts.coordinated,
            parts.range,
            parts.sentence,
            parts.andFollowing,
            parts.act,
          ]
            .filter((part) => part !== "")
            .join(" "),
        );
    });

type Generated = {
  name: string;
  profile: ReadableProfile;
  /** Citation texts in the profile's own words. */
  citation: fc.Arbitrary<string>;
  /** The engine's readers for the profile: every selection they emit is stored. */
  readers: readonly ((text: string) => ProvisionSelectionData[])[];
};

const GENERATED: readonly Generated[] = [
  {
    name: "Czech",
    profile: CZECH,
    citation: printedCitation(CZECH, {
      section: ["s. ř. s.", "o. s. ř.", "zákoníku práce"],
      article: ["Listiny"],
    }),
    readers: [resolverReads(CZECH), grammarReads("CZE")],
  },
  {
    name: "Slovak",
    profile: SLOVAK,
    citation: printedCitation(SLOVAK, {
      section: ["OZ", "SSP", "Tr. zák."],
      article: ["Ústavy"],
    }),
    readers: [resolverReads(SLOVAK), grammarReads("SVK")],
  },
  {
    name: "Polish-style",
    profile: POLISH_STYLE,
    citation: printedCitation(POLISH_STYLE, {
      section: [],
      article: ["k.t."],
    }),
    readers: [resolverReads(POLISH_STYLE)],
  },
  {
    name: "Hungarian-style",
    profile: HUNGARIAN_STYLE,
    citation: printedCitation(HUNGARIAN_STYLE, {
      section: ["Ptk."],
      article: [],
    }),
    readers: [resolverReads(HUNGARIAN_STYLE)],
  },
];

/** Every selection the profile's readers emit for a text. */
const emitted = ({ readers }: Generated, text: string) =>
  readers.flatMap((read) => read(text));

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

describe("the size limit", () => {
  test.each([
    [
      "a known variant",
      stored({ ...BASE, subsection: "1".repeat(MAX_STORED_SELECTION_BYTES) }),
    ],
    [
      "an unknown variant",
      stored(
        { blob: "x".repeat(MAX_STORED_SELECTION_BYTES) },
        { version: 2, kind: "annex" },
      ),
    ],
    // Not JSON at all: refused for its size, so it was never parsed.
    ["text that is not JSON", `{${"x".repeat(MAX_STORED_SELECTION_BYTES)}`],
    // Fewer UTF-16 units than the limit, more UTF-8 bytes.
    [
      "two-byte letters past the limit in bytes",
      stored({
        ...BASE,
        subsection: "ř".repeat(MAX_STORED_SELECTION_BYTES / 2),
      }),
    ],
  ])("%s past the limit is malformed before it is parsed", (_name, raw) => {
    expect(utf8Bytes(raw)).toBeGreaterThan(MAX_STORED_SELECTION_BYTES);
    const decoded = decodeProvisionSelection(CZECH, raw);
    expect(
      decoded.isErr() && decoded.error.reason === "malformed"
        ? decoded.error.problem.reason
        : "accepted",
    ).toBe("too-large");
  });

  test("the largest selection the schema admits fits under it", () => {
    // Every value at the 64-character bound, in four-byte characters.
    const widest = "𝟗".repeat(64);
    const largest = {
      unit: "article",
      section: Number.MAX_SAFE_INTEGER,
      sectionSuffix: widest,
      book: widest,
      sectionSuperscript: widest,
      paragraph: widest,
      subsection: widest,
      letter: widest,
      point: widest,
      sentence: widest,
      openEnded: true,
    };
    expect(v.safeParse(provisionSelectionSchema, largest).success).toBe(true);
    expect(utf8Bytes(stored(largest))).toBeLessThan(MAX_STORED_SELECTION_BYTES);
  });

  test("a value at the 64-character bound is stored; one past it is refused", () => {
    const atBound = { ...BASE, subsection: "1".repeat(64) };
    const encoded = encodeProvisionSelectionWithProfile(CZECH, atBound);
    expect(outcome(encoded)).toBe("ok");
    if (encoded.isOk()) {
      const decoded = decodeProvisionSelectionWithProfile(CZECH, encoded.value);
      expect(valueOrError(decoded)).toEqual(atBound);
    }
    const pastBound = { ...BASE, subsection: "1".repeat(65) };
    expect(outcome(encodeProvisionSelectionWithProfile(CZECH, pastBound))).toBe(
      "schema",
    );
    expect(
      outcome(decodeProvisionSelectionWithProfile(CZECH, stored(pastBound))),
    ).toBe("schema");
  });
});

describe("the stored form", () => {
  test("of a Czech selection is one canonical string in a versioned envelope", () => {
    const read = selectionOf("§ 52 odst. 01 písm. G) zákoníku práce");
    const selection = read === null ? null : { ...read, sentence: "2" };
    expect(selection).toEqual({
      unit: "section",
      section: 52,
      sectionSuffix: null,
      subsection: "1",
      letter: "g",
      point: null,
      sentence: "2",
      openEnded: false,
    });
    if (selection === null) {
      return;
    }
    const encoded = encodeProvisionSelection(CZECH, selection);
    expect(encoded.isOk() ? encoded.value : encoded.error).toBe(
      '{"version":1,"kind":"section-path","selection":{"unit":"section","section":52,"sectionSuffix":null,"subsection":"1","letter":"g","point":null,"sentence":"2","openEnded":false}}',
    );
    if (encoded.isOk()) {
      const decoded = decodeProvisionSelection(CZECH, encoded.value);
      expect(valueOrError(decoded)).toEqual(selection);
    }
  });

  test.each([
    ["a newer version", stored(BASE, { version: 2 }), 2, "section-path"],
    ["a new kind", stored({ annex: "1" }, { kind: "annex" }), 1, "annex"],
    [
      "a newer kind and version",
      stored(null, { version: 3, kind: "recital" }),
      3,
      "recital",
    ],
  ])(
    "%s is an unknown variant, read before its payload",
    (_name, raw, version, kind) => {
      const decoded = decodeProvisionSelection(CZECH, raw);
      expect(decoded.isErr() ? decoded.error : "accepted").toEqual({
        reason: "unknown-variant",
        version,
        kind,
      });
    },
  );

  test.each([
    ["not JSON", "{", "not-json"],
    ["a bare selection", JSON.stringify(BASE), "envelope"],
    ["version 0", stored(BASE, { version: 0 }), "envelope"],
    ["a version as text", stored(BASE, { version: "1" }), "envelope"],
    ["a kind out of form", stored(BASE, { kind: "Section Path" }), "envelope"],
    [
      "an unknown envelope key",
      JSON.stringify({
        version: 1,
        kind: "section-path",
        selection: BASE,
        x: 1,
      }),
      "envelope",
    ],
    [
      "an unknown envelope key on a newer version",
      JSON.stringify({ version: 2, kind: "section-path", selection: {}, x: 1 }),
      "envelope",
    ],
    [
      "a version twice",
      `{"version":1,"version":2,"kind":"section-path","selection":${JSON.stringify(BASE)}}`,
      "envelope",
    ],
    [
      "a kind twice",
      `{"version":2,"kind":"annex","kind":"recital","selection":{}}`,
      "envelope",
    ],
    [
      "a missing payload",
      JSON.stringify({ version: 2, kind: "annex" }),
      "envelope",
    ],
    [
      "envelope keys out of order",
      JSON.stringify({ kind: "annex", version: 2, selection: {} }),
      "envelope",
    ],
    ["an array", JSON.stringify([1, "section-path", BASE]), "envelope"],
    [
      "keys out of order",
      stored({
        section: 5,
        unit: "section",
        sectionSuffix: null,
        subsection: null,
        letter: null,
        point: null,
        sentence: null,
        openEnded: false,
      }),
      "not-canonical-bytes",
    ],
    [
      "spacing",
      stored(BASE).replace('"version":1', '"version": 1'),
      "not-canonical-bytes",
    ],
  ])("%s is malformed", (_name, raw, problem) => {
    const decoded = decodeProvisionSelection(CZECH, raw);
    expect(
      decoded.isErr() && decoded.error.reason === "malformed"
        ? decoded.error.problem.reason
        : "accepted",
    ).toBe(problem);
  });
});

describe("encode and decode refuse the same selections", () => {
  test.each([
    ["an unknown level", { ...BASE, annex: "1" }, "schema"],
    ["an optional part set to null", { ...BASE, book: null }, "schema"],
    ["a negative section", { ...BASE, section: -1 }, "schema"],
    [
      "a section no reader prints",
      { ...BASE, section: 100_000 },
      "value-shape",
    ],
    ["a fractional section", { ...BASE, section: 5.5 }, "schema"],
    ["a blank subsection", { ...BASE, subsection: "" }, "schema"],
    [
      "a value past the size limit",
      { ...BASE, subsection: "1".repeat(65) },
      "schema",
    ],
    ["a blank sentence", { ...BASE, sentence: " " }, "schema"],
    ["a three-digit sentence", { ...BASE, sentence: "123" }, "sentence-shape"],
    [
      "a sentence with a leading zero",
      { ...BASE, sentence: "05" },
      "sentence-shape",
    ],
    ["a sentence as a word", { ...BASE, sentence: "druhá" }, "sentence-shape"],
    ["a book with a leading zero", { ...BASE, book: "06" }, "undeclared-book"],
    ["a book", { ...BASE, book: "6" }, "undeclared-book"],
    [
      "a superscript",
      { ...BASE, sectionSuperscript: "1" },
      "undeclared-superscript",
    ],
    ["a capital suffix", { ...BASE, sectionSuffix: "A" }, "suffix-case"],
    ["a paragraph", { ...BASE, paragraph: "1" }, "undeclared-paragraph"],
    [
      "a subsection with a leading zero",
      { ...BASE, subsection: "01" },
      "not-canonical",
    ],
    ["a capital letter", { ...BASE, letter: "G" }, "not-canonical"],
    ["a numbered letter", { ...BASE, letter: "26" }, "value-shape"],
    ["a Roman subsection", { ...BASE, subsection: "iv" }, "value-shape"],
  ])("%s", (_name, selection, problem) => {
    // Checked whole, as storage could hold it, whatever its type says.
    const input: unknown = selection;
    expect(outcome(encodeProvisionSelectionWithProfile(CZECH, input))).toBe(
      problem,
    );
    expect(
      outcome(decodeProvisionSelectionWithProfile(CZECH, stored(input))),
    ).toBe(problem);
  });

  test("a sentence where the profile names none", () => {
    const input = { ...BASE, unit: "article" as const, sentence: "2" };
    expect(
      outcome(encodeProvisionSelectionWithProfile(POLISH_STYLE, input)),
    ).toBe("undeclared-sentence");
    expect(
      outcome(decodeProvisionSelectionWithProfile(POLISH_STYLE, stored(input))),
    ).toBe("undeclared-sentence");
  });

  test("the path check refuses a value the reader would store otherwise", () => {
    const path = {
      unit: "section" as const,
      section: 6,
      sectionSuffix: null,
      subsection: null,
      letter: null,
      point: null,
    };
    for (const [extra, part] of [
      [{ book: "06" }, "book"],
      [{ sectionSuffix: "a" }, "sectionSuffix"],
    ] as const) {
      const checked = checkProvisionPathWithProfile(HUNGARIAN_STYLE, {
        ...path,
        ...extra,
      });
      expect(checked.isErr() ? checked.error : "accepted").toEqual(
        extra.sectionSuffix === "a"
          ? { reason: "suffix-case" }
          : { reason: "not-canonical", part },
      );
    }
  });
});

/** A profile with its generators, drawn first so one property covers all. */
const anyProfile = fc.constantFrom(...GENERATED);

/** Runs per property: about fifty per profile. */
const RUNS = { numRuns: 200 };

/** How often each profile was drawn, so a property shows it covered all. */
const tally = () => {
  const counts = new Map<string, number>();
  return {
    add: (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1),
    covered: (minimum: number) =>
      GENERATED.every(({ name }) => (counts.get(name) ?? 0) >= minimum),
  };
};

const generatedFor = (name: string): Generated =>
  GENERATED.find((generated) => generated.name === name) ??
  panic(`No generator named ${name}`);

/**
 * One citation per shape the engine's readers emit, read by those readers:
 * each must emit a selection with the shape, and everything they emit for
 * it must round-trip.
 */
const SHAPES = [
  [
    "Czech",
    "čl. 5 odst. 2 Listiny",
    "an article",
    (selection) => selection.unit === "article",
  ],
  [
    "Czech",
    "§ 0 o. s. ř.",
    "section 0",
    (selection) => selection.section === 0,
  ],
  [
    "Czech",
    "§ 5 odst. 12345 s. ř. s.",
    "a subsection past four digits",
    (selection) => selection.subsection === "12345",
  ],
  [
    "Czech",
    "§ 5 odst. 123456789 s. ř. s.",
    "a nine-digit subsection",
    (selection) => selection.subsection === "123456789",
  ],
  [
    "Slovak",
    "§ 5 ods. 123456 OZ",
    "a Slovak subsection past four digits",
    (selection) => selection.subsection === "123456",
  ],
  [
    "Czech",
    "§ 5 odst. 2 věta druhá s. ř. s.",
    "a sentence word",
    (selection) => selection.sentence === "2",
  ],
  [
    "Czech",
    "§ 5 odst. 2 věta 0 s. ř. s.",
    "sentence 0",
    (selection) => selection.sentence === "0",
  ],
  [
    "Czech",
    "§ 5 odst. 2 a 3 s. ř. s.",
    "coordination",
    (selection) => selection.subsection === "3",
  ],
  [
    "Czech",
    "§ 5 odst. 2 až 4 s. ř. s.",
    "a range",
    (selection) => selection.subsection === "2",
  ],
  [
    "Czech",
    "§ 5 a násl. s. ř. s.",
    "and following",
    (selection) => selection.section === 5,
  ],
  [
    "Czech",
    "§ 5 písm. CH) o. s. ř.",
    "a Czech ch letter",
    (selection) => selection.letter === "ch",
  ],
  [
    "Hungarian-style",
    "§ 5 písm. a) bod 3 Ptk.",
    "a Hungarian letter and point",
    (selection) => selection.letter === "a" && selection.point === "3",
  ],
  [
    "Hungarian-style",
    "§ 06:519/b odst. IV Ptk.",
    "a book, a capital and a Roman subsection",
    (selection) =>
      selection.book === "6" &&
      selection.sectionSuffix === "B" &&
      selection.subsection === "4",
  ],
  [
    "Polish-style",
    "art. 385⁰¹ k.t.",
    "a superscript",
    (selection) => selection.sectionSuperscript === "1",
  ],
  [
    "Polish-style",
    "art. 10 § 2 ust. 3 pkt 4a lit. b) k.t.",
    "a paragraph and every level",
    (selection) => selection.paragraph === "2" && selection.letter === "b",
  ],
] as const satisfies readonly (readonly [
  string,
  string,
  string,
  (selection: ProvisionSelectionData) => boolean,
])[];

describe("every path a profile's reader produces", () => {
  test("every selection the engine's readers emit for a profile's citations round-trips", async () => {
    const drawn = tally();
    let paths = 0;
    await assertProperty(
      "every selection the engine's readers emit for a profile's citations round-trips",
      fc.property(
        anyProfile.chain((generated) =>
          fc.record({
            generated: fc.constant(generated),
            text: generated.citation,
          }),
        ),
        ({ generated, text }) => {
          drawn.add(generated.name);
          for (const selection of emitted(generated, text)) {
            paths += 1;
            const encoded = encodeProvisionSelectionWithProfile(
              generated.profile,
              selection,
            );
            expect({ text, selection, encoded: outcome(encoded) }).toEqual({
              text,
              selection,
              encoded: "ok",
            });
            if (encoded.isOk()) {
              const decoded = decodeProvisionSelectionWithProfile(
                generated.profile,
                encoded.value,
              );
              expect(valueOrError(decoded)).toEqual(selection);
            }
          }
        },
      ),
      { numRuns: 400 },
    );
    expect(drawn.covered(20)).toBe(true);
    expect(paths).toBeGreaterThan(100);
  });

  test.each(SHAPES)(
    "%s: the readers' path for %s (%s) round-trips",
    (name, text, _shape, has) => {
      const generated = generatedFor(name);
      const selections = emitted(generated, text);
      expect(selections.some(has)).toBe(true);
      for (const selection of selections) {
        const encoded = encodeProvisionSelectionWithProfile(
          generated.profile,
          selection,
        );
        expect({ selection, encoded: outcome(encoded) }).toEqual({
          selection,
          encoded: "ok",
        });
        if (encoded.isOk()) {
          const decoded = decodeProvisionSelectionWithProfile(
            generated.profile,
            encoded.value,
          );
          expect(valueOrError(decoded)).toEqual(selection);
        }
      }
    },
  );
});

/** Values storage may hold: the reader's, and near misses of them. */
const anyValue = fc.oneof(
  fc.constantFrom(
    "1",
    "01",
    "0",
    "2a",
    "2A",
    "a",
    "G",
    "ch",
    "iv",
    "IV",
    "26",
    "",
    " ",
    "123456789",
  ),
  fc.string({ maxLength: 3 }),
);

const anySelection = fc.record(
  {
    unit: fc.constantFrom("section", "article", "annex"),
    section: fc.oneof(fc.integer({ min: -1, max: 100_001 }), fc.constant(2.5)),
    sectionSuffix: fc.option(fc.constantFrom("a", "A", "ab", "1"), {
      nil: null,
    }),
    book: fc.constantFrom("6", "06", "0", "100"),
    sectionSuperscript: fc.constantFrom("1", "01", "12"),
    paragraph: anyValue,
    subsection: fc.option(anyValue, { nil: null }),
    letter: fc.option(anyValue, { nil: null }),
    point: fc.option(anyValue, { nil: null }),
    sentence: fc.option(
      fc.constantFrom("1", "2", "99", "0", "100", " ", "druhá"),
      { nil: null },
    ),
    openEnded: fc.boolean(),
    annex: fc.constant("1"),
  },
  {
    requiredKeys: [
      "unit",
      "section",
      "sectionSuffix",
      "subsection",
      "letter",
      "point",
      "sentence",
      "openEnded",
    ],
  },
);

/** The stored key order, as the encoder writes it. */
const STORED_ORDER = [
  "unit",
  "section",
  "sectionSuffix",
  "book",
  "sectionSuperscript",
  "paragraph",
  "subsection",
  "letter",
  "point",
  "sentence",
  "openEnded",
];

/** A payload's keys in the stored order, reversed, or as read. */
const ordered = (
  input: unknown,
  order: "canonical" | "reversed" | "as read",
): unknown => {
  if (typeof input !== "object" || input === null || order === "as read") {
    return input;
  }
  const entries = Object.entries(input);
  if (order === "reversed") {
    return Object.fromEntries(entries.toReversed());
  }
  const rank = (key: string) => {
    const index = STORED_ORDER.indexOf(key);
    return index === -1 ? STORED_ORDER.length : index;
  };
  return Object.fromEntries(
    entries.toSorted(([left], [right]) => rank(left) - rank(right)),
  );
};

type Mutation = (selection: ProvisionSelectionData) => unknown;

/**
 * Changes to a read selection: some keep it one the profile can store (a
 * sentence, a book where books are read), most make it one it cannot.
 */
const MUTATIONS: readonly Mutation[] = [
  (selection) => ({ ...selection, annex: "1" }),
  (selection) => ({ ...selection, section: 0 }),
  (selection) => ({ ...selection, section: selection.section + 0.5 }),
  (selection) => ({
    ...selection,
    subsection: `0${selection.subsection ?? ""}`,
  }),
  (selection) => ({
    ...selection,
    letter: (selection.letter ?? "g").toUpperCase(),
  }),
  (selection) => ({ ...selection, letter: "26" }),
  (selection) => ({ ...selection, book: "6" }),
  (selection) => ({ ...selection, book: "06" }),
  (selection) => ({ ...selection, book: null }),
  (selection) => ({ ...selection, sectionSuperscript: "1" }),
  (selection) => ({ ...selection, paragraph: "1" }),
  (selection) => ({ ...selection, sectionSuffix: "A" }),
  (selection) => ({ ...selection, sectionSuffix: "a" }),
  (selection) => ({ ...selection, sentence: "2" }),
  (selection) => ({ ...selection, sentence: "0" }),
  (selection) => ({ ...selection, sentence: " " }),
  (selection) => ({ ...selection, openEnded: !selection.openEnded }),
  ({ sectionSuffix: _sectionSuffix, ...rest }) => rest,
];

/**
 * Inputs storage may meet for one profile: selections its readers emitted,
 * as read or changed by one mutation, and arbitrary records.
 */
const inputsFor = (generated: Generated) =>
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc
        .tuple(
          generated.citation,
          fc.nat(),
          // Half the selections are stored as read, half changed.
          fc.option(fc.constantFrom(...MUTATIONS), { nil: null, freq: 2 }),
        )
        .map(([text, which, mutation]): unknown => {
          const selections = emitted(generated, text);
          const selection = selections.at(
            which % Math.max(selections.length, 1),
          );
          return selection === undefined || mutation === null
            ? (selection ?? null)
            : mutation(selection);
        }),
    },
    { weight: 1, arbitrary: anySelection },
  );

/** A profile drawn with an input storage may meet for it. */
const anyInput = anyProfile.chain((generated) =>
  fc.record({ generated: fc.constant(generated), input: inputsFor(generated) }),
);

describe("for every input", () => {
  test("encode succeeds if and only if decoding its output returns the same selection", async () => {
    const drawn = tally();
    let accepted = 0;
    let refused = 0;
    await assertProperty(
      "encode succeeds if and only if decoding its output returns the same selection",
      fc.property(anyInput, ({ generated: { name, profile }, input }) => {
        drawn.add(name);
        const encoded = encodeProvisionSelectionWithProfile(profile, input);
        if (encoded.isOk()) {
          accepted += 1;
          const decoded = decodeProvisionSelectionWithProfile(
            profile,
            encoded.value,
          );
          const read: unknown = valueOrError(decoded);
          expect(read).toEqual(input);
        } else {
          refused += 1;
          // The same selection, however stored, is refused on the way in.
          expect(
            decodeProvisionSelectionWithProfile(profile, stored(input)).isErr(),
          ).toBe(true);
        }
      }),
      RUNS,
    );
    // Every profile was drawn, and both sides of the equivalence were exercised.
    expect(drawn.covered(10)).toBe(true);
    expect(accepted).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(20);
  });

  test("no two stored forms decode to the same selection", async () => {
    const drawn = tally();
    let decodedCount = 0;
    await assertProperty(
      "no two stored forms decode to the same selection",
      fc.property(
        anyInput,
        // Half in the stored order, so a fair share decodes.
        fc.constantFrom("canonical", "canonical", "reversed", "as read"),
        ({ generated: { name, profile }, input }, order) => {
          drawn.add(name);
          const raw = stored(ordered(input, order));
          const decoded = decodeProvisionSelectionWithProfile(profile, raw);
          if (decoded.isOk()) {
            decodedCount += 1;
            const again = encodeProvisionSelectionWithProfile(
              profile,
              decoded.value.value,
            );
            expect(again.isOk() ? again.value : again.error).toBe(raw);
          }
        },
      ),
      RUNS,
    );
    expect(drawn.covered(10)).toBe(true);
    expect(decodedCount).toBeGreaterThan(20);
  });
});

/** The checks the wire makes before any profile, on a payload a profile may also refuse. */
const STORED_FORM_REASONS: readonly (string | null)[] = [
  "not-canonical",
  "sentence-shape",
  "not-canonical-bytes",
];

type Decoded = { class: string; reason: string | null; value: unknown };

/** A decode result as its outcome class, its refusal reason and its value. */
const decodedThrough = (
  result:
    | Result<unknown, ProvisionSelectionDecodeError>
    | Result<unknown, { reason: "malformed"; problem: { reason: string } }>,
): Decoded => {
  if (result.isOk()) {
    return { class: "ok", reason: null, value: plain(result.value) };
  }
  return result.error.reason === "malformed"
    ? { class: "malformed", reason: result.error.problem.reason, value: null }
    : { class: result.error.reason, reason: null, value: null };
};

/** The stored text read without a profile, then checked by one. */
const wireThenCheck = (profile: typeof CZECH, raw: unknown): Decoded => {
  const wire = decodeProvisionSelectionWire(raw);
  if (wire.isErr()) {
    return decodedThrough(wire);
  }
  const checked = checkProvisionSelection(profile, wire.value);
  return checked.isOk()
    ? { class: "ok", reason: null, value: plain(checked.value) }
    : { class: "malformed", reason: checked.error.reason, value: null };
};

/** Why the profile refuses the payload stored in `raw`, read on its own. */
const profileReasonOf = (
  profile: typeof CZECH,
  raw: unknown,
): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  const parsed: unknown = JSON.parse(raw);
  const payload =
    typeof parsed === "object" && parsed !== null && "selection" in parsed
      ? parsed.selection
      : null;
  const encoded = encodeProvisionSelectionWithProfile(profile, payload);
  return encoded.isOk() ? null : encoded.error.problem.reason;
};

/** A selection the Czech and Slovak profiles refuse but the wire stores. */
const PROFILE_INVALID = { ...BASE, book: "6" };

type PlacedText = { profile: typeof CZECH; raw: unknown };

/** One stored text for each outcome the comparison below must have met. */
const PLACED_OUTCOMES: Readonly<Record<string, unknown>> = {
  "ok:null": stored(BASE),
  "unknown-variant:null": stored(BASE, { version: 2 }),
  "malformed:too-large": stored({ ...BASE, subsection: "1".repeat(9000) }),
  "malformed:not-text": null,
  "malformed:envelope": stored(BASE, { extra: 1 }),
  "malformed:undeclared-book": stored(PROFILE_INVALID),
  "malformed:schema": stored("not a selection"),
};

/**
 * Stored texts for one profile: its readers' selections and their
 * mutations, stored canonically or not, and texts wrong in two ways at
 * once, so the order of the checks shows.
 */
const storedFor = (generated: Generated): fc.Arbitrary<unknown> =>
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc
        .tuple(
          inputsFor(generated),
          fc.constantFrom("canonical", "canonical", "reversed", "as read"),
        )
        .map(([input, order]) => stored(ordered(input, order))),
    },
    {
      weight: 4,
      arbitrary: fc.constantFrom<unknown>(
        // Over the limit, and a payload the profile refuses.
        stored({ ...PROFILE_INVALID, subsection: "1".repeat(9000) }),
        // An unknown variant, and a payload no version reads.
        stored({ ...PROFILE_INVALID, annex: "1" }, { version: 2 }),
        stored("not a selection", { kind: "annex" }),
        // A broken envelope around a payload the profile refuses.
        JSON.stringify({
          version: 1,
          kind: "section-path",
          selection: PROFILE_INVALID,
          extra: 1,
        }),
        `{"version":1,"version":1,"kind":"section-path","selection":${JSON.stringify(PROFILE_INVALID)}}`,
        // Keys out of order, and a payload the profile refuses.
        stored(ordered(PROFILE_INVALID, "reversed")),
        // A stored form the wire refuses, and a profile that refuses it too.
        stored({ ...BASE, book: "06" }),
        stored({ ...BASE, sentence: "05" }),
        // Not text at all.
        null,
        undefined,
        42,
        { version: 1 },
      ),
    },
  );

/** The admitted profiles' generators: the old functions take only these. */
const ADMITTED_GENERATED = GENERATED.filter(
  ({ profile }) => profile === CZECH || profile === SLOVAK,
);

describe("the stored form before a profile is known", () => {
  test("decoding through the profile equals decoding the wire and then checking, class and reason", async () => {
    const seen = new Set<string>();
    await assertProperty(
      "decoding through the profile equals decoding the wire and then checking, class and reason",
      fc.property(
        fc.constantFrom(...ADMITTED_GENERATED).chain((generated) =>
          fc.record({
            profile: fc.constant(generated.profile === CZECH ? CZECH : SLOVAK),
            raw: storedFor(generated),
          }),
        ),
        ({ profile, raw }) => {
          const old = decodedThrough(decodeProvisionSelection(profile, raw));
          const later = wireThenCheck(profile, raw);
          seen.add(`${old.class}:${old.reason ?? "null"}`);
          // The same outcome class, always: ok, unknown-variant or malformed.
          expect(later.class).toBe(old.class);
          expect(later.value).toEqual(old.value);
          if (later.reason !== old.reason) {
            // Only where the payload fails both the profile and a stored-form
            // or byte check the wire makes first: the profile's decoder still
            // names the profile's reason, as before the split.
            expect(STORED_FORM_REASONS).toContain(later.reason);
            expect(old.reason).toBe(profileReasonOf(profile, raw));
          }
        },
      ),
      // Every outcome is compared in every run, whatever the draw holds.
      {
        examples: Object.values(PLACED_OUTCOMES).flatMap((raw) =>
          [CZECH, SLOVAK].map((profile): [PlacedText] => [{ profile, raw }]),
        ),
      },
    );
    for (const outcomeSeen of Object.keys(PLACED_OUTCOMES)) {
      expect([...seen]).toContain(outcomeSeen);
    }
  });

  test("encoding through the profile equals encoding the wire and then checking, class and reason", async () => {
    await assertProperty(
      "encoding through the profile equals encoding the wire and then checking, class and reason",
      fc.property(
        fc.constantFrom(...ADMITTED_GENERATED).chain((generated) =>
          fc.record({
            profile: fc.constant(generated.profile === CZECH ? CZECH : SLOVAK),
            input: inputsFor(generated),
          }),
        ),
        ({ profile, input }) => {
          const old = encodeProvisionSelectionWithProfile(profile, input);
          const wire = encodeProvisionSelectionWire(input);
          const read = wire.isOk()
            ? decodeProvisionSelectionWire(wire.value)
            : null;
          const checked =
            read?.isOk() === true
              ? checkProvisionSelection(profile, read.value)
              : null;
          const oldReason = old.isOk() ? null : old.error.problem.reason;
          let laterReason: string | null = null;
          if (wire.isErr()) {
            laterReason = wire.error.problem.reason;
          } else if (checked?.isErr() === true) {
            laterReason = checked.error.reason;
          }
          expect(laterReason === null).toBe(oldReason === null);
          if (old.isOk()) {
            // One stored form: the profile's bytes are the wire's bytes.
            expect(wire.isOk() ? wire.value : wire.error).toBe(old.value);
          }
          if (laterReason !== oldReason) {
            expect(STORED_FORM_REASONS).toContain(laterReason);
          }
        },
      ),
    );
  });

  test("whatever a profile's check accepts, the wire stores and reads back unchanged", async () => {
    await assertProperty(
      "whatever a profile's check accepts, the wire stores and reads back unchanged",
      fc.property(
        anyProfile.chain((generated) =>
          fc.record({
            generated: fc.constant(generated),
            input: inputsFor(generated),
          }),
        ),
        ({ generated, input }) => {
          const encoded = encodeProvisionSelectionWithProfile(
            generated.profile,
            input,
          );
          if (encoded.isErr()) {
            return;
          }
          const wire = encodeProvisionSelectionWire(input);
          expect(wire.isOk() ? wire.value : wire.error).toBe(encoded.value);
          const read = decodeProvisionSelectionWire(encoded.value);
          const value: unknown = read.isOk() ? read.value : read.error;
          expect(value).toEqual(input);
        },
      ),
    );
  });

  test("decoding never throws, whatever it is given", async () => {
    await assertProperty(
      "decoding never throws, whatever it is given",
      fc.property(
        fc.oneof(
          // Any value at all, not only text: null, numbers, objects.
          fc.anything(),
          fc.string(),
          fc.json(),
          anySelection.map((selection) => stored(selection)),
          anySelection.map((selection) =>
            stored(selection, { version: 2, kind: "annex" }),
          ),
        ),
        (raw) => {
          for (const decode of [
            () => decodeProvisionSelectionWire(raw),
            () => decodeProvisionSelection(CZECH, raw),
          ]) {
            const outcomeOf = (): string => {
              const decoded = decode();
              return decoded.isOk() ? "ok" : decoded.error.reason;
            };
            expect(["ok", "unknown-variant", "malformed"]).toContain(
              outcomeOf(),
            );
          }
        },
      ),
    );
  });

  test("a path stored before its profile is known is refused, typed, by a profile that cannot spell it", () => {
    const hungarian = {
      ...BASE,
      book: "6",
      section: 519,
      sectionSuffix: "A",
    };
    const encoded = encodeProvisionSelectionWire(hungarian);
    expect(outcome(encoded)).toBe("ok");
    const read = encoded.isOk()
      ? decodeProvisionSelectionWire(encoded.value)
      : null;
    expect(read?.isOk()).toBe(true);
    if (read?.isOk() === true) {
      expect(read.value).toEqual(hungarian);
      const czech = checkProvisionSelection(CZECH, read.value);
      expect(czech.isErr() ? czech.error : "accepted").toEqual({
        reason: "undeclared-book",
      });
      const hungarianStyle = checkProvisionSelectionWithProfile(
        HUNGARIAN_STYLE,
        read.value,
      );
      expect(hungarianStyle.isOk()).toBe(true);
    }
  });

  test.each([
    ["an unknown key", { ...BASE, annex: "1" }, "schema"],
    [
      "a subsection with a leading zero",
      { ...BASE, subsection: "01" },
      "not-canonical",
    ],
    ["a capital letter", { ...BASE, letter: "G" }, "not-canonical"],
    ["a book with a leading zero", { ...BASE, book: "06" }, "not-canonical"],
    [
      "a suffix of two capitals",
      { ...BASE, sectionSuffix: "AB" },
      "not-canonical",
    ],
    [
      "a suffix of five letters",
      { ...BASE, sectionSuffix: "abcde" },
      "not-canonical",
    ],
    [
      "a sentence with a leading zero",
      { ...BASE, sentence: "05" },
      "sentence-shape",
    ],
    ["a sentence as a word", { ...BASE, sentence: "druhá" }, "sentence-shape"],
  ])("the wire refuses %s, in both directions", (_name, selection, problem) => {
    const input: unknown = selection;
    expect(outcome(encodeProvisionSelectionWire(input))).toBe(problem);
    expect(outcome(decodeProvisionSelectionWire(stored(input)))).toBe(problem);
  });

  test("a suffix of several letters is stored, and refused by a profile that reads one", () => {
    const path = { ...BASE, sectionSuffix: "zfma" };
    const encoded = encodeProvisionSelectionWire(path);
    expect(outcome(encoded)).toBe("ok");
    if (encoded.isOk()) {
      const read = decodeProvisionSelectionWire(encoded.value);
      expect(read.isOk() ? read.value : read.error).toEqual(path);
    }
    const czech = checkProvisionSelection(CZECH, path);
    expect(czech.isErr() ? czech.error : "accepted").toEqual({
      reason: "not-canonical",
      part: "sectionSuffix",
    });
  });

  test("the wire reads the same envelope cases as the profile's decoder", () => {
    for (const raw of [
      "{",
      stored(BASE, { version: 2 }),
      `{"version":1,"version":2,"kind":"section-path","selection":${JSON.stringify(BASE)}}`,
      `{${"x".repeat(MAX_STORED_SELECTION_BYTES)}`,
    ]) {
      expect(outcome(decodeProvisionSelectionWire(raw))).toBe(
        outcome(decodeProvisionSelection(CZECH, raw)),
      );
    }
  });
});

describe("every profile-taking function of the entry refuses an unregistered profile", () => {
  const copy: typeof CZECH = { ...CZECH };
  const raw = stored(BASE);

  // One call per function the entry exports that takes a profile. A new
  // export fails the coverage check until it is listed here, or named as
  // taking no profile.
  const CALLS = {
    encodeProvisionSelection: (profile: typeof CZECH) =>
      entry.encodeProvisionSelection(profile, BASE),
    decodeProvisionSelection: (profile: typeof CZECH) =>
      entry.decodeProvisionSelection(profile, raw),
    checkProvisionSelection: (profile: typeof CZECH) =>
      entry.checkProvisionSelection(profile, BASE),
  } as const;
  const TAKES_NO_PROFILE = [
    "readCanonicalRoman",
    "encodeProvisionSelectionWire",
    "decodeProvisionSelectionWire",
    // An EU path is checked against its own closed table, not a profile.
    "checkEuSelection",
    "encodeEuSelectionWire",
    "decodeEuSelectionWire",
    "euPathAnchor",
    "parseEuPathAnchor",
  ];

  test("lists every exported function", () => {
    const exported = Object.entries(entry)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .toSorted();
    expect(exported).toEqual(
      [...Object.keys(CALLS), ...TAKES_NO_PROFILE].toSorted(),
    );
  });

  test.each(Object.entries(CALLS))(
    "%s refuses a copy and reads the registered one",
    (_name, call) => {
      expect(() => call(copy)).toThrow(/not an admitted registry profile/u);
      expect(call(CZECH).isOk()).toBe(true);
    },
  );
});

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
