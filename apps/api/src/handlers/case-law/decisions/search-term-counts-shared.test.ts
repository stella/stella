import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";

import { readTermDecisionCounts } from "./search-relaxed";
import { createSharedKeyedReads } from "./search-shared-keyed-reads";

type Aggregate = Parameters<typeof readTermDecisionCounts>[0]["aggregate"];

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
  return { aggregate, asked };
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
                  aggregate: countingEngine(refused).aggregate,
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
                  aggregate: engine.aggregate,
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
      aggregate: engine.aggregate,
      queries: ["text:a", "text:bb"],
    });
    expect(counts.unwrap()).toEqual([42, 49]);
    expect(engine.asked).toEqual(["text:a", "text:bb"]);
  });

  test("counts under another filter are not shared", async () => {
    const engine = countingEngine(new Set());
    const shared = createSharedKeyedReads<number>();
    await readTermDecisionCounts({
      ...READ,
      aggregate: engine.aggregate,
      queries: ["text:a"],
      shared,
    });
    await readTermDecisionCounts({
      ...READ,
      filter: "jurisdiction:SVK",
      aggregate: engine.aggregate,
      queries: ["text:a"],
      shared,
    });
    expect(engine.asked).toEqual(["text:a", "text:a"]);
  });
});
