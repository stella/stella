import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import {
  searchCorpusIndexDecisions,
  searchPostgresDecisions,
} from "@/api/handlers/case-law/decisions/search";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CzechSlovakDecisions,
  czechSlovakServingTarget,
  type DecisionName,
  decisionNames,
  openCzechSlovakDecisions,
} from "@/api/tests/helpers/czech-slovak-decisions";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";

/**
 * What a reader of Czech or Slovak case law gets from each of the two ways a
 * search is answered: the corpus index and Postgres. Where both promise the
 * same, one table holds both to one hand-written answer; where they differ,
 * the test's name says how.
 *
 * The engine is scripted and knows nothing: whatever is asked, it offers the
 * decisions a case names, the withheld ones and the ones outside the filters
 * included. So a page is right only when this code left them out, and what
 * it asked the engine for is checked beside the page.
 */

// timeout: builds the PGlite schema, then writes each decision's text row.
setDefaultTimeout(120_000);

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v10;
const CZECH_INDEX = "case_law_v10_cze";
const SLOVAK_INDEX = "case_law_v10_cs_sk";

let decisions: CzechSlovakDecisions;
let restoreEngine: (() => void) | null = null;

beforeAll(async () => {
  decisions = await openCzechSlovakDecisions(MANIFEST);
  resetPublicCaseLawConfigForTesting(decisions.caseLawDb);
});

afterEach(() => {
  restoreEngine?.();
  restoreEngine = null;
});

afterAll(async () => {
  resetPublicCaseLawConfigForTesting();
  await decisions.close();
});

type Request = Omit<
  Parameters<typeof searchPostgresDecisions>[0],
  "country"
> & {
  country: "CZE" | "SVK";
};

/** One read of the engine's ranked list: what was asked, and which part. */
type Scan = {
  indexId: string;
  query: string;
  sortBy: string | undefined;
  from: number;
  size: number;
};

/**
 * An engine that offers `offered`, equally scored and in that order, to every
 * request, and records the lists it was asked for.
 */
const offerFromEngine = (offered: readonly DecisionName[]): Scan[] => {
  restoreEngine?.();
  const scans: Scan[] = [];
  const hits = offered.flatMap((name) => decisions.documentsOf(name));
  restoreEngine = installFakeCorpusEngine(
    getCorpusIndexClient(MANIFEST.cluster),
    {
      scoredSearch: async ({ indexId, query, from, size }) => {
        scans.push({
          indexId,
          query: typeof query === "string" ? query : JSON.stringify(query),
          sortBy: "_score",
          from,
          size,
        });
        return await Promise.resolve(
          Result.ok({
            numHits: hits.length,
            hits: hits
              .slice(from, from + size)
              .map((fields) => ({ fields, score: 1 })),
          }),
        );
      },
      search: async (request) => {
        // An excerpt read is no list: it is answered without an excerpt.
        if ((request.snippetFields ?? []).length > 0) {
          return await Promise.resolve(
            Result.ok({ numHits: 0, hits: [], snippets: [] }),
          );
        }
        const from = request.startOffset ?? 0;
        scans.push({
          indexId: request.indexId,
          query: request.query,
          sortBy: request.sortBy,
          from,
          size: request.maxHits,
        });
        return await Promise.resolve(
          Result.ok({
            numHits: hits.length,
            hits: hits.slice(from, from + request.maxHits),
            snippets: [],
          }),
        );
      },
      aggregate: async () =>
        await Promise.resolve(panic("No case here asks for a count")),
    },
  ).restore;
  return scans;
};

const searchCorpusIndex = async (body: Request) =>
  await searchCorpusIndexDecisions({
    body,
    caseLawDb: decisions.caseLawDb,
    observer: "unobserved",
    dependencies: {
      configuredVariant: "off",
      readServingTarget: async () =>
        await Promise.resolve(
          Result.ok(czechSlovakServingTarget(MANIFEST, body.country)),
        ),
    },
  });

const searchPostgres = async (body: Request) =>
  await searchPostgresDecisions(body, decisions.caseLawDb);

