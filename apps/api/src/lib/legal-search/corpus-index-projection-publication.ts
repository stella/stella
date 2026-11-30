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
 * Readings kept per index. Any reading taken after an acceptance bounds it,
 * so dropping the oldest only makes the bound later, never wrong; enough are
 * kept to span the drains of one commit window at a fast turn.
 */
const PUBLICATION_SNAPSHOTS_PER_INDEX = 64;

/**
 * The written positions one process has read, per index, so a later
 * reading of published positions can say which acceptances are final. Held
 * in memory: a restart starts empty, and the first reading after it bounds
 * every earlier acceptance.
 */
export type CorpusProjectionPublicationLog = {
  snapshots: Map<string, PublicationSnapshot[]>;
};

export const createCorpusProjectionPublicationLog =
  (): CorpusProjectionPublicationLog => ({ snapshots: new Map() });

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
}: {
  log: CorpusProjectionPublicationLog;
  indexId: string;
  clock: { at: Date; token: string };
  read: CorpusIndexShardPositionsRead;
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
  // An index read for the first time has only this reading.
  const earlier = log.snapshots.get(indexId);
  const kept = (
    earlier === undefined ? [reading] : [...earlier, reading]
  ).slice(-PUBLICATION_SNAPSHOTS_PER_INDEX);
  log.snapshots.set(indexId, kept);
  const latest = kept.findLast((snapshot) =>
    isPublished(snapshot, read.positions.published),
  );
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
      publicationFrom({ log, indexId, clock, read }),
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
