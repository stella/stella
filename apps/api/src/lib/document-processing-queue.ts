import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { SCOUT_KEY } from "@stll/api-contract/signals";
import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";
import { mapWithConcurrency } from "@stll/concurrency";
import {
  sanitizeErrorAttributesForOutput,
  sanitizeErrorForOutput,
} from "@stll/errors";
import type { ExceptionScope } from "@stll/errors";
import { unboundedCoordinationKey } from "@stll/redis-config/keys";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { anyOf } from "@/api/db/predicates";
import type { rootDb } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  documentProcessingRuns,
  documentUnderstandingRecords,
  entities,
  entityVersions,
  extractedContent,
  fields,
  SCOUT_RUN_STATUS,
  scoutRuns,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  lockObjectCleanupIntentsForWriter,
  lockOrganizationObjectIntentsForWriter,
  reserveObjectCleanupIntent,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { encryptContent } from "@/api/lib/content-encryption";
import {
  lockLeasedDispatchSource,
  withAggregateEntityBatch,
  withAggregateLock,
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { UNREAD_CITATIONS } from "@/api/lib/document-content-provenance";
import type { DocumentOcrPayload } from "@/api/lib/document-processing-contract";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_PROCESSING_WORKER_KINDS,
  serializeDocumentOcrPayload,
} from "@/api/lib/document-processing-contract";
import {
  DOCUMENT_PROCESSING_QUEUE_NAME,
  type DocumentProcessingJobData,
  enqueueDocumentDeadlineScout,
  enqueueDocumentDescriptionRun,
  enqueueDocumentProcessingRun,
} from "@/api/lib/document-processing-enqueue";
import { documentProcessingFailureFields } from "@/api/lib/document-processing-failure-fields";
import {
  DOCUMENT_PROCESSING_FAILURE_REPORT,
  documentProcessingFailureCode,
  documentProcessingFailureReport,
  DocumentProcessingRunSettledError,
  isRetryableDocumentProcessingFailure,
  settleDocumentProcessingAttemptError,
} from "@/api/lib/document-processing-queue-attempt";
import {
  classifyOcrProjectionSource,
  classifyOcrWorkspaceDispatch,
  DocumentProcessingJobError,
  indexDocumentProjection,
  isCurrentNativeExtractionSource,
  isCurrentOcrSource,
  isIncompleteTextOfRun,
  isPreservableAutomaticProjection,
  ownsPromotedManualOcrClaim,
  requiresOcrPolicy,
  SEARCH_INDEX_ATTEMPT_TIMEOUT_MS,
  SEARCH_INDEX_FAILURE_CODE,
  SEARCHABLE_PDF_FAILURE_CODE,
  shouldPreserveCurrentProjection,
} from "@/api/lib/document-processing-queue-policy";
import type { CurrentDocumentSource } from "@/api/lib/document-processing-queue-policy";
import { startDocumentOcrWorkerReadiness } from "@/api/lib/document-processing-readiness";
import { createReconciliationProgress } from "@/api/lib/document-processing-reconciliation-progress";
import {
  claimDocumentProcessingAttempt,
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
  documentProcessingSleepMs,
  failDocumentProcessingAttempt,
  failExhaustedQueuedRun,
} from "@/api/lib/document-processing-retry";
import {
  stageAssignedReading,
  takeAssignedReading,
} from "@/api/lib/document-understanding/assigned-reading";
import {
  loadAssignedSource,
  readerOwnsAssignment,
} from "@/api/lib/document-understanding/assigned-source";
import { censusDocumentDescriptionPage } from "@/api/lib/document-understanding/description-census";
import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";
import { recordOcrDocumentStructure } from "@/api/lib/document-understanding/ocr-structure";
import { DocumentStructureMissingError } from "@/api/lib/document-understanding/record-structure";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import {
  censusDocumentStructurePage,
  uuidV7Floor,
} from "@/api/lib/document-understanding/structure-census";
import { executeStructureRun } from "@/api/lib/document-understanding/structure-run";
import { errorSystemFields, errorTag } from "@/api/lib/errors/utils";
import { createFileKey, createOcrSearchablePdfKey } from "@/api/lib/file-key";
import {
  type FileUsageInput,
  type OrganizationFileUsageError,
  writeTenantOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  isLocalDocumentOcrConfigured,
  recognizePdfTextLocally,
} from "@/api/lib/ocr-local/recognize-local";
import { createOcrSearchablePdf } from "@/api/lib/ocr-searchable-pdf";
import { isTransientPgConnectionError } from "@/api/lib/pg-error";
import {
  createBullMqConnection,
  createLazyRedisClient,
  createRedisClient,
  isTransientRedisConnectionError,
} from "@/api/lib/redis-client";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import {
  readTenantS3ArrayBuffer,
  writeTenantS3Object,
} from "@/api/lib/s3-presign";
import { brandPersistedFieldId } from "@/api/lib/safe-id-boundaries";
import {
  DEADLINE_SCOUT_LEASE_TIMEOUT_MS,
  deadlineScoutDue,
} from "@/api/lib/scouts/document-deadline-skip";
import { documentScoutsEnabled } from "@/api/lib/scouts/document-scout-config";
import type { extractFileTextResult } from "@/api/lib/search/extract-content";
import {
  EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES,
  executeNativeExtraction,
  readNativeExtraction,
  requiresDurableNativeExtraction,
} from "@/api/lib/search/process-extraction";
import { indexEntityProjection } from "@/api/lib/search/projection-repair-queue";
import { getSearchMaintenance } from "@/api/lib/search/provider";
import {
  currentReaderMark,
  unreadPagesColumns,
  unreadPagesMarkOf,
  unreadPagesSelection,
} from "@/api/lib/search/unread-pages";
import { dispatchDocumentNaming } from "@/api/lib/uploads/document-naming/dispatch";
import {
  enqueueDocumentNaming,
  recoverDocumentNamingRuns,
} from "@/api/lib/uploads/document-naming/queue";
import { recordNearDuplicateSignature } from "@/api/lib/uploads/near-duplicates/record-signature";
import { withTimeout } from "@/api/lib/with-timeout";

const WORKER_CONCURRENCY = 2;

const OCR_NEAR_DUPLICATE_SIGNATURE_SINK = failureSink({
  event: "document_processing.ocr_near_duplicate_signature_failed",
  expected: [],
});
const DESCRIPTION_PREFETCH_FAILED_SINK = failureSink({
  event: "document_processing.description_prefetch_failed",
  expected: [],
});
const DOCUMENT_NAMING_DISPATCH_FAILED_SINK = failureSink({
  event: "document_processing.document_naming_dispatch_failed",
  expected: [],
});
export const RECONCILE_BATCH_SIZE = 100;
const OCR_ENQUEUE_VISIBILITY_TIMEOUT_MS = 5 * 60 * 1000;
export const NATIVE_CONTENT_SEARCH_BOUND_MS = 2 * 60 * 1000;
const ENQUEUE_FAILURE_RETRY_MS = 30_000;
const WORKER_LEASE_TIMEOUT_MS = 40 * 60 * 1000;
const READER_HEARTBEAT_MS = 15_000;
const READER_HEARTBEAT_TIMEOUT_MS = 10_000;
const WORKER_LEASE_HEARTBEAT_MS = 5 * 60 * 1000;
const WORKER_LEASE_HEARTBEAT_TIMEOUT_MS = 30_000;
const DEADLINE_SCOUT_DISPATCH_CONCURRENCY = 4;
const SEARCH_INDEX_REPLAY_CONCURRENCY = 2;
const SEARCH_INDEX_REPLAY_BATCH_SIZE = SEARCH_INDEX_REPLAY_CONCURRENCY * 2;
const SEARCH_INDEX_REPLAY_STATE_TRANSITION_TIMEOUT_MS = 5000;
const REPAIR_SETTLE_DELAY_MS = 5 * 60 * 1000;
/**
 * How long the repair sweep rests after a pass reaches the end of the
 * table before this process starts the next one. The sweep is a safety net
 * for runs an upload path failed to persist, not a feed: a full pass per
 * six hours bounds how long such a gap can go unnoticed, while scanning
 * again on the very next tick only re-reads fields it just cleared and,
 * on a table larger than one page, keeps the phase reporting work behind
 * on every tick, so a batch worker would never see reconciliation drained.
 */
export const REPAIR_PASS_REST_MS = 6 * 60 * 60 * 1000;
// Single compare-and-set slot for the repair sweep's resume position, so the
// sweep is its own colocation unit. Declared unbounded in
// @stll/redis-config/keys: the CAS script below deliberately writes it without
// an expiry.
const REPAIR_SCAN_CURSOR_KEY = unboundedCoordinationKey({
  scope: "ocr-repair-cursor",
  slot: "repair-scan",
  suffix: "v1",
});
const REPAIR_SCAN_CURSOR_COMMAND_TIMEOUT_MS = 2000;
const QUEUE_HANDOFF_TIMEOUT_MS = 2000;
const REPAIR_SCAN_CURSOR_CAS_SCRIPT = `
  local current = redis.call('GET', KEYS[1])
  local expected = ARGV[1]
  if (expected == '' and current == false) or current == expected then
    if ARGV[2] == '' then
      redis.call('DEL', KEYS[1])
    else
      redis.call('SET', KEYS[1], ARGV[2])
    end
    return 1
  end
  return 0
`;
const SOURCE_SUPERSEDED_CANCELLATION_CODE = "source_superseded";

type OcrDerivativeStore = (
  input: FileUsageInput & {
    workspaceId: SafeId<"workspace">;
    content: Uint8Array;
    write: (checked: {
      objectKey: string;
      sizeBytes: number;
      content: Uint8Array;
    }) => Promise<void>;
  },
) => Promise<Result<void, OrganizationFileUsageError>>;

type OcrDerivativeWrite = (checked: {
  objectKey: string;
  sizeBytes: number;
  content: Uint8Array;
}) => Promise<void>;

export const storeOcrSearchablePdfDerivative = async ({
  objectKey,
  organizationId,
  pdfBytes,
  usageLimitsEnabled,
  workspaceId,
  writePdf,
  writeMetered = writeTenantOrganizationFile,
}: {
  objectKey: string;
  organizationId: SafeId<"organization">;
  pdfBytes: Uint8Array;
  usageLimitsEnabled: boolean;
  workspaceId: SafeId<"workspace">;
  writePdf: OcrDerivativeWrite;
  writeMetered?: OcrDerivativeStore;
}): Promise<Result<void, OrganizationFileUsageError>> => {
  if (!usageLimitsEnabled) {
    await writePdf({
      objectKey,
      sizeBytes: pdfBytes.byteLength,
      content: pdfBytes,
    });
    return Result.ok();
  }
  return await writeMetered({
    objectKey,
    organizationId,
    sizeBytes: pdfBytes.byteLength,
    content: pdfBytes,
    workspaceId,
    write: writePdf,
  });
};

type RootTransaction = Parameters<Parameters<typeof rootDb.transaction>[0]>[0];

/** Workspace status fencing precedes every source and claim acquisition. */
const lockRunWorkspace = async (
  tx: RootTransaction,
  {
    organizationId,
    workspaceId,
  }: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  },
) => {
  const parents = await lockForWrite(tx, { organizationIds: [organizationId] });
  if (!parents.organizationIds.has(organizationId)) {
    return null;
  }
  // NO KEY UPDATE serializes status changes while allowing foreign-key inserts.
  const workspace = await withAggregateRowQuery({
    tx,
    aggregate: "workspace",
    id: { id: workspaceId, organizationId },
    mode: "no key update",
    select: (lockTx) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          status: workspaces.status,
        })
        .from(workspaces),
  });
  return workspace.rows.at(0) ?? null;
};

/**
 * Builds and stores the run's cached searchable PDF.
 *
 * The source read, the overlay, and the derivative write are one stage under a
 * single failure code: a storage blip is as retryable as a generation failure,
 * so neither can leave a persisted projection permanently without its PDF.
 * Only a source that cannot be read again names the failure instead.
 */
const writeOcrSearchablePdfDerivative = async ({
  claimToken,
  database,
  lifecycleSignal,
  payload,
  run,
  sourceKey,
  writeMetered,
}: {
  claimToken: string;
  database: typeof rootDb;
  lifecycleSignal: AbortSignal;
  payload: DocumentOcrPayload;
  run: typeof documentProcessingRuns.$inferSelect;
  sourceKey: string;
  writeMetered: OcrDerivativeStore | undefined;
}): Promise<boolean> => {
  let published = false;
  const written = await Result.tryPromise({
    try: async () => {
      const scope = {
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
      };
      const sourceBuffer = await withRunSource(
        async () =>
          await readTenantS3ArrayBuffer({
            key: sourceKey,
            scope,
            signal: lifecycleSignal,
          }),
      );
      lifecycleSignal.throwIfAborted();
      const searchablePdf = await createOcrSearchablePdf(sourceBuffer, payload);
      if (Result.isError(searchablePdf)) {
        throw searchablePdf.error;
      }
      lifecycleSignal.throwIfAborted();

      const objectKey = createOcrSearchablePdfKey({
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
        runId: run.id,
      });
      const cleanupIntentId = await withAggregateTransaction(
        database,
        async (tx) => {
          // Organization teardown takes this lock before tenant rows. Keep the
          // same order while binding the cleanup intent to the live claim.
          await lockOrganizationObjectIntentsForWriter(tx, run.organizationId);
          const workspace = await lockRunWorkspace(tx, run);
          if (!workspaceAcceptsWrites(workspace?.status)) {
            return null;
          }
          const claimLock = await withAggregateLock({
            aggregate: "processingClaim",
            id: { id: run.id, workspaceId: run.workspaceId },
            mode: "update",
            tx,
          });
          if (claimLock.status !== "locked") {
            return null;
          }
          const ownedRuns = await tx
            .select({ id: documentProcessingRuns.id })
            .from(documentProcessingRuns)
            .where(
              and(
                eq(documentProcessingRuns.id, run.id),
                eq(documentProcessingRuns.status, "running"),
                eq(documentProcessingRuns.claimedBy, claimToken),
              ),
            )
            .limit(1);
          if (!ownedRuns.at(0)) {
            return null;
          }
          const cleanupIntent = await reserveObjectCleanupIntent({
            objectKey,
            organizationId: run.organizationId,
            safeDb: safeDbFromScoped(
              async (runInTransaction) => await runInTransaction(tx),
            ),
            workspaceId: run.workspaceId,
          });
          if (Result.isError(cleanupIntent)) {
            throw cleanupIntent.error;
          }
          return cleanupIntent.value;
        },
      );
      if (cleanupIntentId === null) {
        return;
      }
      const writePdf: OcrDerivativeWrite = async ({
        content,
        objectKey: checkedObjectKey,
      }) =>
        await writeTenantS3Object({
          contentType: PDF_MIME_TYPE,
          data: content,
          key: checkedObjectKey,
          scope,
          signal: lifecycleSignal,
        });
      const fileWrite = await storeOcrSearchablePdfDerivative({
        objectKey,
        organizationId: run.organizationId,
        pdfBytes: searchablePdf.value,
        usageLimitsEnabled: envBase.FEATURE_FILE_USAGE_LIMITS,
        workspaceId: run.workspaceId,
        writePdf,
        ...(writeMetered === undefined ? {} : { writeMetered }),
      });
      if (Result.isError(fileWrite)) {
        throw fileWrite.error;
      }
      published = await withAggregateTransaction(database, async (tx) => {
        const workspace = await lockRunWorkspace(tx, run);
        if (!workspaceAcceptsWrites(workspace?.status)) {
          return false;
        }
        const claimLock = await withAggregateLock({
          aggregate: "processingClaim",
          id: { id: run.id, workspaceId: run.workspaceId },
          mode: "update",
          tx,
        });
        if (claimLock.status !== "locked") {
          return false;
        }
        const ownedRuns = await tx
          .select({ id: documentProcessingRuns.id })
          .from(documentProcessingRuns)
          .where(
            and(
              eq(documentProcessingRuns.id, run.id),
              eq(documentProcessingRuns.status, "running"),
              eq(documentProcessingRuns.claimedBy, claimToken),
            ),
          )
          .limit(1);
        if (!ownedRuns.at(0)) {
          return false;
        }
        await lockObjectCleanupIntentsForWriter(tx, [cleanupIntentId]);
        await retirePublishedObjectCleanupIntentsInTransaction({
          tx,
          intentIds: [cleanupIntentId],
        });
        return true;
      });
    },
    catch: (cause) => cause,
  });
  lifecycleSignal.throwIfAborted();
  if (Result.isError(written)) {
    throw new DocumentProcessingJobError({
      code: SEARCHABLE_PDF_FAILURE_CODE,
      message: "OCR text was stored but the searchable PDF was not",
      cause: written.error,
    });
  }
  return published;
};