const PATHS = [
  { path: "the corpus index", search: searchCorpusIndex },
  { path: "Postgres", search: searchPostgres },
] as const;

type Search = (typeof PATHS)[number]["search"];

const pageOf = async (search: Search, body: Request) => {
  const page = await search(body);
  if (!("hits" in page)) {
    return panic("Expected a page of decisions", page);
  }
  return page;
};

/** Every page of a search, read by following its cursor to the end. */
const pagesOf = async (
  search: Search,
  body: Request,
): Promise<DecisionName[][]> => {
  const pages: DecisionName[][] = [];
  let cursor: string | undefined;
  while (pages.length < 10) {
    const page = await pageOf(
      search,
      cursor === undefined ? body : { ...body, cursor },
    );
    pages.push(decisionNames(page.hits));
    if (page.nextCursor === null) {
      return pages;
    }
    cursor = page.nextCursor;
  }
  return panic("The pages did not end");
};

/** What the engine list is narrowed to, clause by clause, words left out. */
const scopeOf = ({ query }: Scan): string[] => query.split(" AND ").slice(1);

/** All Czech decisions with the word "promlčení", newest first. */
const LIMITATION_CZ = [
  "supremeOrder",
  "withheldSupreme",
  "supremeJudgment",
  "constitutionalFinding",
  "regionalOrder",
  "regionalJudgment",
] as const satisfies readonly DecisionName[];

/** All Slovak decisions with the word "premlčanie", newest first. */
const LIMITATION_SK = [
  "slovakOrder",
  "slovakWithheld",
  "slovakJudgment",
  "slovakRegional",
] as const satisfies readonly DecisionName[];

const asType = (stated: string): unknown =>
  expect.stringContaining(`document_type:"${stated}"`);

type Case = {
  name: string;
  request: Request;
  offered: readonly DecisionName[];
  /** The decisions a reader must get, in order. */
  expected: readonly DecisionName[];
  /** What the engine is asked to narrow its list to. */
  scope: readonly unknown[];
};

const CZECH = {
  country: "CZE",
  query: "promlčení",
  sort: "newest",
} as const satisfies Request;
const SLOVAK = {
  country: "SVK",
  query: "premlčanie",
  sort: "newest",
} as const satisfies Request;

