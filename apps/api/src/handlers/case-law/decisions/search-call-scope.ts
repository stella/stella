import { Result, UnhandledException } from "better-result";

import {
  createTurnBatchedRead,
  type TurnBatchedRead,
} from "@stll/concurrency/turn-batched-read";

import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import {
  callScopedCaseLawFilterScopeReader,
  type readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import {
  type readCaseLawSourceRegistry,
  sourceRegistryError,
} from "@/api/lib/case-law/non-redistributable-sources";
import type { ServableCaseLawCopy } from "@/api/lib/legal-search/case-law-indexed-candidates";
import type {
  ServingCorpusIndexTarget,
  ServingCorpusIndexTargetError,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";

import type { CaseLawDecisionReads } from "./search";
import {
  createSharedKeyedReads,
  type ReadSharedKeys,
} from "./search-shared-keyed-reads";

/**
 * What the phrasings of one search call share. An agent call searches the
 * same filters with several phrasings at once, so the engine proposes many
 * of the same decisions to each; a read whose answer depends only on the
 * call's filters is made once for the call and reused by every phrasing.
 *
 * Created once per call and handed to each phrasing's search. A search given
 * none reads everything itself, exactly as it would alone.
 */
export type CaseLawSearchCallScope = {
  /** Page reads join only in the same turn, so later pages recheck publication. */
  rows: CaseLawDecisionReads;
  sourceRegistry: ReadOncePerCall<SourceRegistryResult>;
  /** The filters' country scope, read once for the call. */
  readFilterScope: typeof readCaseLawFilterScope;
  /**
   * Which copy Postgres serves each candidate from, per generation and
   * row filters: the keyed read every indexed ranking makes.
   */
  servableCopies: ReadSharedKeys<ServableCaseLawCopy | null>;
  /**
   * How many decisions hold each counted query, per index, row filter and
   * count field: the term decision counts several phrasings of a call ask
   * for the same words.
   */
  termDecisionCounts: ReadSharedKeys<number>;
  /** The generation the call's country is served from, read once for the call. */
  servingTarget: ReadOncePerCall<
    Result<ServingCorpusIndexTarget, ServingCorpusIndexTargetError>
  >;
  /** The court registry, loaded once for the call. */
  courtWeights: ReadOncePerCall<CourtWeightMap>;
};

type ReadOncePerCall<Value> = (
  key: string,
  read: () => Promise<Value>,
) => Promise<Value>;

/** A registry failure belongs to the consumer whose own read failed. Other
 * call facts, including the serving target, stay pinned even on failure. */
const readOncePerCall = <Value>(
  failed?: (value: Value) => boolean,
): ReadOncePerCall<Value> => {
  type Entry = {
    // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per search call: its phrasings share reads under its deadline
    pending: Promise<Value>;
    consumers: number;
  };
  const reads = new Map<string, Entry>();
  return async (key, read) => {
    const entry = reads.get(key) ?? { pending: read(), consumers: 0 };
    entry.consumers += 1;
    reads.set(key, entry);
    const result = await entry.pending;
    if (!failed?.(result)) {
      return result;
    }
    if (reads.get(key) === entry) {
      reads.delete(key);
    }
    return entry.consumers > 1 ? await read() : result;
  };
};

type SourceRegistryResult = Awaited<
  ReturnType<typeof readCaseLawSourceRegistry>
>;

const createSourceRegistryRead = (): ReadOncePerCall<SourceRegistryResult> => {
  const shared = readOncePerCall<SourceRegistryResult>(Result.isError);
  return async (key, read) =>
    await shared(key, async () => {
      const outcome = await Result.tryPromise({
        try: read,
        catch: sourceRegistryError,
      });
      return Result.isOk(outcome) ? outcome.value : Result.err(outcome.error);
    });
};

/** Keep typed database failures intact for the request's timeout and
 * admission classifiers. A non-error rejection still carries its cause. */
const createDecisionRead = <Item, Answer>(): TurnBatchedRead<Item, Answer> => {
  const together = createTurnBatchedRead<Item, Answer>("retry-separately");
  return async (request) => {
    const outcome = await Result.tryPromise({
      try: async () => await together(request),
      catch: (cause) =>
        cause instanceof Error ? cause : new UnhandledException({ cause }),
    });
    return Result.isOk(outcome) ? outcome.value : Promise.reject(outcome.error);
  };
};

/** Remember copies across turns and batch only the keys still missing. */
const createServableCopyReads =
  (): CaseLawSearchCallScope["servableCopies"] => {
    type Copy = ServableCaseLawCopy | null;
    const shared = createSharedKeyedReads<Copy>();
    const together = createDecisionRead<string, ReadonlyMap<string, Copy>>();
    return async ({ scope, keys, read }) =>
      await shared({
        scope,
        keys,
        read: async (missing) =>
          await together({
            scope,
            items: new Map(missing.map((id) => [id, id])),
            read: async (items) => await read([...items.keys()]),
          }),
      });
  };

export const createCaseLawSearchCallScope = (): CaseLawSearchCallScope => ({
  readFilterScope: callScopedCaseLawFilterScopeReader(),
  servableCopies: createServableCopyReads(),
  sourceRegistry: createSourceRegistryRead(),
  rows: {
    identityHits: createDecisionRead(),
    candidateRows: createDecisionRead(),
    pageRows: createDecisionRead(),
    alternates: createDecisionRead(),
  },
  termDecisionCounts: createSharedKeyedReads(),
  servingTarget: readOncePerCall(),
  courtWeights: readOncePerCall(),
});
