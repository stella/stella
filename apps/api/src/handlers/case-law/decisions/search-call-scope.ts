import {
  callScopedCaseLawFilterScopeReader,
  type readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import type { ServableCaseLawCopy } from "@/api/lib/legal-search/case-law-indexed-candidates";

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
};

export const createCaseLawSearchCallScope = (): CaseLawSearchCallScope => ({
  readFilterScope: callScopedCaseLawFilterScopeReader(),
  servableCopies: createSharedKeyedReads(),
  termDecisionCounts: createSharedKeyedReads(),
});
