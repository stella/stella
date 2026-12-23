import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  exists,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, type PgUpdateSetSource } from "drizzle-orm/pg-core";
import { isDeepStrictEqual } from "node:util";

import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  type CaseLawBulkLoadExceptionKind,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  type CaseLawBulkLoadWrites,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  type AdmittedBulkShard,
  type LoadedBulkShard,
  validBulkVersion,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  BULK_PART_SHARDS_MAX,
  type BulkQuarantineRecord,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { fitsColumn } from "@/api/lib/db/column-width";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { readBounded } from "@/api/lib/db/read-bounded";
import { abortTransaction } from "@/api/lib/db/transaction-abort";

/** Quarantine lines inserted per statement: 11 columns, far under the parameter bound. */
const QUARANTINE_INSERT_BATCH = 1000;

/** One shard of one load: the ledger row's key. */
export type BulkLoadShardKey = {
  sourceId: SafeId<"caseLawSource">;
  runId: string;
  shardId: string;
};

/** Where a shard's load stands, as its ledger row records it. */
export type BulkLoadShardProgress = {
  /** Decisions, in file order, whose outcome committed. */
  nextRecord: number;
  decisions: number;
  /** What the shard's load does with its decisions. */
  writes: CaseLawBulkLoadWrites;
  inserted: number;
  replaced: number;
  unchanged: number;
  excepted: number;
  loaded: boolean;
  objectsMarked: boolean;
};

const progressColumns = {
  nextRecord: caseLawBulkLoadShards.nextRecord,
  decisions: caseLawBulkLoadShards.decisions,
  writes: caseLawBulkLoadShards.writes,
  inserted: caseLawBulkLoadShards.inserted,
  replaced: caseLawBulkLoadShards.replaced,
  unchanged: caseLawBulkLoadShards.unchanged,
  excepted: caseLawBulkLoadShards.excepted,
  loadedAt: caseLawBulkLoadShards.loadedAt,
  objectsMarkedAt: caseLawBulkLoadShards.objectsMarkedAt,
  finalization: caseLawBulkLoadShards.finalization,
  manifestSha256: caseLawBulkLoadShards.manifestSha256,
  extract: caseLawBulkLoadShards.extract,
  part: caseLawBulkLoadShards.part,
  quarantined: caseLawBulkLoadShards.quarantined,
};

const progressOf = (
  row: Omit<BulkLoadShardProgress, "loaded" | "objectsMarked"> & {
    loadedAt: Date | null;
    objectsMarkedAt: Date | null;
  },
): BulkLoadShardProgress => ({
  nextRecord: row.nextRecord,
  decisions: row.decisions,
  writes: row.writes,
  inserted: row.inserted,
  replaced: row.replaced,
  unchanged: row.unchanged,
  excepted: row.excepted,
  loaded: row.loadedAt !== null,
  objectsMarked: row.objectsMarkedAt !== null,
});

const shardWhere = ({ sourceId, runId, shardId }: BulkLoadShardKey) =>
  and(
    eq(caseLawBulkLoadShards.sourceId, sourceId),
    eq(caseLawBulkLoadShards.runId, runId),
    eq(caseLawBulkLoadShards.shardId, shardId),
  );

const isNotRestored = sql`${caseLawBulkLoadShards.finalization} ->> 'outcome' IS DISTINCT FROM 'restored'`;

const updateBulkLoadShardTx = async (
  tx: Transaction,
  key: BulkLoadShardKey,
  {
    values,
    where,
  }: {
    values: PgUpdateSetSource<typeof caseLawBulkLoadShards>;
    where: SQL | undefined;
  },
) =>
  // audit: skip — bulk load progress bookkeeping for public case-law data
  await tx
    .update(caseLawBulkLoadShards)
    .set({ ...values, updatedAt: sql`now()` })
    .where(and(shardWhere(key), where))
    .returning(progressColumns);

const completeVersions = (pins: LoadedBulkShard["versions"] | undefined) =>
  pins &&
  validBulkVersion(pins.manifest) &&
  validBulkVersion(pins.members) &&
  validBulkVersion(pins.decisions) &&
  validBulkVersion(pins.quarantine)
    ? pins
    : undefined;

