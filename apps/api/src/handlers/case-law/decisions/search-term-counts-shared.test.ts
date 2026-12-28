import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  type CorpusIndexClient,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import { batchAnsweredBy } from "@/api/tests/helpers/aggregation-batch";

import { readTermDecisionCounts } from "./search-relaxed";
import { createSharedKeyedReads } from "./search-shared-keyed-reads";

type Aggregate = CorpusIndexClient["aggregate"];

/** An engine counting each query by its text, refusing the ones named. */
const countingEngine = (refused: ReadonlySet<string>) => {
  const asked: string[] = [];
  const aggregate: Aggregate = async ({ query }) => {
    asked.push(query);
    await Promise.resolve();
    if (refused.has(query)) {
      return Result.err(new CorpusIndexError({ message: "engine refused" }));
    }
    return Result.ok({ decisions: { value: query.length * 7 } });
  };
  return { aggregateBatch: batchAnsweredBy(aggregate), asked };
};

const READ = {
  observer: "unobserved",
  indexId: "fixture-index",
  filter: "jurisdiction:CZE",
  decisionCountField: "document_id",
} as const;

const QUERIES = ["text:a", "text:bb", "text:ccc", "text:dddd", "text:eeeee"];

type Outcome =
  | { type: "counts"; counts: number[] }
  | { type: "refused"; code: string | undefined };

const outcomeOf = (
  read: Awaited<ReturnType<typeof readTermDecisionCounts>>,
): Outcome =>
  Result.isError(read)
    ? { type: "refused", code: read.error.code }
    : { type: "counts", counts: read.value };

describe("term decision counts shared by a call's phrasings", () => {
  test("phrasings sharing their counts answer as each reading its own, and a query is read once unless a read of it failed", async () => {
    await assertProperty(
      "phrasings sharing their counts answer as each reading its own, and a query is read once unless a read of it failed",
      fc.asyncProperty(
        fc.array(fc.subarray(QUERIES, { minLength: 1 }), {
          minLength: 1,
          maxLength: 5,
        }),
        // Mostly no refusal, so the reads that are shared are counted too.
        fc.oneof(
          { arbitrary: fc.constant<string[]>([]), weight: 3 },
          { arbitrary: fc.subarray(QUERIES), weight: 1 },
        ),
        async (phrasings, refusedQueries) => {
          const refused = new Set(refusedQueries);

          // Each phrasing alone: the oracle.
          const alone = await Promise.all(
            phrasings.map(async (queries) =>
              outcomeOf(
                await readTermDecisionCounts({
                  ...READ,
                  aggregateBatch: countingEngine(refused).aggregateBatch,
                  queries,
                }),
              ),
            ),
          );

          // The same phrasings at once, sharing the call's counts.
          const engine = countingEngine(refused);
          const shared = createSharedKeyedReads<number>();
          let sharedCounts = 0;
          const together = await Promise.all(
            phrasings.map(async (queries) =>
              outcomeOf(
                await readTermDecisionCounts({
                  ...READ,
                  aggregateBatch: engine.aggregateBatch,
                  queries,
                  shared,
                  onShared: (counts) => {
                    sharedCounts += counts;
                  },
                }),
              ),
            ),
          );

          expect(together).toEqual(alone);
          const distinct = new Set(phrasings.flat());
          if (refused.size === 0) {
            // Every distinct query read exactly once; the rest were shared.
            expect(engine.asked.toSorted()).toEqual([...distinct].toSorted());
            expect(sharedCounts).toBe(
              phrasings.reduce(
                (total, queries) => total + new Set(queries).size,
                0,
              ) - distinct.size,
            );
          } else {
            // A failed read is never shared: never fewer reads than queries.
            expect(engine.asked.length).toBeGreaterThanOrEqual(distinct.size);
          }
        },
      ),
    );
  });

  test("a search with no call scope reads every count itself", async () => {
    const engine = countingEngine(new Set());
    const counts = await readTermDecisionCounts({
      ...READ,
      aggregateBatch: engine.aggregateBatch,
      queries: ["text:a", "text:bb"],
    });
    expect(counts.unwrap()).toEqual([42, 49]);
    expect(engine.asked).toEqual(["text:a", "text:bb"]);
  });

  test.each([
    ["filter", { filter: "jurisdiction:SVK" }],
    ["index", { indexId: "other-index" }],
    ["count field", { decisionCountField: "decision_id" }],
    ["cluster", { cluster: "q10" }],
  ] as const)(
    "counts under another %s are not shared",
    async (_name, other) => {
      const engine = countingEngine(new Set());
      const shared = createSharedKeyedReads<number>();
      await readTermDecisionCounts({
        ...READ,
        cluster: "q09",
        aggregateBatch: engine.aggregateBatch,
        queries: ["text:a"],
        shared,
      });
      await readTermDecisionCounts({
        ...READ,
        cluster: "q09",
        ...other,
        aggregateBatch: engine.aggregateBatch,
        queries: ["text:a"],
        shared,
      });
      expect(engine.asked).toEqual(["text:a", "text:a"]);
    },
  );

  test("a waiter whose leader's read is aborted reads the count itself and gets it", async () => {
    const answer = Promise.withResolvers<undefined>();
    const asked: string[] = [];
    const aggregate: Aggregate = async ({ query, signal }) => {
      asked.push(query);
      await answer.promise;
      return signal?.aborted === true
        ? Result.err(
            new CorpusIndexError({
              message: "cancelled by its caller",
              reach: "caller_aborted",
            }),
          )
        : Result.ok({ decisions: { value: 42 } });
    };
    const shared = createSharedKeyedReads<number>();
    const leaderStops = new AbortController();
    let waiterShared = 0;
    const leader = readTermDecisionCounts({
      ...READ,
      aggregateBatch: batchAnsweredBy(aggregate),
      signal: leaderStops.signal,
      queries: ["text:a"],
      shared,
    });
    const waiter = readTermDecisionCounts({
      ...READ,
      aggregateBatch: batchAnsweredBy(aggregate),
      queries: ["text:a"],
      shared,
      onShared: (counts) => {
        waiterShared += counts;
      },
    });
    leaderStops.abort();
    answer.resolve(undefined);
    expect(outcomeOf(await leader).type).toBe("refused");
    expect(outcomeOf(await waiter)).toEqual({ type: "counts", counts: [42] });
    // The leader's failed read was not shared: the waiter read it again.
    expect(asked).toEqual(["text:a", "text:a"]);
    expect(waiterShared).toBe(0);
  });
});