export const markRunCancelled = async (
  database: typeof rootDb,
  runId: SafeId<"documentProcessingRun">,
  claimToken: string,
  cancellationCode:
    | "ai_unavailable"
    | "no_actor"
    | "policy_disabled"
    | "source_superseded"
    | "workspace_unavailable",
): Promise<boolean> => {
  const cancelled = await database
    .update(documentProcessingRuns)
    .set({
      claimedAt: null,
      claimedBy: null,
      errorAt: new Date(),
      errorCode: cancellationCode,
      finishedAt: new Date(),
      status: "cancelled",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.id, runId),
        eq(documentProcessingRuns.status, "running"),
        eq(documentProcessingRuns.claimedBy, claimToken),
        cancellationCode === "policy_disabled"
          ? ne(documentProcessingRuns.requestSource, "manual")
          : undefined,
      ),
    )
    .returning({ id: documentProcessingRuns.id });
  return Boolean(cancelled.at(0));
};

type DocumentProcessingLeaseHeartbeat = {
  signal: AbortSignal;
  stop: () => void;
};

export const createDocumentProcessingLeaseRenewal = ({
  onError,
  renewLease,
  timeoutMs = WORKER_LEASE_HEARTBEAT_TIMEOUT_MS,
}: {
  onError: (error: unknown) => void;
  renewLease: () => Promise<void>;
  timeoutMs?: number;
}): (() => void) => {
  // Track the raw DB operation, not the deadline wrapper. A timed-out update
  // may still be running because the database client cannot cancel it; keeping
  // this slot occupied prevents later interval ticks from piling on more work.
  let renewalInFlight: Promise<void> | null = null;

  return () => {
    if (renewalInFlight) {
      return;
    }

    const renewal = renewLease();
    renewalInFlight = renewal;
    const releaseRenewal = () => {
      if (renewalInFlight === renewal) {
        renewalInFlight = null;
      }
    };
    // `finally` frees the slot on the same turn the renewal settles, either
    // way; the settled wrapper absorbs a rejection reported further down.
    detached(
      async () => Promise.allSettled([renewal.finally(releaseRenewal)]),
      "document-processing.lease-heartbeat-release",
    );
    detached(async () => {
      const result = await Result.tryPromise({
        try: async () =>
          await withTimeout(async () => await renewal, {
            label: "document processing lease heartbeat",
            timeoutMs,
          }),
        catch: (cause) => cause,
      });
      if (Result.isError(result)) {
        onError(result.error);
      }
    }, "document-processing.lease-heartbeat-renew");
  };
};

type ProcessingClaim = {
  generation: string | undefined;
  claimToken: string;
  database: typeof rootDb;
  runId: SafeId<"documentProcessingRun">;
};

// The reader updates only its job heartbeat. The issuer owns lease expiry.
export const refreshDocumentProcessingClaim = async (
  { generation, claimToken, database, runId }: ProcessingClaim,
  leaseController: AbortController,
) => {
  const stamp =
    generation === undefined ? new Date() : sql`statement_timestamp()`;
  const renewed = await database
    .update(documentProcessingRuns)
    .set({ claimedAt: stamp, updatedAt: stamp })
    .where(
      and(
        eq(documentProcessingRuns.id, runId),
        eq(documentProcessingRuns.status, "running"),
        eq(documentProcessingRuns.claimedBy, claimToken),
        generation === undefined ? undefined : readerOwnsAssignment(generation),
      ),
    )
    .returning({ id: documentProcessingRuns.id });
  if (!renewed.at(0)) {
    leaseController.abort();
  }
};

const startDocumentProcessingLeaseHeartbeat = (
  claim: ProcessingClaim,
): DocumentProcessingLeaseHeartbeat => {
  const { generation, runId } = claim;
  const leaseController = new AbortController();
  const renew = createDocumentProcessingLeaseRenewal({
    timeoutMs:
      generation === undefined
        ? WORKER_LEASE_HEARTBEAT_TIMEOUT_MS
        : READER_HEARTBEAT_TIMEOUT_MS,
    renewLease: async () => {
      if (leaseController.signal.aborted) {
        return;
      }
      await refreshDocumentProcessingClaim(claim, leaseController);
    },
    onError: (error) => {
      if (generation !== undefined) {
        leaseController.abort();
      }
      logger.warn("document_processing.lease_heartbeat_failed", {
        "error.type": errorTag(error),
        runId,
      });
    },
  });

  const timer = setInterval(
    () => {
      renew();
    },
    generation === undefined ? WORKER_LEASE_HEARTBEAT_MS : READER_HEARTBEAT_MS,
  );
  timer.unref();

  return {
    signal: leaseController.signal,
    stop: () => {
      clearInterval(timer);
    },
  };
};

export const readCurrentDocumentSource = async ({
  database,
  entityId,
  fieldId,
  organizationId,
  workspaceId,
}: {
  database: typeof rootDb;
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
}): Promise<CurrentDocumentSource | null> => {
  const rows = await database
    .select({
      content: fields.content,
      currentVersionId: entities.currentVersionId,
      entityReadOnly: entities.readOnly,
      fieldEntityVersionId: fields.entityVersionId,
      versionDeletedAt: entityVersions.deletedAt,
    })
    .from(entities)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, organizationId),
        eq(workspaces.status, WORKSPACE_STATUS.active),
      ),
    )
    .innerJoin(
      fields,
      and(eq(fields.id, fieldId), eq(fields.workspaceId, workspaceId)),
    )
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, fields.entityVersionId),
        eq(entityVersions.entityId, entities.id),
        eq(entityVersions.workspaceId, workspaceId),
      ),
    )
    .where(
      and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
    )
    .limit(1);

  return rows.at(0) ?? null;
};

type OcrProjectionPersistenceOutcome =
  "persisted" | "preserved" | "source_cancelled" | "stale_claim";

const lockOcrProjectionSource = async (
  tx: RootTransaction,
  run: typeof documentProcessingRuns.$inferSelect,
) => {
  // The field owns its version identity; stale runs may refer to an older one.
  const sourceFields = await tx
    .select({ entityVersionId: fields.entityVersionId })
    .from(fields)
    .where(
      and(eq(fields.id, run.fieldId), eq(fields.workspaceId, run.workspaceId)),
    )
    .limit(1);
  const sourceField = sourceFields.at(0);
  if (!sourceField) {
    return null;
  }

  const lockedSource = await withAggregateRowQuery({
    tx,
    aggregate: "entity",
    id: { id: run.entityId, workspaceId: run.workspaceId },
    mode: "update",
    children: [
      {
        aggregate: "entityVersion",
        id: {
          id: sourceField.entityVersionId,
          workspaceId: run.workspaceId,
        },
      },
      {
        aggregate: "field",
        id: { id: run.fieldId, workspaceId: run.workspaceId },
      },
    ],
    select: (lockTx) =>
      lockTx
        .select({
          sourceEntityId: entities.id,
          workspaceId: entities.workspaceId,
          versionId: entityVersions.id,
          versionWorkspaceId: entityVersions.workspaceId,
          fieldId: fields.id,
          fieldWorkspaceId: fields.workspaceId,
          content: fields.content,
          currentVersionId: entities.currentVersionId,
          entityReadOnly: entities.readOnly,
          fieldEntityVersionId: fields.entityVersionId,
          versionDeletedAt: entityVersions.deletedAt,
        })
        .from(entities)
        .innerJoin(
          entityVersions,
          and(
            eq(entityVersions.entityId, entities.id),
            eq(entityVersions.workspaceId, run.workspaceId),
          ),
        )
        .innerJoin(
          fields,
          and(
            eq(fields.id, run.fieldId),
            eq(fields.workspaceId, run.workspaceId),
            eq(fields.entityVersionId, entityVersions.id),
          ),
        ),
  });
  return lockedSource.rows.at(0) ?? null;
};

export const persistOcrProjection = async ({
  claimToken,
  ciphertext,
  database,
  iv,
  ocrPayloadCiphertext,
  ocrPayloadIv,
  pageCount,
  run,
  textLength,
}: {
  claimToken: string;
  ciphertext: Buffer;
  database: typeof rootDb;
  iv: Buffer;
  ocrPayloadCiphertext: Buffer;
  ocrPayloadIv: Buffer;
  pageCount: number;
  run: typeof documentProcessingRuns.$inferSelect;
  textLength: number;
}): Promise<OcrProjectionPersistenceOutcome> =>
  await withAggregateTransaction(database, async (tx) => {
    const workspace = await lockRunWorkspace(tx, run);
    if (!workspace) {
      return "source_cancelled";
    }
    const source = await lockOcrProjectionSource(tx, run);
    const ownedClaims = await tx
      .update(documentProcessingRuns)
      .set({ claimedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(documentProcessingRuns.id, run.id),
          eq(documentProcessingRuns.status, "running"),
          eq(documentProcessingRuns.claimedBy, claimToken),
        ),
      )
      .returning({
        id: documentProcessingRuns.id,
        requestSource: documentProcessingRuns.requestSource,
      });
    const ownedClaim = ownedClaims.at(0);
    if (!ownedClaim) {
      return "stale_claim";
    }

    const sourceState = classifyOcrProjectionSource({
      run,
      source,
      workspaceStatus: workspace.status,
    });
    if (sourceState !== "current") {
      await tx
        .update(documentProcessingRuns)
        .set({
          claimedAt: null,
          claimedBy: null,
          errorAt: new Date(),
          errorCode: sourceState,
          finishedAt: new Date(),
          status: "cancelled",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(documentProcessingRuns.id, run.id),
            eq(documentProcessingRuns.status, "running"),
            eq(documentProcessingRuns.claimedBy, claimToken),
          ),
        );
      return "source_cancelled";
    }

    // Native extraction takes the same entity lock before it persists a
    // projection. An automatic OCR run that lost that race must index the
    // selected current-version text, even when it came from another file
    // field; an explicit manual request intentionally selects a fresh source.
    if (shouldPreserveCurrentProjection(ownedClaim.requestSource)) {
      const projections = await tx
        .select({
          charCount: extractedContent.charCount,
          ...unreadPagesSelection,
          ocrRunId: extractedContent.ocrRunId,
          sourceEntityVersionId: extractedContent.sourceEntityVersionId,
          sourceFieldId: extractedContent.sourceFieldId,
          sourceFileId: extractedContent.sourceFileId,
          sourceSha256Hex: extractedContent.sourceSha256Hex,
        })
        .from(extractedContent)
        .where(
          and(
            eq(extractedContent.entityId, run.entityId),
            eq(extractedContent.organizationId, run.organizationId),
            eq(extractedContent.workspaceId, run.workspaceId),
          ),
        )
        .limit(1);
      const projection = projections.at(0);
      const projectionSourceRows = projection?.sourceFieldId
        ? await tx
            .select({
              content: fields.content,
              entityVersionId: fields.entityVersionId,
              id: fields.id,
              workspaceId: fields.workspaceId,
            })
            .from(fields)
            .where(
              and(
                eq(fields.id, projection.sourceFieldId),
                eq(fields.workspaceId, run.workspaceId),
              ),
            )
            .limit(1)
        : [];
      if (
        projection &&
        projection.ocrRunId !== run.id &&
        !isIncompleteTextOfRun(run, {
          ...projection,
          unreadPages: unreadPagesMarkOf(projection),
        }) &&
        isPreservableAutomaticProjection({
          currentEntityVersionId: run.entityVersionId,
          currentWorkspaceId: run.workspaceId,
          provenance: projection,
          sourceField: projectionSourceRows.at(0) ?? null,
        })
      ) {
        return "preserved";
      }
    }

    const extractedAt = new Date();
    await tx
      .insert(extractedContent)
      .values({
        workspaceId: run.workspaceId,
        entityId: run.entityId,
        organizationId: run.organizationId,
        sourceEntityVersionId: run.entityVersionId,
        sourceFieldId: run.fieldId,
        sourceFileId: run.sourceFileId,
        sourceSha256Hex: run.sourceSha256Hex,
        ocrRunId: run.id,
        ocrProcessorVersion: run.processorVersion,
        ocrPayloadCiphertext,
        ocrPayloadIv,
        ciphertext,
        iv,
        charCount: textLength,
        // Recognition has looked at every page the file has no text for.
        ...unreadPagesColumns(currentReaderMark([])),
        unreadPagesExtractedAt: extractedAt,
        language: null,
        extractedAt,
      })
      .onConflictDoUpdate({
        target: extractedContent.entityId,
        set: {
          sourceEntityVersionId: run.entityVersionId,
          sourceFieldId: run.fieldId,
          sourceFileId: run.sourceFileId,
          sourceSha256Hex: run.sourceSha256Hex,
          ocrRunId: run.id,
          ocrProcessorVersion: run.processorVersion,
          ocrPayloadCiphertext,
          ocrPayloadIv,
          ciphertext,
          iv,
          charCount: textLength,
          ...unreadPagesColumns(currentReaderMark([])),
          unreadPagesExtractedAt: extractedAt,
          language: null,
          ...UNREAD_CITATIONS,
          extractedAt,
        },
      });

    await tx
      .update(documentProcessingRuns)
      .set({
        progressCompleted: pageCount,
        progressTotal: pageCount,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(documentProcessingRuns.id, run.id),
          eq(documentProcessingRuns.status, "running"),
          eq(documentProcessingRuns.claimedBy, claimToken),
        ),
      );
    return "persisted";
  });

/**
 * Every processed file has its structure recorded at the current builder
 * version: a run that did not record it cannot complete. Correlated with the
 * `document_processing_runs` row of the statement it guards.
 */
const structureRecordedForRun = (database: typeof rootDb) =>
  exists(
    database
      .select({ id: documentUnderstandingRecords.id })
      .from(documentUnderstandingRecords)
      .where(
        and(
          eq(
            documentUnderstandingRecords.organizationId,
            documentProcessingRuns.organizationId,
          ),
          eq(
            documentUnderstandingRecords.entityVersionId,
            documentProcessingRuns.entityVersionId,
          ),
          eq(
            documentUnderstandingRecords.fieldId,
            documentProcessingRuns.fieldId,
          ),
          eq(
            documentUnderstandingRecords.structureVersion,
            DOCUMENT_STRUCTURE_VERSION,
          ),
        ),
      ),
  );

/**
 * A run whose index failed is replayed by indexing again only once its
 * structure is recorded; one without it (it failed before the record
 * existed) goes back through processing like any failed attempt.
 */
const awaitsSearchIndexReplay = (database: typeof rootDb) =>
  and(
    eq(documentProcessingRuns.errorCode, SEARCH_INDEX_FAILURE_CODE),
    structureRecordedForRun(database),
  );

/**
 * A completion that found its claim still held was refused by the structure
 * guard, not lost to another worker: fail the attempt so the run retries.
 */
const refuseCompletionWithoutStructure = async ({
  claimToken,
  database,
  run,
}: {
  claimToken: string;
  database: typeof rootDb;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<void> => {
  const claimHeld = await database
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.id, run.id),
        eq(documentProcessingRuns.status, "running"),
        eq(documentProcessingRuns.claimedBy, claimToken),
      ),
    )
    .limit(1);
  if (claimHeld.at(0)) {
    throw new DocumentStructureMissingError({
      message: "A processing run completed without its file's structure",
      runId: run.id,
    });
  }
};

/**
 * A file that settled with its structure in a matter active for document
 * understanding is described ahead of any request, with no acting member.
 * A failed hand-off leaves the run queued for the description census.
 */