/**
 * Open a shard's ledger row, or read the one an earlier attempt opened.
 *
 * The first open records the manifest's digest and counts, and the shard's
 * quarantined records, in this transaction: a quarantined record is kept
 * from the moment its shard is first loaded, whatever happens to the shard's
 * objects later. A later open must find the same manifest, part, extract and
 * writes, or the shard was written again (or admitted under another part)
 * since, and the load is refused rather than resumed from a position in other
 * records, or in records another kind of load settled.
 */
export const openBulkLoadShardTx = async (
  tx: Transaction,
  {
    key,
    writes,
    extract,
    part,
    shard,
    quarantined,
    location,
    versions,
  }: {
    writes: CaseLawBulkLoadWrites;
    location: string;
    versions: LoadedBulkShard["versions"];
    key: BulkLoadShardKey;
    extract: string;
    part: string;
    shard: AdmittedBulkShard;
    /** The shard's quarantine lines, read with its manifest checked. */
    quarantined: readonly BulkQuarantineRecord[];
  },
): Promise<Result<BulkLoadShardProgress, BulkLoadRefusedError>> => {
  if (!completeVersions(versions)) {
    return Result.err(
      new BulkLoadRefusedError({
        message: "missing-version",
        refusal: { type: "ledger-mismatch" },
      }),
    );
  }
  const finalization = {
    location,
    manifest: shard.manifest,
    versions,
    pack:
      quarantined.length > 0 ? ("shared" as const) : ("disposable" as const),
  };
  if (key.shardId !== shard.shardId) {
    return panic(`Ledger key ${key.shardId} opens shard ${shard.shardId}`);
  }
  if (quarantined.length !== shard.manifest.quarantined) {
    return panic(
      `Shard ${shard.shardId} opens with ${quarantined.length} quarantine lines; its manifest states ${shard.manifest.quarantined}`,
    );
  }
  // audit: skip — bulk load progress bookkeeping for public case-law data
  const opened = await tx
    .insert(caseLawBulkLoadShards)
    .values({
      ...key,
      writes,
      extract,
      part,
      finalization,
      manifestSha256: shard.manifestSha256,
      decisions: shard.manifest.decisions,
      quarantined: shard.manifest.quarantined,
      // An empty shard is loaded the moment it opens.
      ...(shard.manifest.decisions === 0 ? { loadedAt: sql`now()` } : {}),
    })
    .onConflictDoNothing()
    .returning(progressColumns);
  const first = opened.at(0);
  if (first !== undefined) {
    for (const batch of chunkItems(
      quarantined.map((record, line) => ({ record, line })),
      QUARANTINE_INSERT_BATCH,
    )) {
      // audit: skip — bulk load exception bookkeeping for public case-law data
      await tx.insert(caseLawBulkLoadExceptions).values(
        batch.map(({ record, line }) => ({
          ...key,
          lineFile: "quarantine" as const,
          line,
          // An id no decision row could store matches none; the line and
          // the message still name the record.
          sourceDocumentId:
            record.sourceDocumentId !== null &&
            fitsColumn(
              caseLawBulkLoadExceptions.sourceDocumentId,
              record.sourceDocumentId,
            )
              ? record.sourceDocumentId
              : null,
          kind: "quarantined" as const,
          quarantineStage: record.stage,
          quarantineReason: record.reason,
          quarantineMessage: record.message,
        })),
      );
    }
    return Result.ok(progressOf(first));
  }
  // Under READ COMMITTED, the loaders' isolation, a conflicting insert this
  // statement waited for is visible to the next one.
  const held = await tx
    .select(progressColumns)
    .from(caseLawBulkLoadShards)
    .where(shardWhere(key));
  const row =
    held.at(0) ?? panic(`Shard ${key.shardId}'s ledger row went away`);
  if (row.writes !== writes) {
    return Result.err(
      new BulkLoadRefusedError({
        message: `Shard ${key.shardId} of run ${key.runId} was opened by a load that ${row.writes}s; transform the part again to ${writes} its decisions`,
        refusal: { type: "ledger-mismatch" },
      }),
    );
  }
  if (row.finalization?.outcome === "restored") {
    return Result.err(
      new BulkLoadRefusedError({
        message: `Shard ${key.shardId} of run ${key.runId} was restored; transform the part again to ${writes} its decisions`,
        refusal: { type: "ledger-mismatch" },
      }),
    );
  }
  const pinned = completeVersions(row.finalization?.versions);
  if (
    (pinned && !isDeepStrictEqual(versions, pinned)) ||
    (row.finalization !== null && row.finalization.location !== location) ||
    row.manifestSha256 !== shard.manifestSha256 ||
    row.extract !== extract ||
    row.part !== part ||
    row.decisions !== shard.manifest.decisions ||
    row.quarantined !== shard.manifest.quarantined
  ) {
    return Result.err(
      new BulkLoadRefusedError({
        message: `Shard ${key.shardId} of run ${key.runId} was loaded from another manifest, part or extract than ${extract}/${part}`,
        refusal: { type: "ledger-mismatch" },
      }),
    );
  }
  if (!pinned && row.loadedAt === null) {
    const checkpoint = caseLawBulkLoadShards.finalization;
    const updated = await updateBulkLoadShardTx(tx, key, {
      values: { finalization },
      where: and(
        isNull(caseLawBulkLoadShards.loadedAt),
        row.finalization === null
          ? isNull(checkpoint)
          : eq(checkpoint, row.finalization),
      ),
    });
    if (!updated.length) {
      return Result.err(
        new BulkLoadRefusedError({
          message: "Shard checkpoint changed during open",
          refusal: { type: "ledger-mismatch" },
        }),
      );
    }
  }
  return Result.ok(progressOf(row));
};

