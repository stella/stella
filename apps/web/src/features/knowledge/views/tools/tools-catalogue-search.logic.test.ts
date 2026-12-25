import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { compareByLocale } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";

import { filterToolsCatalogueEntries } from "./tools-catalogue-search.logic";

const PROPERTY_MAX_TEXT_PARTS = 20;
const PROPERTY_MAX_TOOLS = 12;
const PROPERTY_MAX_METADATA_VALUES = 5;
const searchTextArbitrary = fc
  .array(
    fc.constantFrom(
      "a",
      "C",
      "é",
      "e\u0301",
      "Č",
      "c\u030C",
      "ß",
      "ς",
      "😀",
      "\ud800",
      "\udc00",
      "\ufffd",
      "+",
      "[",
      " ",
      "\t",
    ),
    { maxLength: PROPERTY_MAX_TEXT_PARTS },
  )
  .map((parts) => parts.join(""));
const compareName = compareByLocale("en");

const words = (query: string) =>
  query
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");
const matchesFolded = (field: string, query: string) =>
  foldSearchMatchText(field.toWellFormed()).includes(
    foldSearchMatchText(query.trim().toWellFormed()),
  );

const entries = [
  {
    author: "Registry Office",
    description: "Consult the legal source",
    displayName: "Source",
    isRecommendedForOrg: false,
    jurisdictions: ["CZ"],
    kind: "mcp",
    slug: "source",
    tags: ["law"],
  },
  {
    author: "Adrian",
    description: "A contract skill",
    displayName: "Skill",
    isRecommendedForOrg: true,
    jurisdictions: ["EU"],
    kind: "skill",
    slug: "skill",
    tags: ["review"],
  },
  {
    author: "stella",
    description: "Universal source",
    displayName: "Universal",
    isRecommendedForOrg: false,
    jurisdictions: [],
    kind: "mcp",
    slug: "universal",
    tags: ["review"],
  },
] as const;

const filter = (
  query: string,
  jurisdictionFilter = new Set<string>(),
  practiceAreaFilter = new Set<string>(),
) =>
  filterToolsCatalogueEntries({
    compareName,
    entries,
    filter: "all",
    jurisdictionFilter,
    localizedDescription: (entry) => entry.description,
    localizedName: (entry) => entry.displayName,
    practiceAreaFilter,
    query,
  });