const requestPrefetchedDescriptions = async ({
  database,
  run,
}: {
  database: typeof rootDb;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<void> => {
  const requested = await Result.tryPromise(async () => {
    const page = await censusDocumentDescriptionPage({
      afterRecordId: null,
      db: database,
      entityVersionId: run.entityVersionId,
      size: LIMITS.propertiesCount,
      workspaceId: run.workspaceId,
    });
    await Promise.all(
      page.runIds.map(
        async (runId) => await enqueueDocumentDescriptionRun(runId),
      ),
    );
  });
  if (Result.isError(requested)) {
    observeFailure(requested.error, { sink: DESCRIPTION_PREFETCH_FAILED_SINK });
  }
};

export const completeDocumentProcessingRun = async ({
  claimToken,
  database,
  run,
}: {
  claimToken: string;
  database: typeof rootDb;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<boolean> => {
  // A structure or description run only records what the file already
  // holds: it changes no text, so it starts no scan, no naming and no
  // visible update.
  const recordsStructureOnly =
    run.kind === "structure" || run.kind === "description";
  const shouldDispatchDeadlineScout =
    !recordsStructureOnly &&
    documentScoutsEnabled(
      envDocumentProcessingWorker.FEATURE_INBOX_DOCUMENT_SCOUTS,
    );
  const completed = await database
    .update(documentProcessingRuns)
    .set({
      claimedAt: null,
      claimedBy: null,
      deadlineScoutAttemptCount: 0,
      deadlineScoutClaimedAt: null,
      deadlineScoutErrorCode: null,
      deadlineScoutSkippedUntil: null,
      deadlineScoutStatus: shouldDispatchDeadlineScout
        ? "pending"
        : "not_requested",
      errorAt: null,
      errorCode: null,
      errorMessage: null,
      finishedAt: new Date(),
      nextAttemptAt: null,
      status: "succeeded",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.id, run.id),
        eq(documentProcessingRuns.status, "running"),
        eq(documentProcessingRuns.claimedBy, claimToken),
        structureRecordedForRun(database),
      ),
    )
    .returning({ id: documentProcessingRuns.id });
  if (!completed.at(0)) {
    await refuseCompletionWithoutStructure({ claimToken, database, run });
    return false;
  }
  if (run.kind !== "description") {
    await requestPrefetchedDescriptions({ database, run });
  }
  if (recordsStructureOnly) {
    return true;
  }
  if (shouldDispatchDeadlineScout) {
    const enqueued = await Result.tryPromise(async () => {
      await enqueueDocumentDeadlineScout({
        sourceRunId: run.id,
      });
    });
    if (Result.isError(enqueued)) {
      captureError(
        enqueued.error,
        handlerErrorContext(
          "lib.completeDocumentProcessingRun.enqueued_error",
          { runId: run.id },
        ),
      );
      logger.error("document_processing.deadline_scout_enqueue_failed", {
        "error.type": errorTag(enqueued.error),
        runId: run.id,
      });
    }
  }
  const named = await Result.tryPromise(async () => {
    if (await dispatchDocumentNaming(database, run)) {
      await enqueueDocumentNaming(run.id);
    }
  });
  if (Result.isError(named)) {
    // A created run left unqueued is woken by the recovery sweep.
    observeFailure(named.error, {
      sink: DOCUMENT_NAMING_DISPATCH_FAILED_SINK,
      ctx: { runId: run.id },
    });
  }
  broadcastWorkspaceResourceUpdated(
    run.workspaceId,
    resourceRef({ type: RESOURCE_TYPE.ENTITY, id: run.entityId }),
  );
  return true;
};

type IndexDocumentProjectionAtJobBoundaryOptions = {
  indexEntity: () => Promise<void>;
};

export const indexDocumentProjectionAtJobBoundary = async ({
  indexEntity,
}: IndexDocumentProjectionAtJobBoundaryOptions): Promise<void> => {
  const indexed = await indexDocumentProjection({ indexEntity });
  if (Result.isError(indexed)) {
    throw indexed.error;
  }
};

/**
 * Applies the organization's processing policy to a claimed OCR run. A
 * policy-gated run is cancelled, unless a manual request promoted it onto
 * this claim in the meantime.
 */
const admitOcrRunUnderPolicy = async ({
  claimToken,
  database,
  run,
}: {
  claimToken: string;
  database: typeof rootDb;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<"proceed" | "stop"> => {
  const settings = await database.query.organizationSettings.findFirst({
    where: { organizationId: { eq: run.organizationId } },
    columns: { documentProcessingMode: true },
  });
  const currentRuns = await database
    .select({ requestSource: documentProcessingRuns.requestSource })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.id, run.id))
    .limit(1);
  if (
    !requiresOcrPolicy(currentRuns.at(0)?.requestSource ?? run.requestSource) ||
    settings?.documentProcessingMode === "searchable-text"
  ) {
    return "proceed";
  }

  const cancelled = await markRunCancelled(
    database,
    run.id,
    claimToken,
    "policy_disabled",
  );
  if (cancelled) {
    return "stop";
  }

  const promotedRuns = await database
    .select({
      claimedBy: documentProcessingRuns.claimedBy,
      requestSource: documentProcessingRuns.requestSource,
      status: documentProcessingRuns.status,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.id, run.id))
    .limit(1);
  return ownsPromotedManualOcrClaim({ claimToken, run: promotedRuns.at(0) })
    ? "proceed"
    : "stop";
};

// The publisher still needs the file for structure and language. Reuse
// the assigned text for both the streamed and whole-file paths.
const publishNativeReading = ({
  text,
  unreadPages,
}: {
  text: string | null;
  unreadPages: readonly number[] | null;
}): typeof executeNativeExtraction => {
  const extracted = async () => await Promise.resolve(Result.ok(text));
  const extractText: typeof extractFileTextResult = async (_file, options) => {
    if (unreadPages !== null) {
      options.onUnreadPages?.(unreadPages);
    }
    return await extracted();
  };
  return async (input) =>
    await executeNativeExtraction({
      ...input,
      dependencies: {
        ...EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES,
        extractText,
        extractMailboxText: extracted,
      },
    });
};

/**
 * One native-extraction attempt: extract and store the file's text and
 * structure, index it and complete the run, or cancel the run when its
 * source was superseded before or during the attempt.
 */
const runNativeExtractionAttempt = async ({
  assignment,
  attemptSignal,
  claimToken,
  database,
  executeExtraction,
  run,
  source,
}: {
  assignment:
    | (NonNullable<Awaited<ReturnType<typeof lockLeasedDispatchSource>>> & {
        read: Awaited<ReturnType<typeof loadAssignedSource>>;
      })
    | undefined;
  attemptSignal: AbortSignal;
  claimToken: string;
  database: typeof rootDb;
  executeExtraction: typeof executeNativeExtraction;
  run: typeof documentProcessingRuns.$inferSelect;
  source: Awaited<ReturnType<typeof readCurrentDocumentSource>>;
}): Promise<void> => {
  if (!isCurrentNativeExtractionSource(run, source)) {
    await markRunCancelled(database, run.id, claimToken, "source_superseded");
    return;
  }
  if (assignment) {
    const { text, unreadPages } = await readNativeExtraction({
      fileField: source.content,
      lifecycleSignal: attemptSignal,
      run,
      assignedRead: assignment.read,
      codePage: async () => await Promise.resolve(assignment.zipPage),
    });
    await stageAssignedReading({
      signal: attemptSignal,
      database,
      run,
      generation: assignment.generation,
      claim: claimToken,
      reading: { kind: "native-extraction", text, unreadPages },
    });
    return;
  }
  const extractionOutcome = await executeExtraction({
    database,
    fileField: source.content,
    lifecycleSignal: attemptSignal,
    run,
  });
  switch (extractionOutcome) {
    case "persisted":
    case "preserved":
      break;
    case "source_cancelled":
      await markRunCancelled(database, run.id, claimToken, "source_superseded");
      return;
    default:
      extractionOutcome satisfies never;
      panic(`Unhandled extraction outcome: ${String(extractionOutcome)}`);
  }
  attemptSignal.throwIfAborted();
  const persistedSource = await readCurrentDocumentSource({
    database,
    entityId: run.entityId,
    fieldId: run.fieldId,
    organizationId: run.organizationId,
    workspaceId: run.workspaceId,
  });
  if (!isCurrentNativeExtractionSource(run, persistedSource)) {
    await markRunCancelled(database, run.id, claimToken, "source_superseded");
    return;
  }
  await indexDocumentProjectionAtJobBoundary({
    indexEntity: async () =>
      await indexEntityProjection(database, {
        entityId: run.entityId,
        lookup: "now",
      }),
  });
  attemptSignal.throwIfAborted();
  await completeDocumentProcessingRun({ claimToken, database, run });
  return;
};

/** Hold the preference through the claim. Only a positive decision enables automatic OCR. */
export const lockOcrPreference = async (
  tx: RootTransaction,
  runId: SafeId<"documentProcessingRun">,
  organizationId: SafeId<"organization">,
): Promise<boolean | null> => {
  const rows = await tx.select({
    enabled: sql<boolean | null>`preference.enabled`,
  }).from(sql`public.stella_lock_ocr_preference(
      ${runId}::uuid, ${organizationId}::text
    ) AS preference(enabled)`);
  return rows.at(0)?.enabled ?? null;
};

const lockDirectDispatchSource = async (
  tx: RootTransaction,
  runContext: Pick<
    typeof documentProcessingRuns.$inferSelect,
    "organizationId" | "workspaceId" | "entityId" | "entityVersionId"
  >,
) => {
  const workspace = await lockRunWorkspace(tx, runContext);
  if (!workspace) {
    return undefined;
  }

  // Deleting a version takes this same entity lock before tombstoning and
  // rejects the tombstone while an OCR run is dispatching. Conversely, a
  // worker that arrives after the tombstone observes the replaced current
  // version and cancels without sending the withdrawn bytes to a provider.
  const entityRows = (
    await withAggregateRowQuery({
      tx,
      aggregate: "entity",
      id: { id: runContext.entityId, workspaceId: runContext.workspaceId },
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({
            id: entities.id,
            workspaceId: entities.workspaceId,
            currentVersionId: entities.currentVersionId,
          })
          .from(entities),
    })
  ).rows;
  return {
    status: workspace.status,
    versionCurrent:
      entityRows.at(0)?.currentVersionId === runContext.entityVersionId,
  };
};

export const processDocumentProcessingRun = async (
  database: typeof rootDb,
  runId: SafeId<"documentProcessingRun">,
  lifecycleSignal: AbortSignal,
  dependencies: {
    executeNativeExtraction?: typeof executeNativeExtraction;
    executeStructureRun?: typeof executeStructureRun;
    recognizePdfText?: typeof recognizePdfTextLocally;
    writeMeteredDerivative?: OcrDerivativeStore;
    assignment?: { operation: "read" | "publish"; generation: string };
  } = {},
): Promise<void> => {
  lifecycleSignal.throwIfAborted();
  const claimToken = Bun.randomUUIDv7();
  const leased =
    envDocumentProcessingWorker.DOCUMENT_PROCESSING_CLAIM_MODE === "leased";
  const issued = dependencies.assignment;
  if (leased !== (issued?.operation === "read")) {
    panic("The assignment operation does not match the worker mode");
  }
  const dispatch = await withAggregateTransaction(database, async (tx) => {
    if (issued?.operation === "publish") {
      return await takeAssignedReading(
        tx,
        runId,
        issued.generation,
        claimToken,
      );
    }
    const runRows = await tx
      .select({
        entityId: documentProcessingRuns.entityId,
        entityVersionId: documentProcessingRuns.entityVersionId,
        kind: documentProcessingRuns.kind,
        status: documentProcessingRuns.status,
        attemptCount: documentProcessingRuns.attemptCount,
        nextAttemptAt: documentProcessingRuns.nextAttemptAt,
        organizationId: documentProcessingRuns.organizationId,
        requestSource: documentProcessingRuns.requestSource,
        workspaceId: documentProcessingRuns.workspaceId,
      })
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
      .limit(1);
    const runContext = runRows.at(0);
    if (
      !runContext ||
      runContext.status !== "queued" ||
      runContext.attemptCount >= DOCUMENT_PROCESSING_MAX_ATTEMPTS ||
      (runContext.nextAttemptAt !== null &&
        runContext.nextAttemptAt.getTime() >
          Temporal.Now.instant().epochMilliseconds)
    ) {
      return null;
    }

    const assignment = leased
      ? await lockLeasedDispatchSource(tx, runId, runContext)
      : undefined;
    if (
      issued?.operation === "read" &&
      assignment?.generation !== issued.generation
    ) {
      return null;
    }
    const workspace = leased
      ? assignment
      : await lockDirectDispatchSource(tx, runContext);
    if (!workspace) {
      return null;
    }
    if (!workspace.versionCurrent) {
      await tx
        .update(documentProcessingRuns)
        .set({
          errorAt: new Date(),
          errorCode: "source_superseded",
          finishedAt: new Date(),
          status: "cancelled",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(documentProcessingRuns.id, runId),
            inArray(documentProcessingRuns.status, ["queued", "failed"]),
          ),
        );
      return null;
    }

    const workspaceDispatch = classifyOcrWorkspaceDispatch({
      requestSource: runContext.requestSource,
      workspaceStatus: workspace.status,
    });
    switch (workspaceDispatch) {
      case "available":
        break;
      case "deferred":
        // A deletion seal is reversible until object cleanup and the final
        // database delete succeed. Keep an acknowledged manual request queued
        // so reconciliation can deliver it if the workspace returns to active.
        return null;
      case "workspace_unavailable":
        await tx
          .update(documentProcessingRuns)
          .set({
            errorAt: new Date(),
            errorCode: "workspace_unavailable",
            finishedAt: new Date(),
            status: "cancelled",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(documentProcessingRuns.id, runId),
              inArray(documentProcessingRuns.status, ["queued", "failed"]),
            ),
          );
        return null;
      default:
        workspaceDispatch satisfies never;
        panic(`Unhandled workspace dispatch: ${String(workspaceDispatch)}`);
    }

    // Opt-out takes this same settings lock before checking for running
    // automatic jobs. Either it wins and a later worker observes `off` before
    // claiming, or the worker wins and opt-out refuses until this dispatch is
    // terminal; neither path can acknowledge opt-out while it sends a file.
    if (runContext.kind === "ocr") {
      const enabled = await lockOcrPreference(
        tx,
        runId,
        runContext.organizationId,
      );
      if (enabled === null) {
        return null;
      }
      if (requiresOcrPolicy(runContext.requestSource) && !enabled) {
        await tx
          .update(documentProcessingRuns)
          .set({
            errorAt: new Date(),
            errorCode: "policy_disabled",
            finishedAt: new Date(),
            status: "cancelled",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(documentProcessingRuns.id, runId),
              eq(documentProcessingRuns.status, "queued"),
            ),
          );
        return null;
      }
    }

    lifecycleSignal.throwIfAborted();
    const claimed = await claimDocumentProcessingAttempt({
      database: tx,
      runId,
      claimToken,
      now: new Date(),
      kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
    });
    if (!claimed) {
      return null;
    }
    const prepared = assignment
      ? {
          ...assignment,
          read: await loadAssignedSource(tx, claimed, assignment.generation),
        }
      : undefined;
    return { run: claimed, assignment: prepared, reading: undefined };
  });
  if (!dispatch) {
    return;
  }
  const { run, assignment, reading } = dispatch;

  const heartbeat = startDocumentProcessingLeaseHeartbeat({
    generation: assignment?.generation,
    claimToken,
    database,
    runId: run.id,
  });
  const attemptSignal = AbortSignal.any([lifecycleSignal, heartbeat.signal]);
  const processingResult = await Result.tryPromise({
    try: async () => {
      attemptSignal.throwIfAborted();
      if (
        run.kind === "ocr" &&
        (await admitOcrRunUnderPolicy({ claimToken, database, run })) === "stop"
      ) {
        return;
      }

      const source = await readCurrentDocumentSource({
        database,
        entityId: run.entityId,
        fieldId: run.fieldId,
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
      });
      if (run.kind === "description") {
        // The claim takes only DOCUMENT_PROCESSING_WORKER_KINDS.
        panic("The processing worker never claims a description run");
      }
      switch (run.kind) {
        case "native-extraction":
          await runNativeExtractionAttempt({
            assignment,
            attemptSignal,
            claimToken,
            database,
            executeExtraction:
              reading?.kind === "native-extraction"
                ? publishNativeReading(reading)
                : (dependencies.executeNativeExtraction ??
                  executeNativeExtraction),
            run,
            source,
          });
          return;
        case "structure": {
          const structure = await (
            dependencies.executeStructureRun ?? executeStructureRun
          )({ database, lifecycleSignal: attemptSignal, run, source });
          if (Result.isError(structure)) {
            // The worker was stopped, not refused: the attempt fails.
            throw structure.error;
          }
          if (structure.value === "source_superseded") {
            await markRunCancelled(
              database,
              run.id,
              claimToken,
              "source_superseded",
            );
            return;
          }
          attemptSignal.throwIfAborted();
          await completeDocumentProcessingRun({ claimToken, database, run });
          return;
        }
        case "ocr":
          break;
        default:
          run.kind satisfies never;
          panic(`Unhandled kind: ${String(run.kind)}`);
      }
      if (!isCurrentOcrSource({ run, source })) {
        await markRunCancelled(
          database,
          run.id,
          claimToken,
          "source_superseded",
        );
        return;
      }

      const sourceKey = createFileKey({
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
        fileId: run.sourceFileId,
        mimeType: PDF_MIME_TYPE,
      });
      const result =
        reading?.kind === "ocr"
          ? Result.ok(reading.result)
          : await (dependencies.recognizePdfText ?? recognizePdfTextLocally)({
              scope: {
                ...(assignment ? { assignedRead: assignment.read } : {}),
                organizationId: run.organizationId,
                workspaceId: run.workspaceId,
              },
              signal: attemptSignal,
              sourceKey,
            });
      if (Result.isError(result)) {
        throw new DocumentProcessingJobError({
          code: result.error.code,
          message: result.error.message,
          cause: result.error,
        });
      }
      attemptSignal.throwIfAborted();

      if (assignment) {
        await stageAssignedReading({
          signal: attemptSignal,
          database,
          run,
          generation: assignment.generation,
          claim: claimToken,
          reading: { kind: "ocr", pages: result.value.payload.pages },
        });
        return;
      }

      const [encrypted, encryptedPayload] = await Promise.all([
        encryptContent(run.organizationId, result.value.text),
        encryptContent(
          run.organizationId,
          serializeDocumentOcrPayload(result.value.payload),
        ),
      ]);
      attemptSignal.throwIfAborted();
      const persistenceOutcome = await persistOcrProjection({
        claimToken,
        ciphertext: encrypted.ciphertext,
        database,
        iv: encrypted.iv,
        ocrPayloadCiphertext: encryptedPayload.ciphertext,
        ocrPayloadIv: encryptedPayload.iv,
        pageCount: result.value.pageCount,
        run,
        textLength: result.value.text.length,
      });
      switch (persistenceOutcome) {
        case "persisted":
        case "preserved":
          break;
        case "source_cancelled":
        case "stale_claim":
          return;
        default:
          persistenceOutcome satisfies never;
          panic(`Unhandled persistence outcome: ${String(persistenceOutcome)}`);
      }
      attemptSignal.throwIfAborted();

      // Recorded on both outcomes: the reading describes this run's file
      // whichever projection search keeps.
      await recordOcrDocumentStructure(database, run, result.value);
      attemptSignal.throwIfAborted();

      if (persistenceOutcome === "persisted") {
        const recorded = await Result.tryPromise({
          try: async () =>
            await recordNearDuplicateSignature(database, {
              entityId: run.entityId,
              entityVersionId: run.entityVersionId,
              organizationId: run.organizationId,
              workspaceId: run.workspaceId,
              text: result.value.text,
            }),
          catch: (cause) => cause,
        }).then((attempt) => attempt.andThen((written) => written));
        if (Result.isError(recorded)) {
          observeFailure(recorded.error, {
            sink: OCR_NEAR_DUPLICATE_SIGNATURE_SINK,
            ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
          });
        }
      }

      // The derivative is written before indexing: a failed index leaves a
      // retryable run that `recoverFailedSearchIndex` completes without
      // revisiting storage, so ordering it after indexing would let that
      // replay mark a run succeeded that never got its searchable PDF.
      if (persistenceOutcome === "persisted") {
        const derivativePublished = await writeOcrSearchablePdfDerivative({
          claimToken,
          database,
          lifecycleSignal: attemptSignal,
          payload: result.value.payload,
          run,
          sourceKey,
          writeMetered: dependencies.writeMeteredDerivative,
        });
        if (!derivativePublished) {
          return;
        }
      }

      await indexDocumentProjectionAtJobBoundary({
        indexEntity: async () =>
          await indexEntityProjection(database, {
            entityId: run.entityId,
            lookup: "now",
          }),
      });
      attemptSignal.throwIfAborted();

      await completeDocumentProcessingRun({ claimToken, database, run });
    },
    catch: (cause) => cause,
  });
  heartbeat.stop();

  if (Result.isError(processingResult)) {
    const settlement = await settleDocumentProcessingAttemptError({
      error: processingResult.error,
      lifecycleSignal,
      markFailed: async () =>
        markRunFailed({
          claimToken,
          database,
          error: processingResult.error,
          run,
        }),
      returnToQueue: async () => {
        await returnInterruptedRunToQueue({ claimToken, database, run });
      },
    });
    if (settlement === "unsettled") {
      throw processingResult.error;
    }
    // Rethrown so BullMQ records the job as failed. The settle above has
    // already reported this attempt, so it goes back wrapped: the job-level
    // handler reports only what reaches it unsettled.
    throw new DocumentProcessingRunSettledError({
      cause: processingResult.error,
      message:
        processingResult.error instanceof Error
          ? processingResult.error.message
          : "Document processing run failed",
    });
  }
};

type ReportDocumentProcessingRunFailureOptions = {
  scope: ExceptionScope;
  fingerprintKey: `documentProcessing.${string}`;
  error: unknown;
  failureCode: string;
  runId: SafeId<"documentProcessingRun">;
};

const reportDocumentProcessingRunFailure = ({
  scope,
  fingerprintKey,
  error,
  failureCode,
  runId,
}: ReportDocumentProcessingRunFailureOptions): void => {
  captureError(error, { scope, fingerprintKey, context: { runId } });
  logger.error(
    "document_processing.run_failed",
    sanitizeErrorAttributesForOutput({
      ...documentProcessingFailureFields(error),
      errorCode: failureCode,
      runId,
    }),
  );
};

export const markRunFailed = async ({
  claimToken,
  database,
  error,
  run,
}: {
  claimToken: string;
  database: typeof rootDb;
  error: unknown;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<"settled" | "unsettled"> => {
  const failureCode = documentProcessingFailureCode(error);
  const safeError = sanitizeErrorForOutput(error);
  const outcome = await failDocumentProcessingAttempt({
    database,
    runId: run.id,
    claimToken,
    errorCode: failureCode,
    errorMessage: safeError instanceof Error ? safeError.message : failureCode,
    now: new Date(),
    retryable: (owned) =>
      isRetryableDocumentProcessingFailure({
        attemptCount: owned.attemptCount,
        errorCode: failureCode,
        kind: owned.kind,
        requestSource: owned.requestSource,
      }),
  });
  if (outcome === null) {
    return "unsettled";
  }
  // One exception per run, at its terminal transition. An attempt whose
  // failure schedules a retry is expected churn of the durable retry model
  // and stays a structured log; capturing every attempt reported the same
  // defect up to DOCUMENT_PROCESSING_MAX_ATTEMPTS times.
  if (outcome.retryScheduled) {
    logger.warn(
      "document_processing.attempt_failed",
      sanitizeErrorAttributesForOutput({
        ...documentProcessingFailureFields(error),
        attempt: String(outcome.attemptCount),
        errorCode: failureCode,
        runId: run.id,
      }),
    );
    return "settled";
  }
  reportDocumentProcessingRunFailure({
    scope: {
      type: "handler",
      handlerId: "documentProcessing.settleRunFailure",
    },
    fingerprintKey: "documentProcessing.settleRunFailure",
    error,
    failureCode,
    runId: run.id,
  });
  return "settled";
};

const returnInterruptedRunToQueue = async ({
  claimToken,
  database,
  run,
}: {
  claimToken: string;
  database: typeof rootDb;
  run: typeof documentProcessingRuns.$inferSelect;
}): Promise<void> => {
  await database
    .update(documentProcessingRuns)
    .set({
      attemptCount: Math.max(0, run.attemptCount - 1),
      claimedAt: null,
      claimedBy: null,
      errorAt: null,
      errorCode: null,
      finishedAt: null,
      nextAttemptAt: new Date(),
      progressCompleted: 0,
      progressTotal: null,
      startedAt: null,
      status: "queued",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.id, run.id),
        eq(documentProcessingRuns.status, "running"),
        eq(documentProcessingRuns.attemptCount, run.attemptCount),
        eq(documentProcessingRuns.claimedBy, claimToken),
      ),
    );
};

const earlierFileFields = alias(
  fields,
  "document_processing_earlier_file_fields",
);

type DocumentProcessingCandidate = {
  content: Extract<FieldContent, { type: "file" }>;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * The repair sweep's cursor store, and the only Redis the reconciliation
 * loop touches. It owns its connection: the client is unreachable except
 * through `ready()`, so no call site here can issue a cursor command on a
 * client that is still connecting, which this one would reject outright
 * rather than wait for.
 */
const reconciliationRedis = createLazyRedisClient(() =>
  createRedisClient({
    storeClass: "cache",
    overrides: {
      connectionTimeout: REPAIR_SCAN_CURSOR_COMMAND_TIMEOUT_MS,
      enableOfflineQueue: false,
    },
  }),
);

export const readRepairScanCursor = async (
  readCursor: () => Promise<string | null> = async () => {
    const reply: unknown = await (
      await reconciliationRedis.ready()
    ).send("GET", [REPAIR_SCAN_CURSOR_KEY]);
    return reply === null || typeof reply === "string"
      ? reply
      : panic("The repair scan cursor is not a string");
  },
  timeoutMs = REPAIR_SCAN_CURSOR_COMMAND_TIMEOUT_MS,
): Promise<SafeId<"field"> | null> => {
  const cursor = await withTimeout(readCursor, {
    label: "document OCR repair cursor read",
    timeoutMs,
  });
  return cursor === null ? null : brandPersistedFieldId(cursor);
};

export const writeRepairScanCursor = async ({
  expectedCursor,
  nextCursor,
  sendCommand = async (command, args) =>
    Number(await (await reconciliationRedis.ready()).send(command, args)),
  timeoutMs = REPAIR_SCAN_CURSOR_COMMAND_TIMEOUT_MS,
}: {
  expectedCursor: SafeId<"field"> | null;
  nextCursor: SafeId<"field"> | null;
  sendCommand?: (command: "EVAL", args: string[]) => Promise<unknown>;
  timeoutMs?: number;
}): Promise<boolean> =>
  Number(
    await withTimeout(
      async () =>
        await sendCommand("EVAL", [
          REPAIR_SCAN_CURSOR_CAS_SCRIPT,
          "1",
          REPAIR_SCAN_CURSOR_KEY,
          expectedCursor ?? "",
          nextCursor ?? "",
        ]),
      {
        label: "document OCR repair cursor write",
        timeoutMs,
      },
    ),
  ) === 1;

const isSameNativeExtractionSource = (
  candidate: DocumentProcessingCandidate,
  field: {
    content: FieldContent;
    entityVersionId: SafeId<"entityVersion">;
    id: SafeId<"field">;
    workspaceId: SafeId<"workspace">;
  },
): boolean =>
  field.content.type === "file" &&
  requiresDurableNativeExtraction(field.content) &&
  field.id === candidate.fieldId &&
  field.workspaceId === candidate.workspaceId &&
  field.entityVersionId === candidate.entityVersionId &&
  field.content.id === candidate.content.id &&
  field.content.sha256Hex === candidate.content.sha256Hex;

/** Parents first: candidates whose organization or matter is gone drop out. */
const lockLiveNativeCandidates = async (
  tx: RootTransaction,
  candidates: DocumentProcessingCandidate[],
): Promise<DocumentProcessingCandidate[]> => {
  const parents = await lockForWrite(tx, {
    organizationIds: candidates.map((candidate) => candidate.organizationId),
    workspaceIds: candidates.map((candidate) => candidate.workspaceId),
  });
  return candidates.filter(
    (candidate) =>
      parents.organizationIds.has(candidate.organizationId) &&
      parents.workspaceIds.has(candidate.workspaceId),
  );
};

/**
 * A projection without source provenance predates it and counts as current;
 * otherwise it must be the candidate's exact source.
 */
const isCurrentNativeProjection = (
  projection:
    | Pick<
        typeof extractedContent.$inferSelect,
        | "sourceEntityVersionId"
        | "sourceFieldId"
        | "sourceFileId"
        | "sourceSha256Hex"
      >
    | undefined,
  candidate: DocumentProcessingCandidate,
): boolean =>
  projection !== undefined &&
  ((projection.sourceEntityVersionId === null &&
    projection.sourceFieldId === null &&
    projection.sourceFileId === null &&
    projection.sourceSha256Hex === null) ||
    (projection.sourceEntityVersionId === candidate.entityVersionId &&
      projection.sourceFieldId === candidate.fieldId &&
      projection.sourceFileId === candidate.content.id &&
      projection.sourceSha256Hex === candidate.content.sha256Hex));

export const persistMissingNativeExtractionRuns = async (
  candidates: DocumentProcessingCandidate[],
  database: typeof rootDb,
): Promise<SafeId<"documentProcessingRun">[]> => {
  if (candidates.length === 0) {
    return [];
  }

  return await withAggregateTransaction(database, async (tx) => {
    const liveCandidates = await lockLiveNativeCandidates(tx, candidates);
    if (liveCandidates.length === 0) {
      return [];
    }
    const lockedEntities = await withAggregateEntityBatch({
      tx,
      ids: liveCandidates.map((candidate) => ({
        id: candidate.entityId,
        workspaceId: candidate.workspaceId,
      })),
      mode: "update",
      limit: RECONCILE_BATCH_SIZE,
    });
    const lockedEntityById = new Map(
      lockedEntities.map((entity) => [entity.id, entity]),
    );
    const currentFields = await tx
      .select({
        content: fields.content,
        entityVersionId: fields.entityVersionId,
        id: fields.id,
        workspaceId: fields.workspaceId,
      })
      .from(fields)
      .where(
        and(
          inArray(
            fields.id,
            liveCandidates.map(({ fieldId }) => fieldId),
          ),
          inArray(
            fields.workspaceId,
            liveCandidates.map((candidate) => candidate.workspaceId),
          ),
        ),
      )
      .limit(RECONCILE_BATCH_SIZE);
    const currentFieldById = new Map(
      currentFields.map((field) => [field.id, field]),
    );
    const currentProjections = await tx
      .select({
        entityId: extractedContent.entityId,
        sourceEntityVersionId: extractedContent.sourceEntityVersionId,
        sourceFieldId: extractedContent.sourceFieldId,
        sourceFileId: extractedContent.sourceFileId,
        sourceSha256Hex: extractedContent.sourceSha256Hex,
      })
      .from(extractedContent)
      .where(
        and(
          inArray(
            extractedContent.organizationId,
            liveCandidates.map((candidate) => candidate.organizationId),
          ),
          inArray(
            extractedContent.workspaceId,
            liveCandidates.map((candidate) => candidate.workspaceId),
          ),
          inArray(
            extractedContent.entityId,
            liveCandidates.map(({ entityId }) => entityId),
          ),
        ),
      )
      .limit(RECONCILE_BATCH_SIZE);
    const currentProjectionByEntityId = new Map(
      currentProjections.map((projection) => [projection.entityId, projection]),
    );
    const queuedAt = new Date();
    const values = liveCandidates.flatMap((candidate) => {
      const entity = lockedEntityById.get(candidate.entityId);
      const field = currentFieldById.get(candidate.fieldId);
      const projection = currentProjectionByEntityId.get(candidate.entityId);
      const hasCurrentProjection = isCurrentNativeProjection(
        projection,
        candidate,
      );
      if (
        entity?.currentVersionId !== candidate.entityVersionId ||
        entity.workspaceId !== candidate.workspaceId ||
        entity.readOnly ||
        !field ||
        !isSameNativeExtractionSource(candidate, field)
      ) {
        return [];
      }
      if (hasCurrentProjection) {
        const failedAt = new Date();
        return [
          {
            id: createSafeId<"documentProcessingRun">(),
            entityId: candidate.entityId,
            entityVersionId: candidate.entityVersionId,
            errorAt: failedAt,
            errorCode: SEARCH_INDEX_FAILURE_CODE,
            fieldId: candidate.fieldId,
            kind: "native-extraction",
            nextAttemptAt: failedAt,
            organizationId: candidate.organizationId,
            processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
            requestedBy: null,
            requestSource: "repair",
            sourceFileId: candidate.content.id,
            sourceSha256Hex: candidate.content.sha256Hex,
            status: "failed",
            workspaceId: candidate.workspaceId,
          } satisfies typeof documentProcessingRuns.$inferInsert,
        ];
      }
      return [
        {
          id: createSafeId<"documentProcessingRun">(),
          entityId: candidate.entityId,
          entityVersionId: candidate.entityVersionId,
          fieldId: candidate.fieldId,
          kind: "native-extraction",
          // Due now rather than unscheduled, so the reconciliation tick
          // that created this run also delivers it: the delivery phase
          // runs last and selects scheduled work. Left unscheduled, the
          // run would sit queued until the dispatch scheduler noticed it,
          // which a batch worker may not outlive.
          nextAttemptAt: queuedAt,
          organizationId: candidate.organizationId,
          processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
          requestedBy: null,
          requestSource: "repair",
          sourceFileId: candidate.content.id,
          sourceSha256Hex: candidate.content.sha256Hex,
          workspaceId: candidate.workspaceId,
        } satisfies typeof documentProcessingRuns.$inferInsert,
      ];
    });
    if (values.length === 0) {
      return [];
    }

    const repairableConflict = sql.join(
      [
        eq(documentProcessingRuns.status, "cancelled"),
        inArray(documentProcessingRuns.requestSource, ["upload", "repair"]),
        inArray(documentProcessingRuns.errorCode, [
          SOURCE_SUPERSEDED_CANCELLATION_CODE,
          "workspace_unavailable",
        ]),
      ],
      sql` AND `,
    );
    const queued = await tx
      .insert(documentProcessingRuns)
      .values(values)
      .onConflictDoUpdate({
        target: [
          documentProcessingRuns.organizationId,
          documentProcessingRuns.kind,
          documentProcessingRuns.entityVersionId,
          documentProcessingRuns.fieldId,
          documentProcessingRuns.sourceFileId,
          documentProcessingRuns.sourceSha256Hex,
          documentProcessingRuns.processorVersion,
        ],
        set: {
          errorAt: sql`excluded.error_at`,
          errorCode: sql`excluded.error_code`,
          finishedAt: null,
          nextAttemptAt: sql`excluded.next_attempt_at`,
          requestSource: "repair",
          status: sql`excluded.status`,
          updatedAt: queuedAt,
        },
        setWhere: repairableConflict,
      })
      .returning({ id: documentProcessingRuns.id });
    return queued.map(({ id }) => id);
  });
};

type EnqueueAttemptResult =
  | {
      status: "enqueued";
      runId: SafeId<"documentProcessingRun">;
    }
  | {
      status: "failed";
      runId: SafeId<"documentProcessingRun">;
    };

export const tryEnqueueDocumentProcessingRun = async ({
  captureEnqueueError = captureError,
  enqueue = enqueueDocumentProcessingRun,
  runId,
  timeoutMs = QUEUE_HANDOFF_TIMEOUT_MS,
}: {
  captureEnqueueError?: typeof captureError;
  enqueue?: typeof enqueueDocumentProcessingRun;
  runId: SafeId<"documentProcessingRun">;
  timeoutMs?: number;
}): Promise<EnqueueAttemptResult> => {
  const result = await Result.tryPromise({
    try: async () =>
      await withTimeout(async () => await enqueue(runId), {
        label: "document OCR queue handoff",
        timeoutMs,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(result)) {
    captureEnqueueError(
      result.error,
      handlerErrorContext("tryEnqueueDocumentProcessingRun.result_error", {
        runId,
      }),
    );
    return { runId, status: "failed" };
  }
  return { runId, status: "enqueued" };
};

/**
 * What one reconciliation phase reports for one tick. `count` is the
 * effect the phase had (runs created, rows recovered, deliveries
 * attempted); `hasMore` is the phase's own answer to "was there more than
 * I could take this tick". The two are independent: a phase can scan a
 * full page and act on none of it, so `count` can never stand in for
 * saturation.
 */
type ReconciliationPhaseResult = {
  count: number;
  hasMore: boolean;
};

/**
 * When this process's repair sweep last finished a pass. In-process on
 * purpose: the cursor that says where a pass stands is durable in Redis,
 * so a pass an exit cut short resumes on the next start, while the rest
 * after a finished pass is only this process's own pacing. A fresh process
 * therefore always begins or resumes a pass, and each worker's phase set
 * owns its memo, so no two workers share a rest.
 */
type RepairPassMemo = {
  /** Epoch milliseconds of the latest finished pass, or null if none. */
  completedAt: () => number | null;
  recordCompleted: (completedAt: number) => void;
};

export const createRepairPassMemo = (): RepairPassMemo => {
  let completedAt: number | null = null;
  return {
    completedAt: () => completedAt,
    recordCompleted: (at) => {
      completedAt = at;
    },
  };
};

export type DocumentProcessingReconciliationDependencies = {
  broadcastWorkspaceResourceUpdated: typeof broadcastWorkspaceResourceUpdated;
  database: typeof rootDb;
  enqueueDocumentProcessingRun: typeof enqueueDocumentProcessingRun;
  enqueueDocumentDeadlineScout: typeof enqueueDocumentDeadlineScout;
  /** The naming wake-up; the real queue when omitted. */
  enqueueDocumentNaming?: typeof enqueueDocumentNaming;
  indexEntity: (entityId: SafeId<"entity">) => Promise<void>;
  /** Epoch milliseconds, for the repair sweep's rest between passes. */
  now: () => number;
  readRepairScanCursor: () => Promise<SafeId<"field"> | null>;
  readyRepairCursor: () => Promise<unknown>;
  repairPassMemo: RepairPassMemo;
  /** When the structure census last finished a pass; a fresh one per phase set when omitted. */
  structureCensusPassMemo?: RepairPassMemo;
  /** When the description census last finished a pass; a fresh one per phase set when omitted. */
  descriptionCensusPassMemo?: RepairPassMemo;
  /** The description worker's wake-up; the real queue when omitted. */
  enqueueDocumentDescriptionRun?: typeof enqueueDocumentDescriptionRun;
  writeRepairScanCursor: (input: {
    expectedCursor: SafeId<"field"> | null;
    nextCursor: SafeId<"field"> | null;
  }) => Promise<boolean>;
};

/** The two dependencies this sweep needs, so the scheduler can run it without
 *  assembling the whole reconciliation set and a test can drive it with a
 *  stubbed queue. */
type RecoverDocumentDeadlineScoutDispatchesOptions = {
  database: DocumentProcessingReconciliationDependencies["database"];
  enqueueDocumentDeadlineScout?: DocumentProcessingReconciliationDependencies["enqueueDocumentDeadlineScout"];
};

/**
 * Return expired scout dispatches to `pending` and hand every pending one to
 * the scout queue.
 *
 * Exported because the scout worker and this dispatcher live in different
 * processes: the worker starts with the API server, while the reconciliation
 * loop that used to be the dispatcher's only driver runs in the document
 * processing worker. Wherever that worker is absent, `pending` rows had
 * nothing to dispatch them. The scheduler runs it too; the enqueue is keyed by
 * the source run, so the two drivers converge rather than duplicating work.
 */
export const recoverDocumentDeadlineScoutDispatches = async ({
  database,
  enqueueDocumentDeadlineScout: enqueueScout = enqueueDocumentDeadlineScout,
}: RecoverDocumentDeadlineScoutDispatchesOptions): Promise<ReconciliationPhaseResult> => {
  const staleBefore = new Date(
    Temporal.Now.instant().epochMilliseconds - DEADLINE_SCOUT_LEASE_TIMEOUT_MS,
  );
  const staleDispatches = await database
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.deadlineScoutStatus, "running"),
        lt(
          documentProcessingRuns.deadlineScoutClaimedAt,
          sql`${staleBefore}::timestamptz`,
        ),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.deadlineScoutClaimedAt),
      asc(documentProcessingRuns.id),
    )
    .limit(RECONCILE_BATCH_SIZE);
  // Compare-and-set on the state the select matched, not on the id alone.
  // This sweep runs in the scheduler and in the processing worker's own
  // reconciliation loop, so two of them can select the same expired dispatch.
  // Once the first resets it a worker claims a fresh attempt, and an id-only
  // update from the second would push that live claim back to `pending`: the
  // worker's settlement predicate then rejects its own result and the metered
  // scan is replayed on every later sweep. Re-asserting `running` and the same
  // expired claim makes the second update match nothing.
  const reclaimedDispatches =
    staleDispatches.length === 0
      ? []
      : await database
          .update(documentProcessingRuns)
          .set({
            deadlineScoutClaimedAt: null,
            deadlineScoutErrorCode: "worker_lease_expired",
            deadlineScoutStatus: "pending",
            updatedAt: new Date(),
          })
          .where(
            and(
              inArray(
                documentProcessingRuns.id,
                staleDispatches.map(({ id }) => id),
              ),
              eq(documentProcessingRuns.deadlineScoutStatus, "running"),
              lt(
                documentProcessingRuns.deadlineScoutClaimedAt,
                sql`${staleBefore}::timestamptz`,
              ),
            ),
          )
          .returning({ id: documentProcessingRuns.id });

  const staleCensusRuns = await database
    .select({ id: scoutRuns.id })
    .from(scoutRuns)
    .where(
      and(
        eq(scoutRuns.scoutKey, SCOUT_KEY.DOCUMENT_DEADLINES),
        eq(scoutRuns.status, SCOUT_RUN_STATUS.RUNNING),
        lt(scoutRuns.startedAt, sql`${staleBefore}::timestamptz`),
      ),
    )
    .orderBy(asc(scoutRuns.startedAt), asc(scoutRuns.id))
    .limit(RECONCILE_BATCH_SIZE);
  // Same compare-and-set, so a census run that restarted between the select
  // and this update is not retired out from under its worker.
  const failedCensusRuns =
    staleCensusRuns.length === 0
      ? []
      : await database
          .update(scoutRuns)
          .set({
            error: "worker_lease_expired",
            finishedAt: new Date(),
            status: SCOUT_RUN_STATUS.FAILED,
          })
          .where(
            and(
              inArray(
                scoutRuns.id,
                staleCensusRuns.map(({ id }) => id),
              ),
              eq(scoutRuns.status, SCOUT_RUN_STATUS.RUNNING),
              lt(scoutRuns.startedAt, sql`${staleBefore}::timestamptz`),
            ),
          )
          .returning({ id: scoutRuns.id });

  const pending = await database
    .select({ sourceRunId: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.deadlineScoutStatus, "pending"),
        deadlineScoutDue(new Date()),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.updatedAt),
      asc(documentProcessingRuns.id),
    )
    .limit(RECONCILE_BATCH_SIZE);

  const results = await mapWithConcurrency({
    items: pending,
    limit: DEADLINE_SCOUT_DISPATCH_CONCURRENCY,
    operation: async ({ sourceRunId }) =>
      await Result.tryPromise(async () => {
        await enqueueScout({ sourceRunId });
      }),
  });
  for (const result of results) {
    if (Result.isError(result)) {
      captureError(
        result.error,
        handlerErrorContext(
          "lib.recoverDocumentDeadlineScoutDispatches.result_error",
          { operation: "deadline-scout-dispatch" },
        ),
      );
    }
  }

  return {
    // Rows actually transitioned, not rows selected: a candidate another
    // sweep already reclaimed is not this sweep's effect.
    count:
      reclaimedDispatches.length +
      failedCensusRuns.length +
      results.filter(Result.isOk).length,
    hasMore:
      cappedSelectionHasMore({
        limit: RECONCILE_BATCH_SIZE,
        selected: pending.length,
      }) ||
      cappedSelectionHasMore({
        limit: RECONCILE_BATCH_SIZE,
        selected: staleDispatches.length,
      }) ||
      cappedSelectionHasMore({
        limit: RECONCILE_BATCH_SIZE,
        selected: staleCensusRuns.length,
      }),
  };
};

/**
 * A capped selection that came back full stopped at the cap, not at the
 * end of the backlog. Every phase computes this from the rows it selected,
 * beside the `.limit()` that capped them.
 */
const cappedSelectionHasMore = ({
  limit,
  selected,
}: {
  limit: number;
  selected: number;
}): boolean => selected >= limit;

type RepairScanPage = ReconciliationPhaseResult & {
  nextCursor: SafeId<"field"> | null;
};

/**
 * The repair sweep's resume position and its backlog are the same fact:
 * a full page means the scan stopped at the cap, so the next tick resumes
 * after the last scanned field; a short page means it reached the end of
 * the table, so the cursor resets and this phase has nothing more to take.
 * A pass that ends here is finished, not restarted: the sweep then rests
 * for `REPAIR_PASS_REST_MS` before this process scans from the start
 * again, so a drained table reads as drained instead of as a fresh first
 * page on the very next tick.
 * The runs the page created are not part of it: they are due input for the
 * reindex and delivery phases, which run later in the same tick, and their
 * own signals answer for them. Derived together so cursor and signal
 * cannot disagree, and never from the created-run count, which most
 * scanned fields never reach.
 */
export const resolveRepairScanPage = ({
  createdRunCount,
  scannedFieldIds,
}: {
  createdRunCount: number;
  scannedFieldIds: readonly SafeId<"field">[];
}): RepairScanPage => {
  const scanSaturated = cappedSelectionHasMore({
    limit: RECONCILE_BATCH_SIZE,
    selected: scannedFieldIds.length,
  });
  return {
    count: createdRunCount,
    hasMore: scanSaturated,
    nextCursor: scanSaturated ? (scannedFieldIds.at(-1) ?? null) : null,
  };
};

// Return types are inferred so each producer's own `hasMore` reasoning
// stays visible at the `return`, and the `ReconciliationPhase` contract
// checks the shape where the phases are declared.
const recoverMissingNativeExtractionRuns = async (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const now = dependencies.now();
  // A rest after a finished pass touches neither store: there is nothing
  // this phase would take from them until the rest is over, so it reports
  // drained and leaves the idle sampler free to see the rest of the tick.
  const lastPassCompletedAt = dependencies.repairPassMemo.completedAt();
  if (
    lastPassCompletedAt !== null &&
    now - lastPassCompletedAt < REPAIR_PASS_REST_MS
  ) {
    return { count: 0, hasMore: false };
  }
  // Take the connection before the cursor commands rather than inside
  // them: their deadlines bound command latency and are far shorter than a
  // cold-start retry ladder. A connect that fails here fails this phase,
  // which is the only phase that needs Redis at all; the rest of the tick
  // runs on the database alone and is not held to this.
  await dependencies.readyRepairCursor();
  const settledBefore = new Date(
    Temporal.Now.instant().epochMilliseconds - REPAIR_SETTLE_DELAY_MS,
  );
  const cursor = await dependencies.readRepairScanCursor();
  const candidates = await dependencies.database
    .select({
      content: fields.content,
      entityId: entities.id,
      entityVersionId: entityVersions.id,
      fieldId: fields.id,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
    })
    .from(fields)
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, fields.entityVersionId),
        eq(entityVersions.workspaceId, fields.workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .innerJoin(
      entities,
      and(
        eq(entities.currentVersionId, entityVersions.id),
        eq(entities.id, entityVersions.entityId),
        eq(entities.workspaceId, fields.workspaceId),
        eq(entities.readOnly, false),
      ),
    )
    .innerJoin(workspaces, eq(workspaces.id, fields.workspaceId))
    .where(
      and(
        cursor === null ? undefined : gt(fields.id, cursor),
        lt(entityVersions.createdAt, settledBefore),
        eq(workspaces.status, WORKSPACE_STATUS.active),
        sql`${fields.content}->>'type' = 'file'
          AND ${fields.content}->>'encrypted' = 'false'`,
        notExists(
          dependencies.database
            .select({ id: earlierFileFields.id })
            .from(earlierFileFields)
            .where(
              and(
                eq(earlierFileFields.workspaceId, fields.workspaceId),
                eq(earlierFileFields.entityVersionId, fields.entityVersionId),
                lt(earlierFileFields.id, fields.id),
                sql`${earlierFileFields.content}->>'type' = 'file'`,
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(fields.id))
    .limit(RECONCILE_BATCH_SIZE);

  if (candidates.length === 0) {
    if (cursor !== null) {
      await dependencies.writeRepairScanCursor({
        expectedCursor: cursor,
        nextCursor: null,
      });
    }
    // Recorded only once the reset above returned, so a pass whose reset
    // threw is retried on the next tick rather than rested on.
    dependencies.repairPassMemo.recordCompleted(now);
    return { count: 0, hasMore: false };
  }

  const repairCandidates = candidates.flatMap((candidate) => {
    if (
      candidate.content.type !== "file" ||
      !requiresDurableNativeExtraction(candidate.content)
    ) {
      return [];
    }
    return [{ ...candidate, content: candidate.content }];
  });
  const runIds = await persistMissingNativeExtractionRuns(
    repairCandidates,
    dependencies.database,
  );
  const page = resolveRepairScanPage({
    createdRunCount: runIds.length,
    scannedFieldIds: candidates.map(({ fieldId }) => fieldId),
  });
  await dependencies.writeRepairScanCursor({
    expectedCursor: cursor,
    nextCursor: page.nextCursor,
  });
  if (!page.hasMore) {
    dependencies.repairPassMemo.recordCompleted(now);
  }
  return { count: page.count, hasMore: page.hasMore };
};

const updateQueuedRunSchedule = async ({
  database,
  delayMs,
  runIds,
  updatedAt,
}: {
  database: typeof rootDb;
  delayMs: number;
  runIds: SafeId<"documentProcessingRun">[];
  updatedAt: Date;
}): Promise<void> => {
  if (runIds.length === 0) {
    return;
  }
  await database
    .update(documentProcessingRuns)
    .set({
      nextDeliveryAt: new Date(updatedAt.getTime() + delayMs),
      updatedAt,
    })
    .where(
      and(
        inArray(documentProcessingRuns.id, runIds),
        eq(documentProcessingRuns.status, "queued"),
      ),
    );
};

type DocumentProcessingDispatchSelection = {
  kind: "native-extraction" | "ocr" | "structure" | "description" | "any";
  scheduledRetriesOnly: boolean;
};

export const dispatchQueuedDocumentProcessingRuns = async ({
  database,
  enqueue = enqueueDocumentProcessingRun,
  enqueueDescription = enqueueDocumentDescriptionRun,
  limit = RECONCILE_BATCH_SIZE,
  selection,
}: {
  database: typeof rootDb;
  enqueue?: typeof enqueueDocumentProcessingRun;
  /** Description runs go to the description worker's own queue. */
  enqueueDescription?: typeof enqueueDocumentDescriptionRun;
  limit?: number;
  selection: DocumentProcessingDispatchSelection;
}): Promise<{
  attempted: number;
  hasMore: boolean;
  retryAt: Date | null;
}> => {
  const now = new Date();
  const runs = await database
    .select({
      id: documentProcessingRuns.id,
      kind: documentProcessingRuns.kind,
    })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.status, "queued"),
        selection.kind === "any"
          ? undefined
          : eq(documentProcessingRuns.kind, selection.kind),
        lt(
          documentProcessingRuns.attemptCount,
          DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        ),
        or(
          isNull(documentProcessingRuns.nextDeliveryAt),
          lte(documentProcessingRuns.nextDeliveryAt, now),
        ),
        selection.scheduledRetriesOnly
          ? isNotNull(documentProcessingRuns.nextAttemptAt)
          : undefined,
        or(
          isNull(documentProcessingRuns.nextAttemptAt),
          lte(documentProcessingRuns.nextAttemptAt, now),
        ),
      ),
    )
    .orderBy(
      sql`${documentProcessingRuns.nextAttemptAt} ASC NULLS FIRST`,
      asc(documentProcessingRuns.createdAt),
      asc(documentProcessingRuns.id),
    )
    .limit(limit);

  const attempts = await Promise.all(
    runs.map(async ({ id, kind }) => ({
      ...(await tryEnqueueDocumentProcessingRun({
        enqueue: kind === "description" ? enqueueDescription : enqueue,
        runId: id,
      })),
      kind,
    })),
  );
  const enqueuedNativeExtractionIds: SafeId<"documentProcessingRun">[] = [];
  const enqueuedOcrIds: SafeId<"documentProcessingRun">[] = [];
  const failedIds: SafeId<"documentProcessingRun">[] = [];
  for (const attempt of attempts) {
    switch (attempt.status) {
      case "enqueued":
        if (
          attempt.kind === "native-extraction" ||
          attempt.kind === "structure" ||
          attempt.kind === "description"
        ) {
          enqueuedNativeExtractionIds.push(attempt.runId);
        } else {
          enqueuedOcrIds.push(attempt.runId);
        }
        break;
      case "failed":
        failedIds.push(attempt.runId);
        break;
      default:
        attempt satisfies never;
        panic(`Unhandled attempt: ${String(attempt)}`);
    }
  }

  const updatedAt = new Date();
  await updateQueuedRunSchedule({
    database,
    delayMs: NATIVE_CONTENT_SEARCH_BOUND_MS,
    runIds: enqueuedNativeExtractionIds,
    updatedAt,
  });
  await updateQueuedRunSchedule({
    database,
    delayMs: OCR_ENQUEUE_VISIBILITY_TIMEOUT_MS,
    runIds: enqueuedOcrIds,
    updatedAt,
  });
  await updateQueuedRunSchedule({
    database,
    delayMs: ENQUEUE_FAILURE_RETRY_MS,
    runIds: failedIds,
    updatedAt,
  });
  return {
    attempted: runs.length,
    hasMore: cappedSelectionHasMore({ limit, selected: runs.length }),
    retryAt:
      failedIds.length === 0
        ? null
        : new Date(updatedAt.getTime() + ENQUEUE_FAILURE_RETRY_MS),
  };
};

/**
 * Queued native extraction runs small enough for the API process, oldest
 * first. Unlike a dispatch this ignores `nextDeliveryAt`: that only spaces
 * out queue handoffs, and the run's lease decides who processes it.
 */
export const readInlineNativeExtractionRuns = async ({
  database,
  limit,
}: {
  database: typeof rootDb;
  limit: number;
}): Promise<{ id: SafeId<"documentProcessingRun"> }[]> => {
  const now = new Date();
  return await database
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .innerJoin(fields, eq(fields.id, documentProcessingRuns.fieldId))
    .where(
      and(
        eq(documentProcessingRuns.status, "queued"),
        eq(documentProcessingRuns.kind, "native-extraction"),
        lt(
          documentProcessingRuns.attemptCount,
          DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        ),
        or(
          isNull(documentProcessingRuns.nextAttemptAt),
          lte(documentProcessingRuns.nextAttemptAt, now),
        ),
        sql`(${fields.content}->>'sizeBytes')::bigint <= ${LIMITS.documentProcessingInlineMaxBytes}`,
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.createdAt),
      asc(documentProcessingRuns.id),
    )
    .limit(limit);
};

/**
 * A run whose handoff failed is still queued and still nobody else's work:
 * it comes back to this phase on a later tick, so the phase order cannot
 * cover it and the phase reports it itself.
 */
export const resolveScheduledDeliveryBatch = ({
  attempted,
  retryAt,
  saturated,
}: {
  attempted: number;
  retryAt: Date | null;
  saturated: boolean;
}): ReconciliationPhaseResult => ({
  count: attempted,
  hasMore: saturated || retryAt !== null,
});

const dispatchScheduledDocumentProcessingRetries = async (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const { attempted, hasMore, retryAt } =
    await dispatchQueuedDocumentProcessingRuns({
      database: dependencies.database,
      enqueue: dependencies.enqueueDocumentProcessingRun,
      selection: { kind: "any", scheduledRetriesOnly: true },
    });
  return resolveScheduledDeliveryBatch({
    attempted,
    retryAt,
    saturated: hasMore,
  });
};

const recoverRetryableOcrFailures = async (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const now = new Date(dependencies.now());
  const exhaustedPage = await readCursorPage(
    dependencies.database
      .select({
        id: documentProcessingRuns.id,
        workspaceId: documentProcessingRuns.workspaceId,
      })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.status, "queued"),
          gte(
            documentProcessingRuns.attemptCount,
            DOCUMENT_PROCESSING_MAX_ATTEMPTS,
          ),
        ),
      )
      .orderBy(
        sql`${documentProcessingRuns.nextAttemptAt} ASC NULLS FIRST`,
        asc(documentProcessingRuns.createdAt),
        asc(documentProcessingRuns.id),
      ),
    { limit: RECONCILE_BATCH_SIZE, cursorForItem: (run) => run.id },
  );
  const exhausted = exhaustedPage.items;
  const settled = await mapWithConcurrency({
    items: exhausted,
    limit: WORKER_CONCURRENCY,
    operation: async (run) => {
      const outcome = await failExhaustedQueuedRun({
        database: dependencies.database,
        runId: run.id,
        workspaceId: run.workspaceId,
        now,
      });
      if (outcome === null) {
        return false;
      }
      const error = new DocumentProcessingJobError({
        code: outcome.errorCode,
        message: outcome.errorMessage,
      });
      reportDocumentProcessingRunFailure({
        scope: {
          type: "handler",
          handlerId: "documentProcessing.reconcileFailedRun",
        },
        fingerprintKey: "documentProcessing.reconcileFailedRun",
        error,
        failureCode: outcome.errorCode,
        runId: run.id,
      });
      return true;
    },
  });
  const settledCount = settled.filter(Boolean).length;
  const retryablePage = await readCursorPage(
    dependencies.database
      .select({
        attemptCount: documentProcessingRuns.attemptCount,
        id: documentProcessingRuns.id,
        nextAttemptAtToken: timestampCasToken(
          documentProcessingRuns.nextAttemptAt,
        ),
      })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.status, "failed"),
          not(awaitsSearchIndexReplay(dependencies.database)),
          lt(
            documentProcessingRuns.attemptCount,
            DOCUMENT_PROCESSING_MAX_ATTEMPTS,
          ),
          or(
            and(
              isNotNull(documentProcessingRuns.nextAttemptAt),
              sql`${documentProcessingRuns.nextAttemptAt} <= ${now}::timestamptz`,
            ),
            // An index failure from before its run's structure was recorded
            // may carry no schedule, as its replay would have accepted.
            and(
              eq(documentProcessingRuns.errorCode, SEARCH_INDEX_FAILURE_CODE),
              isNull(documentProcessingRuns.nextAttemptAt),
            ),
          ),
        ),
      )
      .orderBy(
        asc(documentProcessingRuns.nextAttemptAt),
        asc(documentProcessingRuns.createdAt),
        asc(documentProcessingRuns.id),
      ),
    { limit: RECONCILE_BATCH_SIZE, cursorForItem: (run) => run.id },
  );
  const retryableRuns = retryablePage.items;
  // Continuation comes from selection, independent of compare-and-set losses.
  const hasMore =
    exhaustedPage.nextCursor !== null || retryablePage.nextCursor !== null;

  if (retryableRuns.length === 0) {
    return { count: settledCount, hasMore };
  }

  const capturedSchedules = anyOf(
    retryableRuns.map(({ attemptCount, id, nextAttemptAtToken }) =>
      and(
        eq(documentProcessingRuns.id, id),
        eq(documentProcessingRuns.attemptCount, attemptCount),
        nextAttemptAtToken === null
          ? isNull(documentProcessingRuns.nextAttemptAt)
          : timestampMatchesCasToken(
              documentProcessingRuns.nextAttemptAt,
              nextAttemptAtToken,
            ),
      ),
    ),
  );
  if (!capturedSchedules) {
    return { count: settledCount, hasMore };
  }

  const recovered = await dependencies.database
    .update(documentProcessingRuns)
    .set({
      nextAttemptAt: now,
      nextDeliveryAt: null,
      status: "queued",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.status, "failed"),
        not(awaitsSearchIndexReplay(dependencies.database)),
        capturedSchedules,
      ),
    )
    .returning({ id: documentProcessingRuns.id });
  return { count: settledCount + recovered.length, hasMore };
};

