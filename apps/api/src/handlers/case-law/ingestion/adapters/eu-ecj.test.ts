import { Result } from "better-result";
/* oxlint-disable typescript/promise-function-async -- fetch mock callbacks return Promise.resolve without being async */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import { PublisherRateLimitRefusalError } from "@stll/case-law-adapters/retry";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  listingIdentityKey,
  parseListingIdentityKey,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import { createTestClock } from "@stll/test-kit";

import {
  buildListingQuery,
  celexToCaseNumber,
  ECJ_DECISION_PATTERN,
  ECJ_TOTAL_COUNT_QUERY,
  ecjCaseNumber,
  ecjJoinedCaseNumbers,
  ecjListingIdentity,
  euEcjAdapter as ecjAdapter,
  readDecisionsByCelex,
  SPARQL_LIMIT,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { tipWindowSlices } from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import { requireReconciliation } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { SHELL_STEM } from "../parsers/__fixtures__/eu-ecj/corpus";
import sparqlFixture from "./__fixtures__/eu-ecj-sparql.json";
import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
} from "./publisher-request-gate";

registerSharedPublisherGate();

const testFetchState = createTestFetch();
beforeEach(resetPublisherGateFixtures);

const fulltextHtml = await Bun.file(
  new URL("__fixtures__/eu-ecj-fulltext-en.html", import.meta.url),
).text();

const CELLAR_RESOURCE_PREFIX = "http://publications.europa.eu/resource/cellar/";
const EN_MANIFESTATION_ID = "5980acd6-b5e4-11ee-b164-01aa75ed71a1.0011.05";
const FR_MANIFESTATION_ID = "5980acd6-b5e4-11ee-b164-01aa75ed71a1.0012.05";
const DE_MANIFESTATION_ID = "5980acd6-b5e4-11ee-b164-01aa75ed71a1.0013.05";

describe("publisher rate-limit halt (rule 13)", () => {
  afterEach(() => {
    testFetchState.restore();
  });
  test("a 429 spends one request and leaves the page cursor untouched", async () => {
    let requests = 0;
    testFetchState.set(
      asFetchMock(
        mock(async () => {
          requests += 1;
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "3" },
          });
        }),
      ),
    );
    const cursor = "2024-01-18";
    const result = await ecjAdapter.fetchPage(cursor, {});
    expect(Result.isError(result)).toBe(true);
    if (!Result.isError(result)) {
      throw new TypeError("Expected publisher refusal");
    }
    expect(result.error).toBeInstanceOf(PublisherRateLimitRefusalError);
    expect(result.error).toMatchObject({
      cursor,
      httpStatus: 429,
      publisherKey: "cellar-eu",
    });
    expect(requests).toBe(1);
  });
});

type SparqlFixtureBinding = (typeof sparqlFixture.results.bindings)[number];

type WithManifestationOptions = {
  cellarLanguage: string;
  manifestationId: string;
};

const withManifestation = (
  binding: SparqlFixtureBinding,
  { cellarLanguage, manifestationId }: WithManifestationOptions,
) => ({
  ...binding,
  language: {
    type: "uri",
    value: `http://publications.europa.eu/resource/authority/language/${cellarLanguage}`,
  },
  manifestation: {
    type: "uri",
    value: `${CELLAR_RESOURCE_PREFIX}${manifestationId}`,
  },
});

const firstFixtureBinding = sparqlFixture.results.bindings.at(0);
const secondFixtureBinding = sparqlFixture.results.bindings.at(1);
if (!firstFixtureBinding || !secondFixtureBinding) {
  throw new TypeError("Expected at least two CJEU SPARQL fixture bindings");
}

const enBinding = withManifestation(firstFixtureBinding, {
  cellarLanguage: "ENG",
  manifestationId: EN_MANIFESTATION_ID,
});
const frBinding = withManifestation(firstFixtureBinding, {
  cellarLanguage: "FRA",
  manifestationId: FR_MANIFESTATION_ID,
});
const deBinding = withManifestation(firstFixtureBinding, {
  cellarLanguage: "DEU",
  manifestationId: DE_MANIFESTATION_ID,
});

// -- the case number the publisher states --

describe("ecjCaseNumber", () => {
  test.each([
    // Before 1989 the Court of Justice numbered cases without a letter.
    { celex: "61978CJ0120", statements: ["Case 120/78."], expected: "120/78" },
    { celex: "61955CJ0008", statements: ["Case 8-55."], expected: "8/55" },
    { celex: "61987CJ0302", statements: ["Věc 302/87."], expected: "302/87" },
    // Joined cases of one year print the year once.
    {
      celex: "61983CJ0172",
      statements: ["Joined cases 172 and 226/83."],
      expected: "172/83",
    },
    // A case still pending in 1989 took the letter.
    {
      celex: "61988CJ0070",
      statements: ["Case C-70/88."],
      expected: "C-70/88",
    },
    {
      celex: "61990CJ0006",
      statements: ["Joined Cases C-6/90 and C-9/90."],
      expected: "C-6/90",
    },
    { celex: "62022CJ0128", statements: ["C-128/22"], expected: "C-128/22" },
    { celex: "62005FJ0001", statements: ["Case F-1/05."], expected: "F-1/05" },
  ])("$statements → $expected", ({ celex, statements, expected }) => {
    expect(ecjCaseNumber(celex, statements)).toBe(expected);
  });

  test("reads the docket the CELEX names, not another one beside it", () => {
    // A joined case's second docket is not this document's.
    expect(
      ecjCaseNumber("61990CJ0009", ["Joined Cases C-6/90 and C-9/90."]),
    ).toBe("C-9/90");
    expect(ecjCaseNumber("61978CJ0120", ["Case 121/78."])).toBe("C-120/78");
  });

  test("keeps the CELEX reading when the publisher states no docket", () => {
    expect(ecjCaseNumber("62024CJ0436", [])).toBe("C-436/24");
  });
});

describe("ecjJoinedCaseNumbers", () => {
  test.each([
    {
      caseNumber: "C-615/20",
      statements: ["Joined Cases C-615/20 and C-671/20."],
      expected: ["C-671/20"],
    },
    // The publisher's other languages, dashes and spacing.
    {
      caseNumber: "C-615/20",
      statements: ["Sujungtos bylos C‑615/20 ir C‑671/20."],
      expected: ["C-671/20"],
    },
    {
      caseNumber: "T-371/94",
      statements: ["T-371/94, T-394/94", "Joined cases T-371/94 and T-394/94."],
      expected: ["T-394/94"],
    },
    // Before 1989, and a span whose inner cases are not printed.
    {
      caseNumber: "7/56",
      statements: ["Joined cases 7/56, 3/57 to 7/57."],
      expected: ["3/57", "7/57"],
    },
    { caseNumber: "C-128/22", statements: ["Case C-128/22."], expected: [] },
    { caseNumber: "C-128/22", statements: [], expected: [] },
    // Another decision's statement, and the case an appeal was brought against.
    {
      caseNumber: "C-128/22",
      statements: ["Joined Cases C-6/90 and C-9/90."],
      expected: [],
    },
    {
      caseNumber: "C-185/95",
      statements: ["Case C-185/95 P, on appeal from T-145/89."],
      expected: [],
    },
  ])(
    "$caseNumber in $statements → $expected",
    ({ caseNumber, statements, expected }) => {
      expect(ecjJoinedCaseNumbers(caseNumber, statements)).toEqual(expected);
    },
  );

  // The publisher's own wording of one joined judgment, in its languages.
  test.each([
    "Joined Cases C-615/20 and C-671/20",
    "Verbundene Rechtssachen C-615/20 und C-671/20",
    "Spojené věci C-615/20 a C-671/20",
    "C-615/20. és C-671/20. sz. egyesített ügyek",
    "Sprawy połączone C-615/20 i C-671/20",
    "Συνεκδικασθείσες υποθέσεις C-615/20 και C-671/20",
    "Съединени дела C-615/20 и C-671/20",
    "Cauze conexate C-615/20 și C-671/20",
    "Kawżi magħquda C-615/20 u C-671/20",
    "Joined Cases C‑615/20 P, C‑671/20 P-RENV",
    "Joined cases C-615/20 P(R) and C-671/20 P(R).",
    "Joined Cases C-615/20 P (R) and C-671/20 P (R)",
    "Cauzele C‑615/20 P‑DEP-C‑671/20 P‑DEP",
    "C-615/20. P. és C-671/20. P. sz. egyesített ügyek",
    "Cauzele conexate C-615/20 P-C-671/20 P",
    "Cauze conexate C-615/20 până la C-671/20",
    "Gevoegde zaken C-615/20 tot en met C-671/20",
    "Joined Cases C-615/20, and C-671/20",
    "Joined Cases C‑615/20 P‑R and C‑671/20 P‑R",
  ])("%s", (statement) => {
    expect(ecjJoinedCaseNumbers("C-615/20", [statement])).toEqual(["C-671/20"]);
  });

  test("reads every case of a list with procedure letters", () => {
    expect(
      ecjJoinedCaseNumbers("C-584/10", [
        "Joined Cases C‑584/10 P, C‑593/10 P and C‑595/10 P",
      ]),
    ).toEqual(["C-593/10", "C-595/10"]);
  });

  test.each([
    ["7/56", "Case 7/56 (1957-07-12)"],
    ["7/56", "Case 7/56, 12-07-57"],
    ["7/56", "Case 7/56 (no. 12345/57)"],
    ["1/17", "Opinion 1/17 of 30/04/19"],
    ["1/17", "Opinion 1/17 (Directive 95/46)"],
    ["C-12/20", "Case C-12/20 (EEC-1/90)"],
    ["T-123/20", "Case T-123/20, formerly T-45/19."],
    ["C-185/95", "Case C-185/95 P, related to C-100/95."],
    ["C-185/95", "Case C-185/95 P against C-100/95."],
    ["T-123/20", "Case T-123/20 formerly T-45/19."],
    ["7/56", "Case 7/56 of 12/07"],
    ["7/56", "Case 7/56, 1956-57"],
    ["7/56", "Chamber 2, 7/56"],
    ["7/56", "12 July 7/56"],
    // The list speaks of the case it opens with.
    ["C-9/90", "Joined Cases C-6/90 and C-9/90"],
  ])("%s has no joined case in: %s", (caseNumber, statement) => {
    expect(ecjJoinedCaseNumbers(caseNumber, [statement])).toEqual([]);
  });

  test.each([
    ["172/83", "Joined cases 172 and 226/83.", ["226/83"]],
    ["8/66", "Joined cases 8 to 11-66.", ["11/66"]],
    [
      "211/83",
      "Joined cases 211 and 212/83, 77 and 78/84.",
      ["212/83", "77/84", "78/84"],
    ],
    ["7/56", "Case 7/56 of 12 July", []],
  ])("%s in %s, a year printed once", (caseNumber, statement, expected) => {
    expect(ecjJoinedCaseNumbers(caseNumber, [statement])).toEqual(expected);
  });

  // A reading that tried every split of these would never end.
  test.each([
    "11-",
    "11/12-",
    "11-12, ",
    "11 - ",
    "C-1/20-",
    "C-1/20 P-",
    "1. P. ",
    "1 a ",
  ])("a long run of %p that is no list gives nothing", (piece) => {
    expect(
      ecjJoinedCaseNumbers("11/12", [`${piece.repeat(5000)}11 9 x 9`]),
    ).toEqual([]);
  });

  test("a long text that is no list gives nothing", () => {
    const text = `${"T-1/16 P and ".repeat(20_000)}(12.3.2016)`;
    expect(ecjJoinedCaseNumbers("T-1/16", [text])).toEqual([]);
  });

  test("stays within what a decision can store", () => {
    const list = Array.from(
      { length: 600 },
      (_, index) => `T-${String(index + 1)}/16`,
    ).join(", ");
    expect(ecjJoinedCaseNumbers("T-1/16", [list])).toHaveLength(510);
  });
});

