import { describe, expect, test } from "bun:test";

import {
  E_SBIRKA_ANCHORS,
  PL_SEJM_ANCHORS,
} from "@stll/legal-ast/statute-anchor-scheme";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  ANCHORED_SUBDIVISION_LEVELS,
  blankSpellingProblems,
  type JurisdictionProfile,
  provisionProfileProblems,
  type ReadableProfile,
  readableProfile,
  SUBDIVISION_LEVELS,
  type SubdivisionLevel,
} from "./provision-citation-profile";
import { PROFILED_PROVISION_PROFILES } from "./provision-citation-profiles";
import {
  checkProvisionPathWithProfile,
  renderProvisionAnchor,
  renderSubdivisionCitation,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import { SK_PROFILE } from "./sk-provision-citation-profile";

const TODAY = "2026-10-14";

/**
 * A profile in the Polish manner built over the Czech one: articles in a
 * statute, paragraphs in a regulation, a point above its letter, and two
 * constructed abbreviations. It drives the generic reader end to end.
 */
const POLISH_STYLE: JurisdictionProfile = {
  ...CZ_PROFILE,
  citationTerms: {
    section: "§",
    article: "art.",
    subsection: "ust.",
    letter: "lit.",
    point: "pkt",
  },
  sectionTerms: [
    { text: "art.", unit: "article" },
    { text: "§", unit: "section" },
  ],
  subdivisionTerms: [
    { text: "ust.", level: "subsection" },
    { text: "pkt", level: "point" },
    { text: "lit.", level: "letter" },
    { text: "zd.", level: "sentence" },
  ],
  subdivisionOrder: ["paragraph", "subsection", "point", "letter", "sentence"],
  enumerationConnectors: ["i", "oraz"],
  rangeConnectors: [],
  aliases: [
    {
      spellings: ["u.t."],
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
};

const resolvedAnchor = (profile: JurisdictionProfile, text: string) => {
  const result = resolveProvisionCitationWithProfile({
    text,
    profile,
    citedOn: TODAY,
  });
  return result.status === "resolved"
    ? { anchor: result.anchor, citation: result.citation }
    : result.status;
};

describe("subdivision order", () => {
  test("a statute's point sits above its letter in anchor and citation", () => {
    expect(
      resolvedAnchor(POLISH_STYLE, "art. 10 ust. 1 pkt 2 lit. a) u.t."),
    ).toEqual({
      anchor: "arti_10-pass_1-pint_2-lett_a",
      citation: "art. 10 ust. 1 pkt 2 lit. a) 10/2001 Dz. U.",
    });
  });

  test("a regulation's paragraph is its top unit", () => {
    expect(resolvedAnchor(POLISH_STYLE, "§ 14 ust. 3 pkt 2 r.t.")).toEqual({
      anchor: "para_14-pass_3-pint_2",
      citation: "§ 14 ust. 3 pkt 2 20/2002 Dz. U.",
    });
  });

  test("the default order keeps the letter above the point", () => {
    const path = {
      unit: "section",
      section: 5,
      sectionSuffix: "a",
      subsection: "1",
      letter: "b",
      point: "2",
    } as const;
    // A renderer takes a path the same profile's check passed.
    const anchorFor = (profile: ReadableProfile) =>
      renderProvisionAnchor(
        profile,
        checkProvisionPathWithProfile(profile, path).unwrap(
          "the profile spells this path",
        ),
      ).unwrap("the profile checked this path");
    expect(anchorFor(readableProfile(CZ_PROFILE))).toBe(
      "par_5a-odst_1-pism_b-bod_2",
    );
    expect(
      anchorFor(
        readableProfile({
          ...CZ_PROFILE,
          subdivisionOrder: [
            "paragraph",
            "subsection",
            "point",
            "letter",
            "sentence",
          ],
        }),
      ),
    ).toBe("par_5a-odst_1-bod_2-pism_b");
  });
});

describe("a profile a reader may be built from", () => {
  test.each([
    ["Czech", CZ_PROFILE],
    ["Slovak", SK_PROFILE],
    ["Polish-style", POLISH_STYLE],
  ] as const)("%s has no problem", (_name, profile) => {
    expect(provisionProfileProblems(profile)).toEqual([]);
  });

  test.each([
    [
      "an empty order",
      { ...CZ_PROFILE, subdivisionOrder: [] },
      "subdivisionOrder: missing paragraph, subsection, letter, point, sentence",
    ],
    [
      "an order without the point",
      {
        ...CZ_PROFILE,
        subdivisionOrder: ["paragraph", "subsection", "letter", "sentence"],
      },
      "subdivisionOrder: missing point",
    ],
    [
      "an order naming a level twice",
      {
        ...CZ_PROFILE,
        subdivisionOrder: [
          "subsection",
          "letter",
          "letter",
          "point",
          "sentence",
        ],
      },
      "subdivisionOrder: a level is named twice",
    ],
    [
      "no section term",
      { ...CZ_PROFILE, sectionTerms: [] },
      "sectionTerms: none",
    ],
    [
      "a spelling with two meanings",
      {
        ...CZ_PROFILE,
        subdivisionTerms: [
          { text: "odst.", level: "subsection" },
          { text: "ODST.", level: "point" },
        ],
      },
      'subdivisionTerms: "ODST." means both subsection and point',
    ],
    [
      "a blank spelling",
      { ...CZ_PROFILE, sectionTerms: [{ text: " ", unit: "section" }] },
      "sectionTerms: a blank spelling",
    ],
    [
      "spellings a reader folds together with two units",
      {
        ...CZ_PROFILE,
        sectionTerms: [
          { text: "čl.", unit: "article" },
          { text: "cl.", unit: "section" },
        ],
      },
      'sectionTerms: "cl." means both article and section',
    ],
    [
      "spellings apart only by a final period with two levels",
      {
        ...CZ_PROFILE,
        subdivisionTerms: [
          { text: "odst.", level: "subsection" },
          { text: "odst", level: "point" },
        ],
      },
      'subdivisionTerms: "odst" means both subsection and point',
    ],
    [
      "a blank enumeration connector",
      { ...CZ_PROFILE, enumerationConnectors: ["a", ""] },
      "enumerationConnectors: a blank spelling",
    ],
    [
      "a blank range connector",
      { ...CZ_PROFILE, rangeConnectors: [" "] },
      "rangeConnectors: a blank spelling",
    ],
    [
      "a blank month name",
      {
        ...CZ_PROFILE,
        versionGrammar: { ...CZ_PROFILE.versionGrammar, monthNames: { "": 1 } },
      },
      "monthNames: a blank spelling",
    ],
    [
      "a blank collection spelling",
      {
        ...CZ_PROFILE,
        collections: [{ canonical: "Sb.", spellings: ["Sb.", ""] }],
      },
      "collections: a blank spelling",
    ],
    [
      "two levels sharing a kind",
      {
        ...CZ_PROFILE,
        anchor: {
          ...E_SBIRKA_ANCHORS,
          kinds: { ...E_SBIRKA_ANCHORS.kinds, point: "pism" },
        },
      },
      "anchor: two subdivision levels share a kind",
    ],
    [
      "a level sharing a unit's kind",
      {
        ...CZ_PROFILE,
        anchor: {
          ...E_SBIRKA_ANCHORS,
          kinds: { ...E_SBIRKA_ANCHORS.kinds, subsection: "par" },
        },
      },
      "anchor: a subdivision level shares a section unit's kind",
    ],
  ] as const)(
    "%s is a problem, and no reader is built",
    (_name, profile, problem) => {
      expect(provisionProfileProblems(profile)).toContain(problem);
      expect(() => readableProfile(profile)).toThrow(problem);
      expect(() =>
        resolveProvisionCitationWithProfile({
          text: "§ 5 o. s. ř.",
          profile,
          citedOn: TODAY,
        }),
      ).toThrow("is unreadable");
    },
  );

  test("a profile without subdivision terms reads sections and nothing else", () => {
    const sectionsOnly = { ...CZ_PROFILE, subdivisionTerms: [] };
    expect(resolvedAnchor(sectionsOnly, "§ 5 o. s. ř.")).toEqual({
      anchor: "par_5",
      citation: "§ 5 99/1963 Sb.",
    });
    expect(resolvedAnchor(sectionsOnly, "§ 5 odst. 2 o. s. ř.")).not.toEqual({
      anchor: "par_5-odst_2",
      citation: "§ 5 odst. 2 99/1963 Sb.",
    });
  });
});

describe("the registered profiles", () => {
  test.each(Object.entries(PROFILED_PROVISION_PROFILES))(
    "%s is readable and builds a reader",
    (_jurisdiction, profile) => {
      expect(provisionProfileProblems(profile)).toEqual([]);
      expect(
        resolveProvisionCitationWithProfile({
          text: "§ 1",
          profile,
          citedOn: TODAY,
        }).status,
      ).toBe("no_act");
    },
  );

  test("a renderer takes only a checked profile", () => {
    const path = checkProvisionPathWithProfile(readableProfile(CZ_PROFILE), {
      unit: "section",
      section: 5,
      sectionSuffix: null,
      subsection: "1",
      letter: null,
      point: null,
    }).unwrap("the Czech profile spells this path");
    // @ts-expect-error an unchecked profile is not a readable one
    expect(() => renderProvisionAnchor(CZ_PROFILE, path)).toThrow(
      "must pass readableProfile",
    );
    const copy = {
      ...PROFILED_PROVISION_PROFILES.CZE,
      subdivisionOrder: [],
    };
    expect(() => renderProvisionAnchor(copy, path)).toThrow(
      "must pass readableProfile",
    );
    expect(() => renderSubdivisionCitation(copy, path)).toThrow(
      "must pass readableProfile",
    );
  });

  test("a checked profile is a copy nothing the caller holds can change", () => {
    const order = [
      "paragraph",
      "subsection",
      "letter",
      "point",
      "sentence",
    ] satisfies SubdivisionLevel[];
    const source = Object.freeze({ ...CZ_PROFILE, subdivisionOrder: order });
    const checked = readableProfile(source);
    expect(checked).not.toBe(source);
    order.length = 0;
    expect(checked.subdivisionOrder).toEqual([
      "paragraph",
      "subsection",
      "letter",
      "point",
      "sentence",
    ]);
    expect(readableProfile(checked)).toBe(checked);
  });

  test("a profile with an accessor is refused", () => {
    const withAccessor = {
      ...CZ_PROFILE,
      get subdivisionOrder() {
        return [];
      },
    };
    expect(() => readableProfile(withAccessor)).toThrow(
      "profile.subdivisionOrder is an accessor",
    );
  });

  test("a checked profile cannot be changed", () => {
    const profile = PROFILED_PROVISION_PROFILES.CZE;
    expect(() => {
      // @ts-expect-error a checked profile is read-only
      profile.subdivisionOrder = [];
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error a checked profile is read-only all the way down
      profile.sectionTerms[0] = { text: "x", unit: "section" };
    }).toThrow(TypeError);
    expect(profile.subdivisionOrder).toEqual([...SUBDIVISION_LEVELS]);
  });

  test("the check fixes the default order and freezes what it holds", () => {
    const checked = PROFILED_PROVISION_PROFILES.CZE;
    expect("subdivisionOrder" in CZ_PROFILE).toBe(false);
    expect(checked.subdivisionOrder).toEqual([...SUBDIVISION_LEVELS]);
    expect(Object.isFrozen(checked.subdivisionOrder)).toBe(true);
    expect(Object.isFrozen(SUBDIVISION_LEVELS)).toBe(true);
    expect(Object.isFrozen(ANCHORED_SUBDIVISION_LEVELS)).toBe(true);
    const pattern = checked.anchor.restatementSuffix;
    expect(pattern === null ? null : Object.isFrozen(pattern)).toBe(true);
  });

  test("a stateful pattern is refused", () => {
    expect(() =>
      readableProfile({
        ...CZ_PROFILE,
        anchor: { ...CZ_PROFILE.anchor, restatementSuffix: /~\d+$/gu },
      }),
    ).toThrow("profile.anchor.restatementSuffix is a stateful pattern");
  });
});

/**
 * String values no reader matches text against: names, codes, stored
 * identities, enum values, dates, and the digit an ordinal word stands for.
 * Every other string value must be in a list the blank check covers.
 */
const NOT_MATCHED = [
  /^jurisdiction$/u,
  /^language$/u,
  /^anchor\./u,
  /\.identifier\.collection$/u,
  /^collections\.\d+\.canonical$/u,
  /\.unit$/u,
  /^subdivisionTerms\.\d+\.level$/u,
  /^versionGrammar\.dateStatements\.\d+\.relation$/u,
  /\.cited(?:From|Until)$/u,
  /^titleHeads\.\d+\.nominative$/u,
  /^ordinalWords\.[^.]+$/u,
  /^subdivisionTerms\.\d+\.after\.\d+$/u,
  /^subdivisionOrder\.\d+$/u,
  /^sectionNumberShapes\.\d+$/u,
  /^levelValues\.[^.]+\.shape$/u,
  // A term's position is a value, never matched against text.
  /^(?:section|subdivision)Terms\.\d+\.position$/u,
  // An opening mark may be empty: a closer the value must carry. Its blank
  // form is legal; spaces alone are a load problem of their own.
  /^levelValues\.[^.]+\.wrappers\.\d+\.0$/u,
  /^sharedNameGrammar\.ofOneAct\.\d+\.kind$/u,
];

/**
 * The profile type's own field names. Any other object key is a record
 * keyed by a spelling (month names, ordinal words) and must be covered by
 * the blank check; a new record fails this test until it is.
 */
const FIELD_NAMES = new Set([
  "shape",
  "sharedNameGrammar",
  "position",
  "wrappers",
  "refusesAmendedAct",
  "refusesUnread",
  "sectionNumberShapes",
  "paragraph",
  "levelValues",
  "closers",
  "after",
  "actLeadIns",
  "aliases",
  "amendedActStems",
  "amendingActNouns",
  "amendingClause",
  "amendmentTime",
  "actLinks",
  "prepositions",
  "amendmentPrefixes",
  "amendmentStems",
  "anchor",
  "andFollowingMarkers",
  "article",
  "canonical",
  "citationTerms",
  "citedFrom",
  "citedUntil",
  "collection",
  "collections",
  "currentLawWords",
  "currentVersionMarkers",
  "dateStatements",
  "earliestYear",
  "enumerationConnectors",
  "forms",
  "identifier",
  "inLegalWriting",
  "jurisdiction",
  "kind",
  "language",
  "letter",
  "level",
  "maxActGapChars",
  "monthNames",
  "nominative",
  "number",
  "ofOneAct",
  "olderLawStems",
  "openers",
  "ordinalWords",
  "pageTerms",
  "point",
  "prefix",
  "rangeConnectors",
  "relation",
  "section",
  "sectionTerms",
  "sentenceAbbreviations",
  "spelling",
  "spellings",
  "stateGenitives",
  "subdivisionOrder",
  "subdivisionTerms",
  "subsection",
  "text",
  "titleHeads",
  "titles",
  "twoDigitYearPivot",
  "unit",
  "versionGrammar",
  "versionYearLeadIns",
  "year",
]);

/** A profile that states every optional field, so the walk reaches them all. */
const EVERY_FIELD: JurisdictionProfile = {
  ...POLISH_STYLE,
  amendingClause: {
    ...POLISH_STYLE.amendingClause,
    amendingActNouns: ["nowela"],
    amendmentTime: { prepositions: ["po"], actLinks: ["do"] },
    refusesAmendedAct: true,
  },
  citationTerms: { ...POLISH_STYLE.citationTerms, paragraph: "§" },
  sectionTerms: [
    ...POLISH_STYLE.sectionTerms,
    { text: "§-a", unit: "section", position: "after-value" },
  ],
  subdivisionTerms: [
    { text: "§", level: "paragraph", after: ["article"] },
    { text: "bekezdés", level: "subsection", position: "after-value" },
    ...POLISH_STYLE.subdivisionTerms,
  ],
  levelValues: {
    subsection: { shape: "digits-suffix" },
    letter: { shape: "letters", closers: [")"], refusesUnread: true },
    point: {
      shape: "digits",
      wrappers: [
        ["(", ")"],
        ["", "."],
      ],
    },
  },
  sectionNumberShapes: ["superscript"],
};

type StringSite = { path: string; key: boolean };

/** Every string a profile holds, values and record keys, by path. */
const stringSites = (value: unknown, path = ""): StringSite[] => {
  if (typeof value === "string") {
    return [{ path, key: false }];
  }
  if (
    typeof value !== "object" ||
    value === null ||
    value instanceof RegExp ||
    path === "anchor"
  ) {
    // The anchor scheme is the publisher's data, not the profile's spellings.
    return [];
  }
  return Object.entries(value).flatMap(([name, child]) => {
    const at = path === "" ? name : `${path}.${name}`;
    const keySite =
      Array.isArray(value) || FIELD_NAMES.has(name)
        ? []
        : [{ path: at, key: true }];
    return [...keySite, ...stringSites(child, at)];
  });
};

/** A record the walk can step into and write. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Whether the blank check notices the string at `path` (or that record key)
 * made blank. One working copy is blanked and restored per site.
 */
const noticesBlank = (
  working: JurisdictionProfile,
  { path, key }: StringSite,
) => {
  const parts = path.split(".");
  const last = parts.at(-1) ?? "";
  let parent: unknown = working;
  for (const part of parts.slice(0, -1)) {
    parent = isRecord(parent) ? parent[part] : undefined;
  }
  if (!isRecord(parent)) {
    return false;
  }
  const kept = parent[last];
  if (key) {
    parent[""] = kept;
    Reflect.deleteProperty(parent, last);
  } else {
    parent[last] = "";
  }
  const noticed = blankSpellingProblems(working).length > 0;
  if (key) {
    Reflect.deleteProperty(parent, "");
  }
  parent[last] = kept;
  return noticed;
};

describe("the blank check", () => {
  test.each([
    ["Czech", CZ_PROFILE],
    ["Slovak", SK_PROFILE],
    ["every-field", EVERY_FIELD],
  ] as const)(
    "covers every string the %s profile matches text against",
    (_name, profile) => {
      const working: JurisdictionProfile = structuredClone(profile);
      expect(blankSpellingProblems(profile)).toEqual([]);
      const uncovered = stringSites(profile)
        // The exemptions name values; every record key is checked.
        .filter(
          ({ path, key }) =>
            key || !NOT_MATCHED.some((pattern) => pattern.test(path)),
        )
        .filter((site) => !noticesBlank(working, site))
        .map(({ path, key }) => (key ? `${path} (key)` : path));
      expect(uncovered).toEqual([]);
    },
  );
});
