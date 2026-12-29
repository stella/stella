import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import { ADMITTED_PROVISION_PROFILES } from "@stll/legal-atlas/provision-citation-profiles";
import {
  checkProvisionPath,
  renderProvisionAnchor,
} from "@stll/legal-atlas/provision-citation-resolve";
import { provisionRefOf } from "@stll/legal-atlas/provision-key";
import { assertProperty } from "@stll/property-testing";

import {
  keyDecidesMembership,
  provisionKeyFilterOf,
} from "@/api/handlers/case-law/decisions/search-provision-key";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import {
  type CaseLawProvisionFilter,
  caseLawProvisionFilterOf,
  type CitedProvisionPath,
} from "@/api/lib/case-law/provision-filter";
import {
  PROVISION_KEY_MAX_BYTES,
  PROVISION_KEYS_CAPPED,
  PROVISION_KEYS_MAX_COUNT,
  PROVISION_KEYS_MAX_SERIALIZED_BYTES,
  provisionFilterIndexKey,
  provisionKey,
  provisionKeyFilterTerms,
  provisionKeysOfLinks,
  provisionKeysOfRecordedLinks,
} from "@/api/lib/case-law/provision-keys";
import {
  type CorpusIndexGroupContract,
  corpusIndexGroupContractForJurisdiction,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";

const WORK = "262/2006 Sb.";
const CZE = { jurisdiction: "CZE" } as const;

/**
 * The v11 Czech group, which maps the provision key field, and the v11
 * Slovak one, which maps none (F140b).
 */
const KEYED_GROUP = corpusIndexGroupContractForJurisdiction(
  CORPUS_INDEX_MANIFESTS.case_law_v11,
  "CZE",
);
const UNKEYED_GROUP = corpusIndexGroupContractForJurisdiction(
  CORPUS_INDEX_MANIFESTS.case_law_v11,
  "SVK",
);

/** The search's key filter for a provision whose citing set was not read. */
const ownerFilterOf = ({
  jurisdiction,
  provision,
  group,
}: {
  jurisdiction: string;
  provision: CaseLawProvisionFilter;
  group: CorpusIndexGroupContract;
}) => provisionKeyFilterOf({ country: jurisdiction, provision }, group) ?? null;

test("the v11 groups the filter cases read map the field as named", () => {
  expect(KEYED_GROUP.type).toBe("provision_keys_v1");
  expect(UNKEYED_GROUP.type).not.toBe("provision_keys_v1");
});

test("a citing set read from the links is the filter, so no key is applied over it", () => {
  expect(
    provisionKeyFilterOf(
      {
        country: "CZE",
        provision: { work: "89/2012 Sb.", anchor: "par_2910" },
        provisionDecisionIds: [],
      },
      KEYED_GROUP,
    ),
  ).toBeUndefined();
});

test("a key the request names decides and is proven by the copy it was found on", () => {
  expect(
    provisionKeyFilterOf(
      { country: "USA", provisionKey: "42 U.S.C. 1983|s1983" },
      KEYED_GROUP,
    ),
  ).toEqual({
    field: "provision_keys",
    key: "42 U.S.C. 1983|s1983",
    type: "named",
  });
  expect(() =>
    provisionKeyFilterOf(
      { country: "USA", provisionKey: "42 U.S.C. 1983|s1983" },
      UNKEYED_GROUP,
    ),
  ).toThrow("A provision key reached an index that maps none");
});

const panicFilter = (): never => {
  throw new TypeError("The Czech profile spells every path the tests name");
};

/**
 * The filter `search_case_law` builds for a Czech path: the search's own
 * resolver over the anchor the profile's check and renderer spell.
 */
const czechFilterOf = (
  named: Partial<CitedProvisionPath> & Pick<CitedProvisionPath, "section">,
  work: string = WORK,
): CaseLawProvisionFilter => {
  const profile = ADMITTED_PROVISION_PROFILES.CZE;
  return (
    caseLawProvisionFilterOf({
      work,
      path: {
        unit: "section",
        sectionSuffix: null,
        subsection: null,
        letter: null,
        point: null,
        ...named,
      },
      anchorOf: (seek) => {
        const anchor = checkProvisionPath(profile, seek).andThen((checked) =>
          renderProvisionAnchor(profile, checked),
        );
        return anchor.isOk() ? anchor.value : null;
      },
    }) ?? panicFilter()
  );
};

/** The key at the anchor a filter seeks. */
const seekKeyOf = ({ work, anchor }: CaseLawProvisionFilter) =>
  provisionKey(work, anchor);

test("a link contributes one key per anchor prefix", () => {
  expect(
    provisionKeysOfLinks([
      { ...CZE, workIdentifier: WORK, anchor: "par_316-odst_2-pism_a" },
    ]),
  ).toEqual({
    keys: [
      "262/2006 Sb.|par_316",
      "262/2006 Sb.|par_316-odst_2",
      "262/2006 Sb.|par_316-odst_2-pism_a",
    ],
    dropped: 0,
  });
});

test("keys are distinct and sorted whatever order the links come in", () => {
  const links = [
    { ...CZE, workIdentifier: WORK, anchor: "par_316-odst_3" },
    { ...CZE, workIdentifier: "89/2012 Sb.", anchor: "par_1" },
    { ...CZE, workIdentifier: WORK, anchor: "par_316-odst_2" },
    { ...CZE, workIdentifier: WORK, anchor: "par_316-odst_2" },
  ];
  const expected = provisionKeysOfLinks(links);
  expect(expected.keys).toEqual([
    "262/2006 Sb.|par_316",
    "262/2006 Sb.|par_316-odst_2",
    "262/2006 Sb.|par_316-odst_3",
    "89/2012 Sb.|par_1",
  ]);
  expect(provisionKeysOfLinks(links.toReversed())).toEqual(expected);
});

test("a section never reaches a longer section number", () => {
  const { keys } = provisionKeysOfLinks([
    { ...CZE, workIdentifier: WORK, anchor: "par_316" },
  ]);
  expect(keys).not.toContain("262/2006 Sb.|par_31");
  expect(keys).toContain("262/2006 Sb.|par_316");
});

test("an empty anchor or an empty segment contributes nothing", () => {
  expect(
    provisionKeysOfLinks([
      { ...CZE, workIdentifier: WORK, anchor: "" },
      { ...CZE, workIdentifier: WORK, anchor: "par_1--odst_2" },
    ]),
  ).toEqual({ keys: [], dropped: 0 });
});

test("a key past its byte bound is dropped and counted, never cut", () => {
  const long = `par_${"1".repeat(PROVISION_KEY_MAX_BYTES)}`;
  expect(
    provisionKeysOfLinks([{ ...CZE, workIdentifier: WORK, anchor: long }]),
  ).toEqual({ keys: [], dropped: 1 });
  // The encoding adds the two quotes.
  const fits = `par_${"1".repeat(PROVISION_KEY_MAX_BYTES - 2 - WORK.length - 5)}`;
  expect(provisionKey(WORK, fits)).toHaveLength(PROVISION_KEY_MAX_BYTES - 2);
  expect(
    provisionKeysOfLinks([{ ...CZE, workIdentifier: WORK, anchor: fits }])
      .dropped,
  ).toBe(0);
});

test("a set past the cap keeps the shallowest keys and counts the rest", () => {
  const links = Array.from({ length: 300 }, (_, index) => ({
    ...CZE,
    workIdentifier: WORK,
    anchor: `par_${String(index + 1)}-odst_1`,
  }));
  const { keys, dropped } = provisionKeysOfLinks(links);
  // 300 sections and 300 subsections are 600 keys; the cap keeps 256 of them.
  expect(keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
  expect(dropped).toBe(600 - PROVISION_KEYS_MAX_COUNT);
  expect(keys.every((key) => !key.includes("odst_"))).toBe(true);
  expect(keys).toEqual(keys.toSorted());
  // The same links in another order keep the same keys.
  expect(provisionKeysOfLinks(links.toReversed())).toEqual({ keys, dropped });
});

test("a set exactly at the cap is whole", () => {
  const links = Array.from(
    { length: PROVISION_KEYS_MAX_COUNT },
    (_, index) => ({
      ...CZE,
      workIdentifier: WORK,
      anchor: `par_${String(index + 1)}`,
    }),
  );
  const { keys, dropped } = provisionKeysOfLinks(links);
  expect(keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
  expect(dropped).toBe(0);
});

test("a filter seeks the key of its deepest named level", () => {
  expect(seekKeyOf(czechFilterOf({ section: 316 }))).toBe(
    "262/2006 Sb.|par_316",
  );
  expect(seekKeyOf(czechFilterOf({ section: 316, subsection: "2" }))).toBe(
    "262/2006 Sb.|par_316-odst_2",
  );
  expect(
    seekKeyOf(czechFilterOf({ section: 316, subsection: "2", letter: "a" })),
  ).toBe("262/2006 Sb.|par_316-odst_2-pism_a");
  expect(
    seekKeyOf(
      czechFilterOf({ section: 316, subsection: "2", letter: "a", point: "3" }),
    ),
  ).toBe("262/2006 Sb.|par_316-odst_2-pism_a-bod_3");
});

test("the section suffix belongs to the section and the article unit renders cl_", () => {
  expect(seekKeyOf(czechFilterOf({ section: 316, sectionSuffix: "a" }))).toBe(
    "262/2006 Sb.|par_316a",
  );
  expect(seekKeyOf(czechFilterOf({ section: 316, sectionSuffix: "A" }))).toBe(
    "262/2006 Sb.|par_316a",
  );
  expect(
    seekKeyOf(
      czechFilterOf({ unit: "article", section: 316, subsection: "01" }),
    ),
  ).toBe("262/2006 Sb.|cl_316-odst_1");
});

test("a letter named without its subsection seeks the section, which a link that did not cite the subsection carries", () => {
  const filter = czechFilterOf({ section: 316, letter: "a" });
  expect(filter).toEqual({ work: WORK, anchor: "par_316", letter: "a" });
  expect(
    provisionKeysOfLinks([
      { ...CZE, workIdentifier: WORK, anchor: "par_316-pism_a" },
    ]).keys,
  ).toContain(seekKeyOf(filter));
});

const levelArbitrary = fc.record({
  section: fc.integer({ min: 1, max: 9999 }),
  sectionSuffix: fc.option(fc.constantFrom("a", "b", "z"), { nil: undefined }),
  subsection: fc.option(fc.constantFrom("1", "2", "10", "3a"), {
    nil: undefined,
  }),
  letter: fc.option(fc.constantFrom("a", "b", "z"), { nil: undefined }),
  point: fc.option(fc.constantFrom("1", "2", "12"), { nil: undefined }),
});

const anchorOf = ({
  section,
  sectionSuffix,
  subsection,
  letter,
  point,
}: {
  section: number;
  sectionSuffix: string | undefined;
  subsection: string | undefined;
  letter: string | undefined;
  point: string | undefined;
}): string =>
  [
    `par_${String(section)}${sectionSuffix ?? ""}`,
    ...(subsection === undefined ? [] : [`odst_${subsection}`]),
    ...(letter === undefined ? [] : [`pism_${letter}`]),
    ...(point === undefined ? [] : [`bod_${point}`]),
  ].join("-");

test("the writer and the reader agree: a link answers the filter at every depth it names", async () => {
  await assertProperty(
    "the writer and the reader agree: a link answers the filter at every depth it names",
    fc.property(levelArbitrary, (reference) => {
      const { keys } = provisionKeysOfLinks([
        { ...CZE, workIdentifier: WORK, anchor: anchorOf(reference) },
      ]);
      // The filter at the link's own depth seeks one of the link's keys.
      expect(keys).toContain(seekKeyOf(searchFilterOf(reference)));
      // So does the filter at the section alone, whatever the link goes on
      // to say.
      expect(keys).toContain(
        seekKeyOf(
          searchFilterOf({
            section: reference.section,
            sectionSuffix: reference.sectionSuffix,
            subsection: undefined,
            letter: undefined,
            point: undefined,
          }),
        ),
      );
    }),
    { numRuns: 200 },
  );
});

test("keys of any links are distinct, sorted, bounded, and independent of order", async () => {
  await assertProperty(
    "keys of any links are distinct, sorted, bounded, and independent of order",
    fc.property(
      fc.array(
        levelArbitrary.map((reference) => ({
          ...CZE,
          workIdentifier: WORK,
          anchor: anchorOf(reference),
        })),
        { maxLength: 120 },
      ),
      (links) => {
        const { keys, dropped } = provisionKeysOfLinks(links);
        expect(keys.length).toBeLessThanOrEqual(PROVISION_KEYS_MAX_COUNT);
        expect(new Set(keys).size).toBe(keys.length);
        expect(keys).toEqual(keys.toSorted());
        expect(provisionKeysOfLinks(links.toReversed())).toEqual({
          keys,
          dropped,
        });
      },
    ),
    { numRuns: 200 },
  );
});

test("an anchor deeper than a key can hold keeps its shallow prefixes and counts every other level", async () => {
  await assertProperty(
    "an anchor deeper than a key can hold keeps its shallow prefixes and counts every other level",
    fc.property(
      fc.array(fc.constantFrom("a", "1", "iii", "10", "BB"), {
        minLength: 1,
        maxLength: 240,
      }),
      (path) => {
        const workIdentifier = "42 U.S.C. 1983";
        const anchor = ["s1983", ...path].join("/");
        const all = provisionAnchorLineage({ jurisdiction: "USA", anchor }).map(
          (prefix) => provisionKey(workIdentifier, prefix),
        );
        const held = all.filter(
          (key) =>
            Buffer.byteLength(JSON.stringify(key)) <= PROVISION_KEY_MAX_BYTES,
        );
        expect(
          provisionKeysOfLinks([
            { jurisdiction: "USA", workIdentifier, anchor },
          ]),
        ).toEqual({
          keys: held.toSorted(),
          dropped: all.length - held.length,
        });
      },
    ),
  );
});

test("the worst-case key set, as the projection serializes it, fits the passage budget", () => {
  // Keys of the longest admitted size, more than the cap, through the real
  // reduction; escaped characters are the worst case for the encoding.
  const fillerLength = PROVISION_KEY_MAX_BYTES - 2 - WORK.length - 1 - 4 - 8;
  const links = Array.from(
    { length: PROVISION_KEYS_MAX_COUNT + 40 },
    (_, index) => ({
      ...CZE,
      workIdentifier: WORK,
      anchor: `par_${"1".repeat(fillerLength)}${String(index).padStart(8, "0")}`,
    }),
  );
  const { keys, dropped } = provisionKeysOfLinks(links);
  expect(keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
  expect(dropped).toBe(40);
  const serialized = JSON.stringify({ provision_keys: keys });
  const arrayBytes = new TextEncoder().encode(JSON.stringify(keys)).length;
  expect(serialized).toContain(JSON.stringify(keys));
  expect(arrayBytes).toBeLessThanOrEqual(PROVISION_KEYS_MAX_SERIALIZED_BYTES);
  // The cap is the largest that fits: one more such key would not.
  expect(arrayBytes + PROVISION_KEY_MAX_BYTES + 1).toBeGreaterThan(
    PROVISION_KEYS_MAX_SERIALIZED_BYTES,
  );
  // And a key with characters the encoding escapes is measured encoded.
  const escaped = provisionKeysOfLinks([
    {
      ...CZE,
      workIdentifier: WORK,
      anchor: `par_${'"'.repeat(PROVISION_KEY_MAX_BYTES / 2)}`,
    },
  ]);
  expect(escaped.keys).toEqual([]);
  expect(escaped.dropped).toBe(1);
});

test("a United States section keeps its hyphen and answers at each paragraph", async () => {
  const sections = ["2000e-2", "1983", "78j", "1396a", "300aa-11"] as const;
  await assertProperty(
    "a United States section keeps its hyphen and answers at each paragraph",
    fc.property(
      fc.constantFrom(...sections),
      fc.array(fc.constantFrom("a", "1", "B", "i", "2"), { maxLength: 4 }),
      (section, path) => {
        const printed = `§ ${section}${path.map((label) => `(${label})`).join("")}`;
        const reference =
          PROVISION_CITATION_GRAMMARS.USA.parseReference(printed);
        if (reference === null) {
          throw new TypeError(`The grammar refused ${printed}`);
        }
        const workIdentifier = `42 U.S.C. ${section}`;
        const minted = provisionRefOf({
          jurisdiction: "USA",
          workIdentifier,
          reference,
        });
        if (minted.status !== "resolved") {
          throw new TypeError(`${printed}: ${minted.status}`);
        }
        const anchors = [`s${section}`];
        for (const label of path) {
          anchors.push(`${anchors.at(-1) ?? ""}/${label}`);
        }
        expect(provisionKeysOfLinks([minted.provision])).toEqual({
          keys: anchors
            .map((anchor) => provisionKey(workIdentifier, anchor))
            .toSorted(),
          dropped: 0,
        });
      },
    ),
  );
});

type Reference = {
  section: number;
  sectionSuffix: string | undefined;
  subsection: string | undefined;
  letter: string | undefined;
  point: string | undefined;
};

/** The filter a search builds for a cited reference, as the search builds it. */
const searchFilterOf = (reference: Reference) =>
  czechFilterOf({
    section: reference.section,
    sectionSuffix: reference.sectionSuffix ?? null,
    subsection: reference.subsection ?? null,
    letter: reference.letter ?? null,
    point: reference.point ?? null,
  });

/**
 * What the link filter decides for one link: the link's anchor in the
 * filter anchor's subtree, and every level the filter names equal to the
 * link's (`provisionLinkConditions`).
 */
const linkFilterAdmits = (
  filter: ReturnType<typeof searchFilterOf>,
  link: Reference,
): boolean => {
  const linkAnchor = anchorOf(link);
  return (
    (linkAnchor === filter.anchor ||
      linkAnchor.startsWith(`${filter.anchor}-`)) &&
    (filter.subsection === undefined ||
      filter.subsection === link.subsection) &&
    (filter.letter === undefined || filter.letter === link.letter) &&
    (filter.point === undefined || filter.point === link.point)
  );
};

/** An act whose keys sort before every key of `WORK`. */
const EARLIER_WORK = "1/2000 Sb.";

test("the filter's terms reach every citing decision however many sections it cites, and decide membership exactly where its keys are complete", async () => {
  await assertProperty(
    "the filter's terms reach every citing decision however many sections it cites, and decide membership exactly where its keys are complete",
    fc.property(
      fc.integer({ min: 0, max: 300 }),
      fc.array(levelArbitrary, { minLength: 1, maxLength: 24 }),
      levelArbitrary,
      fc.boolean(),
      fc.boolean(),
      (earlierSections, links, asked, sameSection, linksCut) => {
        const [first] = links;
        if (first === undefined) {
          throw new TypeError("A decision has at least one link");
        }
        const filter = searchFilterOf(
          sameSection
            ? {
                ...asked,
                section: first.section,
                sectionSuffix: first.sectionSuffix,
              }
            : asked,
        );
        const indexFilter = ownerFilterOf({
          jurisdiction: "CZE",
          provision: filter,
          group: KEYED_GROUP,
        });
        if (indexFilter === null) {
          throw new TypeError("A short Czech anchor always fits a key");
        }
        // Sections of an earlier act first, so past the key cap the cited
        // act's keys, sorting last, are the ones cut.
        const written = provisionKeysOfRecordedLinks({
          links: [
            ...Array.from({ length: earlierSections }, (_, n) => ({
              ...CZE,
              workIdentifier: EARLIER_WORK,
              anchor: `par_${String(n + 1)}`,
            })),
            ...links.map((link) => ({
              ...CZE,
              workIdentifier: WORK,
              anchor: anchorOf(link),
            })),
          ],
          linksCut,
        });
        expect(written.keys.length).toBeLessThanOrEqual(
          PROVISION_KEYS_MAX_COUNT,
        );
        expect(written.keys.includes(PROVISION_KEYS_CAPPED)).toBe(
          written.completeness === "capped",
        );
        const reached = provisionKeyFilterTerms(indexFilter).some((term) =>
          written.keys.includes(term),
        );
        const admitted = links.some((link) => linkFilterAdmits(filter, link));
        // The terms never drop a decision the links admit, capped or not.
        expect(!admitted || reached).toBe(true);
        if (written.completeness === "complete") {
          // A complete set holds every key, so only a citer carries this one.
          const carried = written.keys.includes(indexFilter.key);
          expect(!admitted || carried).toBe(true);
          if (keyDecidesMembership(indexFilter)) {
            expect(carried).toBe(admitted);
          }
        }
        // The key is always the section's; a filter naming anything below
        // the section leaves that level to the links.
        expect(indexFilter.key).toBe(
          provisionKey(WORK, filter.anchor.split("-").at(0) ?? ""),
        );
        const sectionOnly =
          asked.subsection === undefined &&
          asked.letter === undefined &&
          asked.point === undefined;
        expect(indexFilter.type).toBe(sectionOnly ? "section" : "narrowing");
      },
    ),
    { numRuns: 500 },
  );
});

test("a letter named without its subsection narrows to the section and leaves the letter to the links", () => {
  const filter = searchFilterOf({
    section: 265,
    sectionSuffix: "b",
    subsection: undefined,
    letter: "g",
    point: undefined,
  });
  expect(
    ownerFilterOf({
      jurisdiction: "CZE",
      provision: filter,
      group: KEYED_GROUP,
    }),
  ).toEqual({
    field: "provision_keys",
    key: `${WORK}|par_265b`,
    type: "narrowing",
  });
});

test("a filter deeper than a key can hold narrows by its section's key, which a citing decision carries", () => {
  const workIdentifier = "42 U.S.C. 1983";
  const anchor = ["s1983", ...Array.from({ length: 200 }, () => "a")].join("/");
  const indexFilter = ownerFilterOf({
    jurisdiction: "USA",
    provision: { work: workIdentifier, anchor },
    group: KEYED_GROUP,
  });
  if (indexFilter === null) {
    throw new TypeError("The section fits a key");
  }
  expect(indexFilter.type).toBe("narrowing");
  expect(indexFilter.key).toBe(provisionKey(workIdentifier, "s1983"));
  // A decision citing the anchor itself carries the narrowing key.
  expect(
    provisionKeysOfLinks([{ jurisdiction: "USA", workIdentifier, anchor }])
      .keys,
  ).toContain(indexFilter.key);
  expect(
    provisionFilterIndexKey({ jurisdiction: "USA", workIdentifier, anchor }),
  ).toEqual({ key: indexFilter.key, whole: false });
});

test("a Slovak section decides by its key in its own scheme, and its subsection narrows to it", () => {
  const section = { work: "40/1964 Zb.", anchor: "paragraf-420" };
  expect(
    ownerFilterOf({
      jurisdiction: "SVK",
      provision: section,
      group: KEYED_GROUP,
    }),
  ).toEqual({
    field: "provision_keys",
    key: "40/1964 Zb.|paragraf-420",
    type: "section",
  });
  expect(
    ownerFilterOf({
      jurisdiction: "SVK",
      provision: {
        ...section,
        anchor: "paragraf-420.odsek-1",
        subsection: "1",
      },
      group: KEYED_GROUP,
    }),
  ).toEqual({
    field: "provision_keys",
    key: "40/1964 Zb.|paragraf-420",
    type: "narrowing",
  });
});

/**
 * A decision whose key set the cap cut: 130 sections of an act whose keys
 * sort first, each cited at a subsection, and § 2910 odst. 1 of the civil
 * code. 262 keys, 255 kept, shallowest first and then by text, so the
 * subsection key of § 2910 is the one cut and its section key stays.
 */
const CAPPED_LINKS = [
  ...Array.from({ length: 130 }, (_, n) => ({
    ...CZE,
    workIdentifier: "1/2000 Sb.",
    anchor: `par_${String(n + 1)}-odst_1`,
  })),
  { ...CZE, workIdentifier: "89/2012 Sb.", anchor: "par_2910-odst_1" },
];

test("a capped decision citing § 2910 odst. 1 is found by that filter's key", () => {
  const { keys, dropped } = provisionKeysOfLinks(CAPPED_LINKS);
  // The case: the subsection's key is the one the cap cut.
  expect(dropped).toBeGreaterThan(0);
  expect(keys).not.toContain("89/2012 Sb.|par_2910-odst_1");
  const indexFilter = ownerFilterOf({
    jurisdiction: "CZE",
    provision: {
      work: "89/2012 Sb.",
      anchor: "par_2910-odst_1",
      subsection: "1",
    },
    group: KEYED_GROUP,
  });
  expect(indexFilter).toEqual({
    field: "provision_keys",
    key: "89/2012 Sb.|par_2910",
    type: "narrowing",
  });
  expect(keys).toContain("89/2012 Sb.|par_2910");
});

test.each([
  { name: "300 earlier sections", sections: 300, linksCut: false },
  { name: "a cut link read", sections: 1, linksCut: true },
])(
  "a decision citing § 2910 after $name loses its key, writes the marker in its place within the cap, and the section filter's terms reach it",
  ({ sections, linksCut }) => {
    const written = provisionKeysOfRecordedLinks({
      links: [
        ...Array.from({ length: sections }, (_, n) => ({
          ...CZE,
          workIdentifier: EARLIER_WORK,
          anchor: `par_${String(n + 1)}`,
        })),
        { ...CZE, workIdentifier: "89/2012 Sb.", anchor: "par_2910" },
      ],
      linksCut,
    });
    expect(written.completeness).toBe("capped");
    expect(written.keys.length).toBeLessThanOrEqual(PROVISION_KEYS_MAX_COUNT);
    expect(written.keys).toContain(PROVISION_KEYS_CAPPED);
    // No key is the marker: every key holds the separator, the marker none.
    expect(
      written.keys.filter(
        (key) => key !== PROVISION_KEYS_CAPPED && !key.includes("|"),
      ),
    ).toEqual([]);
    expect(PROVISION_KEYS_CAPPED).not.toContain("|");
    const indexFilter = ownerFilterOf({
      jurisdiction: "CZE",
      provision: { work: "89/2012 Sb.", anchor: "par_2910" },
      group: KEYED_GROUP,
    });
    if (indexFilter === null) {
      throw new TypeError("§ 2910 fits a key");
    }
    expect(indexFilter.type).toBe("section");
    expect(written.keys.includes(indexFilter.key)).toBe(linksCut);
    expect(provisionKeyFilterTerms(indexFilter)).toEqual([
      indexFilter.key,
      PROVISION_KEYS_CAPPED,
    ]);
  },
);

test("a named key is matched alone, and a set within the bounds writes no marker", () => {
  expect(
    provisionKeyFilterTerms({ key: "42 U.S.C.|s1983", type: "named" }),
  ).toEqual(["42 U.S.C.|s1983"]);
  expect(
    provisionKeysOfRecordedLinks({
      links: CAPPED_LINKS.slice(0, 2),
      linksCut: false,
    }),
  ).toEqual({
    keys: [
      "1/2000 Sb.|par_1",
      "1/2000 Sb.|par_1-odst_1",
      "1/2000 Sb.|par_2",
      "1/2000 Sb.|par_2-odst_1",
    ],
    dropped: 0,
    completeness: "complete",
  });
});

test.each([
  { name: "an EU act cited in Czech decisions", work: "32016R0679" },
  { name: "a Czech act's key named as an EU act's", work: "89/2012 Sb." },
])(
  "a section of another jurisdiction than the searched country narrows and leaves membership to the links: $name",
  ({ work }) => {
    expect(
      ownerFilterOf({
        jurisdiction: "CZE",
        provision: { jurisdiction: "EU", work, anchor: "par_2910" },
        group: KEYED_GROUP,
      }),
    ).toEqual({
      field: "provision_keys",
      key: `${work}|par_2910`,
      type: "narrowing",
    });
  },
);

test("a served group without the field has no index filter, and an EU act's levels stay with the links", () => {
  const provision = searchFilterOf({
    section: 2910,
    sectionSuffix: undefined,
    subsection: undefined,
    letter: undefined,
    point: undefined,
  });
  expect(
    ownerFilterOf({
      jurisdiction: "SVK",
      provision,
      group: UNKEYED_GROUP,
    }),
  ).toBeNull();
  expect(
    ownerFilterOf({
      jurisdiction: "CZE",
      provision: {
        jurisdiction: "EU",
        work: "32016R0679",
        anchor: "art_6-par_1",
        subsection: "1",
      },
      group: KEYED_GROUP,
    })?.type,
  ).toBe("narrowing");
});
