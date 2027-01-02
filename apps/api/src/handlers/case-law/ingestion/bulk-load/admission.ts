import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import type { SafeId } from "@/api/lib/branded-types";
import type { RdsFreeStorageReading } from "@/api/lib/db/ebs-balance-reader";
import {
  CorpusIndexGenerationUnknownError,
  CorpusIndexWholeGenerationUpsertsError,
  refuseWholeCorpusGenerationUpsertsTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";

/**
 * Database bytes one loaded decision is projected to take: its row, its
 * satellites and their index entries, with the payload in packs. The upper
 * end of the corpus-shape estimate (80-120 GB for about 8M decisions); the
 * staging import measures the real figure.
 */
export const BULK_LOAD_PROJECTED_BYTES_PER_DECISION = 15_000;

/**
 * The adapters a load admits. The pre-check reads a record's identity by its
 * publisher id and docket alone, so an adapter joins only once it identifies
 * every decision that way: no stated ECLI identity, no attachment to another
 * source's decision, no publisher id aliases, repair aliases or legacy
 * dockets in its observations, all of which the online path resolves and
 * the bulk transform does not carry.
 */
export const BULK_LOAD_ADAPTERS: ReadonlySet<string> = new Set([
  courtListenerImport.key,
]);

/** Free storage a load needs, as a multiple of what it projects to write. */
export const BULK_LOAD_FREE_STORAGE_MARGIN = 1.3;

/** Runs work in one transaction, as the root database's `transaction` does. */
export type BulkLoadTransact = <T>(
  run: (tx: Transaction) => Promise<T>,
) => Promise<T>;

const refused = (message: string, refusal: BulkLoadRefusedError["refusal"]) =>
  Result.err(new BulkLoadRefusedError({ message, refusal }));

/**
 * The refusal `refuseWholeCorpusGenerationUpsertsTx` aborted with, or null
 * for any other failure. The admission and every chunk refuse alike.
 */
export const generationRefusalOf = (
  cause: unknown,
): BulkLoadRefusedError | null => {
  if (CorpusIndexWholeGenerationUpsertsError.is(cause)) {
    return new BulkLoadRefusedError({
      message: cause.message,
      refusal: {
        type: "whole-generation-upserts",
        generations: cause.generations,
      },
    });
  }
  if (CorpusIndexGenerationUnknownError.is(cause)) {
    return new BulkLoadRefusedError({
      message: cause.message,
      refusal: { type: "generation-unknown" },
    });
  }
  return null;
};

/** Check the source mapping before loading decisions or finalizing their output. */
export const validateBulkLoadSource = async ({
  transact,
  sourceId,
  adapterKey,
}: {
  transact: BulkLoadTransact;
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
}): Promise<Result<void, BulkLoadRefusedError>> => {
  if (!BULK_LOAD_ADAPTERS.has(adapterKey)) {
    return refused(
      `Adapter ${adapterKey} is not one a bulk load admits; its decisions load through the online path`,
      { type: "identity-unsupported" },
    );
  }
  // An adapter has one source at most (`case_law_sources_adapter_key_idx`).
  const [source] = await transact(
    async (tx) =>
      await tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, adapterKey)),
  );
  if (source?.id !== sourceId) {
    return refused(
      `Source ${sourceId} is not the source of adapter ${adapterKey} (${source === undefined ? "none is registered" : `that is ${source.id}`})`,
      { type: "source-mismatch" },
    );
  }
  return Result.ok(undefined);
};

/**
 * Decide whether a bulk load of `decisions` new decisions of one source and
 * jurisdiction may start. Run before the first chunk of every part; each
 * check is one the chunk transaction relies on and cannot cheaply repair:
 *
 * - the adapter is one of `BULK_LOAD_ADAPTERS`, whose identities are the
 *   ones the pre-check reads;
 * - the source id is the one source of the shards' adapter, so the rows land
 *   under the source the online path writes;
 * - no active whole generation upserts the jurisdiction
 *   (`refuseWholeCorpusGenerationUpsertsTx`): the serving and rollback
 *   generations take the load's rows only as erasures, so the load seeds
 *   states for the partial generation built for it and no other. The same
 *   check runs again in every chunk's transaction;
 * - free storage, read fresh, is at least `BULK_LOAD_FREE_STORAGE_MARGIN`
 *   times what the load projects.
 */
export const admitBulkLoad = async ({
  transact,
  sourceId,
  adapterKey,
  jurisdiction,
  decisions,
  readFreeStorage,
}: {
  transact: BulkLoadTransact;
  sourceId: SafeId<"caseLawSource">;
  /** The adapter every shard of the load names as its source key. */
  adapterKey: string;
  /** The jurisdiction every loaded row stores as its country. */
  jurisdiction: string;
  /**
   * Decisions the load will insert at most: every part it has still to load,
   * not only the next one, since loads draw on the same free storage.
   */
  decisions: number;
  readFreeStorage: () => Promise<RdsFreeStorageReading>;
}): Promise<
  Result<{ requiredBytes: number; freeBytes: number }, BulkLoadRefusedError>
> => {
  if (!Number.isSafeInteger(decisions) || decisions < 0) {
    return panic(`A load inserts a count of decisions, not ${decisions}`);
  }
  const source = await validateBulkLoadSource({
    transact,
    sourceId,
    adapterKey,
  });
  if (source.isErr()) {
    return Result.err(source.error);
  }
  const routes = await Result.tryPromise({
    try: async () =>
      await transact(async (tx) => {
        await refuseWholeCorpusGenerationUpsertsTx(
          tx,
          "case_law",
          jurisdiction,
        );
      }),
    catch: (cause: unknown) => cause,
  });
  if (routes.isErr()) {
    const refusal = generationRefusalOf(routes.error);
    if (refusal === null) {
      // Neither refusal: the database failed the read. Stop the load loudly.
      return panic("The whole-generation check failed to run", routes.error);
    }
    return Result.err(refusal);
  }
  const requiredBytes = Math.ceil(
    decisions *
      BULK_LOAD_PROJECTED_BYTES_PER_DECISION *
      BULK_LOAD_FREE_STORAGE_MARGIN,
  );
  const storage = await readFreeStorage();
  if (storage.type === "unavailable") {
    return refused(
      `Free database storage could not be read (${storage.reason}); read it again before loading`,
      { type: "storage-unread", reason: storage.reason },
    );
  }
  if (storage.freeBytes < requiredBytes) {
    return refused(
      `Free database storage ${storage.freeBytes} B is below ${requiredBytes} B (${BULK_LOAD_FREE_STORAGE_MARGIN}x the ${decisions} decisions' projection)`,
      {
        type: "storage-short",
        freeBytes: storage.freeBytes,
        requiredBytes,
      },
    );
  }
  return Result.ok({ requiredBytes, freeBytes: storage.freeBytes });
};