/** A decision line that did not become a row, as the ledger records it. */
export type BulkLoadDecisionException = {
  line: number;
  sourceDocumentId: string;
  kind: Exclude<CaseLawBulkLoadExceptionKind, "quarantined">;
};

/** What a chunk did with the lines it left no exception for. */
export type BulkChunkCounts = Pick<
  BulkLoadShardProgress,
  "inserted" | "replaced" | "unchanged"
>;

const ledgerMoved = (key: BulkLoadShardKey, fromRecord: number) =>
  new BulkLoadRefusedError({
    message: `Shard ${key.shardId} of run ${key.runId} is no longer at line ${fromRecord}: another load moved it`,
    refusal: { type: "ledger-moved" },
  });

/**
 * Check, first in a chunk's transaction, that no restore wrote over the
 * shard's part (`ledger-mismatch`) and that the shard still stands at the
 * chunk's `fromRecord` (`ledger-moved`), and abort the transaction whole
 * otherwise: a second load of the shard stops before any row work instead
 * of after it. A plain read: chunk transactions run one at a time inside the
 * exclusive graph gate, which the transaction's type proves it holds, so the
 * position read is the last committed one. `recordBulkLoadChunkTx`'s
 * conditional move stays the guarantee.
 */
export const claimBulkLoadChunkTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  { key, fromRecord }: { key: BulkLoadShardKey; fromRecord: number },
): Promise<void> => {
  const ofPart = alias(caseLawBulkLoadShards, "of_part");
  const [row] = await tx
    .select({
      nextRecord: caseLawBulkLoadShards.nextRecord,
      // The whole part: a restore marks the shards opened before it, and a
      // load still running may open the next one after it.
      isPartRestored: exists(
        tx
          .select({ shardId: ofPart.shardId })
          .from(ofPart)
          .where(
            and(
              eq(ofPart.sourceId, caseLawBulkLoadShards.sourceId),
              eq(ofPart.runId, caseLawBulkLoadShards.runId),
              eq(ofPart.extract, caseLawBulkLoadShards.extract),
              eq(ofPart.part, caseLawBulkLoadShards.part),
              sql`${ofPart.finalization} ->> 'outcome' = 'restored'`,
            ),
          ),
      ).mapWith(Boolean),
    })
    .from(caseLawBulkLoadShards)
    .where(shardWhere(key));
  if (row === undefined) {
    panic(`Shard ${key.shardId} of run ${key.runId} was never opened`);
  }
  if (row.isPartRestored) {
    abortTransaction(
      new BulkLoadRefusedError({
        message: `The part of shard ${key.shardId} of run ${key.runId} was restored; the run loads nothing more`,
        refusal: { type: "ledger-mismatch" },
      }),
    );
  }
  if (row.nextRecord !== fromRecord) {
    abortTransaction(ledgerMoved(key, fromRecord));
  }
};