const CASES: readonly Case[] = [
  {
    name: "no filter",
    request: CZECH,
    offered: LIMITATION_CZ,
    expected: [
      "supremeOrder",
      "supremeJudgment",
      "constitutionalFinding",
      "regionalOrder",
      "regionalJudgment",
    ],
    scope: [],
  },
  {
    name: "a word no decision holds",
    request: { ...CZECH, query: "vydržení" },
    offered: [],
    expected: [],
    scope: [],
  },
  {
    name: "one court",
    request: { ...CZECH, court: "Nejvyšší soud" },
    offered: LIMITATION_CZ,
    expected: ["supremeOrder", "supremeJudgment"],
    scope: ['court:"Nejvyšší soud"'],
  },
  {
    name: "two courts",
    request: { ...CZECH, courts: ["Ústavní soud", "Krajský soud v Brně"] },
    offered: LIMITATION_CZ,
    expected: ["constitutionalFinding", "regionalOrder", "regionalJudgment"],
    scope: ['(court:"Ústavní soud" OR court:"Krajský soud v Brně")'],
  },
  {
    name: "from a day, that day included",
    request: { ...CZECH, dateFrom: "2022-11-05" },
    offered: LIMITATION_CZ,
    expected: ["supremeOrder", "supremeJudgment", "constitutionalFinding"],
    scope: ["decision_date:[2022-11-05 TO *]"],
  },
  {
    name: "up to a day, that day included",
    request: { ...CZECH, dateTo: "2021-09-30" },
    offered: LIMITATION_CZ,
    expected: ["regionalOrder", "regionalJudgment"],
    scope: ["decision_date:[* TO 2021-09-30]"],
  },
  {
    name: "between two days",
    request: { ...CZECH, dateFrom: "2021-09-30", dateTo: "2022-11-05" },
    offered: LIMITATION_CZ,
    expected: ["constitutionalFinding", "regionalOrder"],
    scope: ["decision_date:[2021-09-30 TO 2022-11-05]"],
  },
  {
    name: "judgments by their Czech name",
    request: { ...CZECH, decisionType: "rozsudek" },
    offered: LIMITATION_CZ,
    expected: ["supremeJudgment", "regionalJudgment"],
    scope: [asType("rozsudek")],
  },
  {
    name: "orders by their kind",
    request: { ...CZECH, decisionType: "order" },
    offered: LIMITATION_CZ,
    expected: ["supremeOrder", "regionalOrder"],
    scope: [asType("usnesení")],
  },
  {
    name: "court and type",
    request: {
      ...CZECH,
      court: "Krajský soud v Brně",
      decisionType: "usnesení",
    },
    offered: LIMITATION_CZ,
    expected: ["regionalOrder"],
    scope: [asType("usnesení"), 'court:"Krajský soud v Brně"'],
  },
  {
    name: "court, dates and type together",
    request: {
      ...CZECH,
      court: "Nejvyšší soud",
      dateFrom: "2023-01-01",
      dateTo: "2023-12-31",
      decisionType: "rozsudek",
    },
    offered: LIMITATION_CZ,
    expected: ["supremeJudgment"],
    scope: [
      asType("rozsudek"),
      'court:"Nejvyšší soud"',
      "decision_date:[2023-01-01 TO 2023-12-31]",
    ],
  },
  {
    name: "filters that each match but never one decision",
    request: { ...CZECH, court: "Nejvyšší soud", dateTo: "2021-12-31" },
    offered: LIMITATION_CZ,
    expected: [],
    scope: ['court:"Nejvyšší soud"', "decision_date:[* TO 2021-12-31]"],
  },
  {
    name: "the day of a withheld decision",
    request: { ...CZECH, dateFrom: "2023-05-02", dateTo: "2023-05-02" },
    offered: LIMITATION_CZ,
    expected: [],
    scope: ["decision_date:[2023-05-02 TO 2023-05-02]"],
  },
  {
    name: "Slovak decisions without a filter",
    request: SLOVAK,
    offered: LIMITATION_SK,
    expected: ["slovakOrder", "slovakJudgment", "slovakRegional"],
    scope: [],
  },
  {
    // The index holds the type as the publisher wrote it, capital included.
    name: "Slovak judgments by a lower-case name",
    request: { ...SLOVAK, decisionType: "rozsudok" },
    offered: LIMITATION_SK,
    expected: ["slovakJudgment", "slovakRegional"],
    scope: [asType("Rozsudok")],
  },
  {
    name: "a Slovak court from a day",
    request: {
      ...SLOVAK,
      court: "Najvyšší súd Slovenskej republiky",
      dateFrom: "2022-05-13",
    },
    offered: LIMITATION_SK,
    expected: ["slovakOrder"],
    scope: [
      'court:"Najvyšší súd Slovenskej republiky"',
      "decision_date:[2022-05-13 TO *]",
    ],
  },
];