// -- celexToCaseNumber --

describe("celexToCaseNumber", () => {
  test("CJ prefix → C-number/year", () => {
    expect(celexToCaseNumber("62024CJ0436")).toBe("C-436/24");
  });

  test("TJ prefix → T-number/year", () => {
    expect(celexToCaseNumber("62023TJ0201")).toBe("T-201/23");
  });

  test("CC prefix → C-number/year", () => {
    expect(celexToCaseNumber("62023CC0100")).toBe("C-100/23");
  });

  test("CO prefix → C-number/year (order)", () => {
    expect(celexToCaseNumber("62024CO0050")).toBe("C-50/24");
  });

  test("TO prefix → T-number/year", () => {
    expect(celexToCaseNumber("62024TO0012")).toBe("T-12/24");
  });

  test("FJ prefix → F-number/year (Civil Service Tribunal)", () => {
    expect(celexToCaseNumber("62009FJ0100")).toBe("F-100/09");
  });

  test("every document form maps to its court's register", () => {
    // Civil Service Tribunal orders, a corrected one included.
    expect(celexToCaseNumber("62013FO0060")).toBe("F-60/13");
    expect(celexToCaseNumber("62014FO0049(01)")).toBe("F-49/14");
    // General Court third-party proceedings; Court of Justice seizure
    // orders, opinions on agreements and rulings.
    expect(celexToCaseNumber("62019TT0012")).toBe("T-12/19");
    expect(celexToCaseNumber("62020CS0003")).toBe("C-3/20");
    expect(celexToCaseNumber("62019CV0001")).toBe("C-1/19");
    expect(celexToCaseNumber("62015CX0002")).toBe("C-2/15");
  });

  test("a case number longer than the register's four digits is no CELEX", () => {
    expect(celexToCaseNumber("62013FO00601")).toBe("62013FO00601");
  });

  test("strips leading zeros from case number", () => {
    expect(celexToCaseNumber("62024CJ0007")).toBe("C-7/24");
  });

  test("returns raw celex for unrecognised format", () => {
    expect(celexToCaseNumber("32024R0001")).toBe("32024R0001");
    expect(celexToCaseNumber("invalid")).toBe("invalid");
  });
});

// -- fetchPage snapshot --

/**
 * Budget for a test that parses the fixture judgment. One parse runs for
 * seconds, close enough to the 5s default that such a test fails on load
 * rather than on a defect when the runner schedules another parse-heavy file
 * beside this one. A real hang still ends the run.
 */
const PARSE_TEST_TIMEOUT = { timeout: 30_000 } as const;