describe("knowledge tool catalogue filtering", () => {
  test("trims the query, matches a substring in any supported field, and sorts recommendations first", () => {
    expect(filter("  REVIEW  ").map(({ slug }) => slug)).toEqual([
      "skill",
      "universal",
    ]);
    expect(filter("legal").map(({ slug }) => slug)).toEqual(["source"]);
    expect(filter("law").map(({ slug }) => slug)).toEqual(["source"]);
  });

  test("finds an entry by the description the reader sees", () => {
    const matches = filterToolsCatalogueEntries({
      compareName,
      entries,
      filter: "all",
      jurisdictionFilter: new Set(),
      localizedDescription: (entry) =>
        entry.slug === "source" ? "Vyhledávání v rejstříku" : entry.description,
      localizedName: (entry) => entry.displayName,
      practiceAreaFilter: new Set(),
      query: "rejstřík",
    });
    expect(matches.map(({ slug }) => slug)).toEqual(["source"]);
  });

  test("blank search keeps all entries and jurisdiction filters retain universal entries", () => {
    expect(filter("   ").map(({ slug }) => slug)).toEqual([
      "skill",
      "source",
      "universal",
    ]);
    expect(filter("", new Set(["CZ"])).map(({ slug }) => slug)).toEqual([
      "source",
      "universal",
    ]);
  });

  test("finds an entry when every word is somewhere in it, in any order", () => {
    const slugs = (query: string) => filter(query).map(({ slug }) => slug);
    // Author, tag and jurisdiction together; no single field holds them all.
    expect(slugs("adrian EU review")).toEqual(["skill"]);
    expect(slugs("review  adrian")).toEqual(["skill"]);
    expect(slugs("registry CZ")).toEqual(["source"]);
    expect(slugs("adrian CZ")).toEqual([]);
  });

  test("a practice area keeps only the entries tagged with it", () => {
    const slugs = (areas: string[], query = "", codes: string[] = []) =>
      filter(query, new Set(codes), new Set(areas)).map(({ slug }) => slug);
    expect(slugs(["review"])).toEqual(["skill", "universal"]);
    expect(slugs(["review", "law"])).toEqual(["skill", "source", "universal"]);
    expect(slugs(["tax"])).toEqual([]);
    // Every filter and the search narrow together.
    expect(slugs(["review"], "", ["CZ"])).toEqual(["universal"]);
    expect(slugs(["review"], "contract")).toEqual(["skill"]);
  });

  test("keeps punctuation literal while ignoring case and accents", () => {
    expect(
      filterToolsCatalogueEntries({
        compareName,
        entries: [
          {
            author: "",
            description: "A+B clause",
            displayName: "Punctuation",
            jurisdictions: [],
            kind: "mcp",
            slug: "",
            tags: [],
          },
          {
            author: "",
            description: "Café",
            displayName: "Accented",
            jurisdictions: [],
            kind: "mcp",
            slug: "",
            tags: [],
          },
        ],
        filter: "all",
        jurisdictionFilter: new Set(),
        localizedDescription: (entry) => entry.description,
        localizedName: (entry) => entry.displayName,
        practiceAreaFilter: new Set(),
        query: "+",
      }).map(({ displayName }) => displayName),
    ).toEqual(["Punctuation"]);
    expect(
      filterToolsCatalogueEntries({
        compareName,
        entries: [
          {
            author: "",
            description: "Café Straße",
            displayName: "Accented",
            jurisdictions: [],
            kind: "mcp",
            slug: "",
            tags: [],
          },
        ],
        filter: "all",
        jurisdictionFilter: new Set(),
        localizedDescription: (entry) => entry.description,
        localizedName: (entry) => entry.displayName,
        practiceAreaFilter: new Set(),
        query: "cafe strasse",
      }).map(({ displayName }) => displayName),
    ).toEqual(["Accented"]);
  });

  test("matches malformed surrogates as replacement characters and rejects half-astral queries", () => {
    const malformedEntries = [
      {
        author: "",
        description: "",
        displayName: "broken\ud800text",
        jurisdictions: [],
        kind: "mcp",
        slug: "",
        tags: [],
      },
    ];
    const astralEntries = [
      {
        author: "",
        description: "",
        displayName: "😀",
        jurisdictions: [],
        kind: "mcp",
        slug: "",
        tags: [],
      },
    ];
    const filterEntries = (source: typeof malformedEntries, query: string) =>
      filterToolsCatalogueEntries({
        compareName,
        entries: source,
        filter: "all",
        jurisdictionFilter: new Set(),
        localizedDescription: (entry) => entry.description,
        localizedName: (entry) => entry.displayName,
        practiceAreaFilter: new Set(),
        query,
      });
    expect(filterEntries(malformedEntries, "\ufffd")).toEqual(malformedEntries);
    expect(filterEntries(astralEntries, "\ud83d")).toEqual([]);
    expect(filterEntries(astralEntries, "\ude00")).toEqual([]);
  });

  test("knowledge tool filtering keeps exactly the folded matches for generated Unicode inputs", () => {
    assertProperty(
      "knowledge tool filtering keeps exactly the folded matches for generated Unicode inputs",
      fc.property(
        fc.array(
          fc.record({
            author: searchTextArbitrary,
            description: searchTextArbitrary,
            displayName: searchTextArbitrary,
            isRecommendedForOrg: fc.oneof(fc.constant(undefined), fc.boolean()),
            jurisdictions: fc.array(searchTextArbitrary, {
              maxLength: PROPERTY_MAX_METADATA_VALUES,
            }),
            kind: fc.constantFrom("skill", "mcp"),
            localizedName: searchTextArbitrary,
            slug: searchTextArbitrary,
            tags: fc.array(searchTextArbitrary, {
              maxLength: PROPERTY_MAX_METADATA_VALUES,
            }),
          }),
          { maxLength: PROPERTY_MAX_TOOLS },
        ),
        fc.constantFrom("all", "skill", "mcp"),
        searchTextArbitrary,
        fc.array(searchTextArbitrary, {
          maxLength: PROPERTY_MAX_METADATA_VALUES,
        }),
        fc.array(searchTextArbitrary, {
          maxLength: PROPERTY_MAX_METADATA_VALUES,
        }),
        (
          generatedEntries,
          filterKind,
          query,
          jurisdictionCodes,
          practiceAreas,
        ) => {
          const localizedName = (entry: (typeof generatedEntries)[number]) =>
            entry.localizedName;
          const jurisdictionFilter = new Set(jurisdictionCodes);
          const practiceAreaFilter = new Set(practiceAreas);
          const subset = generatedEntries.filter((entry) => {
            if (filterKind !== "all" && entry.kind !== filterKind) {
              return false;
            }
            if (
              jurisdictionFilter.size > 0 &&
              entry.jurisdictions.length > 0 &&
              !entry.jurisdictions.some((code) => jurisdictionFilter.has(code))
            ) {
              return false;
            }
            if (
              practiceAreaFilter.size > 0 &&
              !entry.tags.some((area) => practiceAreaFilter.has(area))
            ) {
              return false;
            }
            return words(query).every(
              (word) =>
                matchesFolded(entry.displayName, word) ||
                matchesFolded(localizedName(entry), word) ||
                matchesFolded(entry.description, word) ||
                matchesFolded(entry.author, word) ||
                matchesFolded(entry.slug, word) ||
                entry.tags.some((tag) => matchesFolded(tag, word)) ||
                entry.jurisdictions.some((code) => matchesFolded(code, word)),
            );
          });
          const expected = [...subset].toSorted((left, right) => {
            if (left.isRecommendedForOrg !== right.isRecommendedForOrg) {
              return left.isRecommendedForOrg ? -1 : 1;
            }
            return compareName(localizedName(left), localizedName(right));
          });
          expect(
            filterToolsCatalogueEntries({
              compareName,
              entries: generatedEntries,
              filter: filterKind,
              jurisdictionFilter,
              localizedDescription: (entry) => entry.description,
              localizedName,
              practiceAreaFilter,
              query,
            }),
          ).toEqual(expected);
        },
      ),
    );
  });
});
