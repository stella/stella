import { describe, expect, test } from "bun:test";
import fc from "fast-check";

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
import {
  checkProvisionPathWithProfile,
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import * as entry from "./provision-path-schema";
import {
  decodeProvisionSelection,
  encodeProvisionSelection,
  type ProvisionSelectionData,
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

/** The path a citation resolves to, with a sentence and `and following` added. */
const selectionOf = (
  profile: ReadableProfile,
  text: string,
  sentence: string | null = null,
  openEnded = false,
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
  return { ...path, sentence, openEnded };
};

/** An envelope around any payload, keys in the order given: what storage may hold. */
const stored = (
  selection: unknown,
  envelope: { version?: unknown; kind?: unknown } = {},
) =>
  JSON.stringify({
    version: 1,
    kind: "section-path",
    ...envelope,
    selection,
  });

const outcome = (
  result:
    | ReturnType<typeof decodeProvisionSelectionWithProfile>
    | ReturnType<typeof encodeProvisionSelectionWithProfile>,
) => {
  if (result.isOk()) {
    return "ok";
  }
  const { error } = result;
  return error.reason === "unknown-variant"
    ? error.reason
    : error.problem.reason;
};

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

/** A printed value with leading zeros the reader drops. */
const padded = (value: number, zeros: number) =>
  `${"0".repeat(zeros)}${String(value)}`;

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";

const zeros = fc.integer({ min: 0, max: 1 });
const sentence = fc.option(fc.integer({ min: 1, max: 99 }).map(String), {
  nil: null,
});

/**
 * Citations each profile's reader reads, with leading zeros and capitals
 * it normalises, and the selection a citation adds.
 */
type Generated = {
  name: string;
  profile: ReadableProfile;
  /** Citations the profile's reader reads. */
  citation: fc.Arbitrary<string>;
  /** Sentences a selection may name: none where the profile names no sentence. */
  sentence: fc.Arbitrary<string | null>;
};

const GENERATED: readonly Generated[] = [
  {
    name: "Czech",
    profile: CZECH,
    citation: fc
      .record({
        section: fc.integer({ min: 1, max: 99_999 }),
        suffix: fc.option(fc.constantFrom("a", "b", "j"), { nil: null }),
        subsection: fc.option(
          fc.tuple(
            fc.integer({ min: 1, max: 99 }),
            zeros,
            fc.constantFrom("", "a"),
          ),
          { nil: null },
        ),
        letter: fc.option(fc.constantFrom("a", "ch", "G", "z"), { nil: null }),
        point: fc.option(fc.tuple(fc.integer({ min: 1, max: 40 }), zeros), {
          nil: null,
        }),
      })
      .map(({ section, suffix, subsection, letter, point }) =>
        [
          `§ ${String(section)}${suffix ?? ""}`,
          subsection === null
            ? ""
            : `odst. ${padded(subsection[0], subsection[1])}${subsection[2]}`,
          letter === null ? "" : `písm. ${letter})`,
          point === null ? "" : `bod ${padded(point[0], point[1])}`,
          "o. s. ř.",
        ]
          .filter((part) => part !== "")
          .join(" "),
      ),
    sentence,
  },
  {
    name: "Slovak",
    profile: SLOVAK,
    citation: fc
      .record({
        section: fc.integer({ min: 1, max: 99_999 }),
        suffix: fc.option(fc.constantFrom("a", "b"), { nil: null }),
        subsection: fc.option(
          fc.tuple(fc.integer({ min: 1, max: 99 }), zeros),
          { nil: null },
        ),
        letter: fc.option(fc.constantFrom("a", "ch", "C"), { nil: null }),
        point: fc.option(fc.integer({ min: 1, max: 40 }), { nil: null }),
      })
      .map(({ section, suffix, subsection, letter, point }) =>
        [
          `§ ${String(section)}${suffix ?? ""}`,
          subsection === null
            ? ""
            : `ods. ${padded(subsection[0], subsection[1])}`,
          letter === null ? "" : `písm. ${letter})`,
          point === null ? "" : `bod ${String(point)}`,
          "OZ",
        ]
          .filter((part) => part !== "")
          .join(" "),
      ),
    sentence,
  },
  {
    name: "Polish-style",
    profile: POLISH_STYLE,
    citation: fc
      .record({
        section: fc.integer({ min: 1, max: 99_999 }),
        superscript: fc.option(
          fc.tuple(fc.integer({ min: 1, max: 9 }), zeros),
          { nil: null },
        ),
        paragraph: fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }),
        subsection: fc.option(fc.integer({ min: 1, max: 30 }), { nil: null }),
        point: fc.option(
          fc.tuple(fc.integer({ min: 1, max: 40 }), fc.constantFrom("", "a")),
          { nil: null },
        ),
        letter: fc.option(fc.constantFrom("a", "b", "F"), { nil: null }),
      })
      .map(({ section, superscript, paragraph, subsection, point, letter }) =>
        [
          `art. ${String(section)}${
            superscript === null
              ? ""
              : padded(superscript[0], superscript[1])
                  .split("")
                  .map((digit) =>
                    SUPERSCRIPT.charAt(Number.parseInt(digit, 10)),
                  )
                  .join("")
          }`,
          paragraph === null ? "" : `§ ${String(paragraph)}`,
          subsection === null ? "" : `ust. ${String(subsection)}`,
          point === null ? "" : `pkt ${String(point[0])}${point[1]}`,
          letter === null ? "" : `lit. ${letter})`,
          "k.t.",
        ]
          .filter((part) => part !== "")
          .join(" "),
      ),
    // The Polish-style profile names no sentence term.
    sentence: fc.constant(null),
  },
  {
    name: "Hungarian-style",
    profile: HUNGARIAN_STYLE,
    citation: fc
      .record({
        book: fc.option(fc.tuple(fc.integer({ min: 1, max: 9 }), zeros), {
          nil: null,
        }),
        section: fc.integer({ min: 1, max: 99_999 }),
        capital: fc.option(fc.constantFrom("A", "b", "Z"), { nil: null }),
        subsection: fc.option(fc.constantFrom("1", "02", "IV", "XII", "3a"), {
          nil: null,
        }),
      })
      .map(({ book, section, capital, subsection }) =>
        [
          `§ ${book === null ? "" : `${padded(book[0], book[1])}:`}${String(section)}${capital === null ? "" : `/${capital}`}`,
          subsection === null ? "" : `odst. ${subsection}`,
          "Ptk.",
        ]
          .filter((part) => part !== "")
          .join(" "),
      ),
    sentence,
  },
];

