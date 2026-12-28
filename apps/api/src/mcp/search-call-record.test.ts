import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  countedSearchTotal,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import { observeRegistryRequest } from "@stll/business-registries/shared/request-observer";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  recordCaseLawSearchCall,
  reportCaseLawSearchCompleted,
  runTracedCaseLawSearch,
  SEARCH_CALL_OUTCOME,
  SEARCH_CALL_SURFACE,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { HttpStatusResponse } from "@/api/http/status";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_ENGINE_REQUEST_KIND,
  emptyCorpusEngineTally,
  runWithCorpusEngineTally,
} from "@/api/lib/legal-search/corpus-engine-answer";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import { SEARCH_INDEX_UNAVAILABLE_CODE } from "@/api/lib/legal-search/search-index-unavailable";
import type { LogRecord } from "@/api/lib/observability/logger";
import { runCaseLawPhrasing } from "@/api/mcp/stella-tools-case-law-helpers";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  installRecordingLogger,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const state = createTestState({ file: import.meta.path, config: env });

const CALL_RECORD = "case_law.search_call.completed";
const PHRASING_RECORDS = new Set([
  "case_law.search.completed",
  "case_law.search.incomplete",
]);

/**
 * The work fields a call sums from its phrasings' records. Not
 * `admissionQueuedMs`: a call counts phrasings that queued together once.
 */
const WORK_FIELDS = [
  "engineRequests",
  "scanEngineRequests",
  "highlightEngineRequests",
  "facetsEngineRequests",
  "pageWordsEngineRequests",
  "countsEngineRequests",
  "coverageEngineRequests",
  "otherEngineRequests",
  "rounds",
  "highlightRounds",
  "passagesScanned",
  "candidatesHydrated",
  "candidatesShared",
  "termCountsShared",
  "candidatesRanked",
  "candidatesProbed",
  "pageRowsRead",
  "dbReads",
  "dbMs",
  "dbAlternatesMs",
  "dbCandidatesMs",
  "dbCourtWeightsMs",
  "dbIdentityMs",
  "dbPageMs",
  "dbServingGenerationMs",
  "dbSourceRegistryMs",
  "filterScopeMs",
  "servingTargetMs",
  "provisionScopeMs",
  "courtWeightsMs",
  "identityMs",
  "resolveMs",
  "pageRowsMs",
  "pageDetailsMs",
  "alternatesMs",
  "pageWordsMs",
  "postScanMs",
  "scanAndFacetsMs",
  "countsMs",
  "topUpMs",
  "admissionWaitSumMs",
  "unattributedMs",
] as const;

const hitFor = (query: string) => ({
  caseNumber: "29 Cdo 123/2024",
  caseNumberType: "case-number" as const,
  citationAuthority: 0,
  citationCount: 0,
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  decisionDate: "2024-02-01",
  decisionId: `dec_${query.length}`,
  decisionType: "judgment",
  decisionTypeKind: "judgment",
  ecli: null,
  headline: "hit",
  language: "cs",
  languageAlternates: [],
  textWithheldReason: null,
  headnote: { type: "absent", reason: "not_published" },
  keywords: null,
  textAvailability: "available",
  matchingPassages: 1,
  match: "all_terms",
  matchedTerms: [],
  missingTerms: [],
  sourceUrl: "https://example.test",
});

const pageOf = (query: string, hits: ReturnType<typeof hitFor>[]) => ({
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  pageReach: SEARCH_PAGE_REACH.REACHED,
  facets: null,
  hits,
  nextCursor: null,
  total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, hits.length),
  queryUsed: query,
  warnings: [],
});

/**
 * Writes the record the real search writes for one answered phrasing, with
 * work that differs per phrasing so a sum cannot pass by coincidence.
 */
const reportAnsweredPhrasing = (query: string, hitsReturned: number) => {
  const n = query.length;
  const engine = emptyCorpusEngineTally();
  for (const [index, kind] of Object.values(
    CORPUS_ENGINE_REQUEST_KIND,
  ).entries()) {
    engine[kind].requests = n + index;
  }
  const report = () =>
    reportCaseLawSearchCompleted({
      candidatesHydrated: 10 * n,
      candidatesShared: n,
      termCountsShared: 0,
      candidatesRanked: 20 * n,
      candidatesProbed: 5 * n,
      country: "CZE",
      db: {
        reads: n,
        msByRead: {
          alternates: 1.2,
          candidates: 3 * n + 0.4,
          courtWeights: 0.6,
          identity: 0,
          page: n + 0.3,
          servingGeneration: 0.8,
          sourceRegistry: 1.5,
        },
      },
      earlyStopped: false,
      engineRequests: n + 1,
      facetCache: { hits: 0, misses: 0 },
      facetMs: 0,
      hitDispositions: { malformed: 0, excluded: 0, drift: 0 },
      hitsReturned,
      highlightRounds: 1,
      rankedCountsEarlyReads: 0,
      rankedCountsStart: "none",
      indexMs: 5,
      pageRowsRead: hitsReturned,
      partialPass: false,
      passagesScanned: 100 * n,
      queryClass: "term",
      roundCapHit: false,
      rounds: n % 3,
      time: {
        stages: {
          filterScope: 0,
          servingTarget: 1,
          provisionScope: 0,
          courtWeights: 0,
          identity: 0,
          resolve: n,
          scanAndFacets: 7,
          pageRows: 2,
          pageDetails: 1 + (n % 4),
          postScan: 0,
        },
        arms: { alternatesMs: 1, pageWordsMs: n % 4, countsMs: 0, topUpMs: 0 },
        admissionQueuedMs: 0,
        admissionWaitSumMs: n % 2,
        unattributedMs: 1,
      },
      totalMs: 9,
    });
  runWithCorpusEngineTally(engine, report);
};