type FailedSearchIndexCandidate = {
  attemptCount: number;
  claimToken: string;
  entityId: SafeId<"entity">;
  id: SafeId<"documentProcessingRun">;
  workspaceId: SafeId<"workspace">;
};

const searchIndexProjectionSourceFields = alias(
  fields,
  "document_processing_search_index_projection_source_fields",
);

export const runSearchIndexReplayAttempt = async ({
  indexEntity,
  onFailure,
  onSuccess,
  timeoutMs = SEARCH_INDEX_ATTEMPT_TIMEOUT_MS,
  transitionTimeoutMs = SEARCH_INDEX_REPLAY_STATE_TRANSITION_TIMEOUT_MS,
}: {
  indexEntity: () => Promise<void>;
  onFailure: (error: unknown) => Promise<void>;
  onSuccess: () => Promise<boolean>;
  timeoutMs?: number;
  transitionTimeoutMs?: number;
}): Promise<"replayed" | "skipped" | "failed"> => {
  const indexed = await Result.tryPromise({
    try: async () =>
      await withTimeout(indexEntity, {
        label: "document OCR search-index replay",
        timeoutMs,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(indexed)) {
    await withTimeout(async () => await onFailure(indexed.error), {
      label: "document OCR search-index replay failure transition",
      timeoutMs: transitionTimeoutMs,
    });
    return "failed";
  }
  const replayed = await withTimeout(onSuccess, {
    label: "document OCR search-index replay success transition",
    timeoutMs: transitionTimeoutMs,
  });
  return replayed ? "replayed" : "skipped";
};

const recoverFailedSearchIndex = async (
  {
    attemptCount,
    claimToken,
    entityId,
    id,
    workspaceId,
  }: FailedSearchIndexCandidate,
  dependencies: DocumentProcessingReconciliationDependencies,
): Promise<boolean> =>
  (await runSearchIndexReplayAttempt({
    indexEntity: async () => await dependencies.indexEntity(entityId),
    onFailure: async (error) => {
      captureError(
        error,
        handlerErrorContext("lib.recoverFailedSearchIndex", {
          entityId,
          runId: id,
        }),
      );
      const safeError = sanitizeErrorForOutput(error);
      await failDocumentProcessingAttempt({
        database: dependencies.database,
        runId: id,
        claimToken,
        errorCode: SEARCH_INDEX_FAILURE_CODE,
        errorMessage:
          safeError instanceof Error
            ? safeError.message
            : SEARCH_INDEX_FAILURE_CODE,
        now: new Date(),
      });
    },
    onSuccess: async () => {
      const completed = await dependencies.database
        .update(documentProcessingRuns)
        .set({
          claimedAt: null,
          claimedBy: null,
          errorAt: null,
          errorCode: null,
          errorMessage: null,
          finishedAt: new Date(),
          nextAttemptAt: null,
          status: "succeeded",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(documentProcessingRuns.id, id),
            eq(documentProcessingRuns.status, "running"),
            eq(documentProcessingRuns.errorCode, SEARCH_INDEX_FAILURE_CODE),
            eq(documentProcessingRuns.attemptCount, attemptCount),
            eq(documentProcessingRuns.claimedBy, claimToken),
          ),
        )
        .returning({ id: documentProcessingRuns.id });
      if (!completed.at(0)) {
        return false;
      }

      dependencies.broadcastWorkspaceResourceUpdated(
        workspaceId,
        resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
      );
      return true;
    },
  })) === "replayed";

/**
 * A replay this phase claimed and did not complete went back to `failed`
 * with a backoff, which is this phase's own input again: no later phase
 * selects it, so the phase order cannot cover it and the phase reports it
 * itself. Claims lost to another worker are that worker's problem and are
 * not counted here.
 */
export const resolveSearchIndexReplayBatch = ({
  claimedCount,
  recoveredCount,
  saturated,
}: {
  claimedCount: number;
  recoveredCount: number;
  saturated: boolean;
}): ReconciliationPhaseResult => ({
  count: recoveredCount,
  hasMore: saturated || recoveredCount < claimedCount,
});

const recoverFailedOcrSearchIndexes = async (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const now = new Date();
  // The failed run is the durable retry token, but the entity projection is
  // the indexing source of truth. Automatic OCR may have preserved valid text
  // from another current field, so replay validates that projection's own
  // provenance instead of requiring it to match the failed run's source.
  const candidates = await dependencies.database
    .select({
      attemptCount: documentProcessingRuns.attemptCount,
      entityId: documentProcessingRuns.entityId,
      id: documentProcessingRuns.id,
      nextAttemptAtToken: timestampCasToken(
        documentProcessingRuns.nextAttemptAt,
      ),
      workspaceId: documentProcessingRuns.workspaceId,
    })
    .from(documentProcessingRuns)
    .innerJoin(
      extractedContent,
      and(
        eq(
          extractedContent.organizationId,
          documentProcessingRuns.organizationId,
        ),
        eq(extractedContent.workspaceId, documentProcessingRuns.workspaceId),
        eq(extractedContent.entityId, documentProcessingRuns.entityId),
      ),
    )
    .innerJoin(
      entities,
      and(
        eq(entities.id, documentProcessingRuns.entityId),
        eq(entities.workspaceId, documentProcessingRuns.workspaceId),
        eq(entities.currentVersionId, documentProcessingRuns.entityVersionId),
      ),
    )
    .leftJoin(
      searchIndexProjectionSourceFields,
      and(
        eq(
          searchIndexProjectionSourceFields.id,
          extractedContent.sourceFieldId,
        ),
        eq(
          searchIndexProjectionSourceFields.workspaceId,
          extractedContent.workspaceId,
        ),
        eq(
          searchIndexProjectionSourceFields.entityVersionId,
          entities.currentVersionId,
        ),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, documentProcessingRuns.workspaceId),
        eq(workspaces.organizationId, documentProcessingRuns.organizationId),
        eq(workspaces.status, WORKSPACE_STATUS.active),
      ),
    )
    .where(
      and(
        eq(documentProcessingRuns.status, "failed"),
        awaitsSearchIndexReplay(dependencies.database),
        lt(
          documentProcessingRuns.attemptCount,
          DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        ),
        or(
          and(
            isNull(extractedContent.sourceEntityVersionId),
            isNull(extractedContent.sourceFieldId),
            isNull(extractedContent.sourceFileId),
            isNull(extractedContent.sourceSha256Hex),
          ),
          and(
            eq(
              extractedContent.sourceEntityVersionId,
              entities.currentVersionId,
            ),
            sql`${searchIndexProjectionSourceFields.content}->>'type' = 'file'
              AND ${searchIndexProjectionSourceFields.content}->>'id' = ${extractedContent.sourceFileId}::text
              AND ${searchIndexProjectionSourceFields.content}->>'sha256Hex' = ${extractedContent.sourceSha256Hex}`,
          ),
        ),
        // Pre-schedule stale-lease recovery left null schedules. The attempt
        // cap still fences those rows; their replay persists the next schedule.
        or(
          isNull(documentProcessingRuns.nextAttemptAt),
          lte(documentProcessingRuns.nextAttemptAt, now),
        ),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.nextAttemptAt),
      asc(documentProcessingRuns.createdAt),
      asc(documentProcessingRuns.id),
    )
    .limit(SEARCH_INDEX_REPLAY_BATCH_SIZE);

  // A replay that fails is rescheduled with backoff, so it is not work
  // this phase could still take; only a full selection means more replays
  // were due than one batch could claim.
  const hasMore = cappedSelectionHasMore({
    limit: SEARCH_INDEX_REPLAY_BATCH_SIZE,
    selected: candidates.length,
  });
  if (candidates.length === 0) {
    return { count: 0, hasMore };
  }
  const capturedSchedules = anyOf(
    candidates.map(({ attemptCount, id, nextAttemptAtToken }) =>
      and(
        eq(documentProcessingRuns.id, id),
        eq(documentProcessingRuns.attemptCount, attemptCount),
        nextAttemptAtToken === null
          ? isNull(documentProcessingRuns.nextAttemptAt)
          : timestampMatchesCasToken(
              documentProcessingRuns.nextAttemptAt,
              nextAttemptAtToken,
            ),
      ),
    ),
  );
  if (!capturedSchedules) {
    return { count: 0, hasMore };
  }

  const claimToken = `search-index-replay:${Bun.randomUUIDv7()}`;
  const claimed = await dependencies.database
    .update(documentProcessingRuns)
    .set({
      attemptCount: sql`${documentProcessingRuns.attemptCount} + 1`,
      claimedAt: new Date(),
      claimedBy: claimToken,
      status: "running",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.status, "failed"),
        awaitsSearchIndexReplay(dependencies.database),
        capturedSchedules,
      ),
    )
    .returning({
      attemptCount: documentProcessingRuns.attemptCount,
      entityId: documentProcessingRuns.entityId,
      id: documentProcessingRuns.id,
      workspaceId: documentProcessingRuns.workspaceId,
    });
  const recovered = await mapWithConcurrency({
    items: claimed.map((candidate) => ({
      attemptCount: candidate.attemptCount,
      claimToken,
      entityId: candidate.entityId,
      id: candidate.id,
      workspaceId: candidate.workspaceId,
    })),
    limit: SEARCH_INDEX_REPLAY_CONCURRENCY,
    operation: async (candidate) =>
      await recoverFailedSearchIndex(candidate, dependencies),
  });
  return resolveSearchIndexReplayBatch({
    claimedCount: claimed.length,
    recoveredCount: recovered.filter(Boolean).length,
    saturated: hasMore,
  });
};

const recoverStaleDocumentProcessingRuns = async (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const staleBefore = new Date(
    Temporal.Now.instant().epochMilliseconds - WORKER_LEASE_TIMEOUT_MS,
  );
  const staleRuns = await dependencies.database
    .select({
      id: documentProcessingRuns.id,
      claimedBy: documentProcessingRuns.claimedBy,
      errorCode: documentProcessingRuns.errorCode,
    })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.status, "running"),
        lt(documentProcessingRuns.claimedAt, staleBefore),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.claimedAt),
      asc(documentProcessingRuns.id),
    )
    .limit(RECONCILE_BATCH_SIZE);
  const settled = await mapWithConcurrency({
    items: staleRuns,
    limit: WORKER_CONCURRENCY,
    operation: async (run) => {
      if (run.claimedBy === null) {
        return null;
      }
      return await failDocumentProcessingAttempt({
        database: dependencies.database,
        runId: run.id,
        claimToken: run.claimedBy,
        errorCode:
          run.errorCode === SEARCH_INDEX_FAILURE_CODE
            ? SEARCH_INDEX_FAILURE_CODE
            : "worker_lease_expired",
        errorMessage: "Worker lease expired",
        now: new Date(),
        staleBefore,
      });
    },
  });
  return {
    count: settled.filter((outcome) => outcome !== null).length,
    hasMore: cappedSelectionHasMore({
      limit: RECONCILE_BATCH_SIZE,
      selected: staleRuns.length,
    }),
  };
};

