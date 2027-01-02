import { panic, Result } from "better-result";

import { storedRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import {
  type CaseLawPayloadOwner,
  type CaseLawPayloadRawReader,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const STORED_DECISION_BACKFILL_VALIDATION_SINK = failureSink({
  event: "case_law.stored_backfill.payload_invalid",
  expected: [],
});

type ApplyStoredDecisionBackfillOptions = {
  report: { applied: number; deferred: number; identityConflicts: number };
  row: {
    id: SafeId<"caseLawDecision">;
    sourceHash: string | null;
    sourceRawS3Key: string;
  };
  result: IngestionResult;
  sourceId: SafeId<"caseLawSource">;
  scopedDb: ScopedDb;
  sourceLease: CaseLawSourceIngestionLease;
};

type ReadStoredBackfillPayloadOptions = {
  report: { mismatched: number };
  row: { id: SafeId<"caseLawDecision">; sourceRawS3Key: string };
  owner: CaseLawPayloadOwner;
  readStoredRaw: CaseLawPayloadRawReader;
};

type StoredBackfillPayload =
  | { type: "present"; bytes: Uint8Array }
  | { type: "absent" }
  /** Not the payload its key names: counted here and named in the log. */
  | { type: "mismatched" };

/**
 * The stored payload a backfill adds its part to. What it writes back gets a
 * key made from it, so a payload that is not the one its key names is left
 * as it is. A failed read says nothing about the row and is raised.
 */
export const readStoredBackfillPayload = async ({
  report,
  row,
  owner,
  readStoredRaw,
}: ReadStoredBackfillPayloadOptions): Promise<StoredBackfillPayload> => {
  const read = await checkedPayloadReader(async (key) => {
    const stored = readAdmittedCaseLawPayload(
      owner,
      async () => await readStoredRaw(key, owner),
    );
    const result = await storedRawResultReader(async () => await stored)(key);
    // Any other failed read raises here as the store raised it.
    return result.isErr() && !isStoredPayloadMismatch(result.error)
      ? Result.ok(await stored)
      : result;
  }).read(row.sourceRawS3Key);
  if (Result.isOk(read)) {
    return read.value === null
      ? { type: "absent" }
      : { type: "present", bytes: read.value };
  }
  logger.warn("case_law.stored_backfill.payload_mismatched", {
    decisionId: row.id,
    key: row.sourceRawS3Key,
  });
  report.mismatched += 1;
  return { type: "mismatched" };
};

/** An extra source surface extends the stored input without redefining the crawl's hash. */
export const applyStoredDecisionBackfill = async (
  {
    report,
    row,
    result,
    sourceId,
    scopedDb,
    sourceLease,
  }: ApplyStoredDecisionBackfillOptions,
  {
    processDecision = processStoredDecision,
    allocateObservationOrder = allocateSourceObservationOrder,
  } = {},
) => {
  await sourceLease.beforeDatabaseMark();
  const processed = await processDecision({
    input: { ...result, rawHash: row.sourceHash ?? result.rawHash },
    sourceId,
    scopedDb,
    decisionId: row.id,
    sourceRawS3Key: row.sourceRawS3Key,
    observedAt: new Date(),
    observationOrder: await allocateObservationOrder({
      leaseToken: sourceLease.leaseToken,
      scopedDb,
      sourceId,
    }),
  });
  if (processed.isErr()) {
    report.deferred += 1;
    observeFailure(processed.error, {
      sink: STORED_DECISION_BACKFILL_VALIDATION_SINK,
      ctx: { decisionId: row.id, source: sourceId },
    });
    return;
  }
  const outcome = processed.value;
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      if (outcome.inserted) {
        report.applied += 1;
      }
      return;
    case PROCESS_DECISION_STATUS.RETRYABLE:
      report.deferred += 1;
      return;
    case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT:
      report.identityConflicts += 1;
      return;
    default:
      outcome satisfies never;
      panic("Unhandled stored-decision backfill outcome");
  }
};