/**
 * Stands in for the search handler, one phrasing per call: `slow…` runs out
 * of time after one engine request, `down` finds no index, `none` answers an
 * empty page, and anything else answers one hit.
 */
/** The call scope each phrasing was handed, in call order. */
const scopesSeen: unknown[] = [];

const searchPhrasing = async ({
  body: { query },
  callScope,
}: {
  body: { query: string };
  callScope?: unknown;
}) => {
  scopesSeen.push(callScope);
  if (query.startsWith("slow")) {
    return await runTracedCaseLawSearch({
      country: "CZE",
      observer: "unobserved",
      run: async (_trace, observer) => {
        observeRegistryRequest(observer);
        return await Promise.resolve(
          new HttpStatusResponse(503, {
            code: PUBLIC_READ_TIMEOUT_CODE,
            message: "Public read timed out. Please try again.",
          }),
        );
      },
    });
  }
  if (query === "down") {
    return new HttpStatusResponse(503, {
      code: SEARCH_INDEX_UNAVAILABLE_CODE,
      message: "unavailable",
    });
  }
  const hits = query === "none" ? [] : [hitFor(query)];
  reportAnsweredPhrasing(query, hits.length);
  return pageOf(query, hits);
};

const callSearch = async (args: Record<string, unknown>) => {
  state.setConfig("FEATURE_PUBLIC_LAW", true);
  const { safeDb, scopedDb } = createScopedDbMock({
    query: { organizationSettings: { findFirst: async () => undefined } },
  });
  const context = authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(async () => undefined),
    safeDb,
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: {
      readCaseLawCourtNames: async () => ["Nejvyšší soud"],
      searchDecisionsHandler: asTestRaw(searchPhrasing),
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
  return await handleMcpToolCall({
    args: { country: "CZE", ...args },
    context,
    mode: "default",
    toolName: "search_case_law",
  });
};

describe("one search_case_law call writes one call record", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  const callRecord = (): LogRecord => {
    const records = recording.records.filter(
      ({ message }) => message === CALL_RECORD,
    );
    expect(records).toHaveLength(1);
    return records.at(0) ?? expect.unreachable();
  };

  const phrasingRecords = () =>
    recording.records.filter(({ message }) => PHRASING_RECORDS.has(message));

  /** The call's work is its phrasing records' work, field by field. */
  const expectSummedWork = (record: LogRecord) => {
    const phrasings = phrasingRecords();
    expect(record.attributes?.["phrasingRecords"]).toBe(phrasings.length);
    for (const field of WORK_FIELDS) {
      const sum = phrasings.reduce(
        (total, { attributes }) => total + Number(attributes?.[field] ?? 0),
        0,
      );
      expect({ field, value: record.attributes?.[field] }).toEqual({
        field,
        value: sum,
      });
    }
  };

  test.each([
    {
      name: "a hit, one phrasing",
      args: { queries: ["náhrada škody"] },
      outcome: "hit",
      shape: "term/none/1/first",
      phrasings: 1,
    },
    {
      name: "a hit, three phrasings in one court",
      args: {
        queries: [
          "náhrada škody",
          '"odpovědnost za škodu"',
          "22 Cdo 2653/2012",
        ],
        court: "Nejvyšší soud",
      },
      outcome: "hit",
      shape: "phrase/court/2-3/first",
      phrasings: 3,
      profile: { phrasingCount: 3, filterCount: 1, courtFilter: "court" },
    },
    {
      name: "a miss, five phrasings with a date range",
      args: {
        queries: ["none", "none", "none", "none", "none"],
        date_from: "2020-01-01",
      },
      outcome: "miss",
      shape: "term/other/4-5/first",
      phrasings: 5,
      profile: { phrasingCount: 5, filterCount: 1, courtFilter: "none" },
    },
    {
      name: "a partial page, one phrasing out of time",
      args: { queries: ["náhrada škody", "slow"] },
      outcome: "partial",
      shape: "term/none/2-3/first",
      phrasings: 2,
    },
    {
      name: "a timeout, every phrasing out of time",
      args: { queries: ["slow", "slow too"] },
      outcome: "timeout",
      shape: "term/none/2-3/first",
      phrasings: 2,
    },
    {
      name: "capacity, no index",
      args: { queries: ["down"] },
      outcome: "capacity",
      shape: "term/none/1/first",
      phrasings: 0,
    },
  ])("$name", async ({ args, outcome, shape, phrasings, ...expected }) => {
    await callSearch(args);

    const record = callRecord();
    expect(record.attributes).toMatchObject({
      surface: "mcp",
      outcome,
      shape,
      country: "CZE",
    });
    expect(phrasingRecords()).toHaveLength(phrasings);
    expectSummedWork(record);
    const attributes = record.attributes ?? {};
    const totalMs = Number(attributes["totalMs"]);
    expect(attributes).toMatchObject({
      phrasingCount: args.queries.length,
      coalescedPhrasings: 0,
      ...("profile" in expected ? expected.profile : {}),
    });
    // Every phrasing record names the call it ran in and its own place in it.
    const callId = attributes["callId"];
    expect(callId).toEqual(expect.any(String));
    const phrasingAttributes = phrasingRecords().map(
      (phrasing) => phrasing.attributes ?? {},
    );
    for (const phrasing of phrasingAttributes) {
      expect(phrasing["callId"]).toBe(callId);
    }
    expect(
      phrasingAttributes
        .map((phrasing) => Number(phrasing["phrasingIndex"]))
        .toSorted((left, right) => left - right),
    ).toEqual(phrasingAttributes.map((_phrasing, index) => index));
    // The call's own time: before, during and after its phrasings.
    const spans =
      Number(attributes["beforePhrasingsMs"]) +
      Number(attributes["phrasingSpanMs"]) +
      Number(attributes["afterPhrasingsMs"]);
    expect(Math.abs(spans - totalMs)).toBeLessThanOrEqual(2);
    expect(Number(attributes["slowestPhrasingMs"])).toBeLessThanOrEqual(
      totalMs,
    );
    if (outcome === "hit" || outcome === "miss" || outcome === "partial") {
      expect(Number(attributes["firstResultMs"])).toBeLessThanOrEqual(totalMs);
    } else {
      // Nothing answered a page, so there was no first result to time.
      expect(attributes).not.toHaveProperty("firstResultMs");
    }
    for (const value of Object.values(attributes)) {
      expect(String(value)).not.toContain("náhrada");
      expect(String(value)).not.toContain("Nejvyšší");
    }
    expect(attributes).not.toHaveProperty("log.attributes_dropped");
  });

  test("a phrasing keeps its query's place when an earlier query has no next page", async () => {
    await recordCaseLawSearchCall({
      surface: SEARCH_CALL_SURFACE.mcp,
      profile: {
        shape: {
          intent: "term",
          filter: "none",
          phrasings: "2-3",
          page: "deep",
        },
        phrasingCount: 2,
        filterCount: 0,
        courtFilter: "none",
      },
      country: "CZE",
      outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
      run: async () => [
        await runCaseLawPhrasing({ type: "ended" }, 0, async () =>
          panic("An exhausted query searches nothing"),
        ),
        await runCaseLawPhrasing({ type: "first" }, 1, async () => {
          reportAnsweredPhrasing("second", 1);
          return await Promise.resolve(
            asTestRaw(pageOf("second", [hitFor("second")])),
          );
        }),
      ],
    });

    expect(
      phrasingRecords().map(({ attributes }) => attributes?.["phrasingIndex"]),
    ).toEqual([1]);
  });

  test("the phrasings of one call share one call scope, and calls do not", async () => {
    scopesSeen.length = 0;
    await callSearch({ queries: ["náhrada škody", "odpovědnost", "škoda"] });
    await callSearch({ queries: ["náhrada škody", "odpovědnost"] });
    expect(scopesSeen).toHaveLength(5);
    const [first, ...sameCall] = scopesSeen.slice(0, 3);
    expect(first).toBeObject();
    for (const scope of sameCall) {
      expect(scope).toBe(first);
    }
    const [second, secondSibling] = scopesSeen.slice(3);
    expect(second).toBe(secondSibling);
    expect(second).not.toBe(first);
  });

  test("a call the tool refuses before searching is still one record", async () => {
    // A provision the parser cannot read is refused before any search.
    await callSearch({ queries: ["náhrada"], provision: "§ abc" });

    expect(callRecord().attributes).toMatchObject({
      outcome: "refused",
      shape: "term/provision/1/first",
      phrasingRecords: 0,
    });
  });
});