export const handleDocumentProcessingFailure = ({
  error,
  job,
}: {
  error: unknown;
  job: { data: DocumentProcessingJobData } | undefined;
}): void => {
  // No capture here: run-scoped failures capture once at their terminal
  // transition in `markRunFailed`, which is also where they are logged, so a
  // settled attempt is left alone. A dropped Redis socket on the claim path
  // heals on the job's own retry. Only machinery that failed before a run was
  // claimed has no other reporter, so only it stays on the ERROR log.
  const report = documentProcessingFailureReport(error);
  switch (report) {
    case DOCUMENT_PROCESSING_FAILURE_REPORT.ALREADY_REPORTED:
      return;
    case DOCUMENT_PROCESSING_FAILURE_REPORT.TRANSIENT_CONNECTION:
      logger.warn("document_processing.job_disrupted", {
        "error.type": errorTag(error),
        runId: job?.data.runId ?? "",
      });
      return;
    case DOCUMENT_PROCESSING_FAILURE_REPORT.MACHINERY:
      logger.error(
        "document_processing.failed",
        sanitizeErrorAttributesForOutput({
          ...documentProcessingFailureFields(error),
          runId: job?.data.runId ?? "",
        }),
      );
      return;
    default:
      report satisfies never;
      panic(`Unhandled report: ${String(report)}`);
  }
};

