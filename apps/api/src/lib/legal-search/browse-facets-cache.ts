import { Result } from "better-result";

import { Temporal } from "@stll/time";

import type { LegalBrowseFacetsError } from "@/api/lib/legal-search/browse-facets";
import { getPublicReadSignal } from "@/api/lib/legal-search/public-read-timeout-context";
import type {
  LegalBrowseFacets,
  LegalBrowseFacetsQuery,
} from "@/api/lib/legal-search/types";
import { findRequestBudgetExpiry } from "@/api/lib/load/request-latency-budget";

/**
 * In-process TTL cache for whole-corpus reads (browse facets, the newest
 * decisions per court). Such answers move only as the corpus is ingested, so
 * a window of minutes is indistinguishable from live to a reader, and it is
 * what keeps the browse page off the provider on all but the first request of
 * each window.
 *
 * No new infrastructure on purpose: per-process is enough because every
 * process converges on the same answer, and a cold process pays one call.
 */

type TtlResultCacheOptions<TQuery, TValue, TError> = {
  load: (query: TQuery) => Promise<Result<TValue, TError>>;
  /**
   * Every input that changes the answer, in a fixed order — never a
   * serialized object, whose key order would follow construction rather than
   * the contract.
   */
  key: (query: TQuery) => string;
  ttlMs: number;
  /**
   * How long a failed load is held before the next request may retry it.
   * Omitted, a failure is evicted at once, which is right for a load that is
   * cheap to repeat; a load that fails slowly needs the hold, or a degraded
   * dependency keeps one call in flight for as long as it stays degraded.
   */
  failureTtlMs?: number;
  /**
   * Caller-influenced inputs (a jurisdiction validated against a pattern, not
   * a closed list) make the key space unbounded, so it is bounded here rather
   * than left to grow. The corpus has a handful of jurisdictions, so eviction
   * only ever touches probing traffic.
   */
  maxEntries: number;
  now?: () => number;
};

type CacheEntry<TValue, TError> = {
  expiresAt: number;
  /**
   * A settled answer, never a call in flight: each caller that misses runs
   * its own load within its own deadline and cancellation, so no caller
   * answers with another's.
   */
  result: Result<TValue, TError>;
};

/**
 * Whether a failed load may be held for other callers: not when it carries
 * this caller's own budget expiry or arrived after its cancellation, which
 * say nothing of the load. A failure misjudged as the caller's is only not
 * held, so the next caller loads again.
 */
const isLoadsOwnFailure = (failure: unknown): boolean =>
  findRequestBudgetExpiry(failure) === undefined &&
  getPublicReadSignal()?.aborted !== true;

export const createTtlResultCache = <TQuery, TValue, TError>({
  load,
  key: keyOf,
  ttlMs,
  failureTtlMs,
  maxEntries,
  now: nowMs = () => Temporal.Now.instant().epochMilliseconds,
}: TtlResultCacheOptions<TQuery, TValue, TError>) => {
  const entries = new Map<string, CacheEntry<TValue, TError>>();

  const keep = (key: string, entry: CacheEntry<TValue, TError>): void => {
    // Re-inserted so Map iteration order tracks recency: refreshing a hot key
    // must not leave it first in line for eviction.
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (!oldest.done) {
        entries.delete(oldest.value);
      }
    }
  };

  const read = async (query: TQuery): Promise<Result<TValue, TError>> => {
    const key = keyOf(query);
    const cached = entries.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > nowMs()) {
        return cached.result;
      }
      entries.delete(key);
    }

    const result = await load(query);
    if (Result.isOk(result)) {
      keep(key, { expiresAt: nowMs() + ttlMs, result });
      return result;
    }
    // A failure must not pin an empty answer for the whole window: it is
    // not kept, or held for the shorter failure window where the caller asked
    // for one, and never over an answer another caller kept meanwhile. The
    // hold starts when the load settles, not when it began: a load that fails
    // slowly would otherwise use up its own hold.
    if (
      failureTtlMs !== undefined &&
      !entries.has(key) &&
      isLoadsOwnFailure(result.error)
    ) {
      keep(key, { expiresAt: nowMs() + failureTtlMs, result });
    }
    return result;
  };
  /** Drops every kept answer, so a test that repeats a read pays for it. */
  const clear = (): void => {
    entries.clear();
  };
  read.clear = clear;
  return read;
};

type BrowseFacetsCacheOptions<TQuery extends LegalBrowseFacetsQuery> = {
  load: (
    query: TQuery,
  ) => Promise<Result<LegalBrowseFacets, LegalBrowseFacetsError>>;
  ttlMs: number;
  maxEntries: number;
};

const browseFacetsCacheKey = ({
  populationVersion,
  documentFamily,
  excludedSourceIds,
  jurisdiction,
  limit,
}: LegalBrowseFacetsQuery): string =>
  // Sorted, because the ineligible set is a set: the order it was read in
  // must not split one source policy across two entries. Source policy is
  // not caller-influenced and changes rarely, so it adds a generation to the
  // key space rather than a dimension.
  `${populationVersion ?? ""}:${documentFamily ?? ""}:${jurisdiction ?? ""}:${limit}:${excludedSourceIds.toSorted().join(",")}`;

export const createBrowseFacetsCache = <TQuery extends LegalBrowseFacetsQuery>(
  options: BrowseFacetsCacheOptions<TQuery>,
) => createTtlResultCache({ ...options, key: browseFacetsCacheKey });
