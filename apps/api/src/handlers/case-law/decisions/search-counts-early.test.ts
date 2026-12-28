import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { FACET_COUNT_TYPE } from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";

import {
  createCorpusSearchAdmission,
  runAsCorpusSearchCaller,
  runWithCorpusAdmissionEntrySink,
} from "@/api/lib/legal-search/corpus-index-admission";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import { runBoundedRequestStep } from "@/api/lib/load/request-latency-budget";
import {
  searchCaseLawArgs,
  searchCaseLawCallProfile,
} from "@/api/mcp/stella-tools-case-law-helpers";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { rankedCountsStartOf, startCountsBesideScan } from "./search";
import { planRankedSearch, rankedSearchShape } from "./search-ranked";
import { relaxedTopUpOutcome } from "./search-relaxed";
import {
  RANKED_COUNTS_START,
  recordCaseLawSearchCall,
  SEARCH_CALL_OUTCOME,
  SEARCH_CALL_SURFACE,
} from "./search-telemetry";

const shape = rankedSearchShape({
  decisionTerms: corpusIndexDecisionTerms(CORPUS_INDEX_MANIFESTS.case_law_v11),
  text: "zástava hypotéka",
  sort: "relevance",
  strict: false,
  functionWords: null,
  queryVariant: "off",
  jurisdiction: "CZE",
});
const PLAN = planRankedSearch(
  shape.type === "ranked" ? shape : panic("expected a ranked shape"),
  {
    fields: caseLawCorpusQueryFields({
      generation: "case_law_v11",
      jurisdiction: "CZE",
      language: undefined,
    }),
    legalAlternatives: null,
    filterClauses: [],
  },
);

/** Whether the counts started beside the scan, inside a call of these phrasings. */
const startedIn = async (
  queries: string[] | null,
  hasRoom: (requests: readonly number[]) => boolean = () => true,
) => {
  let started = 0;
  const read = () => async () => {
    started += 1;
    return await Promise.resolve(0);
  };
  const start = async () => {
    using step = startCountsBesideScan({
      plan: PLAN,
      read,
      scanEntered: Promise.resolve(undefined),
      hasRoom,
    });
    await (step?.settle({ budgetMs: 1000 }) ?? Promise.resolve(null));
    return step !== null;
  };
  if (queries === null) {
    return { early: await start(), started };
  }
  const recording = installRecordingLogger();
  try {
    const early = await recordCaseLawSearchCall({
      surface: SEARCH_CALL_SURFACE.mcp,
      profile: searchCaseLawCallProfile(
        v.parse(searchCaseLawArgs, { queries, country: "CZE" }),
      ),
      country: "CZE",
      outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
      run: start,
    });
    return { early, started };
  } finally {
    recording.restore();
  }
};

describe("which searches start their counts beside the scan", () => {
  test("a call of one phrasing starts them", async () => {
    expect(await startedIn(["zástava hypotéka"])).toEqual({
      early: true,
      started: 1,
    });
  });

  test.each([
    ["three phrasings", ["zástava hypotéka", "zástava", "hypotéka"]],
    ["five phrasings", ["a b", "c d", "e f", "g h", "i j"]],
  ])(
    "a call of %s reads them after the page, as before",
    async (_name, queries) => {
      expect(await startedIn(queries)).toEqual({ early: false, started: 0 });
    },
  );

  test("a search outside any call reads them after the page, as before", async () => {
    expect(await startedIn(null)).toEqual({ early: false, started: 0 });
  });

  test("a page without ranked counts starts nothing", async () => {
    const recording = installRecordingLogger();
    try {
      const step = await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        profile: searchCaseLawCallProfile(
          v.parse(searchCaseLawArgs, {
            queries: ["zástava hypotéka"],
            country: "CZE",
          }),
        ),
        country: "CZE",
        outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
        run: async () =>
          await Promise.resolve(
            startCountsBesideScan({
              plan: null,
              read: () => async () => await Promise.resolve(0),
              scanEntered: Promise.resolve(undefined),
              hasRoom: () => true,
            }),
          ),
      });
      expect(step).toBeNull();
    } finally {
      recording.restore();
    }
  });
});

/** Inside a call of one phrasing, as one MCP caller. */
const inOneCall = async <T>(run: () => Promise<T>) => {
  const recording = installRecordingLogger();
  try {
    return await runAsCorpusSearchCaller(
      "one caller",
      async () =>
        await recordCaseLawSearchCall({
          surface: SEARCH_CALL_SURFACE.mcp,
          profile: searchCaseLawCallProfile(
            v.parse(searchCaseLawArgs, {
              queries: ["zástava hypotéka"],
              country: "CZE",
            }),
          ),
          country: "CZE",
          outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
          run,
        }),
    );
  } finally {
    recording.restore();
  }
};

