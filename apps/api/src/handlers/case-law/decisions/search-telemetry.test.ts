import { Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import fc from "fast-check";

import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import { observeRegistryRequest } from "@stll/business-registries/shared/request-observer";
import { assertProperty } from "@stll/property-testing";

import {
  countDroppedIdentityCandidates,
  reportMissingSearchSnippets,
} from "@/api/handlers/case-law/decisions/search";
import {
  admissionQueuedMs,
  CASE_LAW_SEARCH_STAGE,
  caseLawSearchCallPhrasings,
  caseLawSearchStageInContext,
  caseLawSearchTimeAccount,
  createCaseLawSearchTrace,
  DECISION_QUERY_CLASS,
  decisionQueryClass,
  RANKED_COUNTS_START,
  recordCaseLawSearchCall,
  recordSearchCallStatute,
  reportCaseLawSearchCompleted,
  runTracedCaseLawSearch,
  runWithSearchCallerSlotWait,
  SEARCH_CALL_KIND,
  SEARCH_CALL_OUTCOME,
  SEARCH_CALL_SURFACE,
  searchCoalescedCaseLawPhrasing,
  timeCaseLawSearchPhrasing,
  timeCaseLawSearchRead,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { HttpStatusResponse } from "@/api/http/status";
import {
  CORPUS_ENGINE_REQUEST_KIND,
  reportCorpusEngineAnswer,
  runAsCorpusEngineRequest,
} from "@/api/lib/legal-search/corpus-engine-answer";
import { reportCorpusAdmissionWait } from "@/api/lib/legal-search/corpus-index-admission";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import { createPublicSearchCoalescer } from "@/api/lib/legal-search/public-search-coalescer";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { OTLP_LOG_ATTRIBUTE_LIMIT } from "@/api/lib/observability/otlp-log-exporter";
import { runWithRequestId } from "@/api/lib/observability/request-context";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

/** The class the handler derives from the intent it already parsed. */
const classOf = (query: string) =>
  decisionQueryClass(parseDecisionQuery(query));

/** A time account with every stage at zero but the concurrent phase. */
const timeWith = (
  scanAndFacetsMs: number,
  unattributedMs = 0,
): Parameters<typeof reportCaseLawSearchCompleted>[0]["time"] => ({
  stages: {
    filterScope: 0,
    servingTarget: 0,
    provisionScope: 0,
    courtWeights: 0,
    identity: 0,
    resolve: 0,
    scanAndFacets: scanAndFacetsMs,
    pageRows: 0,
    pageDetails: 0,
    postScan: 0,
  },
  arms: { alternatesMs: 0, pageWordsMs: 0, countsMs: 0, topUpMs: 0 },
  admissionQueuedMs: 0,
  admissionWaitSumMs: 0,
  unattributedMs,
});

/** Every kind of engine request, named here rather than read from the code. */
const ENGINE_KINDS = [
  "scan",
  "highlight",
  "facets",
  "pageWords",
  "counts",
  "coverage",
  "other",
] as const;
const ENGINE_FIELDS = [
  "Requests",
  "Ms",
  "MaxMs",
  "Hits",
  "MaxHits",
  "Splits",
  "MaxSplits",
] as const;

/** The engine attributes of a record: zero but for `by`. */
const engineAttributesWith = (
  by: Partial<
    Record<
      (typeof ENGINE_KINDS)[number],
      Partial<Record<(typeof ENGINE_FIELDS)[number], number>>
    >
  > = {},
) =>
  Object.fromEntries(
    ENGINE_KINDS.flatMap((kind) =>
      ENGINE_FIELDS.map((field) => [
        `${kind}Engine${field}`,
        by[kind]?.[field] ?? 0,
      ]),
    ),
  );

describe("what a search reports about the entry", () => {
  test("a docket and an ECLI are identifier entries", () => {
    expect(classOf("22 Cdo 2653/2012")).toBe(DECISION_QUERY_CLASS.identifier);
    expect(classOf("ECLI:EU:C:2014:317")).toBe(DECISION_QUERY_CLASS.identifier);
  });

  test("a quoted entry is a phrase, an unquoted one is terms", () => {
    expect(classOf('"náhrada škody"')).toBe(DECISION_QUERY_CLASS.phrase);
    expect(classOf("náhrada škody")).toBe(DECISION_QUERY_CLASS.term);
  });

  test("a phrase in the quotes the jurisdictions print is a phrase", () => {
    // The entry ran as a phrase against the engine, so it is recorded as one:
    // the class comes from the tokenizer, not from a search for ASCII quotes.
    expect(classOf("„náhrada škody“")).toBe(DECISION_QUERY_CLASS.phrase);
    expect(classOf("«náhrada škody»")).toBe(DECISION_QUERY_CLASS.phrase);
  });

  test("a quote that opens no span is terms, as it ran", () => {
    expect(classOf('"náhrada škody')).toBe(DECISION_QUERY_CLASS.term);
  });

  test("an entry the tokenizer finds nothing in is empty", () => {
    expect(classOf("   ")).toBe(DECISION_QUERY_CLASS.empty);
    // Punctuation only: no searchable token, and the handler answers with an
    // empty page rather than querying the engine.
    expect(classOf("!!! ???")).toBe(DECISION_QUERY_CLASS.empty);
  });
});

describe("the completed-search record", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  /** A first page: the facet read ran beside the scan and outlasted it. */
  const searchEvent = {
    candidatesHydrated: 42,
    candidatesShared: 5,
    termCountsShared: 0,
    candidatesRanked: 300,
    candidatesProbed: 48,
    country: "cz" as string | undefined,
    db: {
      reads: 6,
      msByRead: {
        alternates: 3.2,
        candidates: 8.4,
        courtWeights: 1.4,
        identity: 0,
        page: 4.6,
        servingGeneration: 0.8,
        sourceRegistry: 2.4,
      },
    },
    earlyStopped: true,
    engineRequests: 3,
    // A filtered first page after another reader's: the facets whose query
    // the toggle left alone came from the cache, one joined a call already in
    // flight, and the rest went to the engine.
    facetCache: { hits: 4, misses: 2, sharedFlights: 1 },
    facetMs: 96.3,
    hitsReturned: 20,
    indexMs: 88.6,
    pageRowsRead: 20,
    partialPass: false,
    passagesScanned: 300,
    queryClass: classOf('"náhrada škody"'),
    roundCapHit: false,
    rounds: 1,
    highlightRounds: 1,
    rankedCountsEarlyReads: 0,
    rankedCountsStart: RANKED_COUNTS_START.none,
    hitDispositions: { malformed: 3, excluded: 2, drift: 1 },
    time: timeWith(97, 33),
    totalMs: 130.2,
  };

  describe("a search that does not complete", () => {
    const traced = async (
      run: Parameters<typeof runTracedCaseLawSearch<unknown>>[0]["run"],
    ) =>
      await Result.tryPromise({
        try: async () =>
          await runTracedCaseLawSearch<unknown>({
            country: "CZE",
            observer: "unobserved",
            run,
          }),
        catch: (cause) => cause,
      });

    test("names the phase and the read it was stuck in when it rejects", async () => {
      const cause = new Error("over budget");
      const outcome = await traced(async (trace, observer) => {
        observeRegistryRequest(observer);
        observeRegistryRequest(observer);
        trace.queryClass = "term";
        trace.phase = "scan_and_facets";
        await trace.dbTimer.time("candidates", async () => {
          throw cause;
        });
        return "unreached";
      });

      expect(Result.isError(outcome) && outcome.error).toBe(cause);
      expect(recording.records).toHaveLength(1);
      const record = recording.records.at(0);
      expect(record?.severityText).toBe("WARN");
      expect(record?.message).toBe("case_law.search.incomplete");
      expect(record?.attributes).toMatchObject({
        outcome: "failed",
        phase: "scan_and_facets",
        queryClass: "term",
        country: "CZE",
        dbUnfinishedReads: "candidates",
        engineRequests: 2,
        scanSettled: false,
        dbReads: 0,
      });
    });

    test("names the stage a search waits in, and the time no stage names is unattributed", async () => {
      let nowMs = 1000;
      const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
      const seen = [caseLawSearchStageInContext()];
      try {
        await traced(async (trace) => {
          seen.push(caseLawSearchStageInContext());
          await trace.stages.time(CASE_LAW_SEARCH_STAGE.resolve, async () => {
            seen.push(caseLawSearchStageInContext());
            nowMs += 20;
            return await Promise.resolve("resolved");
          });
          const end = trace.stages.begin(CASE_LAW_SEARCH_STAGE.pageDetails);
          seen.push(caseLawSearchStageInContext());
          nowMs += 15;
          end();
          seen.push(caseLawSearchStageInContext());
          nowMs += 30;
          throw new Error("after its stages");
        });
      } finally {
        clock.mockRestore();
      }

      expect(seen).toEqual([
        undefined,
        "unstaged",
        CASE_LAW_SEARCH_STAGE.resolve,
        CASE_LAW_SEARCH_STAGE.pageDetails,
        "unstaged",
      ]);
      expect(recording.records.at(0)?.attributes).toMatchObject({
        outcome: "failed",
        filterScopeMs: 0,
        servingTargetMs: 0,
        provisionScopeMs: 0,
        courtWeightsMs: 0,
        identityMs: 0,
        resolveMs: 20,
        scanAndFacetsMs: 0,
        pageRowsMs: 0,
        pageDetailsMs: 15,
        alternatesMs: 0,
        pageWordsMs: 0,
        postScanMs: 0,
        unattributedMs: 30,
        totalMs: 65,
      });
    });

    test("a read before the search that throws writes the phrasing's record once, naming the read", async () => {
      const trace = createCaseLawSearchTrace("CZE");
      await timeCaseLawSearchRead(
        trace,
        {
          stage: CASE_LAW_SEARCH_STAGE.provisionScope,
          phase: "provision_scope",
        },
        async () => await Promise.resolve("read"),
      );
      expect(trace.phase).toBe("serving_target");
      expect(recording.records).toEqual([]);

      const cause = new Error("read failed");
      const failing = async (phase: "filter_scope" | "provision_scope") =>
        await Result.tryPromise({
          try: async () =>
            await timeCaseLawSearchRead(
              trace,
              { stage: CASE_LAW_SEARCH_STAGE.filterScope, phase },
              async () => await Promise.reject(cause),
            ),
          catch: (error) => error,
        });
      const outcome = await failing("filter_scope");
      await failing("provision_scope");

      expect(Result.isError(outcome) && outcome.error).toBe(cause);
      expect(recording.records).toHaveLength(1);
      expect(recording.records.at(0)).toMatchObject({
        message: "case_law.search.incomplete",
        attributes: {
          outcome: "failed",
          phase: "filter_scope",
          country: "CZE",
        },
      });
    });

    test("reports what the engine said about each request, per kind, on the record it writes", async () => {
      await traced(async () => {
        runAsCorpusEngineRequest(CORPUS_ENGINE_REQUEST_KIND.scan, () => {
          reportCorpusEngineAnswer({ engineMs: 40.4, numHits: 900, splits: 6 });
          reportCorpusEngineAnswer({ engineMs: 12.2, numHits: 300, splits: 4 });
        });
        runAsCorpusEngineRequest(CORPUS_ENGINE_REQUEST_KIND.counts, () => {
          reportCorpusEngineAnswer({ engineMs: 3, numHits: null, splits: 2 });
        });
        // An answer that carries none of the three still counts as a request.
        reportCorpusEngineAnswer({
          engineMs: null,
          numHits: null,
          splits: null,
        });
        throw new Error("after its engine reads");
      });

      expect(recording.records.at(0)?.attributes).toMatchObject(
        engineAttributesWith({
          scan: {
            Requests: 2,
            Ms: 53,
            MaxMs: 40,
            Hits: 1200,
            MaxHits: 900,
            Splits: 10,
            MaxSplits: 6,
          },
          counts: { Requests: 1, Ms: 3, MaxMs: 3, Splits: 2, MaxSplits: 2 },
          other: { Requests: 1 },
        }),
      );
    });

    test("the completed record carries the engine answers of the search it ran in", async () => {
      await traced(async () => {
        runAsCorpusEngineRequest(CORPUS_ENGINE_REQUEST_KIND.highlight, () => {
          reportCorpusEngineAnswer({ engineMs: 7.6, numHits: 20, splits: 3 });
        });
        reportCaseLawSearchCompleted(searchEvent);
        return await Promise.resolve("answer");
      });

      expect(recording.records).toHaveLength(1);
      expect(recording.records.at(0)).toMatchObject({
        message: "case_law.search.completed",
        attributes: engineAttributesWith({
          highlight: {
            Requests: 1,
            Ms: 8,
            MaxMs: 8,
            Hits: 20,
            MaxHits: 20,
            Splits: 3,
            MaxSplits: 3,
          },
        }),
      });
    });

    test("an engine answer outside a search is counted nowhere", async () => {
      reportCorpusEngineAnswer({ engineMs: 5, numHits: 1, splits: 1 });
      await traced(async () => {
        throw new Error("before any engine read");
      });

      expect(recording.records.at(0)?.attributes).toMatchObject(
        engineAttributesWith(),
      );
    });

    test("counts an answer that says the budget ran out", async () => {
      await traced(
        async () =>
          new HttpStatusResponse(503, {
            code: PUBLIC_READ_TIMEOUT_CODE,
            message: "Public read timed out. Please try again.",
          }),
      );

      expect(recording.records.at(0)?.attributes).toMatchObject({
        outcome: "timed_out",
        phase: "serving_target",
      });
    });

    test("stays silent for a search with an answer or one already reported", async () => {
      await traced(async () => "answer");
      await traced(async (trace) => {
        trace.reported = true;
        throw new Error("after its record");
      });

      expect(recording.records).toEqual([]);
    });

    test("forwards each engine request to the caller's observer", async () => {
      const onRequest = mock(() => undefined);
      await runTracedCaseLawSearch<string>({
        country: undefined,
        observer: { onRequest, onError: () => undefined },
        run: async (_trace, observer) => {
          observeRegistryRequest(observer);
          return "answer";
        },
      });

      expect(onRequest).toHaveBeenCalledTimes(1);
    });
  });

  const emit = (event: Parameters<typeof reportCaseLawSearchCompleted>[0]) => {
    reportCaseLawSearchCompleted(event);
    const record = recording.records.at(0);
    if (record === undefined) {
      throw new Error("the search must emit exactly one record");
    }
    return record;
  };

  test("carries what the scan cost", () => {
    const record = emit(searchEvent);

    expect(record.severityText).toBe("INFO");
    expect(record.message).toBe("case_law.search.completed");
    expect(record.attributes).toEqual({
      queryClass: "phrase",
      country: "cz",
      partialPass: false,
      engineRequests: 3,
      rounds: 1,
      highlightRounds: 1,
      rankedCountsEarlyReads: 0,
      rankedCountsStart: "none",
      malformed: 3,
      excluded: 2,
      drift: 1,
      passagesScanned: 300,
      candidatesHydrated: 42,
      candidatesShared: 5,
      termCountsShared: 0,
      candidatesRanked: 300,
      candidatesProbed: 48,
      pageRowsRead: 20,
      hitsReturned: 20,
      indexMs: 89,
      facetMs: 96,
      facetCacheHits: 4,
      facetCacheMisses: 2,
      facetCacheSharedFlights: 1,
      filterScopeMs: 0,
      servingTargetMs: 0,
      provisionScopeMs: 0,
      courtWeightsMs: 0,
      identityMs: 0,
      resolveMs: 0,
      pageRowsMs: 0,
      pageDetailsMs: 0,
      alternatesMs: 0,
      pageWordsMs: 0,
      postScanMs: 0,
      scanAndFacetsMs: 97,
      countsMs: 0,
      topUpMs: 0,
      admissionQueuedMs: 0,
      admissionWaitSumMs: 0,
      unattributedMs: 33,
      ...engineAttributesWith(),
      dbReads: 6,
      dbMs: 20,
      dbAlternatesMs: 3,
      dbCandidatesMs: 8,
      dbCourtWeightsMs: 1,
      dbIdentityMs: 0,
      dbPageMs: 5,
      dbServingGenerationMs: 1,
      dbSourceRegistryMs: 2,
      totalMs: 130,
      roundCapHit: false,
      earlyStopped: true,
    });
    expect(recording.records).toHaveLength(1);
  });

  test("every search record stays within the attributes the exporter keeps", async () => {
    // Every optional field present: inside a call, a request and a budget,
    // the slowest phrasing incomplete, a statute arm and a caller-slot wait.
    const clock = { nowMs: 1000 };
    const performanceNow = spyOn(performance, "now").mockImplementation(
      () => clock.nowMs,
    );
    try {
      await runWithRequestId(
        "request-1",
        async () =>
          await runWithinRequestLatencyBudget(
            { label: "search_case_law", budgetMs: 60_000 },
            async () =>
              await runWithSearchCallerSlotWait(
                12,
                async () =>
                  await recordCaseLawSearchCall({
                    surface: SEARCH_CALL_SURFACE.mcp,
                    kind: SEARCH_CALL_KIND.countries,
                    profile: {
                      shape: {
                        intent: "term",
                        filter: "courts",
                        phrasings: "2-3",
                        page: "first",
                      },
                      phrasingCount: 2,
                      filterCount: 1,
                      courtFilter: "courts",
                    },
                    country: "CZE",
                    outcomeOf: () => SEARCH_CALL_OUTCOME.partial,
                    run: async () => {
                      await timeCaseLawSearchPhrasing({
                        index: 0,
                        run: async () =>
                          await runTracedCaseLawSearch({
                            country: "CZE",
                            observer: "unobserved",
                            run: async () => {
                              reportCaseLawSearchCompleted(searchEvent);
                              return await Promise.resolve("page");
                            },
                          }),
                        answered: () => true,
                      });
                      // The slowest phrasing stops: its record names its phase.
                      await Result.tryPromise({
                        try: async () =>
                          await timeCaseLawSearchPhrasing({
                            index: 1,
                            country: "SVK",
                            run: async () =>
                              await runTracedCaseLawSearch({
                                country: "SVK",
                                observer: "unobserved",
                                run: async (trace) => {
                                  trace.queryClass = "term";
                                  trace.partialPass = true;
                                  clock.nowMs += 5;
                                  return await Promise.reject(
                                    new Error("stopped"),
                                  );
                                },
                              }),
                            answered: () => true,
                          }),
                        catch: (cause) => cause,
                      });
                      // A statute jurisdiction outlasting the countries.
                      const statuteStartedAt = clock.nowMs;
                      clock.nowMs += 2;
                      recordSearchCallStatute({
                        country: "CZE",
                        startedAt: statuteStartedAt,
                        settledAt: clock.nowMs,
                        admissionWaitMs: 0,
                      });
                    },
                  }),
              ),
          ),
      );
    } finally {
      performanceNow.mockRestore();
    }

    expect(recording.records.map(({ message }) => message)).toEqual([
      "case_law.search.completed",
      "case_law.search.incomplete",
      "case_law.search_call.completed",
    ]);
    // Every optional field of the call's record is present.
    const callRecord = recording.records.find(
      ({ message }) => message === "case_law.search_call.completed",
    );
    expect(Object.keys(callRecord?.attributes ?? {})).toEqual(
      expect.arrayContaining([
        "requestId",
        "country",
        "firstResultMs",
        "slowestPhrasingMs",
        "beforePhrasingsMs",
        "statuteTailMs",
        "callerSlotWaitMs",
        "slowestPhrasingIndex",
        "slowestCountry",
        "slowestPhase",
        "statuteJurisdictions",
      ]),
    );
    expect(
      recording.records.flatMap(({ message, attributes = {} }) =>
        Object.keys(attributes).length > OTLP_LOG_ATTRIBUTE_LIMIT
          ? [[message, Object.keys(attributes).length]]
          : [],
      ),
    ).toEqual([]);
  });

  test("the database total is what its breakdown adds up to", () => {
    const attributes = emit(searchEvent).attributes ?? {};

    const parts = Object.entries(attributes).filter(
      ([key]) => key.startsWith("db") && key.endsWith("Ms") && key !== "dbMs",
    );
    // A read that grows has to show up in one of these, and a read nobody
    // named would make the two disagree.
    expect(parts).toHaveLength(7);
    const breakdown = parts.reduce((total, [, ms]) => total + Number(ms), 0);
    expect(Number(attributes["dbMs"])).toBe(breakdown);
  });

  test("carries no entry text and nothing the sanitizer had to drop", () => {
    const record = emit(searchEvent);

    // The class is all the record knows about the entry, and a dropped
    // attribute would mean a key the record should never have carried.
    for (const value of Object.values(record.attributes ?? {})) {
      expect(String(value)).not.toContain("náhrada");
    }
    expect(record.attributes).not.toHaveProperty("log.attributes_dropped");
  });

  test("omits the country an unscoped search does not have", () => {
    const record = emit({ ...searchEvent, country: undefined });

    expect(record.attributes).not.toHaveProperty("country");
  });

  test("the reader waits on the slower of the two concurrent reads", () => {
    const attributes = emit(searchEvent).attributes ?? {};

    // Neither their sum nor the faster arm: a request that added them would
    // charge the reader 185 ms of a 130 ms request, which is the misreading
    // the pair exists to prevent.
    const engineArms =
      Number(attributes["indexMs"]) + Number(attributes["facetMs"]);
    expect(engineArms).toBeGreaterThan(Number(attributes["totalMs"]));
    expect(Number(attributes["scanAndFacetsMs"])).toBeGreaterThanOrEqual(
      Math.max(Number(attributes["indexMs"]), Number(attributes["facetMs"])),
    );
    expect(Number(attributes["scanAndFacetsMs"])).toBeLessThan(engineArms);
  });

  test("a page that asked for no facets is charged none", () => {
    // A cursor page: the facet read never runs, so its own time is zero and
    // the registry read it would have made is absent from the breakdown too.
    const record = emit({
      ...searchEvent,
      db: {
        reads: 5,
        msByRead: { ...searchEvent.db.msByRead, sourceRegistry: 0 },
      },
      facetCache: { hits: 0, misses: 0, sharedFlights: 0 },
      facetMs: 0,
      time: timeWith(89),
    });
    const attributes = record.attributes ?? {};

    expect(attributes["facetMs"]).toBe(0);
    expect(attributes["facetCacheHits"]).toBe(0);
    expect(attributes["facetCacheMisses"]).toBe(0);
    expect(attributes["facetCacheSharedFlights"]).toBe(0);
    expect(attributes["dbSourceRegistryMs"]).toBe(0);
    expect(attributes["scanAndFacetsMs"]).toBe(89);
    expect(Number(attributes["scanAndFacetsMs"])).toBeGreaterThanOrEqual(
      Number(attributes["indexMs"]),
    );
  });
});

describe("the search-call record", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  const profile = {
    shape: {
      intent: "term",
      filter: "none",
      phrasings: "1",
      page: "first",
    },
    phrasingCount: 1,
    filterCount: 0,
    courtFilter: "none",
  } as const;

  const callRecords = () =>
    recording.records.filter(
      ({ message }) => message === "case_law.search_call.completed",
    );

  test("a call that throws writes its record once and rejects as it did", async () => {
    const cause = new Error("over budget");
    const outcome = await Result.tryPromise({
      try: async () =>
        await recordCaseLawSearchCall({
          surface: SEARCH_CALL_SURFACE.http,
          profile,
          country: "CZE",
          outcomeOf: (settled) =>
            settled.type === "thrown" && settled.error === cause
              ? SEARCH_CALL_OUTCOME.timeout
              : SEARCH_CALL_OUTCOME.failed,
          run: async () =>
            await timeCaseLawSearchPhrasing({
              index: 0,
              run: async () => {
                throw cause;
              },
              answered: () => true,
            }),
        }),
      catch: (error) => error,
    });

    expect(Result.isError(outcome) && outcome.error).toBe(cause);
    expect(callRecords()).toHaveLength(1);
    const attributes = callRecords().at(0)?.attributes ?? {};
    expect(attributes).toMatchObject({
      surface: "http",
      shape: "term/none/1/first",
      outcome: "timeout",
      phrasingRecords: 0,
      engineRequests: 0,
      dbMs: 0,
    });
    // A phrasing that threw answered nothing, though it took its time.
    expect(attributes).not.toHaveProperty("firstResultMs");
    expect(attributes).toHaveProperty("slowestPhrasingMs");
  });

  describe("a phrasing another search's flight serves", () => {
    const coalescer = () =>
      createPublicSearchCoalescer<string>({
        limits: { maxEntries: 8, maxBytes: 1_048_576, ttlMs: 60_000 },
        now: () => 0,
      });

    /**
     * One call of one phrasing through `search`; its record's outcome names
     * which caller it was, so the records can be told apart.
     */
    const callThrough = async ({
      search,
      outcome,
      signal,
      run,
    }: {
      search: ReturnType<typeof coalescer>["search"];
      outcome: (typeof SEARCH_CALL_OUTCOME)[keyof typeof SEARCH_CALL_OUTCOME];
      signal?: AbortSignal;
      run: () => Promise<string>;
    }) =>
      await Result.tryPromise({
        try: async () =>
          await recordCaseLawSearchCall({
            surface: SEARCH_CALL_SURFACE.http,
            profile,
            country: "CZE",
            outcomeOf: () => outcome,
            run: async () =>
              await timeCaseLawSearchPhrasing({
                index: 0,
                run: async () =>
                  await searchCoalescedCaseLawPhrasing(
                    async (ownRun) =>
                      await search({
                        key: "same entry",
                        signal,
                        cacheable: () => true,
                        run: ownRun,
                      }),
                    run,
                  ),
                answered: () => true,
              }),
          }),
        catch: (cause) => cause,
      });

    const coalescedBy = () =>
      new Map(
        callRecords().map(({ attributes }) => [
          attributes?.["outcome"],
          attributes?.["coalescedPhrasings"],
        ]),
      );

    test("is counted on its call whether the flight answers, fails or it leaves, and the phrasing that ran is not", async () => {
      for (const ending of ["answers", "fails", "leaves"] as const) {
        recording.restore();
        recording = installRecordingLogger();
        const { search } = coalescer();
        const started = Promise.withResolvers<undefined>();
        const engine = Promise.withResolvers<string>();
        const owner = callThrough({
          search,
          outcome: SEARCH_CALL_OUTCOME.hit,
          run: async () => {
            started.resolve(undefined);
            return await engine.promise;
          },
        });
        // db-await-in-loop: the joiner must find the owner's flight open.
        await started.promise;
        const leaving = new AbortController();
        const joiner = callThrough({
          search,
          outcome: SEARCH_CALL_OUTCOME.partial,
          signal: leaving.signal,
          run: async () => await Promise.reject(new Error("never runs")),
        });
        if (ending === "leaves") {
          leaving.abort(new Error("the caller left"));
          // db-await-in-loop: the joiner settles before the flight does.
          await joiner;
        }
        if (ending === "fails") {
          engine.reject(new Error("engine down"));
        } else {
          engine.resolve("page");
        }
        // db-await-in-loop: each ending is its own pair of calls.
        await Promise.all([owner, joiner]);

        expect({ ending, coalesced: coalescedBy() }).toEqual({
          ending,
          coalesced: new Map([
            ["hit", 0],
            ["partial", 1],
          ]),
        });
      }
    });

    test("is counted when a kept answer serves it", async () => {
      const { search } = coalescer();
      await callThrough({
        search,
        outcome: SEARCH_CALL_OUTCOME.hit,
        run: async () => await Promise.resolve("page"),
      });
      await callThrough({
        search,
        outcome: SEARCH_CALL_OUTCOME.partial,
        run: async () => await Promise.reject(new Error("never runs")),
      });

      expect(coalescedBy()).toEqual(
        new Map([
          ["hit", 0],
          ["partial", 1],
        ]),
      );
      expect(callRecords().at(1)?.attributes).toMatchObject({
        phrasingRecords: 0,
        phrasingCount: 1,
      });
    });
  });

  describe("a call across countries", () => {
    /** Every stage a slowest-phrasing record names, listed here, not read from the code. */
    const SLOWEST_STAGES = [
      "slowestFilterScopeMs",
      "slowestServingTargetMs",
      "slowestProvisionScopeMs",
      "slowestCourtWeightsMs",
      "slowestIdentityMs",
      "slowestResolveMs",
      "slowestScanAndFacetsMs",
      "slowestPageRowsMs",
      "slowestPageDetailsMs",
      "slowestPostScanMs",
    ] as const;

    /**
     * One country's search on a fake clock: `stages` in order, then `restMs`
     * no stage names; it completes with a record or is cancelled.
     */
    const countrySearch = async ({
      index,
      country,
      clock,
      stages,
      restMs,
      partialPass,
      ending,
      admissionWaitMs = 0,
    }: {
      index: number;
      country: string;
      clock: { nowMs: number };
      stages: readonly [
        (typeof CASE_LAW_SEARCH_STAGE)[keyof typeof CASE_LAW_SEARCH_STAGE],
        number,
      ][];
      restMs: number;
      partialPass: boolean;
      ending: "completes" | "cancelled";
      /** An engine slot it waited for before its stages, ending as they start. */
      admissionWaitMs?: number;
    }) =>
      await Result.tryPromise({
        try: async () =>
          await timeCaseLawSearchPhrasing({
            index,
            answered: () => true,
            run: async () =>
              await runTracedCaseLawSearch({
                country,
                observer: "unobserved",
                run: async (trace) => {
                  const startedAt = clock.nowMs;
                  trace.partialPass = partialPass;
                  if (admissionWaitMs > 0) {
                    reportCorpusAdmissionWait(admissionWaitMs);
                  }
                  for (const [stage, ms] of stages) {
                    // db-await-in-loop: stages of one search run in order.
                    await trace.stages.time(stage, async () => {
                      clock.nowMs += ms;
                      return await Promise.resolve(stage);
                    });
                  }
                  if (ending === "cancelled") {
                    // Stopped inside the top-up: its open stage is the remainder.
                    trace.phase = "partial_top_up";
                    clock.nowMs += restMs;
                    throw new DOMException("caller left", "AbortError");
                  }
                  clock.nowMs += restMs;
                  trace.reported = true;
                  const totalMs = clock.nowMs - startedAt;
                  reportCaseLawSearchCompleted({
                    ...searchEventFor(country),
                    partialPass,
                    time: caseLawSearchTimeAccount(trace, totalMs),
                    totalMs,
                  });
                  return "page";
                },
              }),
          }),
        catch: (cause) => cause,
      });

    const searchEventFor = (country: string) => ({
      candidatesHydrated: 1,
      candidatesShared: 0,
      termCountsShared: 0,
      candidatesRanked: 1,
      candidatesProbed: 1,
      country,
      db: {
        reads: 0,
        msByRead: {
          alternates: 0,
          candidates: 0,
          courtWeights: 0,
          identity: 0,
          page: 0,
          servingGeneration: 0,
          sourceRegistry: 0,
        },
      },
      earlyStopped: false,
      engineRequests: 2,
      facetCache: { hits: 0, misses: 0, sharedFlights: 0 },
      facetMs: 0,
      hitDispositions: { malformed: 0, excluded: 0, drift: 0 },
      hitsReturned: 1,
      highlightRounds: 1,
      rankedCountsEarlyReads: 0,
      rankedCountsStart: RANKED_COUNTS_START.none,
      indexMs: 0,
      pageRowsRead: 1,
      passagesScanned: 1,
      queryClass: "term" as const,
      roundCapHit: false,
      rounds: 1,
    });

    const callAcross = async (
      clock: { nowMs: number },
      slowest: "completes" | "cancelled",
    ) => {
      const performanceNow = spyOn(performance, "now").mockImplementation(
        () => clock.nowMs,
      );
      try {
        await recordCaseLawSearchCall({
          surface: SEARCH_CALL_SURFACE.mcp,
          kind: SEARCH_CALL_KIND.countries,
          profile,
          country: undefined,
          outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
          run: async () => {
            expect(caseLawSearchCallPhrasings()).toBeUndefined();
            await countrySearch({
              index: 0,
              country: "CZE",
              clock,
              stages: [[CASE_LAW_SEARCH_STAGE.scanAndFacets, 9]],
              restMs: 1,
              partialPass: false,
              ending: "completes",
            });
            await countrySearch({
              index: 1,
              country: "SVK",
              clock,
              stages: [
                [CASE_LAW_SEARCH_STAGE.servingTarget, 4],
                [CASE_LAW_SEARCH_STAGE.scanAndFacets, 40],
                [CASE_LAW_SEARCH_STAGE.postScan, 25],
              ],
              restMs: 6,
              partialPass: true,
              ending: slowest,
            });
            // Both statute jurisdictions ran beside the countries, from the
            // call's start, and settled inside its case-law span.
            // The faster one waited longer for engine slots: the record keeps
            // the longest wait, whichever jurisdiction was slowest.
            recordSearchCallStatute({
              country: "CZE",
              startedAt: 1000,
              settledAt: 1030.4,
              admissionWaitMs: 4,
            });
            recordSearchCallStatute({
              country: "SVK",
              startedAt: 1000,
              settledAt: 1012,
              admissionWaitMs: 9.4,
            });
            return "answer";
          },
        });
      } finally {
        performanceNow.mockRestore();
      }
      return callRecords().at(0)?.attributes ?? {};
    };

    test("counts countries that waited for the engine together once, and each in the sum", async () => {
      const clock = { nowMs: 1000 };
      const performanceNow = spyOn(performance, "now").mockImplementation(
        () => clock.nowMs,
      );
      try {
        await recordCaseLawSearchCall({
          surface: SEARCH_CALL_SURFACE.mcp,
          kind: SEARCH_CALL_KIND.countries,
          profile,
          country: undefined,
          outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
          run: async () => {
            // Both waited for the same 30 ms; the clock stands still, so
            // neither wait moves past the other however they interleave.
            await Promise.all(
              ["CZE", "SVK"].map(
                async (country, index) =>
                  await countrySearch({
                    index,
                    country,
                    clock,
                    stages: [],
                    restMs: 0,
                    partialPass: false,
                    ending: "completes",
                    admissionWaitMs: 30,
                  }),
              ),
            );
            return "answer";
          },
        });
      } finally {
        performanceNow.mockRestore();
      }
      expect(callRecords().at(0)?.attributes).toMatchObject({
        phrasingRecords: 2,
        admissionQueuedMs: 30,
        admissionWaitSumMs: 60,
        slowestAdmissionQueuedMs: 30,
        slowestAdmissionWaitSumMs: 30,
      });
    });

    test("names its slowest country, whose stages and remainder add up to its time", async () => {
      const attributes = await callAcross({ nowMs: 1000 }, "completes");

      expect(attributes).toMatchObject({
        kind: "countries",
        phrasingRecords: 2,
        partialPassPhrasings: 1,
        slowestPhrasingIndex: 1,
        slowestPhrasingSource: "recorded",
        slowestCountry: "SVK",
        slowestOutcome: "completed",
        slowestTotalMs: 75,
        slowestServingTargetMs: 4,
        slowestScanAndFacetsMs: 40,
        slowestPostScanMs: 25,
        slowestUnattributedMs: 6,
        slowestPartialPass: true,
        slowestEngineRequests: 2,
        statuteJurisdictions: 2,
        slowestStatuteCountry: "CZE",
        slowestStatuteMs: 30,
        statuteAdmissionWaitMaxMs: 9,
        beforePhrasingsMs: 0,
        phrasingSpanMs: 85,
        statuteTailMs: 0,
        afterPhrasingsMs: 0,
        totalMs: 85,
      });
      expect(attributes).not.toHaveProperty("slowestPhase");
      const named = SLOWEST_STAGES.reduce(
        (sum, stage) => sum + Number(attributes[stage]),
        0,
      );
      expect(named + Number(attributes["slowestUnattributedMs"])).toBe(
        Number(attributes["slowestTotalMs"]),
      );
    });

    test("names a cancelled country as its slowest, with the stages it ran", async () => {
      const attributes = await callAcross({ nowMs: 1000 }, "cancelled");

      // A cancelled search is still the slowest record, its account whole,
      // and the line says it stopped and where.
      expect(attributes).toMatchObject({
        phrasingRecords: 2,
        slowestPhrasingSource: "recorded",
        slowestCountry: "SVK",
        slowestOutcome: "failed",
        slowestPhase: "partial_top_up",
        slowestTotalMs: 75,
        slowestServingTargetMs: 4,
        slowestScanAndFacetsMs: 40,
        slowestPostScanMs: 25,
        slowestUnattributedMs: 6,
        slowestPartialPass: true,
      });
      expect(
        recording.records
          .filter(({ message }) => message === "case_law.search.incomplete")
          .map(({ attributes: record }) => ({
            country: record?.["country"],
            outcome: record?.["outcome"],
            partialPass: record?.["partialPass"],
          })),
      ).toEqual([{ country: "SVK", outcome: "failed", partialPass: true }]);
    });

    /** A `countries` call on a fake clock; `run` moves the clock itself. */
    const callOnClock = async (
      clock: { nowMs: number },
      run: () => Promise<unknown>,
    ) => {
      const performanceNow = spyOn(performance, "now").mockImplementation(
        () => clock.nowMs,
      );
      try {
        await recordCaseLawSearchCall({
          surface: SEARCH_CALL_SURFACE.mcp,
          kind: SEARCH_CALL_KIND.countries,
          profile,
          country: undefined,
          outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
          run,
        });
      } finally {
        performanceNow.mockRestore();
      }
      return callRecords().at(0)?.attributes ?? {};
    };

    test("a statute arm outlasting the countries is its own tail, not case-law time", async () => {
      const clock = { nowMs: 1000 };
      const attributes = await callOnClock(clock, async () => {
        await countrySearch({
          index: 0,
          country: "CZE",
          clock,
          stages: [[CASE_LAW_SEARCH_STAGE.scanAndFacets, 9]],
          restMs: 1,
          partialPass: false,
          ending: "completes",
        });
        clock.nowMs = 1040;
        recordSearchCallStatute({
          country: "CZE",
          startedAt: 1000,
          settledAt: 1040,
          admissionWaitMs: 0,
        });
        clock.nowMs += 5;
        return "answer";
      });

      expect(attributes).toMatchObject({
        beforePhrasingsMs: 0,
        phrasingSpanMs: 10,
        statuteTailMs: 30,
        afterPhrasingsMs: 5,
        totalMs: 45,
      });
    });

    test("a call in which only statutes ran starts its span at them", async () => {
      const clock = { nowMs: 1000 };
      const attributes = await callOnClock(clock, async () => {
        clock.nowMs = 1020;
        recordSearchCallStatute({
          country: "CZE",
          startedAt: 1003,
          settledAt: 1020,
          admissionWaitMs: 0,
        });
        clock.nowMs += 2;
        return "answer";
      });

      expect(attributes).toMatchObject({
        beforePhrasingsMs: 3,
        phrasingSpanMs: 0,
        statuteTailMs: 17,
        afterPhrasingsMs: 2,
        totalMs: 22,
      });
      expect(attributes).not.toHaveProperty("slowestPhrasingSource");
    });

    test("a call in which nothing was searched carries only its total", async () => {
      const clock = { nowMs: 1000 };
      const attributes = await callOnClock(clock, async () => {
        clock.nowMs += 4;
        return await Promise.resolve("answer");
      });

      expect(attributes["totalMs"]).toBe(4);
      expect(attributes).not.toHaveProperty("beforePhrasingsMs");
      expect(attributes).not.toHaveProperty("phrasingSpanMs");
    });

    test("a slowest phrasing another search served, or one that never traced, is named as such", async () => {
      for (const source of ["coalesced", "untraced"] as const) {
        recording.restore();
        recording = installRecordingLogger();
        const clock = { nowMs: 1000 };
        // db-await-in-loop: each source is its own call.
        const attributes = await callOnClock(clock, async () => {
          await countrySearch({
            index: 0,
            country: "CZE",
            clock,
            stages: [[CASE_LAW_SEARCH_STAGE.scanAndFacets, 9]],
            restMs: 1,
            partialPass: false,
            ending: "completes",
          });
          await Result.tryPromise({
            try: async () =>
              await timeCaseLawSearchPhrasing({
                index: 1,
                country: "SVK",
                answered: () => true,
                run: async () => {
                  clock.nowMs += 50;
                  if (source === "untraced") {
                    throw new Error("before its search began");
                  }
                  // Another search's flight answers; its own run never starts.
                  return await searchCoalescedCaseLawPhrasing(
                    async () => await Promise.resolve("page"),
                    async () => await Promise.reject(new Error("never runs")),
                  );
                },
              }),
            catch: (cause) => cause,
          });
          return "answer";
        });

        // No breakdown of the faster phrasing stands in for it.
        expect({
          source,
          slowest: Object.fromEntries(
            Object.entries(attributes).filter(([name]) =>
              name.startsWith("slowest"),
            ),
          ),
        }).toEqual({
          source,
          slowest: {
            slowestPhrasingMs: 50,
            slowestPhrasingIndex: 1,
            slowestPhrasingSource: source,
            slowestCountry: "SVK",
          },
        });
      }
    });
  });

  test("carries the caller's slot wait when the run that holds the slot says so", async () => {
    const call = async () =>
      await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        profile,
        country: "CZE",
        outcomeOf: () => SEARCH_CALL_OUTCOME.miss,
        run: async () => await Promise.resolve("answer"),
      });
    await runWithSearchCallerSlotWait(250.4, call);
    await call();

    expect(
      callRecords().map(({ attributes }) => attributes?.["callerSlotWaitMs"]),
    ).toEqual([250, undefined]);
  });

  test("a statute timed outside any call is dropped", async () => {
    recordSearchCallStatute({
      country: "CZE",
      startedAt: 0,
      settledAt: 5,
      admissionWaitMs: 0,
    });
    await recordCaseLawSearchCall({
      surface: SEARCH_CALL_SURFACE.mcp,
      profile,
      country: "CZE",
      outcomeOf: () => SEARCH_CALL_OUTCOME.miss,
      run: async () => await Promise.resolve("answer"),
    });

    expect(callRecords().at(0)?.attributes).not.toHaveProperty(
      "statuteJurisdictions",
    );
  });

  test("a phrasing's records carry the index it was given, not its start order", async () => {
    await recordCaseLawSearchCall({
      surface: SEARCH_CALL_SURFACE.mcp,
      profile,
      country: "CZE",
      outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
      run: async () =>
        await timeCaseLawSearchPhrasing({
          index: 3,
          run: async () => {
            await Result.tryPromise({
              try: async () =>
                await runTracedCaseLawSearch({
                  country: "CZE",
                  observer: "unobserved",
                  run: async () => {
                    throw new Error("stopped");
                  },
                }),
              catch: (cause) => cause,
            });
            return "page";
          },
          answered: () => true,
        }),
    });

    expect(
      recording.records
        .filter(({ message }) => message === "case_law.search.incomplete")
        .map(({ attributes }) => attributes?.["phrasingIndex"]),
    ).toEqual([3]);
  });

  test("a phrasing record outside any call is left alone", () => {
    reportCaseLawSearchCompleted({
      candidatesHydrated: 1,
      candidatesShared: 0,
      termCountsShared: 0,
      candidatesRanked: 1,
      candidatesProbed: 1,
      country: "CZE",
      db: {
        reads: 0,
        msByRead: {
          alternates: 0,
          candidates: 0,
          courtWeights: 0,
          identity: 0,
          page: 0,
          servingGeneration: 0,
          sourceRegistry: 0,
        },
      },
      earlyStopped: false,
      engineRequests: 1,
      facetCache: { hits: 0, misses: 0, sharedFlights: 0 },
      facetMs: 0,
      hitDispositions: { malformed: 0, excluded: 0, drift: 0 },
      hitsReturned: 0,
      highlightRounds: 0,
      rankedCountsEarlyReads: 0,
      rankedCountsStart: RANKED_COUNTS_START.none,
      indexMs: 0,
      pageRowsRead: 0,
      partialPass: false,
      passagesScanned: 0,
      queryClass: "term",
      roundCapHit: false,
      rounds: 1,
      time: timeWith(0),
      totalMs: 1,
    });

    expect(recording.records.map(({ message }) => message)).toEqual([
      "case_law.search.completed",
    ]);
  });

  test("timing a phrasing outside a call is a programming error", async () => {
    const outcome = await Result.tryPromise({
      try: async () =>
        await timeCaseLawSearchPhrasing({
          index: 0,
          run: async () => await Promise.resolve("page"),
          answered: () => true,
        }),
      catch: (error) => error,
    });

    expect(Result.isError(outcome)).toBe(true);
  });
});

