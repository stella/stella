import { panic } from "better-result";

import type { CorpusIndexIngestSchedule } from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexAppendPublishDelayMs } from "@/api/lib/legal-search/corpus-index-projection-engine";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/**
 * The engine ingest limits the appender is paced against: Quickwit's defaults
 * at the pinned image (`quickwit-common/src/shared_consts.rs`,
 * `quickwit-config/src/node_config/mod.rs` `IngestApiConfig`), which the
 * deployed node configuration does not override.
 */
export const CORPUS_INDEX_ENGINE_INGEST_LIMITS = {
  /**
   * `DEFAULT_SHARD_THROUGHPUT_LIMIT`: the rate each shard's limiter refills.
   * A source starts with one shard per ingester and gains more only after it
   * has run hot, so one index sustains this much before the router answers
   * 429.
   */
  shardThroughputBytesPerS: 5 * MIB,
  /**
   * `ingest_api.max_queue_memory_usage`: what the ingester's write-ahead log
   * may hold across every index. A record leaves it only once its split is
   * published, so it stays there for the index's commit window; a full log
   * answers 429.
   */
  walMemoryBytes: 2 * GIB,
} as const;

/**
 * The share of each engine limit the projection appenders together may spend.
 * The other half absorbs publication later than the commit window, shard
 * refills after a refusal, and the engine's other writers.
 */
const CORPUS_PROJECTION_APPEND_ENGINE_SHARE = 0.5;

/** What one task's pacer allows, derived from the engine limits. */
type CorpusProjectionAppendPaceBudget = {
  /** Bytes per second one index may receive from this task. */
  indexBytesPerS: number;
  /**
   * Bytes this task may keep in the write-ahead log at once, summed over
   * every index: each request occupies it for its generation's publish delay.
   */
  walBytes: number;
};

/**
 * Split the engine's limits evenly over the tasks that append to it. For a
 * 600 s commit window and two tasks: 1.25 MiB/s per index per task, and
 * 512 MiB of log per task, which is 0.85 MiB/s per task across all indexes
 * (512 MiB over the 605 s publish delay), 1.7 MiB/s for the service.
 */
export const corpusProjectionAppendPaceBudget = (
  appendingTasks: number,
): CorpusProjectionAppendPaceBudget => {
  if (!Number.isSafeInteger(appendingTasks) || appendingTasks < 1) {
    return panic("Corpus projection pacing needs a positive task count");
  }
  const share = CORPUS_PROJECTION_APPEND_ENGINE_SHARE / appendingTasks;
  return {
    indexBytesPerS:
      CORPUS_INDEX_ENGINE_INGEST_LIMITS.shardThroughputBytesPerS * share,
    walBytes: CORPUS_INDEX_ENGINE_INGEST_LIMITS.walMemoryBytes * share,
  };
};

type CorpusProjectionAppendPaceRequest = {
  indexId: string;
  /** The request's NDJSON bytes. */
  bytes: number;
  /** The generation it writes: its publish delay is how long the log holds it. */
  manifest: CorpusIndexManifest;
  /**
   * The longest the caller can wait and still start the request under its
   * lease. A turn further out is refused without taking it.
   */
  maxWaitMs: number;
};

/**
 * - `paced`: the request's turn came; it may start now.
 * - `deadline`: its turn is more than `maxWaitMs` away. Nothing was taken,
 *   so the next request is not held back by one that never runs.
 */
type CorpusProjectionAppendPace =
  { type: "paced"; waitedMs: number } | { type: "deadline"; waitMs: number };

export type CorpusProjectionAppendPacer = {
  pace: (
    request: CorpusProjectionAppendPaceRequest,
  ) => Promise<CorpusProjectionAppendPace>;
  /**
   * How long until a request to `indexId` (or, for null, to any index) could
   * start, taking nothing: what the requests already paced have booked.
   */
  bookedForMs: (indexId: string | null) => number;
};

type CreateCorpusProjectionAppendPacerOptions = {
  budget: CorpusProjectionAppendPaceBudget;
  schedule: Pick<CorpusIndexIngestSchedule, "nowMs" | "sleep">;
};

/**
 * One task's pacing of its appends to one engine, shared by every chain and
 * generation the task runs against it. Two schedules, each a virtual clock
 * that a request moves forward by what it costs (a generic cell rate
 * algorithm): one per index, costing bytes over the index rate, and one for
 * the write-ahead log, costing bytes times the generation's publish delay
 * over the log budget. A request starts when both clocks allow it, and moves
 * both on from that start. Over any interval, then, an index receives at most
 * its rate times the interval plus one request, and the log holds at most its
 * budget plus one request. Reservations are taken in call order, so chains
 * queue fairly; an idle clock does not bank credit, so a burst after a quiet
 * spell is one request, not a backlog's worth.
 */
export const createCorpusProjectionAppendPacer = ({
  budget,
  schedule,
}: CreateCorpusProjectionAppendPacerOptions): CorpusProjectionAppendPacer => {
  if (
    !(budget.indexBytesPerS > 0) ||
    !(budget.walBytes > 0) ||
    !Number.isFinite(budget.indexBytesPerS) ||
    !Number.isFinite(budget.walBytes)
  ) {
    return panic("Corpus projection pacing needs a positive finite budget");
  }
  const indexReadyAtMs = new Map<string, number>();
  let walReadyAtMs = Number.NEGATIVE_INFINITY;
  return {
    bookedForMs: (indexId) => {
      const nowMs = schedule.nowMs();
      return Math.max(
        0,
        walReadyAtMs - nowMs,
        (indexId === null
          ? Number.NEGATIVE_INFINITY
          : (indexReadyAtMs.get(indexId) ?? Number.NEGATIVE_INFINITY)) - nowMs,
      );
    },
    pace: async ({ indexId, bytes, manifest, maxWaitMs }) => {
      if (!Number.isSafeInteger(bytes) || bytes < 1) {
        return panic("A paced projection request carries no bytes");
      }
      const nowMs = schedule.nowMs();
      const startMs = Math.max(
        nowMs,
        indexReadyAtMs.get(indexId) ?? Number.NEGATIVE_INFINITY,
        walReadyAtMs,
      );
      const waitMs = startMs - nowMs;
      if (waitMs > maxWaitMs) {
        return { type: "deadline", waitMs };
      }
      indexReadyAtMs.set(
        indexId,
        startMs + (bytes / budget.indexBytesPerS) * 1000,
      );
      walReadyAtMs =
        startMs +
        (bytes * corpusIndexAppendPublishDelayMs(manifest)) / budget.walBytes;
      if (waitMs > 0) {
        await schedule.sleep(waitMs);
      }
      return { type: "paced", waitedMs: waitMs };
    },
  };
};