describe("the counts' place in the engine queue", () => {
  /** A queue whose one slot another caller holds, and the order reads get it. */
  const fullQueue = async () => {
    const gate = createCorpusSearchAdmission({ slots: 1 });
    const never = new AbortController().signal;
    const held = await gate.acquire({ waitLimit: never });
    const admitted: string[] = [];
    const read = (name: string) => async () => {
      const slot = await gate.acquire({ waitLimit: never });
      admitted.push(name);
      if (slot.type === "admitted") {
        slot.release();
      }
      return 0;
    };
    return {
      read,
      admitted,
      free: () => {
        if (held.type === "admitted") {
          held.release();
        }
      },
    };
  };

  test("with every slot held, the scan's first read is admitted before any count read of the same call", async () => {
    const queue = await fullQueue();
    await inOneCall(async () => {
      const scanEntered = Promise.withResolvers<undefined>();
      // Started at the plan, before the scan, as the search does, with room
      // then; the queue fills before the counts' first read.
      using counts = startCountsBesideScan({
        plan: PLAN,
        read: () => queue.read("counts"),
        scanEntered: scanEntered.promise,
        hasRoom: () => true,
      });
      const scan = runWithCorpusAdmissionEntrySink(() => {
        scanEntered.resolve(undefined);
      }, queue.read("scan"));
      queue.free();
      await scan;
      await counts?.settle({ budgetMs: 1000 });
    });
    expect(queue.admitted).toEqual(["scan", "counts"]);
  });

  test("counts still waiting for the scan are stopped without a read when the search ends", async () => {
    const queue = await fullQueue();
    await inOneCall(async () => {
      using counts = startCountsBesideScan({
        plan: PLAN,
        read: () => queue.read("counts"),
        scanEntered: Promise.withResolvers<undefined>().promise,
        hasRoom: () => true,
      });
      expect(counts).not.toBeNull();
      await Promise.resolve();
    });
    queue.free();
    await Promise.resolve();
    expect(queue.admitted).toEqual([]);
  });
});

describe("the room the early counts need in the engine queue", () => {
  /** A queue of three slots, `held` of them taken by another caller. */
  const queueWith = async (held: number) => {
    const gate = createCorpusSearchAdmission({ slots: 3 });
    const never = new AbortController().signal;
    await Promise.all(
      Array.from(
        { length: held },
        async () => await gate.acquire({ waitLimit: never }),
      ),
    );
    return gate;
  };

  test.each([
    ["an empty queue", 0, true],
    ["two free slots", 1, true],
    ["one free slot", 2, false],
    ["no free slot", 3, false],
  ] as const)(
    "%s (%i held): the counts start early: %p",
    async (_name, held, early) => {
      const gate = await queueWith(held);
      expect(gate.hasRoomFor([1, 1])).toBe(early);
      expect(await startedIn(["zástava hypotéka"], gate.hasRoomFor)).toEqual({
        early,
        started: early ? 1 : 0,
      });
    },
  );

  test("any read waiting in the queue keeps the counts after the page", async () => {
    const gate = await queueWith(3);
    const waiting = gate.acquire({ waitLimit: new AbortController().signal });
    expect(gate.stats().queued).toBe(1);
    expect(gate.hasRoomFor([])).toBe(false);
    expect(await startedIn(["zástava hypotéka"], gate.hasRoomFor)).toEqual({
      early: false,
      started: 0,
    });
    expect(waiting).toBeInstanceOf(Promise);
  });

  test("both paths answer the same counts and completeness for the same reads", async () => {
    await assertProperty(
      "both paths answer the same counts and completeness for the same reads",
      fc.asyncProperty(
        fc.oneof(
          fc.record({
            ok: fc.constant(true as const),
            counts: fc.option(
              fc.record({
                allTerms: fc.nat(),
                terms: fc.array(
                  fc.record({ term: fc.string(), count: fc.nat() }),
                  { maxLength: 4 },
                ),
                countType: fc.constant(FACET_COUNT_TYPE.ESTIMATE),
              }),
            ),
          }),
          fc.record({
            ok: fc.constant(false as const),
            how: fc.constantFrom("refused" as const, "thrown" as const),
          }),
        ),
        async (answer) => {
          const read = () => async () => {
            if (answer.ok) {
              return await Promise.resolve(Result.ok(answer.counts));
            }
            if (answer.how === "thrown") {
              throw new Error("engine failed");
            }
            return Result.err(new Error("engine refused"));
          };
          const recording = installRecordingLogger();
          try {
            const settleIn = async (hasRoom: boolean) =>
              await recordCaseLawSearchCall({
                surface: SEARCH_CALL_SURFACE.mcp,
                profile: searchCaseLawCallProfile(
                  v.parse(searchCaseLawArgs, {
                    queries: ["zástava hypotéka"],
                    country: "CZE",
                  }),
                ),
                country: "CZE",
                outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
                run: async () => {
                  using early = startCountsBesideScan({
                    plan: PLAN,
                    read,
                    scanEntered: Promise.resolve(undefined),
                    hasRoom: () => hasRoom,
                  });
                  const step =
                    early === null
                      ? await runBoundedRequestStep(read(), {
                          label: "case-law-term-decision-counts",
                          budgetMs: 1000,
                        })
                      : await early.settle({ budgetMs: 1000 });
                  return {
                    path: early === null ? "after_page" : "plan",
                    outcome: relaxedTopUpOutcome(step),
                  };
                },
              });
            const atPlan = await settleIn(true);
            const afterPage = await settleIn(false);
            expect(atPlan.path).toBe("plan");
            expect(afterPage.path).toBe("after_page");
            expect(
              JSON.stringify(atPlan.outcome, (_key, value: unknown) =>
                value instanceof Error ? value.message : value,
              ),
            ).toBe(
              JSON.stringify(afterPage.outcome, (_key, value: unknown) =>
                value instanceof Error ? value.message : value,
              ),
            );
          } finally {
            recording.restore();
          }
        },
      ),
    );
  });
});