describe("incomplete search-answer counters", () => {
  test("counts identity candidates dropped before an empty page is folded", () => {
    const dropped = (
      candidateCount: number,
      rehydratedCandidateCount: number,
      window: { offset: number; limit: number },
    ) =>
      countDroppedIdentityCandidates({
        candidateCount,
        rehydratedCandidateCount,
        ...window,
      });
    expect(dropped(2, 0, { offset: 0, limit: 20 })).toBe(2);
    expect(dropped(3, 2, { offset: 0, limit: 2 })).toBe(0);
  });

  test("counts only drops inside the requested page window", () => {
    const window = { offset: 2, limit: 2 };
    // Five candidates, three rehydrated: page two (positions 2-3) lost one.
    expect(
      countDroppedIdentityCandidates({
        candidateCount: 5,
        rehydratedCandidateCount: 3,
        ...window,
      }),
    ).toBe(1);
    // Surviving candidates still fill the requested page.
    expect(
      countDroppedIdentityCandidates({
        candidateCount: 9,
        rehydratedCandidateCount: 5,
        offset: 0,
        limit: 2,
      }),
    ).toBe(0);
    // A window past every candidate drops nothing.
    expect(
      countDroppedIdentityCandidates({
        candidateCount: 3,
        rehydratedCandidateCount: 1,
        offset: 10,
        limit: 2,
      }),
    ).toBe(0);
  });

  test("counts a missing snippet only when its hit is served", () => {
    const recording = installRecordingLogger();
    try {
      reportMissingSearchSnippets({
        ranked: [
          {
            id: "served",
            score: 2,
            lexicalScore: 2,
            citationAuthority: 0,
          },
          {
            id: "unserved",
            score: 1,
            lexicalScore: 1,
            citationAuthority: 0,
          },
        ],
        servedIds: new Set(["served"]),
        snippetById: new Map(),
      });

      expect(recording.records).toEqual([
        {
          severityText: "INFO",
          message: "case_law.answer.incomplete",
          attributes: {
            surface: "search",
            reason: "snippet_missing",
            count: 1,
          },
        },
      ]);
    } finally {
      recording.restore();
    }
  });
});

