import { panic } from "better-result";
import { describe, expect, mock, test } from "bun:test";
import * as fc from "fast-check";

import type { PublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
} from "@stll/api-contract/search";
import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";

import { status } from "@/api/http/status";
import {
  CASE_LAW_COUNTRIES_CURSOR_MAX_LENGTH,
  type CaseLawCountrySearch,
  type CorpusSubCursors,
  decodeCaseLawCountriesCursor,
  encodeCaseLawCountriesCursor,
  hasMoreCountryPages,
  practisedCaseLawCountries,
  practisedCorpusCountries,
  searchCaseLawCountries,
} from "@/api/lib/legal-search/case-law-multi-country";
import { LEGAL_SEARCH_PROJECTION } from "@/api/lib/legal-search/search-projection";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The per-country fan-out shared by the OpenAI-compatible `search` and the
 * search palette's case-law section. The ranking and quota rules it carries
 * are pinned in `compat-corpus.test.ts`; this suite pins the fan-out itself:
 * what each country is asked, what comes back, and the cursor between pages.
 */

const ADMITTED = asTestRaw<readonly PublicCaseLawCountry[]>([
  "CZE",
  "EU",
  "POL",
  "SVK",
]);
const country = (code: string) => asTestRaw<PublicCaseLawCountry>(code);

type SearchCall = {
  body: {
    country: string;
    limit: number;
    cursor?: string;
    query: string;
    projection: string;
  };
  signal?: AbortSignal;
};

// Every search answer states its reach; a page that reached its slots.
const pageFor = (code: string, nextCursor: string | null) => ({
  hits: [{ decisionId: `decision-${code}`, country: code }],
  nextCursor,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  pageReach: SEARCH_PAGE_REACH.REACHED,
});

const searchMock = (
  answer: (call: SearchCall) => unknown = ({ body }) =>
    pageFor(body.country, `${body.country}:next`),
) => {
  const calls: SearchCall[] = [];
  const search = mock(async (call: SearchCall) => {
    calls.push(call);
    return await Promise.resolve(answer(call));
  });
  return { calls, search: asTestRaw<CaseLawCountrySearch>(search) };
};