describe("the path the stage record names", () => {
  test("plan when the counts started early, after_page when due but late, none when not due", () => {
    expect(rankedCountsStartOf(PLAN, {})).toBe(RANKED_COUNTS_START.plan);
    expect(rankedCountsStartOf(PLAN, null)).toBe(RANKED_COUNTS_START.afterPage);
    expect(rankedCountsStartOf(null, null)).toBe(RANKED_COUNTS_START.none);
  });
});

/** Lets every pending continuation run. */
const drain = async (turns = 20): Promise<void> => {
  if (turns === 0) {
    return;
  }
  await Promise.resolve();
  await drain(turns - 1);
};

describe("an early count read never queues", () => {
  /** A three-slot queue, the counts' reads through `idleOnly`, and what entered when. */
  const countsOnIdleSlots = async (searches = 1) => {
    const gate = createCorpusSearchAdmission({ slots: 3 });
    const never = new AbortController().signal;
    const events: string[] = [];
    const scanEntered = Promise.withResolvers<undefined>();
    const early = { reads: 0 };
    const counts = await inOneCall(
      async () =>
        await Promise.resolve(
          startCountsBesideScan({
            plan: PLAN,
            read: (_plan, idleOnly) => async () =>
              await idleOnly(async () => {
                events.push("counts entered");
                const slot = await gate.acquire({
                  searches,
                  waitLimit: never,
                });
                if (slot.type === "admitted") {
                  slot.release();
                }
                return 0;
              }, searches),
            scanEntered: scanEntered.promise,
            hasRoom: gate.hasRoomFor,
            onEarlyRead: () => {
              early.reads += 1;
            },
          }),
        ),
    );
    return { gate, never, events, scanEntered, counts, early };
  };

  test("with no idle slot when it would enter, it waits until the counts are due", async () => {
    const run = await countsOnIdleSlots();
    // Another caller takes every slot after the plan.
    const held = await Promise.all(
      Array.from(
        { length: 3 },
        async () => await run.gate.acquire({ waitLimit: run.never }),
      ),
    );
    run.scanEntered.resolve(undefined);
    await drain();
    expect(run.events).toEqual([]);
    run.events.push("due");
    const settling = run.counts?.settle({ budgetMs: 1000 });
    await drain();
    for (const slot of held) {
      if (slot.type === "admitted") {
        slot.release();
      }
    }
    await settling;
    // After it is due it goes today's way, queue included.
    expect(run.events).toEqual(["due", "counts entered"]);
    expect(run.early.reads).toBe(0);
    run.counts?.[Symbol.dispose]();
  });

  test.each([
    { searches: 1, held: 2, early: true },
    { searches: 2, held: 1, early: true },
    { searches: 2, held: 2, early: false },
    // A batch takes every slot at most, however many searches it carries.
    { searches: 5, held: 0, early: true },
    { searches: 5, held: 1, early: false },
  ])(
    "a request of $searches searches beside $held held slots enters early: $early",
    async ({ early, held, searches }) => {
      const run = await countsOnIdleSlots(searches);
      const slots = await Promise.all(
        Array.from(
          { length: held },
          async () => await run.gate.acquire({ waitLimit: run.never }),
        ),
      );
      run.scanEntered.resolve(undefined);
      await drain();
      expect(run.events).toEqual(early ? ["counts entered"] : []);
      expect(run.early.reads).toBe(early ? 1 : 0);
      for (const slot of slots) {
        if (slot.type === "admitted") {
          slot.release();
        }
      }
      await run.counts?.settle({ budgetMs: 1000 });
      expect(run.events).toEqual(["counts entered"]);
      run.counts?.[Symbol.dispose]();
    },
  );

  test("with an idle slot when it would enter, it enters at once", async () => {
    const run = await countsOnIdleSlots();
    run.scanEntered.resolve(undefined);
    await drain();
    expect(run.events).toEqual(["counts entered"]);
    expect(run.early.reads).toBe(1);
    await run.counts?.settle({ budgetMs: 1000 });
    run.counts?.[Symbol.dispose]();
  });
});