/**
 * Record a chunk's outcome in its transaction, after its row work: the
 * shard's position moves from `fromRecord` to `toRecord`, counting the rows
 * inserted or replaced, the stored rows left unchanged and the exceptions,
 * which are written with it. The move is
 * conditional on the position the chunk started from, so two loads of one
 * shard cannot both commit a chunk: the second finds the position moved and
 * its transaction is aborted whole (`ledger-moved`), rows included.
 * `claimBulkLoadChunkTx` makes the same check before the row work.
 */
export const recordBulkLoadChunkTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    key,
    fromRecord,
    toRecord,
    inserted = 0,
    replaced = 0,
    unchanged = 0,
    exceptions,
  }: {
    key: BulkLoadShardKey;
    fromRecord: number;
    toRecord: number;
    exceptions: readonly BulkLoadDecisionException[];
  } & Partial<BulkChunkCounts>,
): Promise<BulkLoadShardProgress> => {
  if (
    ![fromRecord, toRecord, inserted, replaced, unchanged].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) ||
    toRecord <= fromRecord ||
    inserted + replaced + unchanged + exceptions.length !==
      toRecord - fromRecord
  ) {
    return panic(
      `A chunk of lines ${fromRecord}..${toRecord} cannot count ${inserted} inserted, ${replaced} replaced and ${unchanged} unchanged rows and ${exceptions.length} exceptions`,
    );
  }
  const lines = new Set(exceptions.map(({ line }) => line));
  if (
    lines.size !== exceptions.length ||
    exceptions.some(({ line }) => line < fromRecord || line >= toRecord)
  ) {
    return panic(
      `A chunk of lines ${fromRecord}..${toRecord} names an exception line twice or outside it`,
    );
  }
  const shards = caseLawBulkLoadShards;
  const moved = await updateBulkLoadShardTx(tx, key, {
    values: {
      nextRecord: toRecord,
      inserted: sql`${shards.inserted} + ${inserted}`,
      replaced: sql`${shards.replaced} + ${replaced}`,
      unchanged: sql`${shards.unchanged} + ${unchanged}`,
      excepted: sql`${shards.excepted} + ${exceptions.length}`,
      loadedAt: sql`CASE WHEN ${toRecord}::int = ${shards.decisions} THEN now() END`,
    },
    where: eq(shards.nextRecord, fromRecord),
  });
  const row = moved.at(0);
  if (row === undefined) {
    return abortTransaction(ledgerMoved(key, fromRecord));
  }
  if (exceptions.length > 0) {
    // audit: skip — bulk load exception bookkeeping for public case-law data
    await tx.insert(caseLawBulkLoadExceptions).values(
      exceptions.map((exception) => ({
        ...key,
        lineFile: "decisions" as const,
        line: exception.line,
        sourceDocumentId: exception.sourceDocumentId,
        kind: exception.kind,
      })),
    );
  }
  return progressOf(row);
};

/**
 * Record that a loaded shard's objects carry the loaded tag, so their expiry
 * may take them. Only a shard whose every decision committed may be marked
 * (`case_law_bulk_load_shards_marked`); marking again keeps the first time.
 * False when the shard is not loaded, no load opened it, or a restore wrote
 * over it since: that mark stays.
 */
export const markBulkLoadShardObjectsTx = async (
  tx: Transaction,
  key: BulkLoadShardKey,
  retained?: {
    location: string;
    manifest: unknown;
    outcome: "retained-unversioned";
  },
): Promise<boolean> => {
  const shards = caseLawBulkLoadShards;
  const marked = await updateBulkLoadShardTx(tx, key, {
    values: retained
      ? { finalization: retained }
      : {
          objectsMarkedAt: sql`COALESCE(${shards.objectsMarkedAt}, now())`,
        },
    where: and(isNotNull(shards.loadedAt), isNotRestored),
  });
  return marked.length === 1;
};

/**
 * Record that a restore wrote saved states back over a part's load, in the
 * transaction that writes them: the part is not loaded any more, however far
 * the restore got, and no rerun of the load makes it so.
 */