describe.each(PATHS)("a search answered by $path", ({ search }) => {
  test.each(CASES)(
    "returns the right decisions, newest first: $name",
    async ({ request, offered, expected }) => {
      offerFromEngine(offered);
      const page = await pageOf(search, request);
      expect(decisionNames(page.hits)).toEqual([...expected]);
      expect(page.nextCursor).toBeNull();
    },
  );

  test("walks every page once, and a full last page ends the results", async () => {
    offerFromEngine(LIMITATION_CZ);
    expect(await pagesOf(search, { ...CZECH, limit: 2 })).toEqual([
      ["supremeOrder", "supremeJudgment"],
      ["constitutionalFinding", "regionalOrder"],
      ["regionalJudgment"],
    ]);
    expect(await pagesOf(search, { ...CZECH, limit: 4 })).toEqual([
      [
        "supremeOrder",
        "supremeJudgment",
        "constitutionalFinding",
        "regionalOrder",
      ],
      ["regionalJudgment"],
    ]);
    expect(await pagesOf(search, { ...CZECH, limit: 5 })).toEqual([
      [
        "supremeOrder",
        "supremeJudgment",
        "constitutionalFinding",
        "regionalOrder",
        "regionalJudgment",
      ],
    ]);
  });

  test("keeps the filters on the pages after the first", async () => {
    offerFromEngine(LIMITATION_CZ);
    expect(
      await pagesOf(search, { ...CZECH, limit: 1, decisionType: "rozsudek" }),
    ).toEqual([["supremeJudgment"], ["regionalJudgment"]]);
  });

  test("a page asked for by its offset is the page the cursor leads to", async () => {
    offerFromEngine(LIMITATION_CZ);
    const second = await pageOf(search, { ...CZECH, limit: 2, offset: 2 });
    expect(decisionNames(second.hits)).toEqual([
      "constitutionalFinding",
      "regionalOrder",
    ]);
    const past = await pageOf(search, { ...CZECH, limit: 2, offset: 6 });
    expect(past.hits).toEqual([]);
    expect(past.nextCursor).toBeNull();
  });

  test("puts the higher court first when decisions match equally well", async () => {
    // The engine offers the lowest court first, and the ids rise the same way.
    offerFromEngine(["leaseDistrict", "leaseRegional", "leaseConstitutional"]);
    expect(
      await pagesOf(search, { country: "CZE", query: "nájmu", limit: 2 }),
    ).toEqual([["leaseConstitutional", "leaseRegional"], ["leaseDistrict"]]);
  });

  test("shows each hit's own particulars", async () => {
    offerFromEngine(LIMITATION_SK);
    const page = await pageOf(search, { ...SLOVAK, limit: 1 });
    expect(page.hits).toMatchObject([
      {
        caseNumber: "4Cdo/202/2023",
        ecli: "ECLI:SK:NSSR:2023:4100000202.1",
        court: "Najvyšší súd Slovenskej republiky",
        country: "SVK",
        language: "sk",
        decisionDate: "2023-10-12",
        decisionType: "Uznesenie",
        decisionTypeKind: "order",
        match: "all_terms",
      },
    ]);
  });

  test("refuses a cursor it did not give for this order", async () => {
    offerFromEngine(LIMITATION_CZ);
    const first = await pageOf(search, { ...CZECH, limit: 2 });
    const nextCursor = first.nextCursor ?? panic("Expected a second page");
    const refused = { code: 400, response: { message: "Invalid cursor" } };
    const scans = offerFromEngine(LIMITATION_CZ);
    expect(
      await search({ ...CZECH, sort: "relevance", cursor: nextCursor }),
    ).toMatchObject(refused);
    expect(await search({ ...CZECH, cursor: "not-a-cursor" })).toMatchObject(
      refused,
    );
    expect(scans).toEqual([]);
  });

  test.each([
    { country: "CZE", query: "21 Cdo 101/2023", found: "supremeJudgment" },
    { country: "CZE", query: "21 cdo 101/2023", found: "supremeJudgment" },
    { country: "CZE", query: "I. ÚS 103/22", found: "constitutionalFinding" },
    { country: "CZE", query: "i. us 103/22", found: "constitutionalFinding" },
    {
      country: "CZE",
      query: "ECLI:CZ:NS:2023:21.CDO.101.2023.1",
      found: "supremeJudgment",
    },
    {
      country: "CZE",
      query: " ecli:cz:ns:2023:21.cdo.101.2023.1 ",
      found: "supremeJudgment",
    },
    { country: "SVK", query: "4Cdo/201/2022", found: "slovakJudgment" },
    { country: "SVK", query: "4cdo/201/2022", found: "slovakJudgment" },
    {
      country: "SVK",
      query: "ecli:sk:nssr:2022:4100000201.1",
      found: "slovakJudgment",
    },
    { country: "CZE", query: "21Cdo 101/2023", found: "supremeJudgment" },
    { country: "CZE", query: "21 Cdo 101 / 2023", found: "supremeJudgment" },
    {
      country: "CZE",
      query: "sp. zn. 21 Cdo 101/2023",
      found: "supremeJudgment",
    },
    {
      country: "CZE",
      query: "sp.zn. 21 Cdo 101/2023",
      found: "supremeJudgment",
    },
    { country: "CZE", query: "I.ÚS 103/22", found: "constitutionalFinding" },
    { country: "SVK", query: "4 Cdo 201/2022", found: "slovakJudgment" },
    { country: "SVK", query: "4 Cdo/201/2022", found: "slovakJudgment" },
    { country: "SVK", query: "sp. zn. 4Cdo/201/2022", found: "slovakJudgment" },
    // Two decisions cite this docket; the entry names the one that carries it.
    { country: "CZE", query: "29 Cdo 53/2018", found: "pledgeNamed" },
  ] as const)(
    "finds the one decision $query names",
    async ({ country, query, found }) => {
      const scans = offerFromEngine(LIMITATION_CZ);
      const page = await pageOf(search, { country, query });
      expect(decisionNames(page.hits)).toEqual([found]);
      // Named by its number: the page claims nothing about words in its text.
      expect(page.hits).toMatchObject([{ matchedTerms: [], missingTerms: [] }]);
      expect(page.nextCursor).toBeNull();
      expect(scans).toEqual([]);
    },
  );

  test("shows every decision a shared docket names, the higher court first", async () => {
    offerFromEngine(LIMITATION_CZ);
    const request = { country: "CZE", query: "sp. zn. 8C 61/2019" } as const;
    const found = async (narrowed: Partial<Request>) =>
      decisionNames((await pageOf(search, { ...request, ...narrowed })).hits);
    expect(await found({})).toEqual(["sharedRegional", "sharedDistrict"]);
    expect(await found({ court: "Okresní soud v Kolíně" })).toEqual([
      "sharedDistrict",
    ]);
    expect(await found({ dateTo: "2019-12-31" })).toEqual(["sharedRegional"]);
    // By offset, and past the end nothing takes the answer's place.
    expect(await found({ limit: 1 })).toEqual(["sharedRegional"]);
    expect(await found({ limit: 1, offset: 1 })).toEqual(["sharedDistrict"]);
    expect(await found({ limit: 1, offset: 2 })).toEqual([]);
  });

  test("puts the decision a docket names above the results for the words around it, on one page only", async () => {
    offerFromEngine(["pledgeDistrict", "pledgeNamed", "pledgeRegional"]);
    const request = {
      country: "CZE",
      query: "zástavní právo 29 Cdo 53/2018",
    } as const;
    expect(await pagesOf(search, request)).toEqual([
      ["pledgeNamed", "pledgeRegional", "pledgeDistrict"],
    ]);
    // The named decision comes on top of a full first page of results.
    expect(await pagesOf(search, { ...request, limit: 1 })).toEqual([
      ["pledgeNamed", "pledgeRegional"],
      ["pledgeDistrict"],
    ]);
    const second = await pageOf(search, { ...request, limit: 1, offset: 1 });
    expect(decisionNames(second.hits)).toEqual(["pledgeDistrict"]);
  });

  test("shows a judgment in two languages once, named or named among words", async () => {
    offerFromEngine(["translatedEnglish", "translatedCzech"]);
    for (const query of ["29 Cdo 56/2018", "zástavní právo 29 Cdo 56/2018"]) {
      const page = await pageOf(search, { country: "CZE", query });
      expect(page.hits).toMatchObject([{ caseNumber: "29 Cdo 56/2018" }]);
      expect(page.nextCursor).toBeNull();
    }
  });

  test("finds the decision a docket names when no text holds the words around it", async () => {
    offerFromEngine([]);
    expect(
      await pagesOf(search, {
        country: "CZE",
        query: "vydržení sp. zn. 21Cdo 101/2023",
      }),
    ).toEqual([["supremeJudgment"]]);
  });

  test.each([
    { why: "that nobody holds", query: "29 Cdo 99/2018" },
    {
      why: "that nobody holds, among words",
      query: "zástavní právo 29 Cdo 99/2018",
    },
    {
      why: "whose decision is outside the filters",
      query: "29 Cdo 53/2018",
      dateFrom: "2019-01-01",
    },
  ])(
    "searches the text for a docket $why",
    async ({ why: _why, ...request }) => {
      offerFromEngine(["pledgeDistrict", "pledgeRegional"]);
      expect(
        await pagesOf(search, { ...request, country: "CZE", limit: 1 }),
      ).toEqual([["pledgeRegional"], ["pledgeDistrict"]]);
      const past = await pageOf(search, {
        ...request,
        country: "CZE",
        limit: 1,
        offset: 1,
      });
      expect(decisionNames(past.hits)).toEqual(["pledgeDistrict"]);
    },
  );

  test.each([
    {
      country: "CZE",
      query: "21 Cdo 107/2023",
      withheld: "withheldSupreme",
    },
    {
      country: "CZE",
      query: "ECLI:CZ:NS:2023:21.CDO.107.2023.1",
      withheld: "withheldSupreme",
    },
    { country: "SVK", query: "4Cdo/204/2023", withheld: "slovakWithheld" },
    {
      country: "SVK",
      query: "ECLI:SK:NSSR:2023:4100000204.1",
      withheld: "slovakWithheld",
    },
  ] as const)(
    "shows nothing for $query, which names a withheld decision",
    async ({ country, query, withheld }) => {
      offerFromEngine([withheld]);
      const page = await pageOf(search, { country, query });
      expect(page.hits).toEqual([]);
      expect(page.nextCursor).toBeNull();
    },
  );
});

