import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSafeId } from "@/api/lib/branded-types";
import { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";

import {
  planRankedSearch,
  rankedPageHoldingEveryWord,
  type RankedPageWords,
  type RankedSearchPlan,
  rankedSearchShape,
  readRankedPageWords,
  readRankedTermDecisionCounts,
} from "./search-ranked";
import { readWordsAtCopies } from "./search-relaxed";

type AggregateBatch = Parameters<
  typeof readRankedPageWords
>[0]["aggregateBatch"];
type Copy = Parameters<typeof readRankedPageWords>[0]["copies"][number];

const WORDS = [
  "kvorum",
  "zastava",
  "hypoteka",
  "lustrace",
  "exekuce",
  "smenka",
];
const REVISION = createSafeId<"corpusIndexProjectionIntent">();

const planOf = (wordCount: number): RankedSearchPlan => {
  const shape = rankedSearchShape({
    decisionTerms: corpusIndexDecisionTerms(
      CORPUS_INDEX_MANIFESTS.case_law_v11,
    ),
    text: WORDS.slice(0, wordCount).join(" "),
    sort: "relevance",
    strict: false,
    functionWords: null,
    queryVariant: "off",
    jurisdiction: "CZE",
  });
  return planRankedSearch(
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
};

/** Read afresh at each check: the signal can abort while a request waits. */
const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

const callerAborted = () =>
  new CorpusIndexError({
    message: "cancelled by its caller",
    reach: "caller_aborted",
  });

/** What one decision holds: words on its field, the cut mark, words on its passages. */
type Holding = { field: number[]; cut: boolean; passages: number[] };

/**
 * An engine that answers each batch of membership aggregations from the
 * holdings, and records how deep in a chain of waits each batch started: one
 * more than the deepest batch that had settled before it started.
 */
const holdingsEngine = ({
  plan,
  holdings,
  failing,
  abortAfter,
}: {
  plan: RankedSearchPlan;
  holdings: ReadonlyMap<string, Holding>;
  failing: string | null;
  /** The caller stops waiting once this many aggregations have been sent. */
  abortAfter: number | null;
}) => {
  const caller = new AbortController();
  const asked: string[] = [];
  let started = 0;
  let inFlight = 0;
  const settledDepths: number[] = [];
  let deepest = 0;
  const holderOf = (query: string): ((holding: Holding) => boolean) => {
    const opens = (inner: string) => query.startsWith(`((${inner}) AND (`);
    if (opens(plan.partialQuery)) {
      return (holding) => holding.cut;
    }
    for (const index of plan.words.keys()) {
      if (opens(plan.wordQuery(index, ""))) {
        return (holding) => holding.field.includes(index);
      }
      if (opens(plan.passageWordQuery(index))) {
        return (holding) => holding.passages.includes(index);
      }
    }
    return panic(`Unexpected membership query: ${query}`);
  };
  const answerOf = (query: string) => {
    if (failing !== null && query.startsWith(`((${failing}) AND (`)) {
      return Result.err(new CorpusIndexError({ message: "engine refused" }));
    }
    const holds = holderOf(query);
    return Result.ok({
      term_coverage: {
        buckets: [...holdings]
          .filter(
            ([id, holding]) => query.includes(`"${id}"`) && holds(holding),
          )
          .map(([key]) => ({ key, doc_count: 1 })),
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
      },
    });
  };
  const aggregateBatch: AggregateBatch = async ({ aggregations, signal }) => {
    started += 1;
    // As the client does: an aborted request is refused before it is sent,
    // and a request the caller left fails every search it carried.
    if (isAborted(signal)) {
      return aggregations.map((aggregation) => ({
        aggregation,
        answer: Result.err(callerAborted()),
      }));
    }
    asked.push(...aggregations.map(({ query }) => query));
    inFlight += 1;
    if (abortAfter !== null && asked.length >= abortAfter) {
      caller.abort();
    }
    const depth = 1 + Math.max(0, ...settledDepths);
    await Promise.resolve();
    inFlight -= 1;
    settledDepths.push(depth);
    deepest = Math.max(deepest, depth);
    if (isAborted(signal)) {
      return aggregations.map((aggregation) => ({
        aggregation,
        answer: Result.err(callerAborted()),
      }));
    }
    return aggregations.map((aggregation) => ({
      aggregation,
      answer: answerOf(aggregation.query),
    }));
  };
  return {
    aggregateBatch,
    signal: caller.signal,
    asked,
    depth: () => deepest,
    started: () => started,
    inFlight: () => inFlight,
  };
};

/** The read before the word and cut reads shared a batch, kept as the oracle. */
const readRankedPageWordsSerially = async ({
  plan,
  copies,
  ...read
}: Parameters<typeof readRankedPageWords>[0]): ReturnType<
  typeof readRankedPageWords
> => {
  const decisionField = await readWordsAtCopies({
    ...read,
    copies,
    wordQueries: plan.words.map((_, index) => plan.wordQuery(index, "")),
  });
  if (Result.isError(decisionField)) {
    return decisionField;
  }
  const marked = await readWordsAtCopies({
    ...read,
    copies,
    wordQueries: [plan.partialQuery],
  });
  if (Result.isError(marked)) {
    return marked;
  }
  const cut = copies.filter(
    ({ id }) => marked.value.get(id)?.held.has(0) === true,
  );
  if (cut.length === 0) {
    return Result.ok({
      decisionField: decisionField.value,
      cutDecisions: new Map(),
    });
  }
  const cutDecisions = await readWordsAtCopies({
    ...read,
    copies: cut,
    wordQueries: plan.words.map((_, index) => plan.passageWordQuery(index)),
  });
  return cutDecisions.map((passages) => ({
    decisionField: decisionField.value,
    cutDecisions: passages,
  }));
};

const holdingArbitrary = (wordCount: number) =>
  fc.record({
    field: fc.subarray([...Array.from({ length: wordCount }).keys()]),
    cut: fc.boolean(),
    passages: fc.subarray([...Array.from({ length: wordCount }).keys()]),
  });

const caseArbitrary = fc
  .integer({ min: 1, max: WORDS.length })
  .chain((wordCount) =>
    fc.record({
      wordCount: fc.constant(wordCount),
      holdings: fc.array(holdingArbitrary(wordCount), { maxLength: 6 }),
      failing: fc.option(
        fc.oneof(
          fc.constant({ type: "cut_mark" } as const),
          fc.record({
            type: fc.constantFrom("field" as const, "passages" as const),
            index: fc.integer({ min: 0, max: wordCount - 1 }),
          }),
          fc.record({
            type: fc.constant("abort" as const),
            afterSent: fc.integer({ min: 1, max: 2 * wordCount + 1 }),
          }),
        ),
      ),
    }),
  );

type Failing =
  | { type: "cut_mark" }
  | { type: "field" | "passages"; index: number }
  | { type: "abort"; afterSent: number };

/** The read the engine refuses; none when the caller aborts instead. */
const failingQueryOf = (
  plan: RankedSearchPlan,
  failing: Failing,
): string | null => {
  switch (failing.type) {
    case "abort":
      return null;
    case "cut_mark":
      return plan.partialQuery;
    case "field":
      return plan.wordQuery(failing.index, "");
    case "passages":
      return plan.passageWordQuery(failing.index);
    default:
      failing satisfies never;
      return panic("Unhandled failing read");
  }
};

type Outcome =
  | { type: "words"; words: RankedPageWords }
  | { type: "refused"; code: string | undefined };

const outcomeOf = (
  read: Awaited<ReturnType<typeof readRankedPageWords>>,
): Outcome =>
  Result.isError(read)
    ? { type: "refused", code: read.error.code }
    : { type: "words", words: read.value };

/** What `all` holds beyond `some`, counting repeats. */
const beyond = (all: readonly string[], some: readonly string[]): string[] => {
  const rest = [...all];
  for (const query of some) {
    const at = rest.indexOf(query);
    if (at !== -1) {
      rest.splice(at, 1);
    }
  }
  return rest;
};

describe("a ranked page's words", () => {
  test("ranked page words read in one batch equal the serial read in one wait fewer", async () => {
    await assertProperty(
      "ranked page words read in one batch equal the serial read in one wait fewer",
      fc.asyncProperty(
        caseArbitrary,
        async ({ wordCount, holdings, failing }) => {
          const plan = planOf(wordCount);
          const byId = new Map(
            holdings.map((holding, index) => [`d${String(index)}`, holding]),
          );
          const copies: Copy[] = [...byId.keys()].map((id) => ({
            id,
            revision: REVISION,
          }));
          const run = async (read: typeof readRankedPageWords) => {
            const engine = holdingsEngine({
              plan,
              holdings: byId,
              failing: failing === null ? null : failingQueryOf(plan, failing),
              abortAfter: failing?.type === "abort" ? failing.afterSent : null,
            });
            const outcome = outcomeOf(
              await read({
                aggregateBatch: engine.aggregateBatch,
                observer: "unobserved",
                signal: engine.signal,
                indexId: "fixture-index",
                plan,
                revisionField:
                  CORPUS_INDEX_MANIFESTS.case_law_v11.projection
                    .projectionRevisionField,
                copies,
              }),
            );
            // Nothing the read started is still running once it answers,
            // and it starts nothing afterwards.
            const startedBy = engine.started();
            expect(engine.inFlight()).toBe(0);
            await Promise.resolve();
            expect(engine.started()).toBe(startedBy);
            return { outcome, asked: engine.asked, depth: engine.depth() };
          };
          const batched = await run(readRankedPageWords);
          const serial = await run(readRankedPageWordsSerially);

          expect(batched.outcome).toEqual(serial.outcome);
          if (batched.outcome.type === "refused") {
            // A refused word read: the serial read stopped before the cut
            // mark, the batch had already sent it. Nothing else differs.
            // An abort ends each at a different request, so only the
            // outcome is compared.
            if (failing?.type === "abort") {
              return;
            }
            expect(beyond(serial.asked, batched.asked)).toEqual([]);
            expect(
              beyond(batched.asked, serial.asked).map((query) =>
                query.startsWith(`((${plan.partialQuery}) AND (`),
              ),
            ).toEqual(failing?.type === "field" ? [true] : []);
            return;
          }
          // The same requests, so the same engine work.
          expect(batched.asked.toSorted()).toEqual(serial.asked.toSorted());
          if (copies.length === 0) {
            expect(batched.depth).toBe(0);
            return;
          }
          // One request per batch: the words and the cut mark share one
          // wait, the cut decisions' passages one more.
          const passageWaits = holdings.some(({ cut }) => cut) ? 1 : 0;
          expect(batched.depth).toBe(1 + passageWaits);
          expect(serial.depth).toBe(2 + passageWaits);
        },
      ),
    );
  });
});

describe("a page proving that enough decisions hold every word", () => {
  const everyWord: readonly number[] = [0, 1, 2];
  const decisionArbitrary = fc.record({
    // Mostly every word, so pages that prove the count are drawn too.
    held: fc.oneof(
      { arbitrary: fc.constant(everyWord), weight: 4 },
      { arbitrary: fc.subarray([...everyWord]), weight: 1 },
    ),
    passages: fc.subarray([...everyWord]),
    cut: fc.boolean(),
    refreshed: fc.oneof(
      { arbitrary: fc.constant(false), weight: 6 },
      { arbitrary: fc.constant(true), weight: 1 },
    ),
  });

  test("is never more than the count finds, and leaves out only a count that answers nothing", async () => {
    const seen = { proven: 0, read: 0 };
    await assertProperty(
      "a ranked page holding every word: a proven page's count answers nothing",
      fc.asyncProperty(
        fc.array(decisionArbitrary, { maxLength: 12 }),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 2, max: 3 }),
        async (decisions, limit, wordCount) => {
          const plan = planOf(wordCount);
          const words = plan.words.map((_, index) => index);
          const newer = createSafeId<"corpusIndexProjectionIntent">();
          const read = (held: readonly number[], refreshed: boolean) => ({
            revision: refreshed ? newer : REVISION,
            held: new Set(held),
          });
          const page = decisions
            .map((decision, index) => ({ ...decision, id: String(index) }))
            .slice(0, limit);
          const proven = rankedPageHoldingEveryWord({
            plan,
            words: {
              decisionField: new Map(
                page.map(({ held, id, refreshed }) => [
                  id,
                  read(held, refreshed),
                ]),
              ),
              cutDecisions: new Map(
                page.flatMap(({ cut, id, passages, refreshed }) =>
                  cut ? [[id, read(passages, refreshed)] as const] : [],
                ),
              ),
            },
            scanned: page.map(({ id }) => ({ id, revision: REVISION })),
          });
          // The index counts the copy the scan read: what a refreshed one
          // held before is unknown to the page, so here it held nothing.
          const holding = (needed: readonly number[]) =>
            decisions.filter(
              ({ held, refreshed }) =>
                !refreshed && needed.every((word) => held.includes(word)),
            ).length;
          const counted = await readRankedTermDecisionCounts({
            plan,
            limit,
            observer: "unobserved",
            indexId: "case_law_v11_cze",
            filter: undefined,
            decisionCountField: "document_id",
            aggregateBatch: async ({ aggregations }) =>
              await Promise.resolve(
                aggregations.map((aggregation) => {
                  const word = words.find(
                    (index) =>
                      aggregation.query === plan.wordQuery(index, plan.scope),
                  );
                  return {
                    aggregation,
                    answer: Result.ok({
                      decisions: {
                        value: holding(word === undefined ? words : [word]),
                      },
                    }),
                  };
                }),
              ),
          });
          expect(proven).toBeLessThanOrEqual(holding(words));
          if (proven >= limit) {
            seen.proven += 1;
            expect(counted.unwrap()).toBeNull();
          } else {
            seen.read += 1;
          }
        },
      ),
    );
    expect(seen.proven).toBeGreaterThan(0);
    expect(seen.read).toBeGreaterThan(0);
  });

  test("a word found only in a cut decision's passages, a missing word and an unread hit prove nothing", () => {
    const plan = planOf(2);
    const holds = (held: readonly number[]) => ({
      revision: REVISION,
      held: new Set(held),
    });
    expect(
      rankedPageHoldingEveryWord({
        plan,
        words: {
          decisionField: new Map([
            ["whole", holds([0, 1])],
            ["cut", holds([0])],
            ["lacking", holds([1])],
          ]),
          cutDecisions: new Map([["cut", holds([0, 1])]]),
        },
        scanned: ["whole", "whole", "cut", "lacking", "unread"].map((id) => ({
          id,
          revision: REVISION,
        })),
      }),
    ).toBe(1);
  });
});