describe("euEcjAdapter.fetchPage", () => {
  const originalSleep = Bun.sleep;

  beforeEach(() => {
    Bun.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    testFetchState.restore();
    Bun.sleep = originalSleep;
  });

  test("a manifestation transport refusal records the document and advances the crawl", async () => {
    let documentRequests = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("sparql")) {
          return Response.json({ results: { bindings: [enBinding] } });
        }
        documentRequests += 1;
        return new Response(null, { status: 403 });
      }),
    );

    const page = (await ecjAdapter.fetchPage("2024-01-18", {})).unwrap();
    expect(documentRequests).toBe(1);
    expect(page.decisions).toEqual([]);
    expect(page.unreadItems).toMatchObject([
      {
        listing: { sourceDocumentId: "62021CJ0128:en", isListingOnly: true },
        outcome: { type: "refused", status: 403, scope: "document" },
      },
    ]);
    expect(page.nextCursor).toBe("2024-01-19");
  });

  test.each([400, 401, 403, 408, 429, 500])(
    "a branch notice HTTP %s keeps its own read outcome",
    async (status) => {
      const requestStartedAt = createTestClock().now();
      let noticeRequests = 0;
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes("sparql")) {
              return Response.json({ results: { bindings: [enBinding] } });
            }
            if (
              new Headers(init?.headers).get("Accept") ===
              "application/xml; notice=branch"
            ) {
              noticeRequests += 1;
              return new Response("refused", {
                status,
                ...([401, 403, 429].includes(status)
                  ? { headers: { "Retry-After": "60" } }
                  : {}),
              });
            }
            expect(url).toContain("publications.europa.eu/resource/cellar/");
            return new Response(fulltextHtml, {
              headers: { "Content-Type": "text/html" },
            });
          },
        ),
      );

      const result = await ecjAdapter.fetchPage("2024-01-18", {});
      expect(noticeRequests).toBeGreaterThanOrEqual(1);
      if (status === 429) {
        expect(result.isErr() && result.error).toMatchObject({
          stopKind: "publisher_refusal",
          httpStatus: status,
          cursor: "2024-01-18",
        });
        expect(noticeRequests).toBe(1);
        expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThanOrEqual(
          requestStartedAt + 60_000,
        );
        return;
      }
      if (status === 400 || status === 401 || status === 403) {
        expect(result.isOk()).toBe(true);
        if (!result.isOk()) {
          throw new TypeError("Expected a completed page after notice refusal");
        }
        expect(noticeRequests).toBe(1);
        expect(result.value.decisions).toHaveLength(1);
        expect(result.value.nextCursor).toBe("2024-01-19");
        const decision = result.value.decisions.at(0);
        expect(decision?.judges).toBeUndefined();
        if (status === 401 || status === 403) {
          expect(decision?.observationDetail).toBe("secondary-pending");
          expect(decision?.metadata["readOutcome"]).toMatchObject({
            type: "unavailable",
            scope: "part",
            cause: { kind: "status", status },
          });
          expect(
            await readPublisherCooldown("cellar-eu"),
          ).toBeGreaterThanOrEqual(requestStartedAt + 60_000);
        }
        return;
      }
      // A retryable failure is the variant's, carried as unread: the pipeline
      // holds the page on it for a bounded number of cycles.
      expect(result.isOk()).toBe(true);
      if (!result.isOk()) {
        throw new TypeError("Expected the variant carried as unread");
      }
      expect(result.value.decisions).toHaveLength(0);
      expect(result.value.unreadItems?.map(({ outcome }) => outcome)).toEqual([
        { type: "unavailable", cause: { kind: "status", status } },
      ]);
      expect(result.value.nextCursor).toBe(
        `2024-01-18:${enBinding.celex.value}:ENG`,
      );
    },
  );

  test(
    "parses SPARQL + HTML into multi-lang decisions",
    async () => {
      const secondDecision = withManifestation(
        {
          ...secondFixtureBinding,
          type: {
            type: "uri",
            value: "http://publications.europa.eu/ontology/cdm#order_cjeu",
          },
        },
        {
          cellarLanguage: "ENG",
          manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0001.05",
        },
      );
      const duplicateEnBinding = withManifestation(firstFixtureBinding, {
        cellarLanguage: "ENG",
        manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0002.05",
      });
      const bindings = [
        enBinding,
        duplicateEnBinding,
        frBinding,
        secondDecision,
      ];
      testFetchState.set(
        asFetchMock(
          mock((url: string) => {
            const urlStr = url;

            if (urlStr.includes("sparql")) {
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    results: { bindings },
                  }),
                  {
                    status: 200,
                    headers: {
                      "Content-Type": "application/sparql-results+json",
                    },
                  },
                ),
              );
            }

            if (urlStr.includes("publications.europa.eu/resource/cellar/")) {
              return Promise.resolve(
                new Response(fulltextHtml, {
                  status: 200,
                  headers: {
                    "Content-Type": "text/html",
                  },
                }),
              );
            }

            return Promise.resolve(new Response("Not found", { status: 404 }));
          }),
        ),
      );

      const { euEcjAdapter } =
        await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

      const result = await euEcjAdapter.fetchPage("2024-01-18", {});

      if (!Result.isOk(result)) {
        throw new TypeError("Expected Ok result");
      }
      const page = result.value;

      expect(page.decisions).toHaveLength(3);
      expect(page.nextCursor).toBe("2024-01-19");

      // Verify the two discovered manifestations for C-128/21.
      const langs = page.decisions
        .filter((d) => d.caseNumber === "C-128/21")
        .map((d) => d.language)
        .toSorted();
      expect(langs).toEqual(["en", "fr"]);

      const first = page.decisions[0];
      if (!first) {
        throw new Error("No decisions");
      }
      expect(first.caseNumber === "C-128/21").toBe(true);
      expect(first.ecli === "ECLI:EU:C:2024:49").toBe(true);
      expect(first.court === "Court of Justice").toBe(true);
      expect(first.language).toBe("en");
      expect(first.decisionDate).toBe("2024-01-18");
      expect(first.decisionType === "judgment").toBe(true);
      expect(first.documentUrl).toBe(
        `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
      );
      expect(first.sourceUrl).toBe(
        "https://eur-lex.europa.eu/legal-content/EN/ALL/?uri=CELEX:62021CJ0128",
      );
      expect(first.sourceDocumentId).toBe("62021CJ0128:en");
      // The hint the pipeline re-keys an existing null-id row by: it must be
      // the URL that row carries, which is this result's own `sourceUrl`.
      expect(first.legacySourceUrls).toEqual([first.sourceUrl ?? ""]);
      expect(first.metadata).toMatchObject({
        celex: "62021CJ0128",
        ecli: "ECLI:EU:C:2024:49",
        decisionDate: "2024-01-18",
        decisionType: "judgment",
      });
      expect(first.fulltext?.length).toBeGreaterThan(100);
      expect(first.rawHash).toHaveLength(64);
      expect(page.decisions[2]?.decisionType === "order").toBe(true);

      // Every response fetched for the variant is kept under its own name, so
      // a parser change can be replayed without re-crawling and a reader of
      // the stored row can tell which payload it is holding. The XHTML is
      // still verbatim: the envelope carries it as a JSON string, which keeps
      // the non-breaking spaces the keyword chain is separated by.
      const parts = decodeSourceRawEnvelope(first.sourceRaw ?? "");
      expect(parts?.["document"]).toBe(fulltextHtml);
      expect(JSON.parse(parts?.["listing"] ?? "null")).toEqual(enBinding);
      expect(first.sourceRawBytes).toBeUndefined();
      expect(first.sourceRawContentType).toBe(SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
      expect(hasUsableAst(first.documentAst)).toBe(true);
      expect(first.sections?.length).toBeGreaterThan(1);
    },
    PARSE_TEST_TIMEOUT,
  );

  test("handles SPARQL error", async () => {
    testFetchState.set(
      asFetchMock(
        mock(() =>
          Promise.resolve(new Response("Server error", { status: 500 })),
        ),
      ),
    );

    const { euEcjAdapter } =
      await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

    const result = await euEcjAdapter.fetchPage("2024-01-18", {});

    if (!Result.isError(result)) {
      throw new TypeError("Expected Err result");
    }
    expect(result.error.message).toContain("SPARQL error: 500");
  });

  test("handles empty results", async () => {
    testFetchState.set(
      asFetchMock(
        mock(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                results: { bindings: [] },
              }),
              { status: 200 },
            ),
          ),
        ),
      ),
    );

    const { euEcjAdapter } =
      await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

    const result = await euEcjAdapter.fetchPage("2024-01-18", {});

    if (!Result.isOk(result)) {
      throw new TypeError("Expected Ok result");
    }
    const page = result.value;
    expect(page.decisions).toHaveLength(0);
    expect(page.nextCursor).toBe("2024-01-19");
  });

  test(
    "skips languages without fulltext",
    async () => {
      testFetchState.set(
        asFetchMock(
          mock((url: string) => {
            const urlStr = url;

            if (urlStr.includes("sparql")) {
              const fixture = {
                results: {
                  bindings: [enBinding, frBinding, deBinding],
                },
              };
              return Promise.resolve(
                new Response(JSON.stringify(fixture), {
                  status: 200,
                }),
              );
            }

            // Only the EN and FR Cellar manifestations return fulltext.
            if (
              urlStr.includes(EN_MANIFESTATION_ID) ||
              urlStr.includes(FR_MANIFESTATION_ID)
            ) {
              return Promise.resolve(
                new Response(fulltextHtml, {
                  status: 200,
                  headers: { "Content-Type": "text/html" },
                }),
              );
            }

            return Promise.resolve(new Response("Not found", { status: 404 }));
          }),
        ),
      );

      const { euEcjAdapter } =
        await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

      const result = await euEcjAdapter.fetchPage("2024-01-18", {});

      if (!Result.isOk(result)) {
        throw new TypeError("Expected Ok result");
      }
      const page = result.value;

      // Only EN and FR variants
      expect(page.decisions).toHaveLength(2);
      const langs = page.decisions.map((d) => d.language).toSorted();
      expect(langs).toEqual(["en", "fr"]);
    },
    PARSE_TEST_TIMEOUT,
  );

  test("no decisions when all languages 404", async () => {
    testFetchState.set(
      asFetchMock(
        mock((url: string) => {
          const urlStr = url;

          if (urlStr.includes("sparql")) {
            const fixture = {
              results: {
                bindings: [enBinding],
              },
            };
            return Promise.resolve(
              new Response(JSON.stringify(fixture), {
                status: 200,
              }),
            );
          }

          return Promise.resolve(new Response("Not found", { status: 404 }));
        }),
      ),
    );

    const { euEcjAdapter } =
      await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

    const result = await euEcjAdapter.fetchPage("2024-01-18", {});

    if (!Result.isOk(result)) {
      throw new TypeError("Expected Ok result");
    }
    const page = result.value;
    expect(page.decisions).toHaveLength(0);
  });

  test("language appears in URLs", async () => {
    testFetchState.set(
      asFetchMock(
        mock((url: string) => {
          const urlStr = url;

          if (urlStr.includes("sparql")) {
            const fixture = {
              results: {
                bindings: [enBinding],
              },
            };
            return Promise.resolve(
              new Response(JSON.stringify(fixture), {
                status: 200,
              }),
            );
          }

          if (urlStr.includes(EN_MANIFESTATION_ID)) {
            return Promise.resolve(
              new Response(fulltextHtml, {
                status: 200,
                headers: { "Content-Type": "text/html" },
              }),
            );
          }

          return Promise.resolve(new Response("Not found", { status: 404 }));
        }),
      ),
    );

    const { euEcjAdapter } =
      await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");

    const result = await euEcjAdapter.fetchPage("2024-01-18", {});

    if (!Result.isOk(result)) {
      throw new TypeError("Expected Ok result");
    }
    const d = result.value.decisions[0];
    if (!d) {
      throw new Error("No decisions");
    }
    expect(d.language).toBe("en");
    expect(d.sourceUrl).toContain("/EN/");
    expect(d.documentUrl).toBe(
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
    );
  });

  test("rejects a manifestation URL outside the Cellar origin", async () => {
    let externalFetches = 0;
    testFetchState.set(
      asFetchMock(
        mock((url: string) => {
          if (url.includes("sparql")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  results: {
                    bindings: [
                      {
                        ...enBinding,
                        manifestation: {
                          type: "uri",
                          value: "https://attacker.example/document",
                        },
                      },
                    ],
                  },
                }),
                { status: 200 },
              ),
            );
          }
          externalFetches += 1;
          return Promise.resolve(new Response(fulltextHtml, { status: 200 }));
        }),
      ),
    );

    const { euEcjAdapter } =
      await import("@/api/handlers/case-law/ingestion/adapters/eu-ecj");
    const result = await euEcjAdapter.fetchPage("2024-01-18", {});

    if (!Result.isOk(result)) {
      throw new TypeError("Expected Ok result");
    }
    expect(result.value.decisions).toHaveLength(0);
    expect(externalFetches).toBe(0);
  });
});

// -- Reconciliation --

/**
 * What the standing reconciliation loop drives this source through. Read once
 * here so every test below exercises the capability the adapter actually
 * publishes, not a copy of it.
 */
const reconciliation = requireReconciliation(ecjAdapter);

/**
 * bun-types declares `.rejects.toThrow` as void, so awaiting it trips
 * type-aware lint; capture the rejection explicitly instead.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await Promise.allSettled([promise]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

const rejectionMessage = (rejection: unknown): string =>
  rejection instanceof Error ? rejection.message : "";

const LANGUAGE_PREFIX =
  "http://publications.europa.eu/resource/authority/language/";

/** The key the engine's held-lookup builds for a stored row: the publisher
 * identity the ingest wrote, exactly the column the decision identity index
 * is keyed on. */
const storedIdentityKey = (decision: {
  sourceDocumentId?: string | undefined;
}): string | null =>
  listingIdentityKey({
    type: "document",
    sourceDocumentId: decision.sourceDocumentId ?? "",
  });

/**
 * Enough text for the adapter to accept the response as a document, and
 * the converter's own class on it, which is what marks a response as one.
 * These tests are about which variant is keyed, listed and built, so they
 * stay off the parser's own fixture: parsing a real judgment for each of
 * them costs seconds and proves nothing they assert.
 */
const shortDocumentHtml = `<html><body><p class="coj-normal">${"Judgment of the Court. ".repeat(
  20,
)}</p></body></html>`;

type SparqlMockOptions = {
  bindings: readonly unknown[];
  /** Manifestation ids Cellar serves a document for. */
  served?: readonly string[];
  /** Branch notice served for the work; absent means the Office serves none. */
  notice?: string;
};

const requestUrl = (input: string | URL | Request): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

/** Queries the mock was asked, so a test can assert the range it listed. */
/**
 * The branch notice is addressed by CELEX, every other Cellar request by the
 * manifestation's own id. Told apart here so a test about which addresses a
 * manifestation was looked for at states exactly that, rather than counting
 * the notice request each build also makes.
 */
const isNoticeRequest = (url: string): boolean =>
  url.includes("/resource/celex/");

type NoticeRequest = { url: string; language: string | undefined };

const installSparqlMock = ({
  bindings,
  served = [],
  notice,
}: SparqlMockOptions): {
  queries: string[];
  documentFetches: string[];
  noticeRequests: NoticeRequest[];
} => {
  const queries: string[] = [];
  const documentFetches: string[] = [];
  const noticeRequests: NoticeRequest[] = [];
  testFetchState.set(
    asFetchMock(
      mock((input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.includes("sparql")) {
          const body = typeof init?.body === "string" ? init.body : "";
          queries.push(new URLSearchParams(body).get("query") ?? "");
          return Promise.resolve(
            new Response(JSON.stringify({ results: { bindings } }), {
              status: 200,
            }),
          );
        }
        if (isNoticeRequest(url)) {
          noticeRequests.push({
            url,
            language:
              new Headers(init?.headers).get("accept-language") ?? undefined,
          });
          return Promise.resolve(
            notice === undefined
              ? new Response("Not found", { status: 404 })
              : new Response(notice, {
                  status: 200,
                  headers: { "Content-Type": "application/xml;notice=branch" },
                }),
          );
        }
        documentFetches.push(url);
        return served.some((id) => url.includes(id))
          ? Promise.resolve(
              new Response(shortDocumentHtml, {
                status: 200,
                headers: { "Content-Type": "text/html" },
              }),
            )
          : Promise.resolve(new Response("Not found", { status: 404 }));
      }),
    ),
  );
  return { queries, documentFetches, noticeRequests };
};

const variantDecisions = async (walk: "crawl" | "celex" | "reconciliation") => {
  switch (walk) {
    case "crawl":
      return (await ecjAdapter.fetchPage("2024-01-18", {})).unwrap().decisions;
    case "celex":
      return await readDecisionsByCelex({
        publisherGate: getPublisherRequestGate(),
        celexNumbers: [enBinding.celex.value],
        signal: new AbortController().signal,
      });
    case "reconciliation":
      break;
    default:
      walk satisfies never;
  }
  const outcome = await reconciliation.buildDecision({
    celex: enBinding.celex.value,
    language: "EN",
  });
  if (outcome.type !== "built") {
    throw new TypeError(`Expected built, got ${outcome.type}`);
  }
  return [outcome.decision];
};

describe("language variant completion", () => {
  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s counts a kept-whole keyword chain only on the manifestation it keeps",
    async (walk) => {
      const rejectedId = "5f978357-b5e4-11ee-b164-01aa75ed71a1.0005.05";
      const rejectedBinding = withManifestation(
        {
          ...firstFixtureBinding,
          ecli: {
            ...firstFixtureBinding.ecli,
            value: String.raw`{\rtf1 ECLI:EU:C:}`,
          },
        },
        { cellarLanguage: "ENG", manifestationId: rejectedId },
      );
      installSparqlMock({
        bindings: [rejectedBinding, enBinding],
        served: [EN_MANIFESTATION_ID],
      });
      // The passed-over manifestation states a chain that stays whole.
      const keptWholeHtml = shortDocumentHtml.replace(
        "<body>",
        '<body><p class="coj-index">(Privacy Shield ‑ ja Safe Harbour ‑järjestely)</p>',
      );
      const servedFetch = globalThis.fetch;
      testFetchState.set(
        asFetchMock((input, init) =>
          requestUrl(input).endsWith(rejectedId)
            ? Promise.resolve(
                new Response(keptWholeHtml, {
                  headers: { "Content-Type": "text/html" },
                }),
              )
            : servedFetch(input, init),
        ),
      );
      const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
      const decisions = await variantDecisions(walk);
      expect(
        decisions.map(({ plainTextOutcome }) => plainTextOutcome.type),
      ).toEqual(["accepted"]);
      expect(
        warn.mock.calls.filter(
          ([message]) =>
            message === "case_law.ingestion.keyword_chain_kept_whole",
        ),
      ).toEqual([]);
    },
  );

  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s returns only the accepted manifestation after a rejection",
    async (walk) => {
      const rejectedId = "5f978357-b5e4-11ee-b164-01aa75ed71a1.0005.05";
      const duplicateId = "5f978357-b5e4-11ee-b164-01aa75ed71a1.0006.05";
      const rejectedBinding = withManifestation(
        {
          ...firstFixtureBinding,
          ecli: {
            ...firstFixtureBinding.ecli,
            value: String.raw`{\rtf1 ECLI:EU:C:}`,
          },
        },
        { cellarLanguage: "ENG", manifestationId: rejectedId },
      );
      const duplicateBinding = withManifestation(firstFixtureBinding, {
        cellarLanguage: "ENG",
        manifestationId: duplicateId,
      });
      const { documentFetches } = installSparqlMock({
        bindings: [rejectedBinding, enBinding, duplicateBinding],
        served: [EN_MANIFESTATION_ID, duplicateId],
      });
      const servedFetch = globalThis.fetch;
      testFetchState.set(
        asFetchMock((input, init) => {
          const url = requestUrl(input);
          if (url.endsWith(rejectedId)) {
            documentFetches.push(url);
            return Promise.resolve(
              new Response(shortDocumentHtml, {
                headers: { "Content-Type": "text/html" },
              }),
            );
          }
          return servedFetch(input, init);
        }),
      );
      const decisions = await variantDecisions(walk);
      expect(
        decisions.map(({ plainTextOutcome }) => plainTextOutcome.type),
      ).toEqual(["accepted"]);
      expect(decisions.map(({ sourceDocumentId }) => sourceDocumentId)).toEqual(
        [`${enBinding.celex.value}:en`],
      );
      expect(decisions.at(0)?.documentUrl).toContain(EN_MANIFESTATION_ID);
      expect(documentFetches).toEqual([
        `https://publications.europa.eu/resource/cellar/${rejectedId}`,
        `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
      ]);
    },
  );
  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s returns only the last typed failure when every manifestation is rejected",
    async (walk) => {
      const lastId = "5f978357-b5e4-11ee-b164-01aa75ed71a1.0006.05";
      const rejectedBinding = {
        ...enBinding,
        ecli: {
          ...enBinding.ecli,
          value: String.raw`{\rtf1 ECLI:EU:C:}`,
        },
      };
      const lastBinding = withManifestation(rejectedBinding, {
        cellarLanguage: "ENG",
        manifestationId: lastId,
      });
      const { documentFetches } = installSparqlMock({
        bindings: [rejectedBinding, lastBinding],
        served: [EN_MANIFESTATION_ID, lastId],
      });
      const decisions = await variantDecisions(walk);
      expect(decisions).toHaveLength(1);
      expect(decisions.at(0)?.plainTextOutcome).toMatchObject({
        type: "item_build_failed",
        error: expect.any(Error),
      });
      expect(decisions.at(0)?.sourceDocumentId).toBe(
        `${enBinding.celex.value}:en`,
      );
      expect(decisions.at(0)?.documentUrl).toContain(lastId);
      expect(documentFetches).toEqual([
        `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
        `https://publications.europa.eu/resource/cellar/${lastId}`,
      ]);
    },
  );
});

