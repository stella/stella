import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { corpusDocumentStemLanguage } from "@stll/legal-morphology/corpus-language";
import {
  FUNCTION_WORD_LANGUAGES,
  FUNCTION_WORDS,
} from "@stll/legal-morphology/function-words";
import { stemCorpusText } from "@stll/legal-morphology/stem-text";
import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexReadContract } from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  CORPUS_QUERY_LEAF_BUDGET,
  corpusFreeTextClause,
} from "@/api/lib/legal-search/corpus-query";
import {
  legislationCorpusQuery,
  relaxedLegislationClause,
} from "@/api/lib/legal-search/legislation-query";

test("relaxed legislation coverage ORs content words and drops Czech function words", () => {
  expect(
    relaxedLegislationClause({
      query: "jak musí být náhrada škody a výpověď",
      jurisdiction: "CZE",
    }),
  ).toBe('("náhrada" OR "škody" OR "výpověď")');
  expect(
    relaxedLegislationClause({ query: "náhrada škody", jurisdiction: "cze" }),
  ).toBe('("náhrada" OR "škody")');
});

test("relaxed legislation resolves explicit language before jurisdiction", () => {
  expect(
    relaxedLegislationClause({
      query: "the contract and jak",
      jurisdiction: "CZE",
      language: "EN",
    }),
  ).toBe('("contract" OR "jak")');
  expect(
    relaxedLegislationClause({ query: "jak náhrada", language: "cs" }),
  ).toBe('("náhrada")');
  expect(
    relaxedLegislationClause({ query: "the contract and", jurisdiction: "EU" }),
  ).toBe('("the" OR "contract" OR "and")');
  expect(
    relaxedLegislationClause({
      query: "jak náhrada",
      jurisdiction: "CZE",
      language: "unknown",
    }),
  ).toBe('("jak" OR "náhrada")');
});

test("dates, amounts and bare numbers do not contribute relaxed clauses", () => {
  expect(
    relaxedLegislationClause({
      query: "náhrada 1.1.2024 2024-01-01 89/2012 50 000 123,45 Kč 42",
      jurisdiction: "CZE",
    }),
  ).toBe('("náhrada" OR "Kč")');
  for (const query of ["", "?!():*", "1.1.2024 50 000 89/2012 42"]) {
    expect(relaxedLegislationClause({ query, jurisdiction: "CZE" })).toBeNull();
  }
});

test("section, paragraph and letter designations remain searchable", () => {
  expect(
    relaxedLegislationClause({
      query: "§2051 náhrada §52 odst. 2 písm. f) výpověď 1.1.2024 50 000 Kč",
      jurisdiction: "CZE",
    }),
  ).toBe('("2051" OR "52" OR "2" OR "f" OR "náhrada" OR "výpověď" OR "Kč")');
});

test("diacritic words after section markers remain whole words", async () => {
  await assertProperty(
    "diacritic words after section markers remain whole words",
    fc.property(
      fc.constantFrom("§", "odst.", "písm."),
      fc.constantFrom("návrh", "článek", "řád", "škoda", "úprava", "žádost"),
      fc.constantFrom("NFC", "NFD"),
      (marker, word, normalization) => {
        const query = normalizeUnicode(`${marker} ${word}`, normalization);
        const expected =
          marker === "§"
            ? `("${word}")`
            : `("${marker.slice(0, -1)}" OR "${word}")`;
        expect(relaxedLegislationClause({ query, jurisdiction: "CZE" })).toBe(
          expected,
        );
      },
    ),
  );
});

test("letter designations survive function-word filtering", async () => {
  await assertProperty(
    "letter designations survive function-word filtering",
    fc.property(
      fc.constantFrom("CZE", "SVK"),
      fc.constantFrom("a", "i", "o", "s", "u", "v", "z"),
      (jurisdiction, letter) => {
        expect(
          relaxedLegislationClause({
            query: `písm. ${letter}) náhrada`,
            jurisdiction,
          }),
        ).toBe(`("${letter}" OR "náhrada")`);
      },
    ),
  );
});

test("section designation preservation survives decomposed Czech diacritics", () => {
  const query = "písm. 3 náhrada";
  const decomposed = normalizeUnicode(query, "NFD");
  expect(decomposed).not.toBe(query);
  const expected = '("3" OR "náhrada")';
  expect(relaxedLegislationClause({ query, jurisdiction: "CZE" })).toBe(
    expected,
  );
  expect(
    relaxedLegislationClause({ query: decomposed, jurisdiction: "CZE" }),
  ).toBe(expected);
});

test("designation suffixes inside another word do not preserve bare numbers", () => {
  expect(
    relaxedLegislationClause({
      query: "neodst. 700 náhrada",
      jurisdiction: "CZE",
    }),
  ).toBe('("neodst" OR "náhrada")');
});