describe("the time a search spent queued for the engine", () => {
  test("waits that overlap count once in the queued time and each in the sum", () => {
    assertProperty(
      "waits that overlap count once in the queued time and each in the sum",
      fc.property(
        fc.array(
          fc.record({
            endedAtMs: fc.integer({ min: 0, max: 200 }),
            waitedMs: fc.integer({ min: 0, max: 60 }),
          }),
          { maxLength: 12 },
        ),
        (waits) => {
          // Brute force over whole milliseconds: each one some wait covers.
          const covered = new Set(
            waits.flatMap(({ endedAtMs, waitedMs }) =>
              Array.from(
                { length: waitedMs },
                (_, at) => endedAtMs - waitedMs + at,
              ),
            ),
          );
          const queued = admissionQueuedMs(waits);
          expect(queued).toBe(covered.size);
          expect(queued).toBeLessThanOrEqual(
            waits.reduce((sum, { waitedMs }) => sum + waitedMs, 0),
          );
          expect(queued).toBeGreaterThanOrEqual(
            Math.max(0, ...waits.map(({ waitedMs }) => waitedMs)),
          );
        },
      ),
    );
  });

  test("a search whose reads waited together reports the wait once and the sum beside it", async () => {
    const performanceNow = spyOn(performance, "now").mockImplementation(
      () => 1000,
    );
    try {
      const account = await runTracedCaseLawSearch({
        country: "CZE",
        observer: "unobserved",
        run: async (trace) => {
          // Three reads that waited for the same 100 ms, reported as they end.
          reportCorpusAdmissionWait(100);
          reportCorpusAdmissionWait(100);
          reportCorpusAdmissionWait(100);
          trace.reported = true;
          return await Promise.resolve(caseLawSearchTimeAccount(trace, 150));
        },
      });
      expect(account.admissionQueuedMs).toBe(100);
      expect(account.admissionWaitSumMs).toBe(300);
    } finally {
      performanceNow.mockRestore();
    }
  });
});
