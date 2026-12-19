import { Result } from "better-result";

import { createTurnBatchedRead } from "@stll/concurrency/turn-batched-read";

import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import {
  callScopedCaseLawFilterScopeReader,
  type readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import type { readCaseLawSourceRegistry } from "@/api/lib/case-law/non-redistributable-sources";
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
  sourceRegistry: ReadOncePerCall<
    Awaited<ReturnType<typeof readCaseLawSourceRegistry>>
  >;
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

/**
 * A read made once per key for the call: the first phrasing to ask reads,
 * and every later one is answered by that read, success or failure.
 */
type ReadOncePerCall<Value> = (
  key: string,
  read: () => Promise<Value>,
) => Promise<Value>;

const readOncePerCall = <Value>(): ReadOncePerCall<Value> => {
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per search call: its phrasings share reads under its deadline
  const reads = new Map<string, Promise<Value>>();
  return async (key, read) => {
    const pending = reads.get(key) ?? read();
    reads.set(key, pending);
    return await pending;
  };
};

/**
 * The keyed reader remembers a copy for the call. Batch only the keys it
 * still needs, including disjoint sets proposed by simultaneous scans.
 */
const createServableCopyReads =
  (): CaseLawSearchCallScope["servableCopies"] => {
    type Copy = ServableCaseLawCopy | null;
    const shared = createSharedKeyedReads<Copy>();
    const together = createTurnBatchedRead<string, ReadonlyMap<string, Copy>>();
    return async ({ scope, keys, read }) =>
      await shared({
        scope,
        keys,
        read: async (missing) => {
          let owner = false;
          const batch = await Result.tryPromise({
            try: async () =>
              await together({
                scope,
                items: new Map(missing.map((id) => [id, id])),
                read: async (items) => {
                  owner = true;
                  return await read([...items.keys()]);
                },
              }),
            catch: (cause: unknown) => cause,
          });
          if (Result.isOk(batch)) {
            return batch.value;
          }
          // As for overlapping keys, a sibling's failure cannot decide this
          // phrasing's answer. Only the owner propagates its own failure.
          if (owner) {
            throw batch.error;
          }
          return await read(missing);
        },
      });
  };

export const createCaseLawSearchCallScope = (): CaseLawSearchCallScope => ({
  readFilterScope: callScopedCaseLawFilterScopeReader(),
  servableCopies: createServableCopyReads(),
  sourceRegistry: readOncePerCall(),
  rows: {
    identityHits: createTurnBatchedRead(),
    candidateRows: createTurnBatchedRead(),
    pageRows: createTurnBatchedRead(),
    alternates: createTurnBatchedRead(),
  },
  termDecisionCounts: createSharedKeyedReads(),
  servingTarget: readOncePerCall(),
  courtWeights: readOncePerCall(),
});
