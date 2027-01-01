import { describe, expect, test } from "bun:test";
import type * as v from "valibot";

import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import {
  CASE_LAW_SEARCH_FACET_NAMES,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PHASE_NOT_DUE,
} from "@stll/api-contract/search";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";

import {
  interpretDecisionQuery,
  narrowingFilters,
  searchAnswer,
} from "@/api/handlers/case-law/decisions/search-interpretation";
import type { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { corpusFreeTextClause } from "@/api/lib/legal-search/corpus-query";
import { CORPUS_SCAN_ENDS } from "@/api/tests/helpers/corpus-scan-ends";

type SearchDecisionsBody = v.InferOutput<typeof searchDecisionsBodySchema>;

/** The question that returned nothing: nine words, five of them grammar. */
const QUESTION = "jak velký musí být dluh na nájemném pro výpověď z nájmu";

const request = (
  overrides: Partial<SearchDecisionsBody> = {},
): SearchDecisionsBody => ({
  country: "CZE",
  query: QUESTION,
  ...overrides,
});

const interpret = (body: SearchDecisionsBody) =>
  interpretDecisionQuery({
    body,
    configuredVariant: "off",
    intent: parseDecisionQuery(body.query, {
      grammar: decisionDocketGrammarForCountry(body.country),
    }),
  });

/**
 * The clause the engine receives, without stemming or expansion so the
 * assertion is the exclusion itself rather than a generation's field list.
 */
const clauseOf = (body: SearchDecisionsBody): string | null =>
  corpusFreeTextClause(body.query, {
    functionWords: interpret(body).functionWords,
  });

describe("interpretDecisionQuery", () => {
  test("a question keeps its subject matter and drops its grammar", () => {
    const { droppedFunctionWords, queryUsed } = interpret(request());

    expect(queryUsed).toBe("velký dluh nájemném výpověď nájmu");
    expect(droppedFunctionWords).toEqual([
      "jak",
      "musí",
      "být",
      "na",
      "pro",
      "z",
    ]);
  });

  test("the clause the engine receives requires only those words", () => {
    expect(clauseOf(request())).toBe(
      '("velký" AND "dluh" AND "nájemném" AND "výpověď" AND "nájmu")',
    );
  });

  test("a dropped function word leaves spaced letters as they were typed", () => {
    const { droppedFunctionWords, queryUsed } = interpret(
      request({ query: "dluh na  x y z q" }),
    );
    expect(droppedFunctionWords).toEqual(["na"]);
    expect(queryUsed).toBe("dluh  x y z q");
    // Both readings are still asked, as they were of the original.
    const clause = corpusFreeTextClause(queryUsed);
    expect(clause).toContain('"x" AND "y" AND "z" AND "q"');
    expect(clause).toContain('"xyzq"');
    expect(clauseOf(request({ query: queryUsed }))).toBe(
      clauseOf(request({ query: "dluh na  x y z q" })),
    );
    // And reading the reported query again changes nothing.
    expect(interpret(request({ query: queryUsed })).queryUsed).toBe(queryUsed);
  });

  test("a dropped function word leaves a spaced phrase as it was typed", () => {
    const { queryUsed } = interpret(
      request({ query: 'dluh na "x y z q" pro  r o z h o d n u t í' }),
    );
    expect(queryUsed).toBe('dluh  "x y z q"  r o z h o d n u t í');
    expect(interpret(request({ query: queryUsed })).queryUsed).toBe(queryUsed);
  });

  test("strict requires every word, and reports the query untouched", () => {
    const body = request({ strict: true });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    expect(queryUsed).toBe(QUESTION);
    expect(droppedFunctionWords).toEqual([]);
    // Byte for byte the clause this query built before the exclusion existed.
    expect(clauseOf(body)).toBe(
      '("jak" AND "velký" AND "musí" AND "být" AND "dluh" AND "na" AND "nájemném" AND "pro" AND "výpověď" AND "z" AND "nájmu")',
    );
  });

  test("an identifier is matched as written", () => {
    // "z" would be a Czech function word in prose; inside a docket it is a
    // senate marker, and dropping it would ask for a different decision.
    const body = request({ query: "22 Cdo 1000/2020" });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    expect(queryUsed).toBe("22 Cdo 1000/2020");
    expect(droppedFunctionWords).toEqual([]);
    expect(interpret(body).functionWords).toBeNull();
  });

  test("a quoted phrase keeps every word it asked to match adjacently", () => {
    const body = request({ query: 'dluh "výpověď z nájmu" a náhrada' });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    // The phrase's own "z" survives; the loose "a" beside it does not.
    expect(queryUsed).toBe('dluh "výpověď z nájmu" náhrada');
    expect(droppedFunctionWords).toEqual(["a"]);
    expect(clauseOf(body)).toBe('("dluh" AND "výpověď z nájmu" AND "náhrada")');
  });

  test("a negated question keeps what makes it negative", () => {
    // Dropping "není" or "bez" here would hand a reader researching invalid
    // contracts the decisions about valid ones, which is the other side of
    // their question rather than a wider answer to it.
    const body = request({ query: "smlouva není platná bez podpisu" });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    expect(queryUsed).toBe("smlouva není platná bez podpisu");
    expect(droppedFunctionWords).toEqual([]);
  });

  test("a query with no resolved language drops nothing", () => {
    // The European index spans 24 languages under one jurisdiction, so no one
    // list describes the reader's words unless the request names a language.
    const body = request({ country: "EU", query: "state aid and the market" });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    expect(queryUsed).toBe("state aid and the market");
    expect(droppedFunctionWords).toEqual([]);
  });

  test("a language the request names decides, over the jurisdiction", () => {
    const body = request({
      country: "EU",
      language: "en",
      query: "state aid and the market",
    });

    expect(interpret(body).queryUsed).toBe("state aid market");
  });

  test("a query made only of function words stays as strict as it was", () => {
    // Nothing would remain to search for, and a clause built from nothing is
    // not a broader search.
    const body = request({ query: "jak a kdy" });
    const { droppedFunctionWords, queryUsed } = interpret(body);

    expect(queryUsed).toBe("jak a kdy");
    expect(droppedFunctionWords).toEqual([]);
    expect(clauseOf(body)).toBe('("jak" AND "a" AND "kdy")');
  });

  test("legal alternatives apply to the words searched, never under strict", () => {
    const body = request({
      query: "vrácení kauce",
      alternatives: [
        { term: "kauce", alternatives: ["jistota"] },
        { term: "nájem", alternatives: ["pacht"] },
      ],
    });

    expect(interpret(body).legalAlternatives).toEqual([
      { term: "kauce", alternatives: ["jistota"] },
    ]);
    expect(interpret({ ...body, strict: true }).legalAlternatives).toEqual([]);
    // What the reader is told was searched stays the words they typed.
    expect(interpret(body).queryUsed).toBe("vrácení kauce");
  });

  test("an identifier carries no legal alternatives", () => {
    const body = request({
      query: "22 Cdo 1000/2020",
      alternatives: [{ term: "Cdo", alternatives: ["dovolání"] }],
    });

    expect(interpret(body).legalAlternatives).toEqual([]);
  });

  test("a query of content words alone is unchanged", () => {
    const body = request({ query: "nájemné výpověď" });

    expect(interpret(body).queryUsed).toBe("nájemné výpověď");
    expect(clauseOf(body)).toBe('("nájemné" AND "výpověď")');
  });
});

describe("narrowingFilters", () => {
  test("names the filters that cut the result set", () => {
    expect(
      narrowingFilters(
        request({ court: "Nejvyšší soud", dateFrom: "2020-01-01" }),
      ),
    ).toEqual(["court", "dateFrom"]);
  });

  test("an option that only shapes the page is not a filter", () => {
    // A reader cannot widen an empty result by changing the order or the
    // page size, so neither may be blamed for one.
    expect(
      narrowingFilters(
        request({ limit: 5, sort: "newest", strict: true, cursor: "abc" }),
      ),
    ).toEqual([]);
  });

  test.each([
    { facets: [] },
    ...CASE_LAW_SEARCH_FACET_NAMES.map((facet) => ({ facets: [facet] })),
  ])(
    "facet summaries do not narrow or reinterpret the search (%j)",
    ({ facets }) => {
      const body = request({ court: "Nejvyšší soud" });
      const withFacets = { ...body, facets: [...facets] };

      expect(narrowingFilters(withFacets)).toEqual(["court"]);
      expect(interpret(withFacets)).toEqual(interpret(body));
      expect(clauseOf(withFacets)).toBe(clauseOf(body));
    },
  );

  test("country is not a filter a reader can drop", () => {
    expect(narrowingFilters(request())).toEqual([]);
  });
});

describe("searchAnswer", () => {
  const answerFor = (
    body: SearchDecisionsBody,
    hitCount: number,
    countsResultSet = true,
  ) =>
    searchAnswer({
      body,
      interpretation: interpret(body),
      hitCount,
      countsResultSet,
    });

  test("a page with hits reports what was searched and why", () => {
    const { queryUsed, warnings } = answerFor(request(), 10);

    expect(queryUsed).toBe("velký dluh nájemném výpověď nájmu");
    expect(warnings.map(({ code }) => code)).toEqual([
      "function_words_optional",
    ]);
    expect(warnings[0]?.message).toContain("jak, musí, být, na, pro, z");
  });

  test("an empty page says nothing matched", () => {
    expect(
      answerFor(request({ strict: true }), 0).warnings.map(({ code }) => code),
    ).toEqual(["no_hits"]);
  });

  test("an empty page under a filter blames the filter", () => {
    expect(
      answerFor(request({ strict: true, court: "Nejvyšší soud" }), 0).warnings,
    ).toEqual([
      {
        code: "no_hits_filtered",
        message:
          "Nothing matched under the filters this search narrowed with: court.",
        hint: "Drop or widen that filter and search again; the same words may match outside it.",
      },
    ]);
  });

  test("an empty continuation page is the end of a page, not of a search", () => {
    expect(
      answerFor(request({ strict: true, cursor: "abc" }), 0, false).warnings,
    ).toEqual([]);
  });

  test("a strict page with hits carries no warning at all", () => {
    expect(answerFor(request({ strict: true }), 3).warnings).toEqual([]);
  });

  test("a page containing relaxed corpus matches reports the fallback", () => {
    const body = request();
    const interpretation = interpret(body);
    expect(
      searchAnswer({
        body,
        interpretation,
        hitCount: 2,
        partialHitCount: 2,
        countsResultSet: true,
      }).warnings.map(({ code }) => code),
    ).toContain("partial_matches_appended");
  });

  test("a score-ordered page reports its partial matches as ranked, not appended", () => {
    const body = request();
    const interpretation = interpret(body);
    const codes = searchAnswer({
      body,
      interpretation,
      hitCount: 2,
      partialHitCount: 1,
      countsResultSet: true,
      hitOrder: "score",
    }).warnings.map(({ code }) => code);
    expect(codes).toContain("partial_matches_ranked");
    expect(codes).not.toContain("partial_matches_appended");
  });

  test.each([
    { partialMatches: SEARCH_PHASE_NOT_DUE, nothingMatched: true },
    {
      partialMatches: {
        state: "finished",
        outcome: SEARCH_PAGINATION_COMPLETE,
      },
      nothingMatched: true,
    },
    { partialMatches: { state: "skipped" }, nothingMatched: false },
    ...CORPUS_SCAN_ENDS.filter(({ stopped }) => stopped).map(({ end }) => ({
      partialMatches: {
        state: "finished" as const,
        outcome: end.paginationOutcome,
      },
      nothingMatched: false,
    })),
  ] as const)(
    "an empty page says nothing matched only when every partial match was read ($partialMatches)",
    ({ partialMatches, nothingMatched }) => {
      const body = request({ court: "Nejvyšší soud" });
      const codes = searchAnswer({
        body,
        interpretation: interpret(body),
        hitCount: 0,
        countsResultSet: true,
        partialMatches,
      }).warnings.map(({ code }) => code);
      for (const code of ["no_hits", "no_hits_filtered"] as const) {
        expect(codes.includes(code)).toBe(
          nothingMatched && code === "no_hits_filtered",
        );
      }
    },
  );
});

test.each([
  { query: "§ 451 Občianskeho zákonníka", strict: true, expected: "off" },
  { query: "22 Cdo 1000/2020", expected: "off" },
  { query: "§ 451 Občianskeho zákonníka", expected: "provision-refs" },
  { query: "náhrada škody", expected: "provision-refs" },
])(
  "strict and whole identifiers gate provision grouping (%j)",
  ({ expected, ...overrides }) => {
    const body = request(overrides);
    const intent = parseDecisionQuery(body.query, {
      grammar: decisionDocketGrammarForCountry(body.country),
    });
    expect(
      interpretDecisionQuery({
        body,
        intent,
        configuredVariant: "provision-refs",
      }).queryVariant,
    ).toBe(expected);
    expect(
      interpretDecisionQuery({ body, intent, configuredVariant: "off" })
        .queryVariant,
    ).toBe("off");
  },
);

test.each([
  { country: "SVK", query: "§ 1 zákona o priestupkoch" },
  { country: "CZE", query: "§ 1 zákona o azylu" },
  { country: "SVK", query: "§ 106 ods. 1 písm. a OZ" },
  { country: "CZE", query: "§ 106 odst. 1 písm. a OZ" },
] as const)(
  "reported provision queries retain their clause on replay (%j)",
  (overrides) => {
    const body = request({
      ...overrides,
      query: `na ${overrides.query} a škody`,
    });
    const interpretation = interpretDecisionQuery({
      body,
      intent: parseDecisionQuery(body.query, {
        grammar: decisionDocketGrammarForCountry(body.country),
      }),
      configuredVariant: "provision-refs",
    });
    expect(interpretation.droppedFunctionWords).toEqual(["na", "a"]);
    expect(interpretation.queryUsed).toContain(
      overrides.query.includes(" o ") ? " o " : "písm a",
    );
    const options = {
      jurisdiction: body.country,
      queryVariant: interpretation.queryVariant,
      functionWords: interpretation.functionWords,
    };
    expect(corpusFreeTextClause(interpretation.queryUsed, options)).toBe(
      corpusFreeTextClause(body.query, options),
    );
  },
);