describe("translations published as the Court's HTML", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  const HTML_MANIFESTATION_ID = "5980acd6-b5e4-11ee-b164-01aa75ed71a1.0011.01";
  const typed = <T extends object>(binding: T, type: string) => ({
    ...binding,
    manifestationType: { type: "literal", value: type },
  });

  test("the listing asks for every document manifestation type", () => {
    // The Office publishes a translation as the Court's HTML first and
    // converts it to XHTML later, if ever; a listing limited to XHTML holds a
    // decision in the few languages already converted and no others.
    const listing = buildListingQuery({
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
    });
    expect(ECJ_DECISION_PATTERN).toContain('IN ("xhtml", "html")');
    expect(listing).toContain("?manifestationType\nWHERE");
    expect(ECJ_TOTAL_COUNT_QUERY).toContain(ECJ_DECISION_PATTERN);
  });

  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s stores a variant listed only as HTML",
    async (walk) => {
      const { documentFetches } = installSparqlMock({
        bindings: [
          typed(
            withManifestation(firstFixtureBinding, {
              cellarLanguage: "ENG",
              manifestationId: HTML_MANIFESTATION_ID,
            }),
            "html",
          ),
        ],
        served: [HTML_MANIFESTATION_ID],
      });
      const decisions = await variantDecisions(walk);

      expect(
        decisions.map(({ plainTextOutcome }) => plainTextOutcome.type),
      ).toEqual(["accepted"]);
      expect(decisions.map(({ sourceDocumentId }) => sourceDocumentId)).toEqual(
        [`${enBinding.celex.value}:en`],
      );
      expect(decisions.at(0)?.metadata).toMatchObject({
        manifestationType: "html",
      });
      expect(documentFetches.at(0)).toContain(HTML_MANIFESTATION_ID);
    },
  );

  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s reads a variant listed in both types from its XHTML",
    async (walk) => {
      // Listed HTML first, as the endpoint may order them: the preference,
      // not the listing order, decides which manifestation is read.
      const { documentFetches } = installSparqlMock({
        bindings: [
          typed(
            withManifestation(firstFixtureBinding, {
              cellarLanguage: "ENG",
              manifestationId: HTML_MANIFESTATION_ID,
            }),
            "html",
          ),
          typed(enBinding, "xhtml"),
        ],
        served: [HTML_MANIFESTATION_ID, EN_MANIFESTATION_ID],
      });
      const decisions = await variantDecisions(walk);

      expect(decisions).toHaveLength(1);
      expect(decisions.at(0)?.documentUrl).toContain(EN_MANIFESTATION_ID);
      expect(decisions.at(0)?.metadata).toMatchObject({
        manifestationType: "xhtml",
      });
      expect(documentFetches).toEqual([
        `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
      ]);
    },
  );

  test.each(["crawl", "celex", "reconciliation"] as const)(
    "%s falls back to the HTML when the XHTML is not served",
    async (walk) => {
      const { documentFetches } = installSparqlMock({
        bindings: [
          typed(enBinding, "xhtml"),
          typed(
            withManifestation(firstFixtureBinding, {
              cellarLanguage: "ENG",
              manifestationId: HTML_MANIFESTATION_ID,
            }),
            "html",
          ),
        ],
        served: [HTML_MANIFESTATION_ID],
      });
      const decisions = await variantDecisions(walk);

      expect(
        decisions.map(({ plainTextOutcome }) => plainTextOutcome.type),
      ).toEqual(["accepted"]);
      expect(decisions.at(0)?.documentUrl).toContain(HTML_MANIFESTATION_ID);
      expect(documentFetches.at(0)).toContain(EN_MANIFESTATION_ID);
    },
  );
});

/**
 * Serve one listed variant whose document response carries the given body and
 * `Content-Type`, so a test can state what the publisher answered with.
 */
const installTypedDocumentMock = (body: string, contentType: string): void => {
  testFetchState.set(
    asFetchMock(
      mock((input: string | URL | Request) => {
        if (requestUrl(input).includes("sparql")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ results: { bindings: [enBinding] } }),
              {
                status: 200,
              },
            ),
          );
        }
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { "Content-Type": contentType },
          }),
        );
      }),
    ),
  );
};

const CELLAR_LANGUAGE_PREFIX =
  "http://publications.europa.eu/resource/authority/language/";

const languageCount = (cellarLanguage: string, n: number) => ({
  language: {
    type: "uri",
    value: `${CELLAR_LANGUAGE_PREFIX}${cellarLanguage}`,
  },
  n: { type: "literal", value: String(n) },
});

describe("euEcjAdapter.getTotalCount", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  const answerCount = (bindings: readonly unknown[]) => {
    const queries: string[] = [];
    testFetchState.set(
      asFetchMock(
        mock((_url: string, init?: RequestInit) => {
          const body = typeof init?.body === "string" ? init.body : "";
          queries.push(new URLSearchParams(body).get("query") ?? "");
          return Promise.resolve(
            new Response(JSON.stringify({ results: { bindings } }), {
              status: 200,
            }),
          );
        }),
      ),
    );
    return queries;
  };

  test("counts under the listing's own pattern", () => {
    const listing = buildListingQuery({
      dateFrom: "2024-01-01",
      dateTo: "2024-01-31",
    });

    expect(listing).toContain(ECJ_DECISION_PATTERN);
    expect(ECJ_TOTAL_COUNT_QUERY).toContain(ECJ_DECISION_PATTERN);
  });

  test("counts one per stored (CELEX, language) key, not per Cellar work", () => {
    // Several Cellar works can share one CELEX and language; they settle onto
    // one stored row, so the count must not be keyed on `?doc`.
    expect(ECJ_TOTAL_COUNT_QUERY).toContain("COUNT(DISTINCT ?celex)");
    expect(ECJ_TOTAL_COUNT_QUERY).toContain("GROUP BY ?language");
    expect(ECJ_TOTAL_COUNT_QUERY).not.toContain("DISTINCT ?doc");
  });

  test("sums only the languages the listing keeps", async () => {
    const queries = answerCount([
      languageCount("ENG", 10),
      languageCount("FRA", 5),
      languageCount("LAT", 7),
    ]);

    expect(
      await ecjAdapter.getTotalCount(new AbortController().signal),
    ).toEqual({
      type: "count",
      total: 15,
      basis: "publisher-stated",
    });
    expect(queries).toEqual([ECJ_TOTAL_COUNT_QUERY]);
  });

  test("refuses rows that do not name a language", async () => {
    answerCount([{ n: { type: "literal", value: "548326" } }]);

    expect(
      await ecjAdapter.getTotalCount(new AbortController().signal),
    ).toMatchObject({
      type: "probe-failed",
      refusal: undefined,
      errorTag: SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
    });
  });

  test("refuses an empty answer instead of reading it as zero", async () => {
    answerCount([]);

    expect(
      await ecjAdapter.getTotalCount(new AbortController().signal),
    ).toMatchObject({
      type: "probe-failed",
      refusal: undefined,
      errorTag: SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
    });
  });
});

describe("ecjListingIdentity", () => {
  test("keys a variant on its CELEX and the stored language tag", () => {
    expect(
      ecjListingIdentity({ celex: "62021CJ0128", language: "EN" }),
    ).toEqual({
      type: "document",
      sourceDocumentId: "62021CJ0128:en",
    });
    expect(
      ecjListingIdentity({ celex: "62023TJ0201", language: "MT" }),
    ).toEqual({
      type: "document",
      sourceDocumentId: "62023TJ0201:mt",
    });
  });

  test("the key it produces fits the ledger and reads back", () => {
    const identity = ecjListingIdentity({
      celex: "62009FJ0100",
      language: "SV",
    });
    expect(listingIdentityKey(identity)).toBe("document:62009FJ0100:sv");
    expect(parseListingIdentityKey(listingIdentityKey(identity) ?? "")).toEqual(
      identity,
    );
  });

  test("the documents that settle one docket are separate identities", () => {
    // A judgment and an order both numbered C-128/21, in one language: keyed
    // on the docket they were one row and the second replaced the first.
    const judgment = ecjListingIdentity({
      celex: "62021CJ0128",
      language: "EN",
    });
    const order = ecjListingIdentity({ celex: "62021CO0128", language: "EN" });
    expect(celexToCaseNumber("62021CO0128")).toBe(
      celexToCaseNumber("62021CJ0128"),
    );
    expect(listingIdentityKey(order)).not.toBe(listingIdentityKey(judgment));
  });

  test("one document's language variants are separate identities", () => {
    // This source stores a row per language, so a single identity for the
    // work would have each translation overwrite the last.
    expect(
      listingIdentityKey(
        ecjListingIdentity({ celex: "62021CJ0128", language: "FR" }),
      ),
    ).not.toBe(
      listingIdentityKey(
        ecjListingIdentity({ celex: "62021CJ0128", language: "EN" }),
      ),
    );
  });

  test("a CELEX in a format the adapter cannot parse still keys", () => {
    // Only the docket is derived by pattern; the identity is the CELEX the
    // publisher stated, so a sector or type this adapter has no rule for is
    // still one document.
    expect(
      ecjListingIdentity({ celex: "62021XX0128", language: "EN" }),
    ).toEqual({
      type: "document",
      sourceDocumentId: "62021XX0128:en",
    });
  });

  test("a CELEX no store can hold keys nothing", () => {
    // Reserving it is impossible, so hunting a row under it would keep the
    // slice short for a document nothing can ever write.
    for (const celex of ["", "not a celex", "6".repeat(300)]) {
      expect(ecjListingIdentity({ celex, language: "EN" })).toEqual({
        type: "unidentifiable",
      });
    }
  });
});

describe("euEcjAdapter.reconciliation slices", () => {
  test("a slice is a decision year, and years sort in walk order", () => {
    expect(reconciliation.firstSlice).toBe("1952");
    expect(reconciliation.sliceOf(new Date("2024-06-30T12:00:00.000Z"))).toBe(
      "2024",
    );
    // The boundary is UTC, like every other slice this loop compares.
    expect(reconciliation.sliceOf(new Date("2023-12-31T23:30:00.000Z"))).toBe(
      "2023",
    );
    expect(reconciliation.sliceOf(new Date("2024-01-01T00:30:00.000Z"))).toBe(
      "2024",
    );
  });

  test("the walk steps one year at a time in both directions", () => {
    expect(reconciliation.nextSlice("2023")).toBe("2024");
    expect(reconciliation.previousSlice("2024")).toBe("2023");
    expect(reconciliation.previousSlice(reconciliation.firstSlice)).toBeNull();
    expect(
      reconciliation.nextSlice(reconciliation.sliceOf(new Date())),
    ).toBeNull();
  });

  test("the sweep reaches the Court's first decisions and stops there", () => {
    const walked: string[] = [];
    let cursor: string | null = "1955";
    while (cursor !== null) {
      walked.push(cursor);
      cursor = reconciliation.previousSlice(cursor);
    }
    expect(walked).toEqual(["1955", "1954", "1953", "1952"]);
    // Lexicographic descending is the order the ledger is compared in.
    expect(walked.toSorted().toReversed()).toEqual(walked);
  });

  test("the tip window is the current year and the one before it", () => {
    // `tipWindowDays` counts slices, so with year slices the window is two
    // years, not two days.
    expect(
      tipWindowSlices(reconciliation, new Date("2026-08-11T09:30:00Z")),
    ).toEqual(["2026", "2025"]);
    // A source younger than the window yields only the slices that exist.
    expect(
      tipWindowSlices(reconciliation, new Date("1952-03-04T09:30:00Z")),
    ).toEqual(["1952"]);
  });

  test("a slice that is not a year is refused rather than guessed at", () => {
    expect(() => reconciliation.nextSlice("2024-01")).toThrow(
      "eu-ecj slice is not a four-digit year",
    );
    expect(() => reconciliation.previousSlice("202")).toThrow(
      "eu-ecj slice is not a four-digit year",
    );
  });
});

describe("euEcjAdapter.reconciliation.listSlicePage", () => {
  const originalSleep = Bun.sleep;

  beforeEach(() => {
    Bun.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    testFetchState.restore();
    Bun.sleep = originalSleep;
  });

  test("pages a year one calendar month at a time", async () => {
    const { queries } = installSparqlMock({ bindings: [enBinding] });

    const page = await reconciliation.listSlicePage({ slice: "2024", page: 1 });

    expect(page.totalPages).toBe(12);
    // February of a leap year: the range ends on the month's own last day.
    expect(queries.at(0)).toContain('FILTER(STR(?date) >= "2024-02-01")');
    expect(queries.at(0)).toContain('FILTER(STR(?date) <= "2024-02-29")');
  });

  test("the last page covers December", async () => {
    const { queries } = installSparqlMock({ bindings: [] });

    await reconciliation.listSlicePage({ slice: "1998", page: 11 });

    expect(queries.at(0)).toContain('FILTER(STR(?date) >= "1998-12-01")');
    expect(queries.at(0)).toContain('FILTER(STR(?date) <= "1998-12-31")');
  });

  test("lists one item per variant, whatever the manifestations", async () => {
    const republishedEn = withManifestation(firstFixtureBinding, {
      cellarLanguage: "ENG",
      manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0002.05",
    });
    const unpublishedLanguage = withManifestation(firstFixtureBinding, {
      cellarLanguage: "ZZZ",
      manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0003.05",
    });
    installSparqlMock({
      bindings: [enBinding, republishedEn, frBinding, unpublishedLanguage],
    });

    const page = await reconciliation.listSlicePage({ slice: "2024", page: 0 });

    // The re-published EN manifestation is the same variant, and a language
    // this adapter does not publish is one the crawl would never store.
    expect(
      page.items.map(({ identity }) => listingIdentityKey(identity)),
    ).toEqual(["document:62021CJ0128:en", "document:62021CJ0128:fr"]);
    expect(page.items.map(({ payload }) => payload)).toEqual([
      {
        celex: "62021CJ0128",
        language: "EN",
        ecli: enBinding.ecli.value,
        date: enBinding.date.value,
        manifestations: [
          enBinding.manifestation.value,
          republishedEn.manifestation.value,
        ].toSorted(),
      },
      {
        celex: "62021CJ0128",
        language: "FR",
        ecli: frBinding.ecli.value,
        date: frBinding.date.value,
        manifestations: [frBinding.manifestation.value],
      },
    ]);
  });

  test("refuses a listing the endpoint truncated", async () => {
    // A short page banked as a whole slice reads as settled, and the
    // variants the cap left out would be recorded as never published.
    const capped = Array.from({ length: SPARQL_LIMIT }, (_, index) => ({
      ecli: { type: "literal", value: `ECLI:EU:C:2024:${index}` },
      date: { type: "literal", value: "2024-01-18" },
      celex: {
        type: "literal",
        value: `62021CJ${String(index).padStart(4, "0")}`,
      },
      type: {
        type: "uri",
        value: "http://publications.europa.eu/ontology/cdm#judgement",
      },
      language: { type: "uri", value: `${LANGUAGE_PREFIX}ENG` },
      manifestation: {
        type: "uri",
        value: `${CELLAR_RESOURCE_PREFIX}${EN_MANIFESTATION_ID}`,
      },
    }));
    installSparqlMock({ bindings: capped });

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2024", page: 0 }),
    );

    expect(rejection).toBeInstanceOf(Error);
    expect(rejectionMessage(rejection)).toContain("truncated");
  });

  test("a request that gives up throws rather than shortening the page", async () => {
    // The other half of the truncation rule: an aborted or failed listing
    // must reach the caller as a failure. Answering with the items that did
    // arrive would bank a partial slice as the whole of it.
    testFetchState.set(
      asFetchMock(
        mock(() =>
          Promise.reject(
            new DOMException("The operation timed out", "TimeoutError"),
          ),
        ),
      ),
    );

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2024", page: 0 }),
    );

    expect(rejection).toBeInstanceOf(AdapterFetchError);
    expect(rejection).toMatchObject({
      stopKind: "source_unreachable",
      cause: {
        stopKind: "source_unreachable",
        cause: expect.any(DOMException),
      },
    });
  });

  test("keys the documents that settle one docket as separate rows", async () => {
    // An opinion, a judgment and an order can settle one docket. Keyed on the
    // docket they were one identity and one row, so the slice settled with
    // one of them held and the others were never hunted again; keyed on the
    // CELEX the publisher states, each is asked about on its own.
    const orderBinding = {
      ...withManifestation(firstFixtureBinding, {
        cellarLanguage: "ENG",
        manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0004.05",
      }),
      celex: { type: "literal", value: "62021CO0128" },
    };
    installSparqlMock({ bindings: [enBinding, orderBinding] });

    const page = await reconciliation.listSlicePage({
      slice: "2024",
      page: 0,
    });

    expect(page.items.map(({ payload }) => payload)).toEqual([
      {
        celex: "62021CJ0128",
        language: "EN",
        ecli: enBinding.ecli.value,
        date: enBinding.date.value,
        manifestations: [enBinding.manifestation.value],
      },
      {
        celex: "62021CO0128",
        language: "EN",
        ecli: orderBinding.ecli.value,
        date: orderBinding.date.value,
        manifestations: [orderBinding.manifestation.value],
      },
    ]);
    expect(
      page.items.map(({ identity }) => listingIdentityKey(identity)),
    ).toEqual(["document:62021CJ0128:en", "document:62021CO0128:en"]);
  });

  test("refuses a page the slice does not have", async () => {
    installSparqlMock({ bindings: [] });

    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2024", page: 12 }),
    );

    expect(rejectionMessage(rejection)).toContain("slice page out of range");
  });

  test("keys a listed variant exactly as the crawl stores it", async () => {
    // The drift this guards is silent in both directions: key a stored row
    // differently and the loop re-fetches it forever, key a listed item
    // differently and the slice never settles.
    installSparqlMock({
      bindings: [enBinding, frBinding],
      served: [EN_MANIFESTATION_ID, FR_MANIFESTATION_ID],
    });

    const crawled = await ecjAdapter.fetchPage("2024-01-18", {});
    if (!Result.isOk(crawled)) {
      throw new TypeError("Expected Ok result");
    }
    const listed = await reconciliation.listSlicePage({
      slice: "2024",
      page: 0,
    });

    // The premise of the document identity: every row this adapter writes
    // states the publisher identity the walk hunts it by.
    expect(
      crawled.value.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual(["62021CJ0128:en", "62021CJ0128:fr"]);
    expect(
      listed.items.map(({ identity }) => listingIdentityKey(identity)),
    ).toEqual(crawled.value.decisions.map(storedIdentityKey));
  });
});

describe("euEcjAdapter.reconciliation.buildDecision", () => {
  const originalSleep = Bun.sleep;

  beforeEach(() => {
    Bun.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    testFetchState.restore();
    Bun.sleep = originalSleep;
    mock.restore();
  });

  test("builds the variant a stored payload names", async () => {
    installSparqlMock({
      bindings: [enBinding, frBinding],
      served: [EN_MANIFESTATION_ID, FR_MANIFESTATION_ID],
    });

    // Through JSON, as the loop stores a parked payload and replays it.
    const parked = JSON.stringify({ celex: "62021CJ0128", language: "FR" });
    const payload: unknown = JSON.parse(parked);
    const outcome = await reconciliation.buildDecision(payload);

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(outcome.decision.caseNumber === "C-128/21").toBe(true);
    expect(outcome.decision.language).toBe("fr");
    expect(outcome.decision.documentUrl).toContain(FR_MANIFESTATION_ID);
  });

  test("builds from a later manifestation when the first is unreadable", async () => {
    // A work can expose several XHTML manifestations of one language. The
    // crawl treats a variant as done only once one of them builds, so a
    // rebuild that stopped at the first would park — and eventually retire —
    // a document the crawl ingests without trouble.
    const staleManifestation = withManifestation(firstFixtureBinding, {
      cellarLanguage: "ENG",
      manifestationId: "5f978357-b5e4-11ee-b164-01aa75ed71a1.0005.05",
    });
    installSparqlMock({
      bindings: [staleManifestation, enBinding],
      served: [EN_MANIFESTATION_ID],
    });

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(outcome.decision.documentUrl).toContain(EN_MANIFESTATION_ID);
  });

  test.each([
    "full primary",
    "confirmed alternate",
    "notice identity mismatch",
    "listing identity disagreement",
    "multiple html alternates",
    "ruling mismatch",
    "numbered grounds mismatch",
    "numbered point moved to heading",
    "unavailable alternate",
    "rate-limited alternate",
    "heading mismatch",
    "substantive heading matching nav label",
  ])(
    "retains the complete Court HTML only for a verified manifestation (%s)",
    async (scenario) => {
      const simplifiedBinding = {
        ...enBinding,
        manifestationType: { type: "literal", value: "xhtml" },
      };
      const fullBinding = {
        ...withManifestation(firstFixtureBinding, {
          cellarLanguage: "ENG",
          manifestationId: FR_MANIFESTATION_ID,
        }),
        manifestationType: { type: "literal", value: "html" },
        date:
          scenario === "listing identity disagreement"
            ? { ...enBinding.date, value: "2024-01-19" }
            : enBinding.date,
      };
      const secondFullBinding = {
        ...withManifestation(firstFixtureBinding, {
          cellarLanguage: "ENG",
          manifestationId: `${FR_MANIFESTATION_ID.slice(0, -1)}9`,
        }),
        manifestationType: { type: "literal", value: "html" },
      };
      const points = ["First point of law.", "Second point.", "Third point."];
      const simplified = `<html><head><meta content="html-simplified; charset=utf-8" http-equiv="content-type"></head><body>
      <div class="listNotice"><div class="texte">
      <p><a href="#MO">Grounds</a><br/><a href="#DI">Operative part</a><br/></p>
      <a name="MO"></a><h2>Grounds</h2>
      ${scenario === "substantive heading matching nav label" ? "<h3>Grounds</h3>" : ""}
      <h3>The questions referred</h3>
      ${points.map((text, index) => `<p>${index + 1}. ${text}</p>`).join("")}
      <a name="DI"></a><h2>Operative part</h2><p>1. Dismisses the action.</p>
      </div></div></body></html>`;
      const disposition =
        scenario === "ruling mismatch"
          ? "Allows the action."
          : "Dismisses the action.";
      let fullPoints = points;
      if (
        scenario === "numbered grounds mismatch" ||
        scenario === "numbered point moved to heading"
      ) {
        fullPoints = ["First point of law.", "Abridged.", "Third point."];
      }
      const formattedPoints = fullPoints.map((text) =>
        text.replace("point of law", "<em>point </em>of law"),
      );
      const full = `<html><body>
      <p class="C19Centre">Judgment of the Court</p>
      <p class="C19Centre">18 January 2024 (<a href="#Footnote*" name="Footref*">*</a>)</p>
      <p class="C71Indicateur">(Privacy Shield&#160;‑ ja Safe Harbour&#160;‑järjestely)</p>
      <p class="C75Debutdesmotifs">Judgment</p>
      ${scenario === "substantive heading matching nav label" ? "" : '<p class="C04Titre1">Grounds</p>'}
      ${scenario === "heading mismatch" ? "" : `<p class="C05Titre2">The questions referred</p>`}
      ${scenario === "numbered point moved to heading" ? '<p class="C05Titre2">Second point.</p>' : ""}
      ${formattedPoints.map((text, index) => `<p class="C01PointnumeroteAltN"><a name="point${index + 1}">${index + 1}</a> ${text}</p>`).join("")}
      <p class="C48DispositifIntroduction">On those grounds,</p>
      <p class="C08Dispositif">1. ${disposition}</p>
      <table><tr><td><p class="C77Signatures">Judge A.</p></td></tr></table>
      <hr>
      <p class="C42FootnoteLangue"><a href="#Footref*" name="Footnote*">*</a> Language of the case: English.</p>
      </body></html>`;
      const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
      const noticeXml = `<NOTICE><WORK><URI><IDENTIFIER>work</IDENTIFIER></URI></WORK>
      <EXPRESSION><URI><IDENTIFIER>expression</IDENTIFIER></URI></EXPRESSION>
      <MANIFESTATION manifestation-type="xhtml"><URI><VALUE>${simplifiedBinding.manifestation.value}</VALUE></URI></MANIFESTATION>
      ${scenario === "notice identity mismatch" ? "" : `<MANIFESTATION manifestation-type="html"><URI><VALUE>${fullBinding.manifestation.value}</VALUE></URI></MANIFESTATION>`}
      ${scenario === "multiple html alternates" ? `<MANIFESTATION manifestation-type="html"><URI><VALUE>${secondFullBinding.manifestation.value}</VALUE></URI></MANIFESTATION>` : ""}
      </NOTICE>`;
      let bindings = [simplifiedBinding, fullBinding];
      if (scenario === "full primary") {
        bindings = [fullBinding];
      } else if (scenario === "multiple html alternates") {
        bindings = [simplifiedBinding, fullBinding, secondFullBinding];
      }
      testFetchState.set(
        asFetchMock(
          mock((input: string | URL | Request, init?: RequestInit) => {
            const url = requestUrl(input);
            if (url.includes("sparql")) {
              return Promise.resolve(Response.json({ results: { bindings } }));
            }
            if (isNoticeRequest(url)) {
              return Promise.resolve(
                new Response(noticeXml, {
                  headers: { "Content-Type": "application/xml;notice=branch" },
                }),
              );
            }
            if (url.endsWith(EN_MANIFESTATION_ID)) {
              return Promise.resolve(
                new Response(simplified, {
                  headers: { "Content-Type": "application/xhtml+xml" },
                }),
              );
            }
            if (
              url.endsWith(FR_MANIFESTATION_ID) &&
              scenario === "rate-limited alternate"
            ) {
              return Promise.resolve(
                new Response(null, {
                  status: 429,
                  headers: { "Retry-After": "3" },
                }),
              );
            }
            if (
              url.endsWith(FR_MANIFESTATION_ID) &&
              scenario !== "unavailable alternate"
            ) {
              if (scenario !== "full primary") {
                expect(new Headers(init?.headers).get("accept")).toBe(
                  "text/html",
                );
              }
              return Promise.resolve(
                new Response(full, {
                  headers: { "Content-Type": "text/html" },
                }),
              );
            }
            return Promise.resolve(new Response(null, { status: 404 }));
          }),
        ),
      );
      const reconciled = reconciliation.buildDecision({
        celex: enBinding.celex.value,
        language: "EN",
      });
      if (scenario === "rate-limited alternate") {
        expect(await rejectionOf(reconciled)).toBeInstanceOf(
          PublisherRateLimitRefusalError,
        );
        return;
      }
      const outcome = await reconciled;
      if (
        outcome.type !== "built" ||
        !hasUsableAst(outcome.decision.documentAst)
      ) {
        throw new TypeError(
          `Expected a document with an AST, got ${outcome.type}`,
        );
      }
      const { documentAst, documentUrl, sourceRaw } = outcome.decision;
      const upgraded =
        scenario === "confirmed alternate" || scenario === "full primary";
      expect(
        documentAst.blocks.find(
          (block) => block.type === "paragraph" && block.number === 1,
        )?.plainText,
      ).toBe("First point of law.");
      expect(documentUrl).toContain(
        upgraded ? FR_MANIFESTATION_ID : EN_MANIFESTATION_ID,
      );
      const envelope = decodeSourceRawEnvelope(sourceRaw ?? "");
      expect(envelope?.["document"]).toBe(upgraded ? full : simplified);
      if (scenario === "confirmed alternate") {
        expect(envelope?.["alternate-document"]).toBe(simplified);
        expect(envelope?.["alternate-listing"]).toBe(
          JSON.stringify(simplifiedBinding),
        );
      } else if (
        scenario === "ruling mismatch" ||
        scenario === "numbered grounds mismatch" ||
        scenario === "numbered point moved to heading" ||
        scenario === "heading mismatch" ||
        scenario === "substantive heading matching nav label"
      ) {
        expect(envelope?.["alternate-document"]).toBe(full);
        expect(envelope?.["alternate-listing"]).toBe(
          JSON.stringify(fullBinding),
        );
      } else {
        expect(envelope?.["alternate-document"]).toBeUndefined();
      }
      expect(
        documentAst.blocks.some(
          (block) => block.type === "paragraph" && block.role === "signature",
        ),
      ).toBe(upgraded);
      expect(
        documentAst.blocks.some(
          (block) =>
            block.type === "heading" && block.role === "decision-title",
        ),
      ).toBe(upgraded);
      expect(
        documentAst.blocks
          .filter(
            (block) => block.type === "paragraph" && block.role === "holding",
          )
          .map((block) => block.plainText),
      ).toEqual(["1. Dismisses the action."]);

      // The complete text brings its title on both lines, its headings and
      // its note, with the call in the title pointing at the note.
      const title = documentAst.blocks.find(
        (block) => block.type === "heading" && block.role === "decision-title",
      );
      expect(title?.plainText).toBe(
        upgraded ? "Judgment of the Court\n18 January 2024 (*)" : undefined,
      );
      expect(
        documentAst.blocks.some(
          (block) => block.type === "heading" && block.plainText === "Grounds",
        ),
      ).toBe(true);
      const note = documentAst.blocks.find(
        (block) => block.type === "paragraph" && block.note !== undefined,
      );
      expect(
        note?.type === "paragraph"
          ? { note: note.note, text: note.plainText, anchor: note.anchorId }
          : undefined,
      ).toEqual(
        upgraded
          ? {
              note: { type: "footnote", label: "*", noteId: "Footnote*" },
              text: "* Language of the case: English.",
              anchor: "Footnote*",
            }
          : undefined,
      );
      expect(
        title?.type === "heading" &&
          JSON.stringify(title.inlines).includes(`"href":"#Footnote*"`),
      ).toBe(upgraded);

      // A complete text fetched and then not taken is counted, with why.
      const refused = warn.mock.calls
        .filter(
          ([message]) => message === "case_law.ingestion.court_html_refused",
        )
        .map(([, attributes]) =>
          typeof attributes === "object"
            ? Reflect.get(attributes, "reason")
            : undefined,
        );
      const expectedRefusal: Partial<Record<string, string>> = {
        "multiple html alternates": "multiple",
        "ruling mismatch": "incomplete",
        "numbered grounds mismatch": "incomplete",
        "numbered point moved to heading": "incomplete",
        "unavailable alternate": "not-served",
        "heading mismatch": "incomplete",
        "substantive heading matching nav label": "incomplete",
      };
      const reason = expectedRefusal[scenario];
      expect(refused).toEqual(reason === undefined ? [] : [reason]);

      // The complete text's keyword chain is kept whole at the suspended
      // compound: counted once for the document kept, never for a candidate
      // the read refused.
      expect(
        warn.mock.calls.filter(
          ([message]) =>
            message === "case_law.ingestion.keyword_chain_kept_whole",
        ),
      ).toHaveLength(upgraded ? 1 : 0);
    },
  );

  test("a real simplified item gives way to its complete Court HTML", async () => {
    // The same 2006 judgment as the Office's simplified XHTML and as the
    // Court's own HTML, both captured from the publisher.
    const fixture = async (path: string) =>
      new TextDecoder().decode(
        Bun.gunzipSync(
          await Bun.file(
            new URL(`../parsers/__fixtures__/${path}`, import.meta.url),
          ).bytes(),
        ),
      );
    const simplified = await fixture("eu-ecj/62004CJ0144.hu.html.gz");
    const full = await fixture("eu-ecj-court-html/62004CJ0144.hu.html.gz");
    const simplifiedBinding = {
      ...enBinding,
      manifestationType: { type: "literal", value: "xhtml" },
    };
    const fullBinding = {
      ...withManifestation(firstFixtureBinding, {
        cellarLanguage: "ENG",
        manifestationId: FR_MANIFESTATION_ID,
      }),
      manifestationType: { type: "literal", value: "html" },
      date: enBinding.date,
    };
    const noticeXml = `<NOTICE><WORK><URI><IDENTIFIER>work</IDENTIFIER></URI></WORK>
      <EXPRESSION><URI><IDENTIFIER>expression</IDENTIFIER></URI></EXPRESSION>
      <MANIFESTATION manifestation-type="xhtml"><URI><VALUE>${simplifiedBinding.manifestation.value}</VALUE></URI></MANIFESTATION>
      <MANIFESTATION manifestation-type="html"><URI><VALUE>${fullBinding.manifestation.value}</VALUE></URI></MANIFESTATION>
      </NOTICE>`;
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    testFetchState.set(
      asFetchMock(
        mock((input: string | URL | Request) => {
          const url = requestUrl(input);
          if (url.includes("sparql")) {
            return Promise.resolve(
              Response.json({
                results: { bindings: [simplifiedBinding, fullBinding] },
              }),
            );
          }
          if (isNoticeRequest(url)) {
            return Promise.resolve(
              new Response(noticeXml, {
                headers: { "Content-Type": "application/xml;notice=branch" },
              }),
            );
          }
          if (url.endsWith(EN_MANIFESTATION_ID)) {
            return Promise.resolve(
              new Response(simplified, {
                headers: { "Content-Type": "application/xhtml+xml" },
              }),
            );
          }
          if (url.endsWith(FR_MANIFESTATION_ID)) {
            return Promise.resolve(
              new Response(full, { headers: { "Content-Type": "text/html" } }),
            );
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        }),
      ),
    );

    const outcome = await reconciliation.buildDecision({
      celex: enBinding.celex.value,
      language: "EN",
    });

    if (
      outcome.type !== "built" ||
      !hasUsableAst(outcome.decision.documentAst)
    ) {
      throw new TypeError(
        `Expected a document with an AST, got ${outcome.type}`,
      );
    }
    expect(outcome.decision.documentUrl).toContain(FR_MANIFESTATION_ID);
    expect(
      outcome.decision.documentAst.blocks.find(
        (block) => block.type === "heading" && block.role === "decision-title",
      )?.plainText,
    ).toBe("A BÍRÓSÁG ÍTÉLETE (nagytanács)\n2005. november 22.(*)");
    expect(
      warn.mock.calls.filter(
        ([message]) => message === "case_law.ingestion.court_html_refused",
      ),
    ).toEqual([]);
  });

  test("reports a variant the publisher lists but does not serve", async () => {
    installSparqlMock({ bindings: [enBinding, frBinding], served: [] });

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    // Not an error and not a written row: the loop parks it, widens its
    // schedule and eventually retires it, which is what settles the slice.
    expect(outcome).toEqual({ type: "detail-unavailable" });
  });

  test("addresses the manifestation itself, not a fixed item ordinal", async () => {
    // `DOC_1` names the manifestation's first item, and the XHTML is not
    // always first: works published before the current item layout expose it
    // at a later ordinal and answer 404 at `DOC_1`. That 404 is indistinguish-
    // able here from a variant the publisher never published, so the loop
    // parked and then permanently retired documents Cellar does serve.
    const { documentFetches } = installSparqlMock({
      bindings: [enBinding],
      served: [EN_MANIFESTATION_ID],
    });

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(documentFetches).toEqual([
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
    ]);
  });

  /**
   * Serve the manifestation only at one of its numbered items, the way Cellar
   * stores a work whose manifestation resource does not content-negotiate:
   * the manifestation URL answers 404 whatever is asked for, and the document
   * is reachable only under it. Records every request so a test can state
   * which addresses were tried, in order, and with what `Accept`.
   */
  const installItemOnlyMock = (
    servedOrdinal: number,
  ): { fetches: { url: string; accept: string | undefined }[] } => {
    const fetches: { url: string; accept: string | undefined }[] = [];
    testFetchState.set(
      asFetchMock(
        mock((input: string | URL | Request, init?: RequestInit) => {
          const url = requestUrl(input);
          if (url.includes("sparql")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ results: { bindings: [enBinding] } }),
                { status: 200 },
              ),
            );
          }
          if (isNoticeRequest(url)) {
            return Promise.resolve(new Response("Not found", { status: 404 }));
          }
          const accept = new Headers(init?.headers).get("accept") ?? undefined;
          fetches.push({ url, accept });
          if (!url.endsWith(`/DOC_${servedOrdinal}`)) {
            return Promise.resolve(new Response("Not found", { status: 404 }));
          }
          // Cellar serves an older item as simplified HTML, and refuses any
          // `Accept` naming a bare type it does not match.
          if (accept !== undefined) {
            return Promise.resolve(new Response("", { status: 406 }));
          }
          return Promise.resolve(
            new Response(shortDocumentHtml, {
              status: 200,
              headers: { "Content-Type": "text/html;type=simplified" },
            }),
          );
        }),
      ),
    );
    return { fetches };
  };

  /** Answer every document address with one status, and record the requests. */
  const installStatusMock = (status: number): { fetches: string[] } => {
    const fetches: string[] = [];
    testFetchState.set(
      asFetchMock(
        mock((input: string | URL | Request) => {
          const url = requestUrl(input);
          if (url.includes("sparql")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ results: { bindings: [enBinding] } }),
                {
                  status: 200,
                },
              ),
            );
          }
          if (isNoticeRequest(url)) {
            return Promise.resolve(new Response("", { status: 404 }));
          }
          fetches.push(url);
          return Promise.resolve(new Response("", { status }));
        }),
      ),
    );
    return { fetches };
  };

  test("falls back to the manifestation's items when negotiation is refused", async () => {
    // Addressing the manifestation fixed the works whose XHTML sits at a later
    // ordinal, but it is not how Cellar stores all of them: for the rest the
    // manifestation URL answers 404 under negotiation while the document is
    // served under it as an item. Neither addressing scheme covers the corpus,
    // so a variant refused by one has to be tried against the other before it
    // can be called unavailable.
    const { fetches } = installItemOnlyMock(1);

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(fetches.map(({ url }) => url)).toEqual([
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_1`,
    ]);
  });

  test("walks past an item ordinal the manifestation does not serve", async () => {
    // The ordinal is no more fixed on this path than it was on the old one:
    // stopping at `DOC_1` would reinstate the same defect one address along.
    const { fetches } = installItemOnlyMock(2);

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(fetches.at(-1)?.url).toBe(
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_2`,
    );
  });

  test("asks an item for no media type in particular", async () => {
    // The negotiated request names XHTML; an item request must not. Cellar
    // serves these items as `text/html;type=simplified` and matches an
    // `Accept` against that whole type, so naming a document type answers 406
    // on precisely the documents this fallback exists to reach.
    const { fetches } = installItemOnlyMock(1);

    await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    // Strict: `toEqual` drops a trailing `undefined`, so it would hold just as
    // well against a single negotiated request that never reached an item.
    expect(fetches.map(({ accept }) => accept)).toStrictEqual([
      "application/xhtml+xml",
      undefined,
    ]);
  });

  test("reports a variant unavailable only once every address has refused", async () => {
    // The distinction the warning carries is only true if it is emitted after
    // both addressing schemes have been tried, not after the first.
    const { fetches } = installItemOnlyMock(0);

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    expect(outcome).toEqual({ type: "detail-unavailable" });
    expect(fetches.map(({ url }) => url)).toEqual([
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`,
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_1`,
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_2`,
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_3`,
    ]);
  });

  test.each(
    [408, 429, 500, 502, 503, 504].flatMap((status) =>
      [0, 1, 2].map((ordinal) => ({ status, ordinal })),
    ),
  )(
    "propagates HTTP $status at address $ordinal without further probing",
    async ({ status, ordinal }) => {
      const { fetches } = installItemOnlyMock(0);
      const itemFetch = globalThis.fetch;
      const failedUrl = `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}${ordinal === 0 ? "" : `/DOC_${ordinal}`}`;
      testFetchState.set(
        asFetchMock(
          mock((input: string | URL | Request, init?: RequestInit) => {
            if (requestUrl(input) === failedUrl) {
              fetches.push({
                url: failedUrl,
                accept: new Headers(init?.headers).get("accept") ?? undefined,
              });
              return Promise.resolve(new Response("Unavailable", { status }));
            }
            return itemFetch(input, init);
          }),
        ),
      );

      const rejection = await rejectionOf(
        reconciliation.buildDecision({
          celex: "62021CJ0128",
          language: "EN",
        }),
      );

      let expectedMessage = `Publisher retry budget exhausted: ${status}`;
      if (status === 429) {
        expectedMessage = `Publisher rate limit refused: ${status}`;
      } else if (status === 500) {
        expectedMessage = `CJEU document request failed: ${status}`;
      }
      expect(rejectionMessage(rejection)).toContain(expectedMessage);
      expect(fetches).toHaveLength(
        ordinal + (status === 500 || status === 429 ? 1 : 6),
      );
      expect(fetches.at(-1)?.url).toBe(failedUrl);
    },
  );

  // 401 and 403 pin the crawl exactly as 400 does, so the isolation has to
  // key on retryability rather than on one status.
  test.each([400, 401, 403])(
    "continues crawling other variants after a deterministic HTTP %i document request",
    async (rejectedStatus) => {
      const { documentFetches } = installSparqlMock({
        bindings: [enBinding, frBinding],
        served: [FR_MANIFESTATION_ID],
      });
      const servedFetch = globalThis.fetch;
      const rejectedUrl = `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}`;
      testFetchState.set(
        asFetchMock(
          mock((input: string | URL | Request, init?: RequestInit) => {
            if (requestUrl(input) === rejectedUrl) {
              documentFetches.push(rejectedUrl);
              return Promise.resolve(
                new Response("Rejected", { status: rejectedStatus }),
              );
            }
            return servedFetch(input, init);
          }),
        ),
      );

      const outcome = await ecjAdapter.fetchPage("2024-01-18", {});

      if (!Result.isOk(outcome)) {
        throw new TypeError("Expected successful crawl page");
      }
      expect(outcome.value.decisions.map(({ language }) => language)).toEqual([
        "fr",
      ]);
      expect(documentFetches).toEqual([
        rejectedUrl,
        `https://publications.europa.eu/resource/cellar/${FR_MANIFESTATION_ID}`,
      ]);
      expect(outcome.value.nextCursor).toBe("2024-01-19");
    },
  );

  test("keeps walking when a refusal means this address cannot serve it", async () => {
    // The counterpart to the test above: 404 is what the item walk exists for,
    // so it must still spend the remaining addresses.
    const { fetches } = installStatusMock(404);

    await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    expect(fetches).toHaveLength(4);
  });

  test("records the address that served the document, not the one it is named by", async () => {
    // An item-only manifestation answers 404 at its own URL, so persisting
    // that as `documentUrl` would publish a link that does not resolve.
    installItemOnlyMock(2);

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    if (outcome.type !== "built") {
      throw new TypeError(`Expected built, got ${outcome.type}`);
    }
    expect(outcome.decision.documentUrl).toBe(
      `https://publications.europa.eu/resource/cellar/${EN_MANIFESTATION_ID}/DOC_2`,
    );
  });

  test("asks the content stream for XHTML", async () => {
    // The item is chosen by content negotiation now that the URL no longer
    // names one, so the Accept header is what selects the document.
    const accepts: (string | undefined)[] = [];
    testFetchState.set(
      asFetchMock(
        mock((input: string | URL | Request, init?: RequestInit) => {
          const url = requestUrl(input);
          if (url.includes("sparql")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ results: { bindings: [enBinding] } }),
                {
                  status: 200,
                },
              ),
            );
          }
          if (isNoticeRequest(url)) {
            return Promise.resolve(new Response("Not found", { status: 404 }));
          }
          accepts.push(new Headers(init?.headers).get("accept") ?? undefined);
          return Promise.resolve(
            new Response(shortDocumentHtml, {
              status: 200,
              headers: { "Content-Type": "application/xhtml+xml" },
            }),
          );
        }),
      ),
    );

    await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    expect(accepts).toEqual(["application/xhtml+xml"]);
  });

  test("reads the media type whole, not as a substring of the header", async () => {
    // A parameter can carry an allowed type into a header that names something
    // else. This is the exact response the media-type check exists to refuse,
    // so a substring test would accept the one body it must not.
    const rdfBody =
      `<cdm:manifestation_type>xhtml</cdm:manifestation_type>`.repeat(20) +
      `<cdm:work_date_document>2024-01-18</cdm:work_date_document>`.repeat(20);
    installTypedDocumentMock(
      `<?xml version="1.0"?><rdf:RDF>${rdfBody}</rdf:RDF>`,
      'application/rdf+xml; profile="text/html"',
    );

    expect(
      await reconciliation.buildDecision({
        celex: "62021CJ0128",
        language: "EN",
      }),
    ).toEqual({ type: "detail-unavailable" });
  });

  test("accepts the media type in any case the publisher spells it", async () => {
    // The grammar is case-insensitive, so a variant spelling is the same type.
    // Rejecting it would park and eventually retire a document Cellar serves,
    // which is the failure this whole change removes.
    installTypedDocumentMock(shortDocumentHtml, "Application/XHTML+XML");

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    expect(outcome.type).toBe("built");
  });

  test("accepts simplified paragraphs without converter classes", async () => {
    installTypedDocumentMock(
      shortDocumentHtml.replace(' class="coj-normal"', ""),
      "text/html;type=simplified",
    );

    const outcome = await reconciliation.buildDecision({
      celex: "62021CJ0128",
      language: "EN",
    });

    expect(outcome.type).toBe("built");
  });

  test("does not read the manifestation's RDF description as the decision", async () => {
    // Unnegotiated, the manifestation URL answers its own RDF description.
    // It is far longer than the minimum document length, so size alone would
    // accept it and store metadata as the decision's text.
    // Cellar's description carries literals, so stripping its tags leaves
    // prose-shaped text: length and tag-stripping both accept it, and only
    // the declared media type says it is not the document.
    const rdfBody =
      `<cdm:manifestation_type>xhtml</cdm:manifestation_type>`.repeat(20) +
      `<cdm:work_date_document>2024-01-18</cdm:work_date_document>`.repeat(20);
    const rdf = `<?xml version="1.0"?><rdf:RDF>${rdfBody}</rdf:RDF>`;
    installTypedDocumentMock(rdf, "application/rdf+xml;charset=UTF-8");

    expect(rdf.length).toBeGreaterThan(100);
    expect(
      await reconciliation.buildDecision({
        celex: "62021CJ0128",
        language: "EN",
      }),
    ).toEqual({ type: "detail-unavailable" });
  });

  test("reports a language the publisher no longer lists", async () => {
    installSparqlMock({
      bindings: [frBinding],
      served: [EN_MANIFESTATION_ID, FR_MANIFESTATION_ID],
    });

    expect(
      await reconciliation.buildDecision({
        celex: "62021CJ0128",
        language: "EN",
      }),
    ).toEqual({ type: "detail-unavailable" });
  });

  test("reports a payload no current identity rule keys", async () => {
    const { queries, documentFetches } = installSparqlMock({ bindings: [] });

    // A payload parked by an older adapter version, or one whose CELEX the
    // query boundary would reject. Retired rather than retried, and the
    // publisher is not contacted about it at all.
    for (const payload of [
      { celex: "62021cj0128", language: "EN" },
      { celex: "62021CJ0128", language: "XX" },
      { celex: "62021CJ0128" },
      "62021CJ0128",
    ]) {
      expect(await reconciliation.buildDecision(payload)).toEqual({
        type: "unkeyable",
      });
    }
    expect(queries).toHaveLength(0);
    expect(documentFetches).toHaveLength(0);
  });
});