export const markBulkPartRestoredTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    sourceId,
    runId,
    extract,
    part,
  }: {
    sourceId: SafeId<"caseLawSource">;
    runId: string;
    extract: string;
    part: string;
  },
): Promise<void> => {
  const { finalization } = caseLawBulkLoadShards;
  // audit: skip — bulk load progress bookkeeping for public case-law data
  await tx
    .update(caseLawBulkLoadShards)
    .set({
      finalization: sql`COALESCE(${finalization}, '{}'::jsonb) || '{"outcome":"restored"}'::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(caseLawBulkLoadShards.sourceId, sourceId),
        eq(caseLawBulkLoadShards.runId, runId),
        eq(caseLawBulkLoadShards.extract, extract),
        eq(caseLawBulkLoadShards.part, part),
        isNotRestored,
      ),
    );
};

/**
 * Whether a run's load of a part ended and stands. The ledger holds only the shards a
 * load opened, so rows that are all loaded may be the first few of a part. A
 * load marks its shards' objects, or records why it keeps them, only once
 * every shard of the part is loaded: that is what tells an ended load. A
 * restore that wrote anything back takes it away again.
 *
 * Read as the ingestion role: the ledger admits no other, and to its owner it
 * would look empty.
 */
export const isBulkPartLoadedTx = async (
  tx: Transaction,
  {
    sourceId,
    runId,
    part,
  }: { sourceId: SafeId<"caseLawSource">; runId: string; part: string },
): Promise<boolean> => {
  const read = await asIngestionRole(
    tx,
    async () =>
      await readBounded(
        tx
          .select({
            objectsMarkedAt: caseLawBulkLoadShards.objectsMarkedAt,
            finalization: caseLawBulkLoadShards.finalization,
          })
          .from(caseLawBulkLoadShards)
          .where(
            and(
              eq(caseLawBulkLoadShards.sourceId, sourceId),
              eq(caseLawBulkLoadShards.runId, runId),
              eq(caseLawBulkLoadShards.part, part),
            ),
          ),
        BULK_PART_SHARDS_MAX,
      ),
  );
  if (read.type === "overflow") {
    return panic(
      `Part ${part} of run ${runId} holds more than ${BULK_PART_SHARDS_MAX} ledger shards`,
    );
  }
  return (
    read.rows.length > 0 &&
    read.rows.every(
      ({ finalization, objectsMarkedAt }) =>
        finalization?.outcome !== "restored" &&
        (objectsMarkedAt !== null ||
          finalization?.outcome === "retained-unversioned"),
    )
  );
};

/**
 * Every shard of one part's run a load opened, in shard order, with its
 * progress: what a resumed load and its report start from.
 */
export const readBulkLoadPartProgress = async (
  tx: Pick<Transaction, "select">,
  {
    sourceId,
    runId,
    extract,
    part,
  }: {
    sourceId: SafeId<"caseLawSource">;
    runId: string;
    extract: string;
    part: string;
  },
) => {
  const read = await readBounded(
    tx
      .select({ shardId: caseLawBulkLoadShards.shardId, ...progressColumns })
      .from(caseLawBulkLoadShards)
      .where(
        and(
          eq(caseLawBulkLoadShards.sourceId, sourceId),
          eq(caseLawBulkLoadShards.runId, runId),
          eq(caseLawBulkLoadShards.extract, extract),
          eq(caseLawBulkLoadShards.part, part),
        ),
      )
      .orderBy(asc(caseLawBulkLoadShards.shardId)),
    BULK_PART_SHARDS_MAX,
  );
  // A part numbers no more shards than its ordinals hold, and the ledger
  // keeps one row per shard.
  return read.type === "overflow"
    ? panic(
        `Part ${extract}/${part} holds more than ${BULK_PART_SHARDS_MAX} ledger shards`,
      )
    : read.rows.map((row) => ({
        shardId: row.shardId,
        // The digest of the manifest the shard was opened from, for a caller
        // that skips a loaded shard only while its manifest is unchanged.
        manifestSha256: row.manifestSha256,
        finalization: row.finalization && {
          ...row.finalization,
          versions: completeVersions(row.finalization.versions),
        },
        ...progressOf(row),
      }));
};
