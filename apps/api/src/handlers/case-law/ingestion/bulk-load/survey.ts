import { panic, Result } from "better-result";

import { chunk as chunkItems } from "@stll/concurrency/chunk";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type {
  AdmittedBulkPart,
  BulkPartObjects,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { readAdmittedBulkShard } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import type {
  BulkChunkRecord,
  BulkPrecheckExceptionKind,
} from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { precheckBulkChunkTx } from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type { SafeId } from "@/api/lib/branded-types";

/** What a part would load, read without writing anything. */
export type BulkPartSurvey = {
  shards: number;
  decisions: number;
  /** Decisions no stored key holds off. */
  loadable: number;
  /** Decisions the pre-check leaves to the online path, by kind. */
  exceptions: Partial<Record<BulkPrecheckExceptionKind, number>>;
  /** Quarantined records, by `<stage>/<reason>`. */
  quarantined: Record<string, number>;
};

/**
 * Read every shard of an admitted part and pre-check its decisions chunk by
 * chunk, writing nothing: the numbers a load of the part would start from,
 * and every shard's files checked against its manifest. A publisher document
 * named twice anywhere in the part refuses it, as one named twice in a chunk
 * does: the load would insert the first and except the second as stored.
 */
export const surveyBulkLoadPart = async ({
  objects,
  outputPrefix,
  part,
  read,
  sourceId,
  jurisdiction,
  chunkSize,
}: {
  objects: BulkPartObjects;
  outputPrefix: string;
  part: AdmittedBulkPart;
  /**
   * Read-only transactions, one per chunk's pre-check: a survey reads a
   * part's shards between them, so it holds no snapshot across that work.
   */
  read: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  jurisdiction: string;
  chunkSize: number;
}): Promise<Result<BulkPartSurvey, BulkLoadRefusedError>> => {
  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 1 ||
    chunkSize > SETTLED_DECISION_CHUNK_MAX
  ) {
    return panic(
      `A chunk size is 1 to ${SETTLED_DECISION_CHUNK_MAX} decisions, not ${chunkSize}`,
    );
  }
  let decisions = 0;
  let loadable = 0;
  const exceptions = new Map<BulkPrecheckExceptionKind, number>();
  const quarantined = new Map<string, number>();
  const count = <K>(counts: Map<K, number>, key: K) =>
    counts.set(key, (counts.get(key) ?? 0) + 1);
  const seen = new Set<string>();
  for (const shard of part.shards) {
    const loaded = await readAdmittedBulkShard({
      objects,
      outputPrefix,
      runId: part.claim.runId,
      shard,
    });
    if (loaded.isErr()) {
      return loaded;
    }
    for (const { stage, reason } of loaded.value.quarantined) {
      count(quarantined, `${stage}/${reason}`);
    }
    const records: BulkChunkRecord[] = loaded.value.decisions.map(
      (record, line) => ({ record, line }),
    );
    for (const { record } of records) {
      if (seen.has(record.sourceDocumentId)) {
        return Result.err(
          new BulkLoadRefusedError({
            message: `Part ${part.extract}/${part.part} names publisher document ${record.sourceDocumentId} twice (again in shard ${shard.shardId})`,
            refusal: { type: "chunk-invalid" },
          }),
        );
      }
      seen.add(record.sourceDocumentId);
    }
    decisions += records.length;
    for (const chunk of chunkItems(records, chunkSize)) {
      // db-await-in-loop: one set statement per chunk, in file order, as the load runs them.
      const checked = await read(
        async (tx) =>
          await precheckBulkChunkTx(tx, {
            sourceId,
            adapterKey: part.sourceKey,
            jurisdiction,
            records: chunk,
          }),
      );
      if (checked.isErr()) {
        return checked;
      }
      loadable += checked.value.loadable.length;
      for (const { kind } of checked.value.exceptions) {
        count(exceptions, kind);
      }
    }
  }
  return Result.ok({
    shards: part.shards.length,
    decisions,
    loadable,
    exceptions: Object.fromEntries(exceptions),
    quarantined: Object.fromEntries(quarantined),
  });
};