describe("what the corpus index is asked", () => {
  test.each(CASES)(
    "$name: the filters, newest first, from the start of the list",
    async ({ request, offered, scope }) => {
      const scans = offerFromEngine(offered);
      await pageOf(searchCorpusIndex, request);
      const scopes: unknown = scans.map(scopeOf);
      expect(scopes).toEqual([[...scope]]);
      expect(scans).toMatchObject([
        {
          indexId: request.country === "CZE" ? CZECH_INDEX : SLOVAK_INDEX,
          query: expect.stringContaining(`"${request.query}"`),
          sortBy: "decision_date_ts",
          from: 0,
          size: 300,
        },
      ]);
    },
  );

  test("a type filter names no other type", async () => {
    const scans = offerFromEngine(LIMITATION_CZ);
    await pageOf(searchCorpusIndex, { ...CZECH, decisionType: "rozsudek" });
    const asked = scans.map(({ query }) => query).join("");
    expect(asked).not.toContain('"usnesení"');
    expect(asked).not.toContain('"nález"');
  });

  test("a search by relevance reads the list by score, on every page from its start", async () => {
    const scans = offerFromEngine(LIMITATION_CZ);
    await pagesOf(searchCorpusIndex, {
      country: "CZE",
      query: "promlčení",
      limit: 3,
    });
    expect(
      scans.map(({ sortBy, from, size }) => ({ sortBy, from, size })),
    ).toEqual([
      { sortBy: "_score", from: 0, size: 300 },
      { sortBy: "_score", from: 0, size: 300 },
    ]);
  });
});

