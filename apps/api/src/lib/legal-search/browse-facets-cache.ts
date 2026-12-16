import { Result } from "better-result";

import { Temporal } from "@stll/time";

import type { LegalBrowseFacetsError } from "@/api/lib/legal-search/browse-facets";
import {
  awaitSharedRead,
  type SharedRead,
  startSharedRead,
} from "@/api/lib/legal-search/public-read-timeout-context";
import type {
  LegalBrowseFacets,
  LegalBrowseFacetsQuery,
} from "@/api/lib/legal-search/types";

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
   * The in-flight call, not its value: concurrent misses share one provider
   * round-trip instead of stampeding it, each waiting within its own
   * deadline (`awaitSharedRead`).
   */
  pending: SharedRead<Result<TValue, TError>>;
};

export const createTtlResultCache = <TQuery, TValue, TError>({
  load,
  key: keyOf,
  ttlMs,
  failureTtlMs,
  maxEntries,
  now: nowMs = () => Temporal.Now.instant().epochMilliseconds,
}: TtlResultCacheOptions<TQuery, TValue, TError>) => {
  const entries = new Map<string, CacheEntry<TValue, TError>>();

  const read = async (query: TQuery): Promise<Result<TValue, TError>> => {
    const key = keyOf(query);
    const now = nowMs();

    const cached = entries.get(key);
    if (cached && cached.expiresAt > now) {
      return await awaitSharedRead(
        cached.pending,
        async () => await load(query),
      );
    }

    const entry: CacheEntry<TValue, TError> = {
      expiresAt: now + ttlMs,
      pending: startSharedRead(
        async () => await load(query),
        (result) => (Result.isError(result) ? result.error : undefined),
      ),
    };
    // Re-insert so Map iteration order tracks recency: refreshing a hot key
    // must not leave it first in line for eviction.
    entries.delete(key);
    entries.set(key, entry);

    if (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (!oldest.done) {
        entries.delete(oldest.value);
      }
    }

    const result = await entry.pending.own;
    const startersOwn = await entry.pending.endedByStarter;
    // A failure must not pin an empty answer for the whole window: it is
    // dropped, or held for the shorter failure window where the caller asked
    // for one. A failure that was this call's own deadline or cancellation
    // says nothing of the load, so it is never held. Either way only while
    // this call still owns the entry, so a newer one survives. The hold
    // starts when the load settles, not when it began: a load that fails
    // slowly would otherwise use up its own hold.
    if (Result.isError(result) && entries.get(key) === entry) {
      if (failureTtlMs === undefined || startersOwn) {
        entries.delete(key);
      } else {
        entry.expiresAt = nowMs() + failureTtlMs;
      }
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
