import { panic } from "better-result";
import { sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/types";
import type {
  CorpusIndexClient,
  CorpusIndexShardPositions,
  CorpusIndexShardPositionsRead,
} from "@/api/lib/legal-search/corpus-index-client";
import { logger } from "@/api/lib/observability/logger";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";

/** Not exported, so only an observation of the engine constructs one. */
const PUBLISHED_THROUGH_CONSTRUCTION: unique symbol = Symbol(
  "corpus projection published through",
);

/**
 * Evidence that every ingest revision of one index the engine accepted
 * strictly before `at`, on the PostgreSQL clock, is published or never will
 * be. It comes from the engine's shard positions alone: the written position
 * of every shard, read after `at`, has since been published, or the shard is
 * gone. No clock reading stands in for it. `token` is `at` as PostgreSQL
 * text, for a statement that compares a stored instant with it exactly.
 */
export class CorpusProjectionPublishedThrough {
  readonly #indexId: string;
  readonly #at: Date;
  readonly #token: string;

  constructor(
    construction: typeof PUBLISHED_THROUGH_CONSTRUCTION,
    { indexId, at, token }: { indexId: string; at: Date; token: string },
  ) {
    if (construction !== PUBLISHED_THROUGH_CONSTRUCTION) {
      panic("Corpus projection publication evidence has a foreign constructor");
    }
    this.#indexId = indexId;
    this.#at = at;
    this.#token = token;
  }

  get indexId() {
    return this.#indexId;
  }

  get token() {
    return this.#token;
  }

  /**
   * Whether an acceptance recorded at `acceptedAt` comes before `at`. Both
   * were read from PostgreSQL and truncated to milliseconds, so only a
   * strictly earlier millisecond proves it: equal milliseconds may hide an
   * acceptance after `at`.
   */
  covers(acceptedAt: Date): boolean {
    return acceptedAt.getTime() < this.#at.getTime();
  }
}

/**
 * What one observation of an index's shards says about publication:
 *
 * - `published_through`: everything accepted before its instant is final.
 * - `lagging`: the positions were read, and no acceptance this process has
 *   seen a horizon for is final yet.
 * - `unknown`: the positions could not be read whole; nothing is final.
 */
export type CorpusProjectionPublication =
  | { type: "published_through"; through: CorpusProjectionPublishedThrough }
  | { type: "lagging" }
  | { type: "unknown"; reason: string };

/**
 * For a proof that did not observe the engine's shards (the offline build's
 * passes): no ingest revision is final, so none retires and an exact one
 * applies only past its barrier.
 */
export const CORPUS_PROJECTION_PUBLICATION_UNOBSERVED = {
  type: "unknown",
  reason: "not_observed",
} as const satisfies CorpusProjectionPublication;

/** One reading of an index's written positions, dated before it was taken. */
type PublicationSnapshot = {
  takenAt: Date;
  token: string;
  written: CorpusIndexShardPositions["written"];
};

/**
 * How finely readings are kept, as a share of the generation's publish delay
 * (`corpusIndexAppendPublishDelayMs`: its commit window and margin). Under
 * continuous writes a reading becomes final only once every shard has cut
 * and published a split after it, so the reading that proves anything is
 * about one window plus the split's publication old. Readings are kept by
 * time, not by drain: a fast turn adds one only once the newest is at least
 * this far behind the one before it, so a reading old enough is still kept however fast
 * the drains run.
 */
const PUBLICATION_READING_SPACING_SHARE = 16;

/**
 * How far back readings are kept, in publish delays: twice the commit
 * window plus a split's packaging and upload, taking that publication as
 * at most one more window. An older reading proves nothing a younger kept
 * one does not.
 */
const PUBLICATION_READING_RETENTION_DELAYS = 4;

/**
 * The shortest publish delay readings are spaced and kept by. Indexing lag
 * and a split's publication are absolute delays that do not shrink with the
 * commit window, so a 60 s generation keeps readings as long as a ten-minute
 * one would; above the floor the generation's own delay rules.
 */
const PUBLICATION_READING_HORIZON_FLOOR_MS = 10 * 60_000;

/** The publish delay readings are spaced and kept by, floored. */
const publicationHorizonMs = (publishDelayMs: number): number =>
  Math.max(publishDelayMs, PUBLICATION_READING_HORIZON_FLOOR_MS);

/**
 * Readings kept per index at most: the retention over the spacing (both
 * counted from the same horizon), plus the newest pair, which time-spaced readings never exceed. Reaching it drops the oldest and is
 * reported as an overflow (`CorpusProjectionPublicationReadings`): dropping a
 * reading only makes the evidence later, never wrong.
 */
const PUBLICATION_SNAPSHOTS_PER_INDEX =
  PUBLICATION_READING_SPACING_SHARE * PUBLICATION_READING_RETENTION_DELAYS + 2;

/**
 * What an index's kept readings span after a drain's observation, so a
 * deployment sees whether evidence keeps up: `throughAgeMs` is how far
 * behind the reading the evidence is dated (null when there is none), and
 * `overflowed` says the count bound dropped a reading still inside the
 * retention.
 */
export type CorpusProjectionPublicationReadings = {
  kept: number;
  spanMs: number;
  throughAgeMs: number | null;
  overflowed: boolean;
};

/**
 * The written positions one process has read, per index, so a later
 * reading of published positions can say which acceptances are final. Held
 * in memory: a restart starts empty, and the first reading after it bounds
 * every earlier acceptance. `readings` describes each index's kept readings
 * as of its latest observation.
 */
export type CorpusProjectionPublicationLog = {
  snapshots: Map<string, PublicationSnapshot[]>;
  readings: Map<string, CorpusProjectionPublicationReadings>;
};

export const createCorpusProjectionPublicationLog =
  (): CorpusProjectionPublicationLog => ({
    snapshots: new Map(),
    readings: new Map(),
  });

/**
 * A shard whose written position is below one an earlier kept reading saw:
 * the ingester restarted the shard or answered from an older view. Either
 * way the earlier readings of it, and this one, prove nothing.
 */
const regressedShards = (
  kept: readonly PublicationSnapshot[],
  written: PublicationSnapshot["written"],
): Set<string> =>
  new Set(
    [...written].flatMap(([shardId, position]) =>
      kept.some((snapshot) => (snapshot.written.get(shardId) ?? -1) > position)
        ? [shardId]
        : [],
    ),
  );

/**
 * The readings an index keeps after `reading`: inside the retention, each
 * at least the spacing after the one before it except the newest, and at
 * most the count bound.
 */
const keepReadings = ({
  earlier,
  reading,
  publishDelayMs,
}: {
  earlier: readonly PublicationSnapshot[];
  reading: PublicationSnapshot;
  publishDelayMs: number;
}): { kept: PublicationSnapshot[]; overflowed: boolean } => {
  const nowMs = reading.takenAt.getTime();
  const horizonMs = publicationHorizonMs(publishDelayMs);
  const spacingMs = horizonMs / PUBLICATION_READING_SPACING_SHARE;
  const retained = earlier.filter(
    ({ takenAt }) =>
      takenAt.getTime() >=
      nowMs - horizonMs * PUBLICATION_READING_RETENTION_DELAYS,
  );
  // The newest kept reading stands in for every reading after it until it
  // is a spacing behind the one before it; then it stays and this one is
  // added. Every kept pair but the newest is so at least a spacing apart.
  const newest = retained.at(-1);
  const beforeNewest = retained.at(-2);
  const provisional =
    newest !== undefined &&
    beforeNewest !== undefined &&
    newest.takenAt.getTime() - beforeNewest.takenAt.getTime() < spacingMs;
  const spaced = provisional
    ? [...retained.slice(0, -1), reading]
    : [...retained, reading];
  return {
    kept: spaced.slice(-PUBLICATION_SNAPSHOTS_PER_INDEX),
    overflowed: spaced.length > PUBLICATION_SNAPSHOTS_PER_INDEX,
  };
};

const readClockToken = async (
  tx: Transaction,
): Promise<{ at: Date; token: string }> => {
  const row = (
    await tx
      .select({
        at: sql<Date | string>`clock.at`,
        token: sql<string>`clock.at::text`,
      })
      .from(sql`(SELECT clock_timestamp() AS at) AS clock`)
  ).at(0);
  const at = row?.at instanceof Date ? row.at : new Date(row?.at ?? Number.NaN);
  if (row === undefined || !Number.isFinite(at.getTime())) {
    return panic("PostgreSQL did not return the publication clock");
  }
  return { at, token: row.token };
};

/** Whether every shard a reading saw written has since been published, or is gone. */
const isPublished = (
  snapshot: PublicationSnapshot,
  published: CorpusIndexShardPositions["published"],
): boolean =>
  [...snapshot.written].every(([shardId, written]) => {
    const position = published.get(shardId);
    return position === undefined || position >= written;
  });

type ObserveCorpusProjectionPublicationsOptions = {
  runInTransaction: IngestionTransactionRunner<Transaction>;
  client: Pick<CorpusIndexClient, "readIngestShardPositions">;
  log: CorpusProjectionPublicationLog;
  indexIds: readonly string[];
  /** The generation's publish delay (`corpusIndexAppendPublishDelayMs`). */
  publishDelayMs: number;
  /**
   * Deterministic database-test clock; production reads PostgreSQL. It dates
   * the reading, so it must not be later than the positions read: a test
   * that runs ahead of the engine keeps a log per reading.
   */
  testNow?: Date | undefined;
};

/** One index's reading against the clock read before it, kept in the log. */
const publicationFrom = ({
  log,
  indexId,
  clock,
  read,
  publishDelayMs,
}: {
  log: CorpusProjectionPublicationLog;
  indexId: string;
  clock: { at: Date; token: string };
  read: CorpusIndexShardPositionsRead;
  publishDelayMs: number;
}): CorpusProjectionPublication => {
  switch (read.type) {
    case "unknown":
      logger.warn("corpus_projection.publication_unknown", {
        indexId,
        reason: read.reason,
        detail: read.message,
      });
      return { type: "unknown", reason: read.reason };
    case "known":
      break;
    default:
      read satisfies never;
      return panic(`Unhandled shard positions read: ${String(read)}`);
  }
  const reading: PublicationSnapshot = {
    takenAt: clock.at,
    token: clock.token,
    written: read.positions.written,
  };
  const earlier = log.snapshots.get(indexId);
  const regressed =
    earlier === undefined
      ? new Set<string>()
      : regressedShards(earlier, reading.written);
  if (earlier !== undefined && regressed.size > 0) {
    // Written positions never move back; one that did makes every reading
    // of that shard suspect, this one included.
    log.snapshots.set(
      indexId,
      earlier.filter(
        ({ written }) =>
          ![...regressed].some((shardId) => written.has(shardId)),
      ),
    );
    log.readings.delete(indexId);
    logger.warn("corpus_projection.publication_unknown", {
      indexId,
      reason: "position_regressed",
      detail: `written position moved back on shard ${[...regressed].join(", ")}`,
    });
    return { type: "unknown", reason: "position_regressed" };
  }
  // An index read for the first time has only this reading.
  const { kept, overflowed } =
    earlier === undefined
      ? { kept: [reading], overflowed: false }
      : keepReadings({ earlier, reading, publishDelayMs });
  log.snapshots.set(indexId, kept);
  const latest = kept.findLast((snapshot) =>
    isPublished(snapshot, read.positions.published),
  );
  const oldest = kept.at(0) ?? reading;
  const spanMs = clock.at.getTime() - oldest.takenAt.getTime();
  const throughAgeMs =
    latest === undefined ? null : clock.at.getTime() - latest.takenAt.getTime();
  log.readings.set(indexId, {
    kept: kept.length,
    spanMs,
    throughAgeMs,
    overflowed,
  });
  if (overflowed) {
    logger.warn("corpus_projection.publication_readings_overflow", {
      indexId,
      kept: kept.length,
      spanMs,
    });
  }
  // Evidence should trail by about one window plus a split's publication.
  // Twice the horizon behind, or nothing proven although readings span that
  // long, means it is not keeping up: absent and partial revisions on this
  // index wait until it does.
  const behindMs = 2 * publicationHorizonMs(publishDelayMs);
  if (throughAgeMs === null ? spanMs >= behindMs : throughAgeMs > behindMs) {
    logger.warn("corpus_projection.publication_evidence_behind", {
      indexId,
      throughAgeMs,
      spanMs,
      kept: kept.length,
    });
  }
  return latest === undefined
    ? { type: "lagging" }
    : {
        type: "published_through",
        through: new CorpusProjectionPublishedThrough(
          PUBLISHED_THROUGH_CONSTRUCTION,
          { indexId, at: latest.takenAt, token: latest.token },
        ),
      };
};

/**
 * Read each index's shards once and say what is final. The PostgreSQL clock
 * is read first, once for every index, so the written positions that follow
 * cover every acceptance recorded before it; each reading is kept. Then the
 * latest kept reading whose written positions are all published now dates an
 * index's evidence. A shard that no longer exists was closed and published to
 * its end, or lost with its log: either way nothing more of it will appear.
 */
export const observeCorpusProjectionPublications = async ({
  runInTransaction,
  client,
  log,
  indexIds,
  publishDelayMs,
  testNow,
}: ObserveCorpusProjectionPublicationsOptions): Promise<
  Map<string, CorpusProjectionPublication>
> => {
  const clock =
    testNow === undefined
      ? await runInTransaction(async (tx) => await readClockToken(tx))
      : { at: testNow, token: testNow.toISOString() };
  const reads = await Promise.all(
    indexIds.map(async (indexId) => ({
      indexId,
      read: await client.readIngestShardPositions({
        indexId,
        observer: "unobserved",
      }),
    })),
  );
  return new Map(
    reads.map(({ indexId, read }) => [
      indexId,
      publicationFrom({ log, indexId, clock, read, publishDelayMs }),
    ]),
  );
};

/** One index's evidence (`observeCorpusProjectionPublications`). */
export const observeCorpusProjectionPublication = async ({
  indexId,
  ...options
}: Omit<ObserveCorpusProjectionPublicationsOptions, "indexIds"> & {
  indexId: string;
}): Promise<CorpusProjectionPublication> =>
  (
    await observeCorpusProjectionPublications({
      ...options,
      indexIds: [indexId],
    })
  ).get(indexId) ?? panic(`No publication evidence read for ${indexId}`);