/** Fields the structure census reads per tick; each costs no file read. */
const STRUCTURE_CENSUS_PAGE_SIZE = 50;
/** Queued structure runs handed to the queue per tick; each may read a file. */
const STRUCTURE_DISPATCH_LIMIT = 25;
/**
 * The census looks back this far for files whose structure went missing
 * after upload; older files are the history backfill's
 * (`scripts/backfill-document-structure.ts`).
 */
const STRUCTURE_CENSUS_WINDOW_MS = 7 * DAY_IN_MS;

type StructureCensusCursor = { value: SafeId<"field"> | null };

/** Records the description census reads per tick; each costs no file read. */
const DESCRIPTION_CENSUS_PAGE_SIZE = 50;
/** Queued description runs handed to the description worker per tick; each is one model call. */
const DESCRIPTION_DISPATCH_LIMIT = 25;
/**
 * Between description census passes. Short, so a matter that just became
 * active is described within minutes; each pass is bounded by its page and
 * its dispatch cap, and a resumed pass skips every version already requested.
 */
const DESCRIPTION_CENSUS_PASS_REST_MS = 10 * 60 * 1000;

type DescriptionCensusCursor = {
  value: SafeId<"documentUnderstandingRecord"> | null;
};

/**
 * What a census phase reports for one tick: its dispatch, then one census
 * page. The runs the page inserted are queued but not yet in the job queue;
 * the phase's own next dispatch hands them over. They are work the tick left
 * behind, so they count as `hasMore`: an idle check that read the phase as
 * drained with an empty job queue would let the worker exit before they ran.
 */