/** The five shown decisions that match "úschově" equally well. */
const EQUAL_PAGES = { country: "CZE", query: "úschově", limit: 2 } as const;

describe.each(["relevance", "newest"] as const)(
  "decisions equal under the %s order, over a page boundary",
  (sort) => {
    test("the corpus index: in the order the engine gave them", async () => {
      offerFromEngine([
        "equalC",
        "equalWithheld",
        "equalA",
        "equalE",
        "equalB",
        "equalD",
      ]);
      expect(
        await pagesOf(searchCorpusIndex, { ...EQUAL_PAGES, sort }),
      ).toEqual([["equalC", "equalA"], ["equalE", "equalB"], ["equalD"]]);
    });

    test("Postgres: by id, highest first", async () => {
      expect(await pagesOf(searchPostgres, { ...EQUAL_PAGES, sort })).toEqual([
        ["equalE", "equalD"],
        ["equalC", "equalB"],
        ["equalA"],
      ]);
    });
  },
);

describe("a docket two courts share, newest first", () => {
  const request = {
    country: "CZE",
    query: "8 C 61/2019",
    sort: "newest",
  } as const satisfies Request;

  test("the corpus index: the higher court first all the same, paged by offset alone", async () => {
    const scans = offerFromEngine(LIMITATION_CZ);
    expect(await pagesOf(searchCorpusIndex, request)).toEqual([
      ["sharedRegional", "sharedDistrict"],
    ]);
    const first = await pageOf(searchCorpusIndex, { ...request, limit: 1 });
    expect(first.nextCursor).toBeNull();
    expect(first.total).toEqual({ type: "exact", count: 2 });
    expect(scans).toEqual([]);
  });

  test("Postgres: the newer decision first, paged by cursor as well", async () => {
    expect(await pagesOf(searchPostgres, request)).toEqual([
      ["sharedDistrict", "sharedRegional"],
    ]);
    expect(await pagesOf(searchPostgres, { ...request, limit: 1 })).toEqual([
      ["sharedDistrict"],
      ["sharedRegional"],
    ]);
  });
});