describe("which countries the palette asks", () => {
  test("only the practised admitted countries, primary first", () => {
    expect(
      practisedCaseLawCountries(
        [
          { alpha3: "POL", isPrimary: false },
          { alpha3: "SVK", isPrimary: true },
          // Not admitted: never asked, and not a reason to ask every country.
          { alpha3: "DEU", isPrimary: false },
        ],
        {},
        ADMITTED,
      ),
    ).toEqual(["SVK", "POL"].map(country));
  });

  test("keeps earlier admitted countries in ranked order after the current practice", () => {
    expect(
      practisedCaseLawCountries(
        [{ alpha3: "SVK", isPrimary: true }],
        { POL: null, DEU: "out", CZE: "next", SVK: "current" },
        ADMITTED,
      ),
    ).toEqual(["SVK", "CZE", "POL"].map(country));
  });

  test("every admitted country, in admitted order, when none is recorded", () => {
    expect(practisedCaseLawCountries([], {}, ADMITTED)).toEqual(ADMITTED);
  });

  test("every admitted country when none of the practised ones is admitted", () => {
    expect(
      practisedCaseLawCountries(
        [{ alpha3: "DEU", isPrimary: true }],
        {},
        ADMITTED,
      ),
    ).toEqual(ADMITTED);
  });

  test("practice jurisdictions are read in the corpus's alpha-3 spelling", () => {
    expect(
      practisedCorpusCountries([
        { countryCode: "CZ", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
        asTestRaw<{ countryCode: "CZ"; isPrimary: boolean }>({
          countryCode: "not a country",
          isPrimary: false,
        }),
      ]),
    ).toEqual([
      { alpha3: "CZE", isPrimary: true },
      { alpha3: "SVK", isPrimary: false },
    ]);
  });
});

describe("one page across countries", () => {
  test("each country is asked for its share of the cap, with its own cursor and the caller's projection", async () => {
    const { calls, search } = searchMock();
    const controller = new AbortController();
    const outcome = await searchCaseLawCountries({
      query: "náhrada škody",
      projection: LEGAL_SEARCH_PROJECTION.citation,
      countries: [country("CZE"), country("SVK"), country("POL")],
      cursors: { SVK: "SVK:2" },
      cap: 10,
      observer: "unobserved",
      signal: controller.signal,
      search,
    });

    expect(
      calls
        .map(({ body }) => ({
          country: body.country,
          limit: body.limit,
          cursor: body.cursor,
          query: body.query,
          projection: body.projection,
        }))
        .toSorted((left, right) =>
          compareCodeUnit(left.country, right.country),
        ),
    ).toEqual(
      [
        { country: "CZE", limit: 4, cursor: undefined },
        { country: "POL", limit: 3, cursor: undefined },
        { country: "SVK", limit: 3, cursor: "SVK:2" },
      ].map((asked) => ({
        ...asked,
        query: "náhrada škody",
        projection: "citation",
      })),
    );
    expect(calls.every((call) => call.signal === controller.signal)).toBe(true);
    expect(outcome).toMatchObject({
      type: "page",
      cursors: { CZE: "CZE:next", SVK: "SVK:next", POL: "POL:next" },
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    });
    // Hits stay grouped by country, in the order the countries were given.
    expect(
      outcome.type === "page"
        ? outcome.countries.map(({ country: code }) => code)
        : [],
    ).toEqual(["CZE", "SVK", "POL"].map(country));
  });

  test("a country whose pages ended is not asked again and stays ended", async () => {
    const { calls, search } = searchMock();
    const outcome = await searchCaseLawCountries({
      query: "smlouva",
      projection: LEGAL_SEARCH_PROJECTION.reading,
      countries: [country("CZE"), country("SVK")],
      cursors: { CZE: null },
      cap: 10,
      observer: "unobserved",
      search,
    });

    expect(calls.map(({ body }) => body.country)).toEqual(["SVK"]);
    expect(outcome).toMatchObject({
      type: "page",
      cursors: { CZE: null, SVK: "SVK:next" },
    });
  });

  test("a truncated country page marks the merged page truncated", async () => {
    const { search } = searchMock(({ body }) => ({
      ...pageFor(body.country, null),
      paginationOutcome:
        body.country === "SVK"
          ? SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET
          : SEARCH_PAGINATION_COMPLETE,
    }));
    const outcome = await searchCaseLawCountries({
      query: "smlouva",
      projection: LEGAL_SEARCH_PROJECTION.reading,
      countries: [country("CZE"), country("SVK")],
      cursors: {},
      cap: 10,
      observer: "unobserved",
      search,
    });

    expect(outcome).toMatchObject({
      type: "page",
      paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
    });
  });

  test("the merged outcome does not depend on which country stopped last", async () => {
    // Stops of the moment first, most to say first: partial matches another
    // call reads, then a stop only a narrower search passes; then the end of
    // a cursor chain, which repeats.
    const ends = [
      SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
      SEARCH_PAGINATION_COMPLETE,
    ];
    for (const [i, first] of ends.entries()) {
      for (const [j, second] of ends.entries()) {
        const { search } = searchMock(({ body }) => ({
          ...pageFor(body.country, null),
          paginationOutcome: body.country === "CZE" ? first : second,
        }));
        expect(
          await searchCaseLawCountries({
            query: "smlouva",
            countries: [country("CZE"), country("SVK")],
            cursors: {},
            cap: 10,
            observer: "unobserved",
            projection: LEGAL_SEARCH_PROJECTION.reading,
            search,
          }),
        ).toMatchObject({
          type: "page",
          paginationOutcome: i <= j ? first : second,
        });
      }
    }
  });

  test("the first country that did not answer sinks the page", async () => {
    const refusal = status(503, { message: "Search index unavailable" });
    const { search } = searchMock(({ body }) =>
      body.country === "SVK" ? refusal : pageFor(body.country, null),
    );
    const outcome = await searchCaseLawCountries({
      query: "smlouva",
      projection: LEGAL_SEARCH_PROJECTION.reading,
      countries: [country("CZE"), country("SVK"), country("POL")],
      cursors: {},
      cap: 10,
      observer: "unobserved",
      search,
    });

    expect(asTestRaw<unknown>(outcome)).toEqual({
      type: "failed",
      country: "SVK",
      answer: refusal,
    });
  });

  test("no countries ask nothing", async () => {
    const { calls, search } = searchMock();
    const outcome = await searchCaseLawCountries({
      query: "smlouva",
      projection: LEGAL_SEARCH_PROJECTION.reading,
      countries: [],
      cursors: {},
      cap: 10,
      observer: "unobserved",
      search,
    });

    expect(calls).toEqual([]);
    expect(outcome).toEqual({
      type: "page",
      countries: [],
      cursors: {},
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    });
  });
});

describe("the cursor between pages", () => {
  test("round-trips each country's position, ended ones included", () => {
    const cursors = {
      CZE: "abc",
      SVK: null,
      POL: "def",
      EU: { stopped: "scan_budget" as const },
    };
    expect(
      decodeCaseLawCountriesCursor(encodeCaseLawCountriesCursor(cursors)),
    ).toEqual(cursors);
  });

  test("a cursor this module did not mint decodes to null", () => {
    expect(decodeCaseLawCountriesCursor("not-a-cursor")).toBeNull();
    expect(
      decodeCaseLawCountriesCursor(
        Buffer.from(JSON.stringify([{ CZE: 1 }])).toBase64({
          alphabet: "base64url",
          omitPadding: true,
        }),
      ),
    ).toBeNull();
  });

  test("the declared maximum covers every admitted country's position", () => {
    expect(
      encodeCaseLawCountriesCursor({ CZE: "a".repeat(64), SVK: null }).length,
    ).toBeLessThan(CASE_LAW_COUNTRIES_CURSOR_MAX_LENGTH);
  });

  test("more pages remain while any country has a position", () => {
    expect(hasMoreCountryPages({ CZE: null, SVK: "x" })).toBe(true);
    expect(hasMoreCountryPages({ CZE: null, SVK: null })).toBe(false);
    expect(hasMoreCountryPages({})).toBe(false);
    expect(
      hasMoreCountryPages({ CZE: { stopped: "scan_budget" }, SVK: null }),
    ).toBe(false);
  });
});

describe("a country a budget stopped", () => {
  // "reach" stops on the page's reach alone: its outcome reads complete.
  const ANSWERS = ["continues", "ended", "scan", "exclusion", "reach"] as const;
  const STOPS = {
    scan: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
    exclusion: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  };
  const COUNTRIES = ["CZE", "SVK", "POL"].map(country);

  /** What one country answers on its n-th call. */
  const answerPage = (answer: (typeof ANSWERS)[number], code: string) => {
    switch (answer) {
      case "continues":
        return {
          ...pageFor(code, `${code}:more`),
          pageReach: SEARCH_PAGE_REACH.REACHED,
        };
      case "ended":
        return { ...pageFor(code, null), pageReach: SEARCH_PAGE_REACH.REACHED };
      case "scan":
      case "exclusion":
        return {
          ...pageFor(code, null),
          paginationOutcome: STOPS[answer],
          pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
        };
      case "reach":
        return {
          ...pageFor(code, null),
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
        };
      default:
        answer satisfies never;
        return panic("Unhandled scripted answer");
    }
  };

  test("keeps every later page from reading complete", async () => {
    await assertProperty(
      "keeps every later page from reading complete",
      fc.asyncProperty(
        fc.array(fc.array(fc.constantFrom(...ANSWERS), { maxLength: 4 }), {
          minLength: COUNTRIES.length,
          maxLength: COUNTRIES.length,
        }),
        async (scripts) => {
          const calls = new Map<string, number>();
          const stopped = new Set<PublicCaseLawCountry>();
          const { search } = searchMock(({ body }) => {
            const code = country(body.country);
            const index = COUNTRIES.indexOf(code);
            const call = calls.get(code) ?? 0;
            calls.set(code, call + 1);
            // A script that ran out ends the country.
            const answer = scripts.at(index)?.at(call) ?? "ended";
            if (answer !== "ended" && answer !== "continues") {
              stopped.add(code);
            }
            return answerPage(answer, code);
          });
          let cursors: CorpusSubCursors = {};
          for (let page = 0; page < 8; page += 1) {
            const outcome = await searchCaseLawCountries({
              query: "smlouva",
              projection: LEGAL_SEARCH_PROJECTION.reading,
              countries: COUNTRIES,
              cursors,
              cap: 9,
              observer: "unobserved",
              search,
            });
            if (outcome.type !== "page") {
              panic("A scripted search failed");
            }
            const pageStops = new Set(
              outcome.countries.flatMap(
                ({ country: code, paginationOutcome }) =>
                  paginationOutcome.type === "truncated" ? [code] : [],
              ),
            );
            expect(pageStops).toEqual(stopped);
            expect(outcome.paginationOutcome.type).toBe(
              stopped.size > 0 ? "truncated" : "complete",
            );
            if (!hasMoreCountryPages(outcome.cursors)) {
              return;
            }
            cursors =
              decodeCaseLawCountriesCursor(
                encodeCaseLawCountriesCursor(outcome.cursors),
              ) ?? panic("A minted cursor did not decode");
          }
        },
      ),
      {},
    );
  });

  test("is not asked again", async () => {
    const { calls, search } = searchMock();
    await searchCaseLawCountries({
      query: "smlouva",
      projection: LEGAL_SEARCH_PROJECTION.reading,
      countries: [country("CZE"), country("SVK")],
      cursors: { CZE: { stopped: "scan_budget" }, SVK: "svk" },
      cap: 10,
      observer: "unobserved",
      search,
    });

    expect(calls.map(({ body }) => body.country)).toEqual(["SVK"]);
  });
});