test("only numbers belonging to section designations survive noisy numeric queries", async () => {
  await assertProperty(
    "only numbers belonging to section designations survive noisy numeric queries",
    fc.property(
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 2000, max: 2099 }),
      fc.integer({ min: 1, max: 28 }),
      (section, year, day) => {
        const clause = relaxedLegislationClause({
          query: `náhrada §${section} ${day}.12.${year} ${section + 100_000},50 Kč ${section + 200_000}`,
          jurisdiction: "CZE",
        });
        expect(clause).toBe(`("${section}" OR "náhrada" OR "Kč")`);
      },
    ),
  );
});

test("quoted phrases retain adjacency while syntax attempts stay literal", () => {
  expect(
    relaxedLegislationClause({
      query: "„náhrada škody“ a výpověď",
      jurisdiction: "CZE",
    }),
  ).toBe('("náhrada škody" OR "výpověď")');
  expect(
    relaxedLegislationClause({
      query: '"text:* AND court:X" smlouva',
      jurisdiction: "CZE",
    }),
  ).toBe('("text AND court X" OR "smlouva")');
  expect(
    relaxedLegislationClause({
      query: 'smlouva) OR (court:"X" AND text:*',
      jurisdiction: "CZE",
    }),
  ).toBe('("smlouva" OR "OR" OR "court" OR "X" OR "AND" OR "text")');
});

