import { panic } from "better-result";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  unwrapCorpusRead,
  withReadableCorpusMember,
} from "@/api/lib/legal-search/corpus-storage";
import type { SizedCorpusAst } from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import {
  awaitSharedRead,
  type SharedRead,
  startSharedRead,
} from "@/api/lib/legal-search/public-read-timeout-context";
import type { StoredAstReportContext } from "@/api/lib/legal-search/stored-ast-outcome";
import { recordReadWork } from "@/api/lib/observability/request-work";

/**
 * Heap bytes one character of decoded AST JSON costs once parsed. Measured on
 * a consolidation of a large civil code: 3.6 M characters of JSON parse to
 * about 10.4 MiB of live objects.
 */
const HEAP_BYTES_PER_DECODED_CHAR = 3;

type CachedAst = DocumentAst | EmptyAst | null;

/** What the cache keeps of a read; the read reports its own outcome. */
type CacheableCorpusAst = Pick<SizedCorpusAst, "ast" | "decodedLength">;

type CorpusAstCacheOptions<Context> = {
  /** Ceiling on the estimated heap the cached ASTs hold together. */
  maxHeapBytes: number;
  read: (
    storedKey: string,
    options: CorpusAstCacheReadOptions<Context>,
  ) => Promise<CacheableCorpusAst>;
};

export type CorpusAstCache<Context = never> = {
  /**
   * `report` names the document for the load's one report. A packed cache
   * hit still checks erasure before serving the retained payload.
   */
  read: (
    storedKey: string,
    options?: CorpusAstCacheReadOptions<Context>,
  ) => Promise<CachedAst>;
  /** Estimated heap held. Exposed for the bound's tests. */
  heapBytes: () => number;
};

export type CorpusAstCacheReadOptions<Context> = {
  /** An admitted row generation may scope reuse of the same stored address. */
  cacheKey?: string;
  readTombstones?: CorpusTombstoneReader;
  report?: StoredAstReportContext;
  context?: Context;
};

/**
 * Parsed corpus ASTs, kept across requests in least-recently-used order.
 *
 * A provision read needs a few hundred bytes of a consolidation, but the
 * payload is one zstd object, so every read decodes, parses and validates the
 * whole statute. A reader hovering citations or paging a provision's history
 * asks for the same consolidations again and again; this answers the repeats
 * from the parsed value and lets concurrent readers of one key share a single
 * read.
 *
 * Keys name immutable payloads. Erasing a standalone object deletes it and
 * the row that points at it; every caller gates the live row before reading.
 * Packed members are retained only when the caller supplies the denial reader
 * that revalidates erasure on every access, including cache hits. Without that
 * reader packed addresses pass through storage each time.
 *
 * Values are frozen: they are shared between requests, and a caller that
 * mutated one would change what every later reader sees.
 */
export const createCorpusAstCache = <Context = never>({
  maxHeapBytes,
  read,
}: CorpusAstCacheOptions<Context>): CorpusAstCache<Context> => {
  const entries = new Map<string, { ast: CachedAst; heapBytes: number }>();
  const inFlight = new Map<string, SharedRead<CachedAst>>();
  let heldBytes = 0;

  const admit = (
    cacheKey: string,
    { ast, decodedLength }: CacheableCorpusAst,
  ) => {
    const heapBytes = decodedLength * HEAP_BYTES_PER_DECODED_CHAR;
    // One payload past the whole budget would evict everything and still not
    // fit, so it is served without being kept.
    if (heapBytes > maxHeapBytes) {
      return;
    }
    entries.set(cacheKey, { ast, heapBytes });
    heldBytes += heapBytes;
    for (const [key, entry] of entries) {
      if (heldBytes <= maxHeapBytes) {
        break;
      }
      entries.delete(key);
      heldBytes -= entry.heapBytes;
    }
  };

  const readThrough = async (
    storedKey: string,
    options: CorpusAstCacheReadOptions<Context>,
  ): Promise<CachedAst> => {
    const { cacheKey = storedKey } = options;
    const hit = entries.get(cacheKey);
    if (hit !== undefined) {
      recordReadWork("cacheHits");
      // Re-inserted so the map's insertion order stays recency order.
      entries.delete(cacheKey);
      entries.set(cacheKey, hit);
      return hit.ast;
    }
    // A failed read is not kept, so the next request retries it.
    const load = async () => {
      const { ast, decodedLength } = await read(storedKey, options);
      const frozen = deepFreeze(ast);
      admit(cacheKey, { ast: frozen, decodedLength });
      return frozen;
    };
    const pending = inFlight.get(cacheKey);
    if (pending !== undefined) {
      recordReadWork("cacheHits");
      return await awaitSharedRead(pending, load);
    }
    const loading = startSharedRead(load);
    inFlight.set(cacheKey, loading);
    return await loading.own.finally(() => {
      inFlight.delete(cacheKey);
    });
  };

  return {
    read: async (storedKey, options = {}) => {
      const { readTombstones } = options;
      const location = parseCorpusLocation(storedKey);
      switch (location.type) {
        case "object":
          return await readThrough(storedKey, options);
        case "packed": {
          // A caller that can revalidate erasure on every read may reuse the
          // immutable payload. Readers without that gate still read through.
          if (readTombstones === undefined) {
            return (await read(storedKey, options)).ast;
          }
          const admitted = await withReadableCorpusMember({
            location,
            readTombstones,
            read: async () => await readThrough(storedKey, options),
          });
          return unwrapCorpusRead(admitted);
        }
        default: {
          location satisfies never;
          return panic(`Unhandled corpus location: ${String(location)}`);
        }
      }
    },
    heapBytes: () => heldBytes,
  };
};