describe("euEcjAdapter.reparseStoredRaw", () => {
  const reparse = ecjAdapter.reparseStoredRaw;
  if (reparse === undefined) {
    throw new TypeError("Expected the CJEU adapter to support a re-parse");
  }

  const storedPayload = (html: string): StoredRawReparseInput => ({
    raw: new TextEncoder().encode(html),
    contentType: "text/html",
    caseNumber: "T-488/13",
    sourceDocumentId: null,
    language: "GA",
    court: "General Court",
    ecli: "ECLI:EU:T:2014:1042",
    decisionDate: "2014-12-04",
    decisionType: "usnesení",
    sourceUrl: null,
    documentUrl: null,
    metadata: { celex: "62013TO0488" },
  });

  test("reports no document for a page holding none", async () => {
    const gzipped = await Bun.file(
      new URL(
        `../parsers/__fixtures__/eu-ecj/${SHELL_STEM}.html.gz`,
        import.meta.url,
      ),
    ).bytes();
    const shell = new TextDecoder().decode(Bun.gunzipSync(gzipped));

    // The publisher answers a language variant it has not published with
    // its own page, under a success status and far past the length a
    // document has to clear. Everything in it — cookie banner,
    // navigation, contact block, footer — is the site's, so storing it
    // would file the site's copy under this case number.
    expect(await reparse(storedPayload(shell))).toEqual({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: "no fulltext parsed from the stored payload for 62013TO0488",
    });
  });

  test("reparse recomputes diagnostics when a stored URL is now valid", async () => {
    const outcome = await reparse({
      ...storedPayload(fulltextHtml),
      metadata: {
        celex: "62013TO0488",
        manifestationUri:
          "https://publications.europa.eu/resource/item?a=1&amp;amp;b=2",
        metadataUrlDiagnostics: {
          entries: [{ address: "manifestationUri", reason: "invalid-url" }],
          overflowCount: 0,
        },
      },
    });
    expect(outcome.type).toBe("parsed");
    if (outcome.type === "parsed") {
      expect(outcome.result.metadata).toHaveProperty(
        "manifestationUri",
        "https://publications.europa.eu/resource/item?a=1&amp;amp;b=2",
      );
      expect(outcome.result.metadata["metadataUrlDiagnostics"]).toBeUndefined();
    }
  });

  for (const current of [
    "ftp://example.org/new-type",
    "https://example.org/new-type?a=1&amp;amp;b=2",
  ]) {
    test(`historical four-variable listing replaces older stored root URL and diagnostic: ${current}`, async () => {
      const envelope = encodeSourceRawEnvelope({
        listing: JSON.stringify({
          ...firstFixtureBinding,
          type: { type: "uri", value: current },
        }),
        document: fulltextHtml,
      });
      const outcome = await reparse({
        ...storedPayload(fulltextHtml),
        raw: new TextEncoder().encode(envelope),
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        metadata: {
          celex: "62013TO0488",
          cdmType: "https://example.org/old-type",
          manifestationUri: "https://example.org/stored-item?a=1&amp;amp;b=2",
          languageUri: "https://example.org/stored-language",
          metadataUrlDiagnostics: {
            entries: [{ address: "cdmType", reason: "invalid-url" }],
            overflowCount: 0,
          },
        },
      });
      expect(outcome.type).toBe("parsed");
      if (outcome.type === "parsed") {
        expect(outcome.result.metadata).toHaveProperty(
          "manifestationUri",
          "https://example.org/stored-item?a=1&amp;amp;b=2",
        );
        expect(outcome.result.metadata).toHaveProperty(
          "languageUri",
          "https://example.org/stored-language",
        );
        if (current.startsWith("ftp:")) {
          expect(outcome.result.metadata).not.toHaveProperty("cdmType");
          expect(outcome.result.metadata).toHaveProperty(
            "metadataUrlDiagnostics",
            {
              entries: [{ address: "cdmType", reason: "unsafe-protocol" }],
              overflowCount: 0,
            },
          );
        } else {
          expect(outcome.result.metadata).toHaveProperty("cdmType", current);
          expect(
            outcome.result.metadata["metadataUrlDiagnostics"],
          ).toBeUndefined();
        }
      }
    });
  }

  test("a current six-variable listing replaces every owned stored URL with its stated spelling", async () => {
    const manifestationUri = "https://example.org/new-item?a=1&amp;amp;b=2";
    const languageUri = "https://example.org/new-language?a=1&amp;b=2";
    const cdmType = "https://example.org/new-type?a=1&amp;amp;b=2";
    const envelope = encodeSourceRawEnvelope({
      listing: JSON.stringify({
        ...enBinding,
        manifestation: { type: "uri", value: manifestationUri },
        language: { type: "uri", value: languageUri },
        type: { type: "uri", value: cdmType },
      }),
      document: fulltextHtml,
    });
    const outcome = await reparse({
      ...storedPayload(fulltextHtml),
      raw: new TextEncoder().encode(envelope),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      metadata: {
        celex: "62013TO0488",
        manifestationUri: "https://example.org/old-item",
        languageUri: "https://example.org/old-language",
        cdmType: "https://example.org/old-type",
      },
    });
    expect(outcome.type).toBe("parsed");
    if (outcome.type === "parsed") {
      expect(outcome.result.metadata).toMatchObject({
        manifestationUri,
        languageUri,
        cdmType,
      });
      expect(outcome.result.metadata["metadataUrlDiagnostics"]).toBeUndefined();
    }
  });

  test("malformed stored URL shapes produce exact defects without rejecting replay", async () => {
    const outcome = await reparse({
      ...storedPayload(fulltextHtml),
      metadata: {
        celex: "62013TO0488",
        manifestationUri: "ftp://example.org/item",
        manifestations: "not an array",
      },
    });
    expect(outcome.type).toBe("parsed");
    if (outcome.type === "parsed") {
      expect(outcome.result.metadata).toHaveProperty("metadataUrlDiagnostics", {
        entries: [
          { address: "manifestationUri", reason: "unsafe-protocol" },
          { address: "manifestations", reason: "unsupported-url-value" },
        ],
        overflowCount: 0,
      });
    }
  });

  test("re-parses a stored manifestation", async () => {
    // The other side of the rule: a payload that does carry the
    // converter's vocabulary still replays, or the assertion above would
    // hold of an adapter that had stopped re-parsing anything at all.
    const outcome = await reparse(storedPayload(fulltextHtml));

    if (outcome.type !== "parsed") {
      throw new TypeError(
        `Expected parsed, got ${outcome.type === "rejected" ? outcome.rejection : outcome.type}`,
      );
    }
    expect(outcome.result.fulltext ?? "").not.toBe("");
  });
});