describe("the stored form", () => {
  test("of a Czech selection is one canonical string in a versioned envelope", () => {
    const selection = selectionOf(
      CZECH,
      "§ 52 odst. 01 písm. G) zákoníku práce",
      "2",
    );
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
      expect(decoded.isOk() ? decoded.value : decoded.error).toEqual(selection);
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
    ["section 0", { ...BASE, section: 0 }, "schema"],
    ["a section past five digits", { ...BASE, section: 100_000 }, "schema"],
    ["a fractional section", { ...BASE, section: 5.5 }, "schema"],
    ["a blank subsection", { ...BASE, subsection: "" }, "schema"],
    ["an overlong value", { ...BASE, subsection: "123456789" }, "schema"],
    ["a blank sentence", { ...BASE, sentence: " " }, "schema"],
    ["a three-digit sentence", { ...BASE, sentence: "123" }, "schema"],
    ["sentence 0", { ...BASE, sentence: "0" }, "schema"],
    ["a sentence as a word", { ...BASE, sentence: "druhá" }, "schema"],
    ["a book with a leading zero", { ...BASE, book: "06" }, "schema"],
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

describe("every path a profile's reader produces", () => {
  test("encode then decode is the identity for every selection a profile's reader produces", () => {
    const drawn = tally();
    assertProperty(
      "encode then decode is the identity for every selection a profile's reader produces",
      fc.property(
        anyProfile.chain((generated) =>
          fc.record({
            generated: fc.constant(generated),
            text: generated.citation,
            named: generated.sentence,
            openEnded: fc.boolean(),
          }),
        ),
        ({ generated: { name, profile }, text, named, openEnded }) => {
          drawn.add(name);
          const selection = selectionOf(profile, text, named, openEnded);
          expect({ text, selection }).not.toEqual({ text, selection: null });
          if (selection === null) {
            return;
          }
          const encoded = encodeProvisionSelectionWithProfile(
            profile,
            selection,
          );
          expect(outcome(encoded)).toBe("ok");
          if (encoded.isOk()) {
            const decoded = decodeProvisionSelectionWithProfile(
              profile,
              encoded.value,
            );
            expect(decoded.isOk() ? decoded.value : decoded.error).toEqual(
              selection,
            );
          }
        },
      ),
      RUNS,
    );
    expect(drawn.covered(10)).toBe(true);
  });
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
 * Inputs storage may meet for one profile: selections its reader produced,
 * as read or changed by one mutation, and arbitrary records.
 */
const inputsFor = ({ profile, citation, sentence: sentences }: Generated) =>
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc
        .tuple(
          citation,
          sentences,
          fc.boolean(),
          // Half the selections are stored as read, half changed.
          fc.option(fc.constantFrom(...MUTATIONS), { nil: null, freq: 2 }),
        )
        .map(([text, named, openEnded, mutation]): unknown => {
          const selection = selectionOf(profile, text, named, openEnded);
          return selection === null || mutation === null
            ? selection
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
  test("encode succeeds if and only if decoding its output returns the same selection", () => {
    const drawn = tally();
    let accepted = 0;
    let refused = 0;
    assertProperty(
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
          const read: unknown = decoded.isOk() ? decoded.value : decoded.error;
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

  test("no two stored forms decode to the same selection", () => {
    const drawn = tally();
    let decodedCount = 0;
    assertProperty(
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
              decoded.value,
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
  } as const;
  const TAKES_NO_PROFILE = ["readCanonicalRoman"];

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