const censusPhaseResult = ({
  dispatched,
  insertedRuns,
  pageFull,
}: {
  dispatched: { attempted: number; hasMore: boolean };
  insertedRuns: number;
  pageFull: boolean;
}): ReconciliationPhaseResult => ({
  count: dispatched.attempted + insertedRuns,
  hasMore: dispatched.hasMore || pageFull || insertedRuns > 0,
});

/**
 * Hands at most `STRUCTURE_DISPATCH_LIMIT` queued structure runs to the
 * queue, then reads one census page of recent fields. A finished pass rests
 * like the repair sweep.
 */
const reconcileDocumentStructure = async ({
  cursor,
  dependencies,
  passMemo,
}: {
  cursor: StructureCensusCursor;
  dependencies: DocumentProcessingReconciliationDependencies;
  passMemo: RepairPassMemo;
}): Promise<ReconciliationPhaseResult> => {
  const dispatched = await dispatchQueuedDocumentProcessingRuns({
    database: dependencies.database,
    enqueue: dependencies.enqueueDocumentProcessingRun,
    limit: STRUCTURE_DISPATCH_LIMIT,
    selection: { kind: "structure", scheduledRetriesOnly: false },
  });
  const now = dependencies.now();
  const lastPassCompletedAt = passMemo.completedAt();
  if (
    lastPassCompletedAt !== null &&
    now - lastPassCompletedAt < REPAIR_PASS_REST_MS
  ) {
    return { count: dispatched.attempted, hasMore: dispatched.hasMore };
  }
  const page = await censusDocumentStructurePage({
    afterFieldId: cursor.value,
    db: dependencies.database,
    floorFieldId: uuidV7Floor(new Date(now - STRUCTURE_CENSUS_WINDOW_MS)),
    settledBefore: new Date(now - REPAIR_SETTLE_DELAY_MS),
    size: STRUCTURE_CENSUS_PAGE_SIZE,
  });
  const pageFull = page.scanned === STRUCTURE_CENSUS_PAGE_SIZE;
  cursor.value = pageFull ? page.nextCursor : null;
  if (!pageFull) {
    passMemo.recordCompleted(now);
  }
  return censusPhaseResult({
    dispatched,
    insertedRuns: page.runIds.length,
    pageFull,
  });
};

/**
 * Hands at most `DESCRIPTION_DISPATCH_LIMIT` queued description runs to the
 * description worker, then reads one census page of records in active
 * matters. A finished pass rests `DESCRIPTION_CENSUS_PASS_REST_MS`.
 */
const reconcileDocumentDescriptions = async ({
  cursor,
  dependencies,
  passMemo,
}: {
  cursor: DescriptionCensusCursor;
  dependencies: DocumentProcessingReconciliationDependencies;
  passMemo: RepairPassMemo;
}): Promise<ReconciliationPhaseResult> => {
  const dispatched = await dispatchQueuedDocumentProcessingRuns({
    database: dependencies.database,
    ...(dependencies.enqueueDocumentDescriptionRun === undefined
      ? {}
      : { enqueueDescription: dependencies.enqueueDocumentDescriptionRun }),
    limit: DESCRIPTION_DISPATCH_LIMIT,
    selection: { kind: "description", scheduledRetriesOnly: false },
  });
  const now = dependencies.now();
  const lastPassCompletedAt = passMemo.completedAt();
  if (
    lastPassCompletedAt !== null &&
    now - lastPassCompletedAt < DESCRIPTION_CENSUS_PASS_REST_MS
  ) {
    return { count: dispatched.attempted, hasMore: dispatched.hasMore };
  }
  const page = await censusDocumentDescriptionPage({
    afterRecordId: cursor.value,
    db: dependencies.database,
    size: DESCRIPTION_CENSUS_PAGE_SIZE,
  });
  const pageFull = page.scanned === DESCRIPTION_CENSUS_PAGE_SIZE;
  cursor.value = pageFull ? page.nextCursor : null;
  if (!pageFull) {
    passMemo.recordCompleted(now);
  }
  return censusPhaseResult({
    dispatched,
    insertedRuns: page.runIds.length,
    pageFull,
  });
};

const RECONCILIATION_PHASE = {
  DEADLINE_SCOUT: "deadline-scout",
  DELIVERY: "delivery",
  DOCUMENT_NAMING: "document-naming",
  REINDEX: "reindex",
  REPAIR: "repair",
  RETRY: "retry",
  STALE_LEASE: "stale-lease",
  STRUCTURE_CENSUS: "structure-census",
  DESCRIPTION_CENSUS: "description-census",
} as const;

type ReconciliationPhaseName =
  (typeof RECONCILIATION_PHASE)[keyof typeof RECONCILIATION_PHASE];

type ReconciliationResults = Record<
  ReconciliationPhaseName,
  ReconciliationPhaseResult
>;

type ReconciliationPhase = {
  name: ReconciliationPhaseName;
  run: () => Promise<ReconciliationPhaseResult>;
};

const RECONCILIATION_PHASE_NAMES = Object.values(RECONCILIATION_PHASE);

const DEFAULT_RECONCILIATION_DEPENDENCIES = {
  broadcastWorkspaceResourceUpdated,
  enqueueDocumentDeadlineScout,
  enqueueDocumentProcessingRun,
  indexEntity: async (entityId: SafeId<"entity">) =>
    await getSearchMaintenance().indexEntity(entityId),
  now: () => Temporal.Now.instant().epochMilliseconds,
  readRepairScanCursor: async () => await readRepairScanCursor(),
  readyRepairCursor: async () => await reconciliationRedis.ready(),
  writeRepairScanCursor: async (input: {
    expectedCursor: SafeId<"field"> | null;
    nextCursor: SafeId<"field"> | null;
  }) => await writeRepairScanCursor(input),
} satisfies Omit<
  DocumentProcessingReconciliationDependencies,
  "database" | "repairPassMemo"
>;

/** Total by type: a declared phase cannot exist without a producer. */
const createReconciliationPhaseRunners = (
  dependencies: DocumentProcessingReconciliationDependencies,
) => {
  const structureCensusCursor: StructureCensusCursor = { value: null };
  const structureCensusPassMemo =
    dependencies.structureCensusPassMemo ?? createRepairPassMemo();
  const descriptionCensusCursor: DescriptionCensusCursor = { value: null };
  const descriptionCensusPassMemo =
    dependencies.descriptionCensusPassMemo ?? createRepairPassMemo();
  return {
    [RECONCILIATION_PHASE.DESCRIPTION_CENSUS]: async () =>
      await reconcileDocumentDescriptions({
        cursor: descriptionCensusCursor,
        dependencies,
        passMemo: descriptionCensusPassMemo,
      }),
    [RECONCILIATION_PHASE.STRUCTURE_CENSUS]: async () =>
      await reconcileDocumentStructure({
        cursor: structureCensusCursor,
        dependencies,
        passMemo: structureCensusPassMemo,
      }),
    [RECONCILIATION_PHASE.DEADLINE_SCOUT]: async () =>
      await recoverDocumentDeadlineScoutDispatches(dependencies),
    [RECONCILIATION_PHASE.DELIVERY]: async () =>
      await dispatchScheduledDocumentProcessingRetries(dependencies),
    [RECONCILIATION_PHASE.DOCUMENT_NAMING]: async () =>
      await recoverDocumentNamingRuns({
        database: dependencies.database,
        ...(dependencies.enqueueDocumentNaming === undefined
          ? {}
          : { enqueue: dependencies.enqueueDocumentNaming }),
      }),
    [RECONCILIATION_PHASE.REINDEX]: async () =>
      await recoverFailedOcrSearchIndexes(dependencies),
    [RECONCILIATION_PHASE.REPAIR]: async () =>
      await recoverMissingNativeExtractionRuns(dependencies),
    [RECONCILIATION_PHASE.RETRY]: async () =>
      await recoverRetryableOcrFailures(dependencies),
    [RECONCILIATION_PHASE.STALE_LEASE]: async () =>
      await recoverStaleDocumentProcessingRuns(dependencies),
  } satisfies Record<ReconciliationPhaseName, ReconciliationPhase["run"]>;
};