test("Postgres describes what a docket names, and with words around it what the words match", async () => {
  const described = async (request: Omit<Request, "country">) => {
    const page = await pageOf(searchPostgres, {
      country: "CZE",
      facets: ["court"],
      ...request,
    });
    return {
      shown: decisionNames(page.hits),
      total: page.total,
      courts: page.facets?.court
        .flatMap(({ courts }) => courts)
        .map(({ value, count }) => `${value}: ${String(count)}`),
    };
  };
  const shared = {
    total: { type: "exact" as const, count: 2 },
    courts: ["Krajský soud v Brně: 1", "Okresní soud v Kolíně: 1"],
  };
  expect(await described({ query: "8 C 61/2019", limit: 1 })).toEqual({
    shown: ["sharedRegional"],
    ...shared,
  });
  expect(await described({ query: "8 C 61/2019", describeOnly: true })).toEqual(
    { shown: [], ...shared },
  );
  // No text holds the word, so only the pin is shown and nothing is counted.
  expect(await described({ query: "vydržení 29 Cdo 53/2018" })).toEqual({
    shown: ["pledgeNamed"],
    total: { type: "exact", count: 0 },
    courts: [],
  });
});

describe("Postgres itself matches the words", () => {
  test.each(["promlčení", "promlceni", "PROMLČENÍ", "Promlceni"])(
    "%s finds the Czech decisions with or without diacritics",
    async (query) => {
      const page = await pageOf(searchPostgres, { ...CZECH, query });
      expect(decisionNames(page.hits)).toEqual([
        "supremeOrder",
        "supremeJudgment",
        "constitutionalFinding",
        "regionalOrder",
        "regionalJudgment",
      ]);
    },
  );

  test.each(["premlčanie", "premlcanie", "PREMLČANIE"])(
    "%s finds the Slovak decisions with or without diacritics",
    async (query) => {
      const page = await pageOf(searchPostgres, { ...SLOVAK, query });
      expect(decisionNames(page.hits)).toEqual([
        "slovakOrder",
        "slovakJudgment",
        "slovakRegional",
      ]);
    },
  );

  test("the Czech word finds nothing in Slovak decisions, nor the Slovak one in Czech", async () => {
    for (const request of [
      { ...SLOVAK, query: "promlčení" },
      { ...CZECH, query: "premlčanie" },
    ]) {
      expect((await pageOf(searchPostgres, request)).hits).toEqual([]);
    }
  });

  test("counts the decisions it shows, each facet without its own filter", async () => {
    const page = await pageOf(searchPostgres, {
      ...CZECH,
      court: "Nejvyšší soud",
      limit: 1,
      facets: ["court", "year", "decisionType"],
    });
    expect(page.total).toEqual({ type: "exact", count: 2 });
    expect(page.facets).toMatchObject({
      year: [{ value: "2023", count: 2 }],
      decisionType: [
        { value: "judgment", count: 1 },
        { value: "order", count: 1 },
      ],
      source: [],
      language: [],
    });
    expect(
      page.facets?.court
        .flatMap(({ courts }) => courts)
        .map(({ value, count }) => ({ value, count })),
    ).toEqual([
      { value: "Ústavní soud", count: 1 },
      { value: "Nejvyšší soud", count: 2 },
      { value: "Krajský soud v Brně", count: 2 },
    ]);
  });
});
