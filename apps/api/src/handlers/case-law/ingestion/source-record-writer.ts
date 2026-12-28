import { panic, Result } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { SafeId } from "@/api/lib/branded-types";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import {
  type RenewingCaseLawSourceIngestionLease,
  type WaitForSourceLeaseTimer,
  withRenewingCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";

type WriteOutcome =
  { status: "written" } | { status: "failed"; reason: string };

export type WriteRecord = (record: IngestionResult) => Promise<WriteOutcome>;

/**
 * Runs one phase under its own source's lease, taken when the phase starts and
 * released when it ends. Null when another run holds the source, an error when
 * the phase failed or its lease was lost.
 */
export type UnderSourceLease = <T>(
  phase: (lease: {
    write: WriteRecord;
    /** Marks the lease before a record; rejects once it is lost. */
    renew: () => Promise<void>;
    /** Aborted once the lease is lost or the run is stopped. */
    signal: AbortSignal;
  }) => Promise<T>,
) => Promise<Result<T | null, unknown>>;

type WriterOptions = {
  lease: RenewingCaseLawSourceIngestionLease;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
};

/**
 * Writes one record through the pipeline. Every transaction of it checks the
 * lease: another run may own the source by the time a later one opens.
 */
const writerFor =
  ({ lease, signal, sourceId }: WriterOptions): WriteRecord =>
  async (input) => {
    await lease.beforeDatabaseMark();
    const observationOrder = await allocateSourceObservationOrder({
      leaseToken: lease.leaseToken,
      scopedDb: lease.fencedDb,
      sourceId,
    });
    const written = await processDecision({
      input,
      sourceId,
      scopedDb: lease.fencedDb,
      observedAt: new Date(),
      observationOrder,
      signal,
    });
    if (written.isErr()) {
      // A stopped run or a lost lease is no failure of the record.
      signal.throwIfAborted();
      return { status: "failed", reason: errorTag(written.error) };
    }
    const outcome = written.value;
    switch (outcome.status) {
      case PROCESS_DECISION_STATUS.COMPLETE:
        return { status: "written" };
      case PROCESS_DECISION_STATUS.RETRYABLE:
        signal.throwIfAborted();
        return { status: "failed", reason: outcome.reason };
      default:
        outcome satisfies never;
        return panic("Unhandled decision write status");
    }
  };

/**
 * One phase's lease, renewed on its own timer as well as before each record:
 * a hold of the load governor can outlast a lease.
 */
export const underRenewingSourceLease =
  ({
    scopedDb,
    sourceId,
    signal: stopSignal,
    waitForTimer,
  }: {
    scopedDb: ScopedDb;
    sourceId: SafeId<"caseLawSource">;
    signal: AbortSignal;
    waitForTimer?: WaitForSourceLeaseTimer;
  }): UnderSourceLease =>
  async (phase) => {
    const owned = await withRenewingCaseLawSourceIngestionLease(
      { scopedDb, sourceId, signal: stopSignal, waitForTimer },
      async ({ lease, signal }) =>
        await phase({
          write: writerFor({ lease, signal, sourceId }),
          renew: lease.beforeDatabaseMark,
          signal,
        }),
    );
    if (owned === null) {
      return Result.ok(null);
    }
    switch (owned.type) {
      case "finished":
        return Result.ok(owned.value);
      case "failed":
        return Result.err(owned.error);
      case "lease-lost":
        return Result.err(
          new ConcurrentModificationError({ message: owned.message }),
        );
      default:
        owned satisfies never;
        return panic("Unhandled end of a source lease");
    }
  };