test("arbitrary relaxed input emits only quoted literal leaves within the budget", async () => {
  await assertProperty(
    "arbitrary relaxed input emits only quoted literal leaves within the budget",
    fc.property(fc.string(), (query) => {
      const clause = relaxedLegislationClause({ query, jurisdiction: "CZE" });
      if (clause === null) {
        return;
      }
      expect(clause).toMatch(
        /^\("[\p{L}\p{M}\p{N} ]+"(?: OR "[\p{L}\p{M}\p{N} ]+")*\)$/u,
      );
      expect((clause.match(/"/gu) ?? []).length / 2).toBeLessThanOrEqual(
        CORPUS_QUERY_LEAF_BUDGET,
      );
    }),
  );
});

test("long relaxed queries spend no more than the shared leaf budget", () => {
  const terms = Array.from(
    { length: CORPUS_QUERY_LEAF_BUDGET + 8 },
    (_, index) => `slovo${"a".repeat(index + 1)}`,
  );
  const clause = relaxedLegislationClause({
    query: terms.join(" "),
    jurisdiction: "CZE",
  });
  expect(clause).toBe(
    `(${terms
      .slice(0, CORPUS_QUERY_LEAF_BUDGET)
      .map((term) => `"${term}"`)
      .join(" OR ")})`,
  );
});

test("a section at the end of a long relaxed query cannot be budgeted away", async () => {
  await assertProperty(
    "a section at the end of a long relaxed query cannot be budgeted away",
    fc.property(
      fc.array(fc.constantFrom("náhrada", "škody", "smlouva"), {
        minLength: CORPUS_QUERY_LEAF_BUDGET,
        maxLength: CORPUS_QUERY_LEAF_BUDGET * 3,
      }),
      fc.integer({ min: 1, max: 9999 }),
      (words, section) => {
        const clause = relaxedLegislationClause({
          query: `${words.join(" ")} §${section} odst. 2 písm. f)`,
          jurisdiction: "CZE",
        });
        expect(clause).toStartWith(`("${section}" OR "2" OR "f" OR `);
        expect((clause?.match(/"/gu) ?? []).length / 2).toBeLessThanOrEqual(
          CORPUS_QUERY_LEAF_BUDGET,
        );
      },
    ),
  );
});

test("relaxed coverage excludes function-word-only queries in every supported language", async () => {
  await assertProperty(
    "relaxed coverage excludes function-word-only queries in every supported language",
    fc.property(
      fc.constantFrom(...FUNCTION_WORD_LANGUAGES).chain((language) =>
        fc.record({
          language: fc.constant(language),
          words: fc.array(fc.constantFrom(...FUNCTION_WORDS[language]), {
            minLength: 1,
            maxLength: 20,
          }),
          normalization: fc.constantFrom("NFC", "NFD"),
        }),
      ),
      ({ language, words, normalization }) => {
        const query = normalizeUnicode(words.join(" "), normalization);
        expect(
          corpusFreeTextClause(query, {
            functionWords: FUNCTION_WORDS[language],
          }),
        ).not.toBeNull();
        expect(relaxedLegislationClause({ query, language })).toBeNull();
        expect(
          relaxedLegislationClause({ query: `"${query}"`, language }),
        ).not.toBeNull();
      },
    ),
  );
});

const LEGISLATION_MANIFESTS = Object.values(CORPUS_INDEX_MANIFESTS).filter(
  (manifest) => manifest.family === "legislation",
);
const NOW = Temporal.Instant.from("2026-12-13T10:00:00Z");
const SCOPE = '(jurisdiction:"CZE" OR jurisdiction:"SVK")';
/** A number, which every stemmer leaves as it is. */
const FORTY_TWO = '(("42" OR text_stem:"42"))';

type QueryRequest = Parameters<typeof legislationCorpusQuery>[0]["request"];

const queryOf = (
  generation: string,
  request: Partial<QueryRequest>,
  match: "strict" | "relaxed" = "strict",
) =>
  legislationCorpusQuery({
    request: { query: "náhrada škody", ...request },
    generation,
    match,
    now: () => NOW,
  });

/** Field names before a colon, outside quoted values. */
const fieldsNamed = (query: string | null): string[] =>
  [...(query ?? "").replace(/"[^"]*"/gu, '""').matchAll(/([a-z_]+):/gu)].map(
    ([, name]) => name ?? "",
  );

test("a generation without a window or stems is asked what it always was", () => {
  for (const generation of ["legislation_v2", "legislation_v3"]) {
    expect(
      queryOf(generation, {
        jurisdiction: "CZE",
        asOf: "2020-01-01",
        status: "current",
      }),
    ).toBe(`("náhrada" AND "škody") AND ${SCOPE}`);
    expect(
      queryOf(
        generation,
        {
          jurisdiction: "CZE",
          documentType: "act",
          status: "unknown",
          source: "source",
          language: "cs",
          dateFrom: "2020-01-01",
        },
        "relaxed",
      ),
    ).toBe(
      `("náhrada" OR "škody") AND ${SCOPE} AND document_type:"act" AND status:"unknown" AND source:"source" AND language:"cs" AND effective_date:[2020-01-01 TO *]`,
    );
  }
});

test("legislation v4 is asked for the texts of a date and for the words' stems", () => {
  expect(
    queryOf("legislation_v4", { jurisdiction: "CZE", asOf: "2020-01-01" }),
  ).toBe(
    `(("náhrada" OR text_stem:"náhrad" OR text_stem:"náhrada") AND ("škody" OR text_stem:"škod" OR text_stem:"škodi")) AND ${SCOPE} AND valid_from:[* TO 2020-01-01] AND valid_until:{2020-01-01 TO *}`,
  );
  // A day on each side, because PostgreSQL's date may not be this process's.
  expect(queryOf("legislation_v4", { query: "42", status: "current" })).toBe(
    `${FORTY_TWO} AND ${SCOPE} AND valid_from:[* TO 2026-12-14] AND valid_until:{2026-12-12 TO *}`,
  );
  // The stored word, never the one that moves with the date.
  expect(queryOf("legislation_v4", { query: "42", status: "unknown" })).toBe(
    `${FORTY_TWO} AND ${SCOPE} AND status:"unknown"`,
  );
  // Without a date, texts no longer in force stay findable.
  expect(queryOf("legislation_v4", { query: "42" })).toBe(
    `${FORTY_TWO} AND ${SCOPE}`,
  );
});

/** The stems a legislation v4 search asks for `word` with, in order. */
const stemsAskedOf = (word: string, scope: Partial<QueryRequest>) =>
  [
    ...(queryOf("legislation_v4", { query: word, ...scope }) ?? "").matchAll(
      /text_stem:"(?<stem>[^"]*)"/gu,
    ),
  ].map(({ groups }) => groups?.["stem"]);

test("a search asks for a word's stem in every language its countries' texts are stemmed in", async () => {
  // Every document a search reaches holds the stems of its own language, so
  // the stem that wrote them has to be among those asked for.
  const scopes = [
    ...PUBLIC_LEGISLATION_COUNTRIES.map((country) => [country]),
    PUBLIC_LEGISLATION_COUNTRIES,
  ];
  const words = fc.constantFrom(
    "zmluvách",
    "smlouvami",
    "škody",
    "zaměstnancům",
    "conditions",
    "contracting",
  );
  await assertProperty(
    "a search asks for a word's stem in every language its countries' texts are stemmed in",
    fc.property(words, fc.constantFrom(...scopes), (word, countries) => {
      const asked = stemsAskedOf(word, {
        jurisdiction: countries.length === 1 ? countries.at(0) : undefined,
      });
      const written = countries.flatMap((jurisdiction) =>
        ["cs", "sk", "en", "de", "hu"].flatMap((language) => {
          const stemmer = corpusDocumentStemLanguage({
            jurisdiction,
            language,
          });
          return stemmer.isErr() || stemmer.value === null
            ? []
            : [stemCorpusText(word, stemmer.value)];
        }),
      );
      expect(new Set(asked)).toEqual(new Set(written));
      expect(asked).toHaveLength(new Set(asked).size);
    }),
  );
});

test("the request's language narrows the stems to its own", () => {
  expect(stemsAskedOf("conditions", { jurisdiction: "CZE" })).toEqual([
    "conditions",
    "condit",
  ]);
  for (const jurisdiction of ["CZE", undefined]) {
    expect(
      stemsAskedOf("conditions", { jurisdiction, language: "en" }),
    ).toEqual(["condit"]);
    expect(
      stemsAskedOf("conditions", { jurisdiction, language: "bg" }),
    ).toEqual([]);
  }
});

test("a long query keeps every word's first stem before any word's second", () => {
  const words = ["smlouvami", "škody", "zaměstnancům", "náhradou"];
  const query = [...words, ...words, ...words].join(" ");
  const clause = queryOf("legislation_v4", { query, jurisdiction: "CZE" });
  for (const word of words) {
    expect(
      clause?.split(`text_stem:"${stemCorpusText(word, "cs")}"`),
    ).toHaveLength(4);
  }
  expect(clause).not.toContain(`text_stem:"${stemCorpusText("škody", "en")}"`);
  expect(
    fieldsNamed(clause).filter((name) => name === "text_stem"),
  ).toHaveLength(CORPUS_QUERY_LEAF_BUDGET - words.length * 3);
});

test("the dates of a search are bounded as the generation holds them", () => {
  const request = {
    query: "42",
    dateFrom: "0500-01-01",
    dateTo: "9999-12-31",
  };
  expect(queryOf("legislation_v3", request)).toBe(
    `("42") AND ${SCOPE} AND effective_date:[0500-01-01 TO 9999-12-31]`,
  );
  expect(queryOf("legislation_v4", request)).toBe(
    `${FORTY_TWO} AND ${SCOPE} AND effective_date:[1700-01-01 TO 2199-12-31]`,
  );
});

test("a statute query names only fields the generation it is sent to maps", async () => {
  const optional = <T>(value: fc.Arbitrary<T>) =>
    fc.option(value, { nil: undefined });
  const date = optional(
    fc.constantFrom("0500-01-01", "1993-01-01", "2026-12-13", "9999-12-31"),
  );
  await assertProperty(
    "a statute query names only fields the generation it is sent to maps",
    fc.property(
      fc.record({
        query: fc.constantFrom("náhrada škody", "§ 1983 rights", "jak být"),
        jurisdiction: optional(fc.constantFrom("CZE", "SVK", "USA", "EU")),
        language: optional(fc.constantFrom("cs", "sk", "en", "bg")),
        documentType: optional(fc.constant("act")),
        status: optional(fc.constantFrom(...LEGISLATION_DOCUMENT_STATUSES)),
        source: optional(fc.constant("source")),
        dateFrom: date,
        dateTo: date,
        asOf: date,
      }),
      fc.constantFrom("strict", "relaxed"),
      (request, match) => {
        for (const { generation, engine } of LEGISLATION_MANIFESTS) {
          const mapped: ReadonlySet<string> = new Set(
            engine.indexConfig.doc_mapping.field_mappings.map(
              ({ name }) => name,
            ),
          );
          expect([
            generation,
            fieldsNamed(queryOf(generation, request, match)).filter(
              (name) => !mapped.has(name),
            ),
          ]).toEqual([generation, []]);
        }
      },
    ),
  );
});

test("every field of legislation v4 is one a read uses", () => {
  const { engine, projection, generation } =
    CORPUS_INDEX_MANIFESTS.legislation_v4;
  const { doc_mapping: mapping, search_settings: search } = engine.indexConfig;
  const used = new Set<string>([
    ...search.default_search_fields,
    ...fieldsNamed(
      queryOf(generation, {
        jurisdiction: "CZE",
        documentType: "act",
        status: "unknown",
        source: "source",
        language: "cs",
        dateFrom: "2020-01-01",
        asOf: "2020-01-01",
      }),
    ),
    ...fieldsNamed(
      corpusIndexReadContract("legislation", generation).openingPassageQuery,
    ),
    mapping.partition_key ?? "",
    // What a hit says about the copy it comes from.
    projection.documentIdField,
    projection.projectionRevisionField,
    projection.copyEpochField,
    "chunk_id",
    "passage_count",
    "projection_generation",
  ]);
  expect([...used].toSorted()).toEqual(
    mapping.field_mappings.map(({ name }) => name).toSorted(),
  );
});