/**
 * Which phases each phase's transitions feed, read off its writes against
 * every phase's selection predicate. A produced row counts as an edge only
 * when the consumer would select it in the same tick, so future-scheduled
 * rows (a replay backed off, a handoff rescheduled, an enqueued run parked
 * behind its visibility timeout) are not edges here.
 *
 * - repair inserts queued runs due now (delivery selects queued rows with
 *   a due schedule) and, where a current projection already exists, failed
 *   runs coded `search_index_failed` and due now (reindex selects those).
 * - retry moves retryable failures to queued, due now: delivery. Exhausted
 *   queued runs become terminal failures and feed no later phase.
 * - stale-lease records a failed attempt with future backoff, or a terminal
 *   failure once the budget is exhausted; neither feeds this tick.
 * - reindex claims rows for itself; what it does not complete comes back
 *   to reindex with a backoff, and what it completes is terminal.
 * - delivery only moves rows into the job queue or reschedules them for a
 *   later delivery.
 * - structure-census and description-census insert queued runs of their
 *   own kind, which their own next dispatch hands to the queue, so they run
 *   last, feed no phase, and report those runs in their own `hasMore`.
 *
 * Work a phase leaves for itself is not listed: no ordering can help it,
 * so that phase reports it in its own `hasMore` instead.
 */
export const DOCUMENT_PROCESSING_RECONCILIATION_PHASE_FEEDS = {
  [RECONCILIATION_PHASE.DEADLINE_SCOUT]: [],
  [RECONCILIATION_PHASE.DELIVERY]: [],
  [RECONCILIATION_PHASE.DOCUMENT_NAMING]: [],
  [RECONCILIATION_PHASE.REINDEX]: [],
  [RECONCILIATION_PHASE.REPAIR]: [
    RECONCILIATION_PHASE.RETRY,
    RECONCILIATION_PHASE.REINDEX,
    RECONCILIATION_PHASE.DELIVERY,
  ],
  [RECONCILIATION_PHASE.RETRY]: [RECONCILIATION_PHASE.DELIVERY],
  [RECONCILIATION_PHASE.STALE_LEASE]: [],
  [RECONCILIATION_PHASE.STRUCTURE_CENSUS]: [],
  [RECONCILIATION_PHASE.DESCRIPTION_CENSUS]: [],
} as const satisfies Record<
  ReconciliationPhaseName,
  readonly ReconciliationPhaseName[]
>;

/**
 * The phases the worker actually runs, in the order those edges force:
 * every producer ahead of every phase it feeds, so work a tick creates is
 * taken by the same tick rather than waiting for the next one. Repair feeds
 * retry (an index failure whose file has no structure), reindex and
 * delivery; retry feeds delivery. Assembled from the runner map
 * rather than written out again, so the only way to leave a declared phase
 * unrun is to leave it out of this order, which the reconciliation tests
 * check against both the declared names and the edges above.
 */
const RECONCILIATION_PHASE_ORDER = [
  RECONCILIATION_PHASE.DEADLINE_SCOUT,
  RECONCILIATION_PHASE.DOCUMENT_NAMING,
  RECONCILIATION_PHASE.REPAIR,
  RECONCILIATION_PHASE.RETRY,
  RECONCILIATION_PHASE.STALE_LEASE,
  RECONCILIATION_PHASE.REINDEX,
  RECONCILIATION_PHASE.DELIVERY,
  RECONCILIATION_PHASE.STRUCTURE_CENSUS,
  RECONCILIATION_PHASE.DESCRIPTION_CENSUS,
] as const;

export const createDocumentProcessingReconciliationPhases = (
  dependencies: DocumentProcessingReconciliationDependencies,
): readonly ReconciliationPhase[] => {
  const runners = createReconciliationPhaseRunners(dependencies);
  return RECONCILIATION_PHASE_ORDER.map((name) => ({
    name,
    run: runners[name],
  }));
};

/**
 * The phases the worker runs, over the connection its host hands it. The
 * repair memo is created here rather than shared from the defaults, so
 * each worker's phase set paces its own sweep.
 */
export const createWorkerReconciliationPhases = (
  database: typeof rootDb,
): readonly ReconciliationPhase[] =>
  createDocumentProcessingReconciliationPhases({
    ...DEFAULT_RECONCILIATION_DEPENDENCIES,
    database,
    repairPassMemo: createRepairPassMemo(),
  });

/**
 * Whether the tick stopped short of draining every backlog. Each phase
 * states its own saturation, so this only has to collect the answers: no
 * count is reinterpreted here, because effect counts (runs created, rows
 * recovered) are routinely smaller than the rows a phase read.
 */
export const reconciliationLeftWorkBehind = (
  results: ReconciliationResults,
): boolean => reconciliationUnfinishedPhases(results).length > 0;

/** The phases behind that answer, in declaration order. */
export const reconciliationUnfinishedPhases = (
  results: ReconciliationResults,
): ReconciliationPhaseName[] =>
  RECONCILIATION_PHASE_NAMES.filter((phase) => results[phase].hasMore);

const reconciliationProgress =
  createReconciliationProgress<ReconciliationPhaseName>();

/**
 * Whether the latest reconciliation tick left work behind, waiting for a
 * tick in flight to report. Batch mode reads this so the worker does not
 * treat an empty job queue as "nothing left to do" while the
 * reconciliation loop is still draining a backlog one capped batch at a
 * time.
 */
export const hasUnfinishedDocumentProcessingReconciliation =
  reconciliationProgress.hasUnfinishedWork;

/** Companion synchronous reads for the idle sampler's decision frame. */
export const isDocumentProcessingReconciliationInFlight =
  reconciliationProgress.isTickRunning;

export const documentProcessingReconciliationGeneration =
  reconciliationProgress.tickGeneration;

/**
 * Which phases the latest finished tick reported as holding work, or that
 * it never reported. Read synchronously by the batch worker when it logs
 * why reconciliation is holding its exit, so a phase that never settles is
 * named in the logs instead of showing up only as a worker that never
 * stops.
 */
export const documentProcessingUnfinishedReconciliationPhases =
  reconciliationProgress.latestTickReport;

export const runDocumentProcessingReconciliationPhases = async ({
  onPhaseError,
  phases,
}: {
  onPhaseError: (error: unknown, phase: ReconciliationPhaseName) => void;
  phases: readonly ReconciliationPhase[];
}): Promise<ReconciliationResults> => {
  const drained = (): ReconciliationPhaseResult => ({
    count: 0,
    hasMore: false,
  });
  const results = new Map<ReconciliationPhaseName, ReconciliationPhaseResult>([
    [RECONCILIATION_PHASE.DEADLINE_SCOUT, drained()],
    [RECONCILIATION_PHASE.DELIVERY, drained()],
    [RECONCILIATION_PHASE.DOCUMENT_NAMING, drained()],
    [RECONCILIATION_PHASE.REINDEX, drained()],
    [RECONCILIATION_PHASE.REPAIR, drained()],
    [RECONCILIATION_PHASE.RETRY, drained()],
    [RECONCILIATION_PHASE.STALE_LEASE, drained()],
    [RECONCILIATION_PHASE.STRUCTURE_CENSUS, drained()],
    [RECONCILIATION_PHASE.DESCRIPTION_CENSUS, drained()],
  ]);
  for (const phase of phases) {
    const result = await Result.tryPromise({
      // Called through an arrow rather than passed by reference: a phase
      // is defined as taking nothing, and handing the reference over lets
      // whatever the caller supplies land in a parameter the phase never
      // asked for.
      try: async () => await phase.run(),
      catch: (cause) => cause,
    });
    if (Result.isError(result)) {
      onPhaseError(result.error, phase.name);
      // A phase that failed drained nothing it can prove, so its backlog
      // is unknown: report it as work left behind rather than as drained.
      results.set(phase.name, { count: 0, hasMore: true });
      continue;
    }
    results.set(phase.name, result.value);
  }
  return {
    [RECONCILIATION_PHASE.DEADLINE_SCOUT]:
      results.get(RECONCILIATION_PHASE.DEADLINE_SCOUT) ?? drained(),
    [RECONCILIATION_PHASE.DELIVERY]:
      results.get(RECONCILIATION_PHASE.DELIVERY) ?? drained(),
    [RECONCILIATION_PHASE.DOCUMENT_NAMING]:
      results.get(RECONCILIATION_PHASE.DOCUMENT_NAMING) ?? drained(),
    [RECONCILIATION_PHASE.REINDEX]:
      results.get(RECONCILIATION_PHASE.REINDEX) ?? drained(),
    [RECONCILIATION_PHASE.REPAIR]:
      results.get(RECONCILIATION_PHASE.REPAIR) ?? drained(),
    [RECONCILIATION_PHASE.RETRY]:
      results.get(RECONCILIATION_PHASE.RETRY) ?? drained(),
    [RECONCILIATION_PHASE.STALE_LEASE]:
      results.get(RECONCILIATION_PHASE.STALE_LEASE) ?? drained(),
    [RECONCILIATION_PHASE.STRUCTURE_CENSUS]:
      results.get(RECONCILIATION_PHASE.STRUCTURE_CENSUS) ?? drained(),
    [RECONCILIATION_PHASE.DESCRIPTION_CENSUS]:
      results.get(RECONCILIATION_PHASE.DESCRIPTION_CENSUS) ?? drained(),
  };
};

/**
 * Grade a phase's failure: WARN on a connection the tick lost, capture and log
 * at ERROR for everything else.
 *
 * A phase reaches both stores, and either can hand back a connection that is
 * gone between one tick and the next: Redis rejects the first command after an
 * idle window, and Postgres refuses or terminates a connection across a
 * restart, a failover, or recovery. Neither says anything about the work the
 * phase was doing. Every phase re-reads its own backlog from scratch and the
 * tick above already reports a failed phase as work left behind, so the next
 * one repeats it against a live connection. Capturing either would report a
 * healthy loop's own retry as a defect.
 */
const isTransientDocumentProcessingStoreError = (error: unknown): boolean =>
  isTransientRedisConnectionError(error) || isTransientPgConnectionError(error);

export const handleDocumentProcessingReconcilePhaseFailure = (
  error: unknown,
  phase: ReconciliationPhaseName,
): void => {
  if (isTransientDocumentProcessingStoreError(error)) {
    logger.warn("document_processing.reconcile_phase_disrupted", {
      "error.type": errorTag(error),
      phase,
    });
    return;
  }
  captureError(
    error,
    handlerErrorContext(`documentProcessing.reconcile.${phase}`, { phase }),
  );
  logger.error("document_processing.reconcile_phase_failed", {
    ...errorSystemFields(error),
    phase,
  });
};

const reconcileDocumentProcessing = async ({
  onComplete,
  phases,
}: {
  onComplete: () => void;
  phases: readonly ReconciliationPhase[];
}): Promise<void> => {
  try {
    // Marks reconciliation unfinished before the first await, so the idle
    // sampler sees an in-flight tick as work in progress no matter how
    // long the tick runs or where a sample lands inside it.
    await reconciliationProgress.runTick(async () => {
      const results = await runDocumentProcessingReconciliationPhases({
        phases,
        onPhaseError: handleDocumentProcessingReconcilePhaseFailure,
      });
      if (
        RECONCILIATION_PHASE_NAMES.some((phase) => results[phase].count > 0)
      ) {
        logger.info("document_processing.reconciled", {
          deadlineScoutDispatchedCount: String(
            results[RECONCILIATION_PHASE.DEADLINE_SCOUT].count,
          ),
          deliveredCount: String(results[RECONCILIATION_PHASE.DELIVERY].count),
          recoveredCount: String(
            results[RECONCILIATION_PHASE.STALE_LEASE].count,
          ),
          reindexedCount: String(results[RECONCILIATION_PHASE.REINDEX].count),
          repairedCount: String(results[RECONCILIATION_PHASE.REPAIR].count),
          retriedCount: String(results[RECONCILIATION_PHASE.RETRY].count),
        });
      }
      return reconciliationUnfinishedPhases(results);
    });
  } catch (error) {
    // The tick never reported, so the backlog stays unknown and
    // `runTick` leaves reconciliation marked unfinished. Same rule the
    // idle check applies to a failed sample: never exit on uncertainty.
    // Both stores are graded here for the same reason they are per phase.
    if (isTransientDocumentProcessingStoreError(error)) {
      logger.warn("document_processing.reconcile_disrupted", {
        "error.type": errorTag(error),
      });
    } else {
      captureError(
        error,
        handlerErrorContext("lib.reconcileDocumentProcessing"),
      );
      logger.error(
        "document_processing.reconcile_failed",
        errorSystemFields(error),
      );
    }
  } finally {
    onComplete();
  }
};

export const abortDocumentProcessingWorkerBeforeClose = async ({
  abortLifecycle,
  closeWorker,
}: {
  abortLifecycle: () => void;
  closeWorker: () => Promise<void>;
}): Promise<void> => {
  abortLifecycle();
  await closeWorker();
};

export const createDocumentProcessingWorkerConnection = () =>
  createBullMqConnection({ storeClass: "durable-coordination" });

export const initDocumentProcessingWorker = ({ db }: BullMqWorkerContext) => {
  const lifecycle = new AbortController();
  const ocrConfigured = isLocalDocumentOcrConfigured();
  const reconciliationPhases = createWorkerReconciliationPhases(db);

  const worker = new BullMqWorker<DocumentProcessingJobData>(
    DOCUMENT_PROCESSING_QUEUE_NAME,
    async (job) => {
      try {
        await processDocumentProcessingRun(
          db,
          job.data.runId,
          lifecycle.signal,
        );
      } catch (error) {
        handleDocumentProcessingFailure({ error, job });
        throw error;
      }
    },
    {
      errorLog: { event: "document_processing.worker_error" },
      connection: createDocumentProcessingWorkerConnection(),
      concurrency: WORKER_CONCURRENCY,
      lockDuration: 35 * 60 * 1000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    },
  );
  let readiness: ReturnType<typeof startDocumentOcrWorkerReadiness> | null =
    null;
  let closing = false;
  detached(
    async () =>
      worker.waitUntilReady().then(() => {
        if (closing) {
          return undefined;
        }
        if (ocrConfigured) {
          readiness = startDocumentOcrWorkerReadiness(
            envDocumentProcessingWorker.DOCUMENT_OCR_BATCH_INTERVAL_MINUTES,
          );
        }
        return undefined;
      }),
    "document-processing.publish-readiness",
  );

  let reconciling = false;
  const reconcile = () => {
    if (reconciling) {
      return;
    }
    reconciling = true;
    detached(
      async () =>
        reconcileDocumentProcessing({
          onComplete: () => {
            reconciling = false;
            if (!closing) {
              detached(
                async () => scheduleReconciliation(),
                "document-processing.schedule-reconciliation",
              );
            }
          },
          phases: reconciliationPhases,
        }),
      "document-processing.reconcile",
    );
  };
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleReconciliation = async () => {
    reconcileTimer = setTimeout(
      reconcile,
      documentProcessingSleepMs(null, new Date()),
    );
    reconcileTimer.unref();
    const now = new Date();
    const schedules = await db
      .select({ nextAttemptAt: documentProcessingRuns.nextAttemptAt })
      .from(documentProcessingRuns)
      .where(
        and(
          inArray(documentProcessingRuns.status, ["queued", "failed"]),
          lt(
            documentProcessingRuns.attemptCount,
            DOCUMENT_PROCESSING_MAX_ATTEMPTS,
          ),
          gt(documentProcessingRuns.nextAttemptAt, now),
        ),
      )
      .orderBy(asc(documentProcessingRuns.nextAttemptAt))
      .limit(1);
    if (closing) {
      return;
    }
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(
      reconcile,
      documentProcessingSleepMs(schedules.at(0)?.nextAttemptAt ?? null, now),
    );
    reconcileTimer.unref();
  };

  reconcile();

  logger.info("document_processing.worker_started", {
    concurrency: String(WORKER_CONCURRENCY),
  });

  return {
    queues: [DOCUMENT_PROCESSING_QUEUE_NAME] as const,
    close: async (): Promise<void> => {
      closing = true;
      if (reconcileTimer !== null) {
        clearTimeout(reconcileTimer);
      }
      readiness?.close();
      await abortDocumentProcessingWorkerBeforeClose({
        abortLifecycle: () => {
          lifecycle.abort();
        },
        closeWorker: async () => {
          await worker.close();
        },
      });
      // Drops the connection memo with the client, so a worker started
      // again in this process connects a fresh one instead of trusting a
      // resolved promise for a client that is gone.
      reconciliationRedis.close();
    },
  };
};
