import { panic, Result } from "better-result";
/**
 * Durable bilingual translation runs.
 *
 * A run is created `queued` with its rows and glossary already confirmed by the
 * reviewer, handed to a BullMQ queue, and executed here: pending rows are
 * translated in batches, each batch is upserted as it lands (progress and
 * warnings are visible mid-run), and the filled document is written once as a
 * new version of the bilingual document at the end.
 *
 * One-shot semantics: `attempts: 1`. A retry would re-run metered model calls;
 * an abandoned run is flipped to `failed` by the reconciler instead.
 */
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { PermissionInput } from "@stll/permissions";
import { DAY_IN_MS, Temporal } from "@stll/time";

import type { rootDb, Transaction } from "@/api/db/root";
import {
  bilingualTranslationRows,
  bilingualTranslationRuns,
} from "@/api/db/schema";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { translateBatch } from "@/api/lib/bilingual/ai";
import type {
  BilingualAIDocumentContext,
  TranslationContextRow,
} from "@/api/lib/bilingual/ai";
import { applyBilingualEdits } from "@/api/lib/bilingual/apply-edits";
import {
  BILINGUAL_LIMITS,
  BILINGUAL_ROW_DISPOSITION,
} from "@/api/lib/bilingual/contract";
import type {
  BilingualGlossaryEntry,
  BilingualRunErrorCode,
} from "@/api/lib/bilingual/contract";
import type { StoredRow } from "@/api/lib/bilingual/operations";
import { checkTranslationConsistency } from "@/api/lib/bilingual/rows";
import { BILINGUAL_RUN_TRANSITIONS } from "@/api/lib/bilingual/transitions";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { BullMqWorker, createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import type { RequeueableQueue } from "@/api/lib/bullmq-requeue";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { MatterHoldMode } from "@/api/lib/db/member-access-hold";
import {
  hasCurrentActiveWorkspaceMemberPermission,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import { transitionBatch } from "@/api/lib/db/transitions";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import {
  type LinkedWriteGate,
  type LinkedWriteRefusal,
  LinkedWriteRefusedError,
} from "@/api/lib/entity-versions/linked-write";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import { errorTag } from "@/api/lib/errors/utils";
import { scanFile } from "@/api/lib/file-scan/scan";
import { getScanWarnings } from "@/api/lib/file-scan/warnings";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { startNonOverlappingInterval } from "@/api/lib/non-overlapping-interval";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  MEMBER_RUN_AUTHORITY_REVOKED,
  processClaimedMemberRun,
  RECONCILE_SCAN_PAGE_SIZE,
  reconcileCursorTimestamp,
  reconcileQueuedRuns,
} from "@/api/lib/queue-reconcile-scan";
import type { ReconcileScanResult } from "@/api/lib/queue-reconcile-scan";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { runBackgroundJob } from "@/api/lib/rate-limit/queued-action-admission";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedBilingualTranslationRunId } from "@/api/lib/safe-id-boundaries";

const QUEUE_NAME = "bilingual-translation-runs";
const JOB_NAME = "run-bilingual-translation";
const WORKER_CONCURRENCY = 2;
const JOB_ATTEMPTS = 1;
const RUN_TIMEOUT_MS = 45 * 60 * 1000;
const SERVICE_TIER = "standard" as const;
const ORPHAN_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const STUCK_RUNNING_MS = 60 * 60 * 1000;
const STUCK_QUEUED_MS = DAY_IN_MS;

type BilingualRunJobData = {
  runId: string;
  workspaceId: string;
  organizationId: string;
  userId: string;
};

export type EnqueueBilingualRunArgs = {
  runId: SafeId<"bilingualTranslationRun">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const getQueue = createLazyBullMqQueue<BilingualRunJobData>({
  name: QUEUE_NAME,
  defaultJobOptions: {
    attempts: JOB_ATTEMPTS,
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

/** One job, described exactly as the queue takes it. The run id IS the job
 *  identity: a duplicate enqueue collapses onto the job already in flight
 *  instead of scheduling a second metered execution. */
const runJob = ({
  runId,
  workspaceId,
  organizationId,
  userId,
}: EnqueueBilingualRunArgs) => ({
  name: JOB_NAME,
  data: { runId, workspaceId, organizationId, userId },
  opts: { jobId: createBullMqJobId(workspaceId, runId) },
});

export const enqueueBilingualRun = async (
  args: EnqueueBilingualRunArgs,
): Promise<void> => {
  const { data, name, opts } = runJob(args);
  await getQueue().add(name, data, opts);
};

/** Fails a run whose queue gave no answer. False only when a worker has taken
 *  it all the same and works on it or has finished it. */
export const failUnqueuedBilingualRun = async (
  tx: Transaction,
  {
    runId,
    workspaceId,
  }: Pick<EnqueueBilingualRunArgs, "runId" | "workspaceId">,
): Promise<boolean> => {
  const failed = await failActiveRun(
    tx,
    { runId, workspaceId },
    "enqueue_failed",
  );
  if (failed.length > 0) {
    return true;
  }
  const taken = await tx.$count(
    bilingualTranslationRuns,
    and(
      eq(bilingualTranslationRuns.id, runId),
      eq(bilingualTranslationRuns.workspaceId, workspaceId),
      inArray(bilingualTranslationRuns.status, ["running", "completed"]),
    ),
  );
  return taken === 0;
};

/** Flip abandoned runs to `failed` so the read endpoint stops reporting them
 *  as in flight. */
const reconcileStuckBilingualRuns = async (
  db: Pick<typeof rootDb, "update">,
): Promise<number> => {
  const runningCutoff = new Date(
    Temporal.Now.instant().epochMilliseconds - STUCK_RUNNING_MS,
  );
  const queuedCutoff = new Date(
    Temporal.Now.instant().epochMilliseconds - STUCK_QUEUED_MS,
  );
  // audit: skip — janitor bookkeeping on already-audited run rows.
  const recovered = await db
    .update(bilingualTranslationRuns)
    .set({ status: "failed", errorCode: "internal", finishedAt: new Date() })
    .where(
      or(
        and(
          eq(bilingualTranslationRuns.status, "running"),
          lt(bilingualTranslationRuns.startedAt, runningCutoff),
        ),
        and(
          eq(bilingualTranslationRuns.status, "queued"),
          lt(bilingualTranslationRuns.createdAt, queuedCutoff),
        ),
      ),
    )
    .returning({ id: bilingualTranslationRuns.id });
  return recovered.length;
};

/** The (timestamp, id) keyset this sweep's walk pages on. */
const bilingualRunCursorCodec = createTimestampIdCursorCodec({
  column: bilingualTranslationRuns.createdAt,
  brandId: brandPersistedBilingualTranslationRunId,
});

type QueuedBilingualRunRow = {
  createdCursor: string;
  id: SafeId<"bilingualTranslationRun">;
  organizationId: SafeId<"organization">;
  requestedBy: string | null;
  workspaceId: SafeId<"workspace">;
};

type ReconcileQueuedBilingualRunsOptions = {
  db: Pick<typeof rootDb, "select">;
  queue?: RequeueableQueue<BilingualRunJobData>;
};

type ReconcileQueuedBilingualRunsResult = ReconcileScanResult & {
  /**
   * `requested_by` is nulled when the requester's account is deleted, and the
   * job carries an actor. Counted rather than dropped quietly; the staleness
   * janitor above fails those rows once they age out.
   */
  unattributed: number;
};

/**
 * Hand `queued` runs back to the queue when nothing owns them anymore.
 *
 * The run row commits before its job is added, so a crash in between — or a
 * queue that lost its waiting jobs — leaves a run no worker will ever pick up,
 * and the row alone cannot tell that apart from a run still waiting its turn.
 * Repeating the enqueue is safe: the job id is derived from the run id and
 * only a `queued` row is claimable, so a duplicate delivery is a no-op rather
 * than a second metered execution.
 *
 * The walk pages forward on a keyset cursor rather than re-reading one fixed
 * page: a run the queue still owns keeps its `queued` row, so a sweep bounded
 * by the first page would inspect the same healthy backlog every tick and
 * never reach the orphan behind it.
 */
export const reconcileQueuedBilingualRuns = async ({
  db,
  queue = getQueue(),
}: ReconcileQueuedBilingualRunsOptions): Promise<ReconcileQueuedBilingualRunsResult> => {
  const after = (cursor: QueuedBilingualRunRow | null) => {
    if (cursor === null) {
      return undefined;
    }
    return bilingualRunCursorCodec.keysetAfter({
      cursor: {
        timestamp: reconcileCursorTimestamp(cursor.createdCursor),
        id: cursor.id,
      },
      idColumn: bilingualTranslationRuns.id,
      direction: "ascending",
    });
  };

  const readPage = async (cursor: QueuedBilingualRunRow | null) =>
    await db
      .select({
        createdCursor: bilingualRunCursorCodec.cursorValue,
        id: bilingualTranslationRuns.id,
        organizationId: bilingualTranslationRuns.organizationId,
        requestedBy: bilingualTranslationRuns.requestedBy,
        workspaceId: bilingualTranslationRuns.workspaceId,
      })
      .from(bilingualTranslationRuns)
      .where(and(eq(bilingualTranslationRuns.status, "queued"), after(cursor)))
      .orderBy(
        asc(bilingualTranslationRuns.createdAt),
        asc(bilingualTranslationRuns.id),
      )
      .limit(RECONCILE_SCAN_PAGE_SIZE);

  return await reconcileQueuedRuns({ queue, readPage, runJob });
};

/** The composition root supplies the write gate automatic edits pass. */
export const createBilingualRunWorker =
  (linkedWrites: LinkedWriteGate) =>
  ({ db }: BullMqWorkerContext) => {
    const worker = new BullMqWorker<BilingualRunJobData>(
      QUEUE_NAME,
      async (job) => {
        const actor = brandActor(job.data);
        // The run's period action was drawn when it was queued; the job takes
        // a background slot. The run bounds its own time.
        await runBackgroundJob({
          actionKind: "bilingual.background",
          organizationId: actor.organizationId,
          userId: actor.userId,
          organizationStateDb: actor.writeDb,
          job,
          signal: new AbortController().signal,
          run: async (_signal, admission) =>
            await processBilingualRun(actor, admission, linkedWrites),
        });
      },
      {
        errorLog: { event: "bilingual_run.worker_error" },
        connection: createBullMqConnection({
          storeClass: "durable-coordination",
        }),
        concurrency: WORKER_CONCURRENCY,
      },
    );

    worker.on("failed", (job, error) => {
      if (job) {
        detached(
          async () =>
            setRunFailed(brandActor(job.data), "internal").catch(
              (markError: unknown) => {
                captureError(
                  markError,
                  handlerErrorContext(
                    "bilingual.initBilingualRunWorker.markError",
                    {
                      runId: job.data.runId,
                      workspaceId: job.data.workspaceId,
                    },
                  ),
                );
              },
            ),
          "bilingual-run.set-run-failed",
        );
      }
      const runId = job ? job.data.runId : "";
      const workspaceId = job ? job.data.workspaceId : "";
      captureError(
        error,
        handlerErrorContext("bilingual.initBilingualRunWorker", {
          runId,
          workspaceId,
        }),
      );
      logger.error("bilingual_run.failed", {
        runId,
        "error.type": errorTag(error),
        workspaceId,
      });
    });

    const closeReconcile = startNonOverlappingInterval({
      intervalMs: ORPHAN_RECONCILE_INTERVAL_MS,
      run: async () => {
        const recovered = await reconcileStuckBilingualRuns(db);
        if (recovered > 0) {
          logger.warn("bilingual_run.recovered_stuck", {
            count: String(recovered),
          });
        }
      },
      onError: (error) => {
        captureError(
          error,
          handlerErrorContext("bilingual.closeReconcile", {
            operation: "bilingual_run.reconcile",
          }),
        );
      },
    });

    logger.info("bilingual_run.worker_started", {
      concurrency: String(WORKER_CONCURRENCY),
    });

    return {
      queues: [QUEUE_NAME] as const,
      close: async () => {
        await closeReconcile();
        await worker.close();
      },
    };
  };

// ----------------------------------------------------------------------------
// Execution
// ----------------------------------------------------------------------------

type BilingualRunActor = RootRunActor<"bilingualTranslationRun">;
type RunActor = BilingualRunActor;

const BILINGUAL_RUN_PERMISSIONS = {
  entity: ["create"],
} as const satisfies PermissionInput;

const requireRunAuthority = async (
  actor: RunActor,
  tx: Transaction,
  matterMode: MatterHoldMode = "share",
): Promise<void> => {
  await requireCurrentActiveWorkspaceMemberPermission({
    db: tx,
    matterMode,
    organizationId: actor.organizationId,
    userId: actor.userId,
    workspaceId: actor.workspaceId,
    permissions: BILINGUAL_RUN_PERMISSIONS,
  });
};

const authorizedWrite = async <T>(
  actor: RunActor,
  write: (tx: Transaction) => T | Promise<T>,
): Promise<T> =>
  await actor.writeDb(async (tx) => {
    await requireRunAuthority(actor, tx);
    return await write(tx);
  });

const authorizeModelDispatch = async (actor: RunActor): Promise<void> => {
  await authorizedWrite(actor, () => undefined);
};

const brandActor = (data: BilingualRunJobData): RunActor =>
  createRootRunActor(data, brandPersistedBilingualTranslationRunId);

type ClaimedRun = {
  entityId: SafeId<"entity">;
  fileFieldId: SafeId<"field">;
  entityVersionId: SafeId<"entityVersion">;
  sourceLang: string;
  targetLang: string;
  glossary: BilingualGlossaryEntry[];
};

/** Conditional `queued -> running` claim; a second delivery updates zero rows. */
const claimRun = async (
  actor: RunActor,
): Promise<ClaimedRun | typeof MEMBER_RUN_AUTHORITY_REVOKED | null> => {
  const claimed = await actor.writeDb(async (tx) => {
    // audit: skip — lifecycle bookkeeping on the run row audited at create.
    const rows = await tx
      .update(bilingualTranslationRuns)
      .set({ status: "running", startedAt: new Date() })
      .where(
        and(
          eq(bilingualTranslationRuns.id, actor.runId),
          eq(bilingualTranslationRuns.workspaceId, actor.workspaceId),
          eq(bilingualTranslationRuns.status, "queued"),
        ),
      )
      .returning({
        entityId: bilingualTranslationRuns.entityId,
        fileFieldId: bilingualTranslationRuns.fileFieldId,
        entityVersionId: bilingualTranslationRuns.entityVersionId,
        sourceLang: bilingualTranslationRuns.sourceLang,
        targetLang: bilingualTranslationRuns.targetLang,
        glossary: bilingualTranslationRuns.glossary,
      });
    const row = rows.at(0);
    if (!row) {
      return null;
    }
    const authorized = await hasCurrentActiveWorkspaceMemberPermission({
      db: tx,
      organizationId: actor.organizationId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      permissions: BILINGUAL_RUN_PERMISSIONS,
    });
    if (authorized) {
      return row;
    }
    return MEMBER_RUN_AUTHORITY_REVOKED;
  });
  return claimed ?? null;
};

export const processBilingualRun = async (
  actor: RunActor,
  admission: ModelDispatchAdmission,
  linkedWrites: LinkedWriteGate,
): Promise<void> => {
  await processClaimedMemberRun({
    actor,
    claim: claimRun,
    execute: async (run) =>
      await executeRun({ actor, admission, linkedWrites, run }),
    internalErrorCode: "internal",
    setFailed: setRunFailed,
  });
};

const loadRows = async (actor: RunActor): Promise<StoredRow[]> => {
  const rows = await actor.inputSafeDb((tx) =>
    tx
      .select({
        rowId: bilingualTranslationRows.rowId,
        ordinal: bilingualTranslationRows.ordinal,
        kind: bilingualTranslationRows.kind,
        inTable: bilingualTranslationRows.inTable,
        tableLayout: bilingualTranslationRows.tableLayout,
        sourceParaId: bilingualTranslationRows.sourceParaId,
        sourceText: bilingualTranslationRows.sourceText,
        disposition: bilingualTranslationRows.disposition,
        targetText: bilingualTranslationRows.targetText,
        status: bilingualTranslationRows.status,
      })
      .from(bilingualTranslationRows)
      .where(eq(bilingualTranslationRows.runId, actor.runId))
      .orderBy(asc(bilingualTranslationRows.ordinal))
      .limit(BILINGUAL_LIMITS.rowsMax),
  );
  if (Result.isError(rows)) {
    throw rows.error;
  }
  return rows.value;
};

const needsTranslation = (row: StoredRow): boolean =>
  row.disposition !== BILINGUAL_ROW_DISPOSITION.KEEP;

/** The check of a synced document's SharePoint file before the run failed. */
const SHAREPOINT_REFRESH_FAILED = failureSink({
  event: "bilingual.run.sharepoint_refresh_failed",
  expected: [],
});

/** SharePoint did not take the translated document for an unclassified reason. */
const SHAREPOINT_WRITE_FAILED = failureSink({
  event: "bilingual.run.sharepoint_write_failed",
  expected: [],
});

/** The run's writes: audited as the run, authorized as its member. */
const runWriter = (actor: RunActor) => ({
  safeDb: actor.writeSafeDb,
  authority: {
    type: "current-member",
    authorize: async (tx: Transaction, matterMode: MatterHoldMode) => {
      await requireRunAuthority(actor, tx, matterMode);
    },
  } satisfies BufferWriteAuthority,
  organizationId: actor.organizationId,
  workspaceId: actor.workspaceId,
  userId: actor.userId,
  recordAuditEvent: createAuditRecorder({
    execution: {
      performer: {
        type: "service",
        id: `bilingual-run:${actor.runId}`,
        name: "Bilingual translation",
      },
      trigger: {
        type: "user_dispatch",
        userId: actor.userId,
        source: "action",
      },
      runId: actor.runId,
    },
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    userId: actor.userId,
    request: new Request("http://bilingual-run.internal/"),
    server: null,
  }),
});

/**
 * How a refusal of the translated document ends the run: a document that
 * moved on asks for a new run, the rest leave this one failed.
 */
const LINKED_WRITE_RUN_ERRORS = {
  "current-version-changed": "document_changed",
  "document-too-large": "apply_failed",
  "edit-session-open": "apply_failed",
  "entity-read-only": "apply_failed",
  "unsaved-shared-edit": "apply_failed",
  "workspace-not-active": "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.remoteChanged]: "document_changed",
  [SHAREPOINT_REFUSAL_CODE.linkChanged]: "document_changed",
  [SHAREPOINT_REFUSAL_CODE.localVersionUnsynced]: "document_changed",
  [SHAREPOINT_REFUSAL_CODE.remoteLocked]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.writeNotGranted]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.remoteDeleted]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.accessDenied]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.quotaExceeded]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.reconnectRequired]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.notConnected]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.syncUnavailable]: "apply_failed",
  [SHAREPOINT_REFUSAL_CODE.throttled]: "apply_failed",
} as const satisfies Record<LinkedWriteRefusal["code"], BilingualRunErrorCode>;

// Keep the reason local to the worker. The stored run uses the existing
// apply_failed code, with its rows and progress updated in the same write.
type RunFailure = BilingualRunErrorCode | "none_applied";

const executeRun = async ({
  actor,
  admission,
  linkedWrites,
  run,
}: {
  actor: RunActor;
  admission: ModelDispatchAdmission;
  linkedWrites: LinkedWriteGate;
  run: ClaimedRun;
}): Promise<RunFailure | null> => {
  const writer = runWriter(actor);
  // A synced document takes SharePoint's newer file first, so the run sees
  // it changed before paying for a translation SharePoint would refuse.
  const refreshed = await linkedWrites.refresh({
    writer,
    entityId: run.entityId,
    now: new Date(),
  });
  if (Result.isError(refreshed)) {
    observeFailure(refreshed.error, {
      sink: SHAREPOINT_REFRESH_FAILED,
      ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
    });
  }
  const loaded = await loadEntityVersionDocxBuffer({
    safeDb: actor.inputSafeDb,
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    entityId: run.entityId,
    fileFieldId: run.fileFieldId,
  });
  if (Result.isError(loaded)) {
    return "document_unresolved";
  }
  if (loaded.value.entityVersionId !== run.entityVersionId) {
    return "document_changed";
  }

  const config = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await authorizedWrite(
          actor,
          async (tx) => await loadOrgAISettings(tx, actor),
        ),
      catch: (cause) => cause,
    }),
  );
  if (Result.isError(config)) {
    captureError(
      config.error,
      handlerErrorContext("bilingual.executeRun.config_error", {
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      }),
    );
    return "ai_unavailable";
  }

  const rows = await loadRows(actor);
  const context: BilingualAIDocumentContext = {
    admission,
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    orgAIConfig: config.value.orgAIConfig,
    managedAIResidency: config.value.managedAIResidency,
    promptCachingEnabled: config.value.promptCachingEnabled,
    abortSignal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    scopeKey: run.entityVersionId,
    sourceDocument: rows,
    usageMetering: {
      actionType: "doc_review",
      organizationId: actor.organizationId,
      safeDb: actor.writeSafeDb,
      serviceTier: SERVICE_TIER,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    },
  };

  const languages = {
    type: "explicit-source",
    sourceLang: run.sourceLang,
    targetLang: run.targetLang,
  } as const;
  const translated = new Map<string, string>(
    rows.flatMap((row) =>
      row.targetText === null ? [] : [[row.rowId, row.targetText]],
    ),
  );

  const pending = rows.filter(
    (row) => needsTranslation(row) && row.status === "pending",
  );
  // Batches run strictly one after another: each carries the previous rows'
  // translations as context, and one request in flight per run keeps the
  // metered spend predictable.
  const itemBatches = chunkItems(pending, BILINGUAL_LIMITS.batchSize)[
    Symbol.iterator
  ]();
  const translateFrom = async (): Promise<BilingualRunErrorCode | null> => {
    const nextBatch = itemBatches.next();
    if (nextBatch.done) {
      return null;
    }
    const batch = nextBatch.value;
    const first = batch[0];
    if (!first) {
      return null;
    }
    const preceding: TranslationContextRow[] = rows
      .filter((row) => row.ordinal < first.ordinal && needsTranslation(row))
      .slice(-BILINGUAL_LIMITS.contextRows)
      .map((row) => ({
        sourceText: row.sourceText,
        targetText: translated.get(row.rowId) ?? null,
      }));

    const result = await Result.tryPromise({
      try: async () => {
        await authorizeModelDispatch(actor);
        return await translateBatch(
          { batch, preceding, glossary: run.glossary },
          languages,
          context,
        );
      },
      catch: (cause) => cause,
    });
    if (Result.isError(result)) {
      captureError(
        result.error,
        handlerErrorContext("bilingual.translateFrom.result_error", {
          runId: actor.runId,
          workspaceId: actor.workspaceId,
        }),
      );
      return "translation_failed";
    }

    const updates = batch.map((row) => {
      const text = result.value.get(row.ordinal);
      if (text === undefined) {
        return {
          rowId: row.rowId,
          status: "failed" as const,
          targetText: null,
          warnings: ["No translation returned"],
        };
      }
      translated.set(row.rowId, text);
      return {
        rowId: row.rowId,
        status: "translated" as const,
        targetText: text,
        warnings: checkTranslationConsistency({
          sourceText: row.sourceText,
          targetText: text,
          glossary: run.glossary,
        }),
      };
    });
    await authorizedWrite(actor, async (tx) => {
      // audit: skip — row bookkeeping inside a run audited at create.
      // One statement for the whole batch: a JSONB recordset joined on row_id.
      const updatesPayload = JSON.stringify(
        updates.map((update) => ({
          row_id: update.rowId,
          status: update.status,
          target_text: update.targetText,
          warnings: update.warnings,
        })),
      );
      await tx.execute(sql`
        UPDATE ${bilingualTranslationRows} AS r
        SET status = v.status,
            target_text = v.target_text,
            warnings = v.warnings,
            updated_at = now()
        FROM jsonb_to_recordset(${updatesPayload}::text::jsonb) AS v(row_id text, status text, target_text text, warnings jsonb)
        WHERE r.run_id = ${actor.runId}
          AND r.workspace_id = ${actor.workspaceId}
          AND r.row_id = v.row_id
      `);
      await tx
        .update(bilingualTranslationRuns)
        .set({
          completed: sql`LEAST(${bilingualTranslationRuns.total}, ${bilingualTranslationRuns.completed} + ${batch.length})`,
        })
        .where(eq(bilingualTranslationRuns.id, actor.runId));
    });
    return await translateFrom();
  };
  const translationOutcome = await translateFrom();
  if (translationOutcome !== null) {
    return translationOutcome;
  }
  // Rows the model skipped are stored as failed and left as the source copy.
  // No translated row at all means there is nothing to write: fail the run
  // rather than publish an untouched version as "completed".
  const translatedCount = rows.filter(
    (row) => needsTranslation(row) && translated.has(row.rowId),
  ).length;
  if (translatedCount === 0) {
    return "translation_failed";
  }

  const applied = await applyBilingualEdits(loaded.value.scanned, rows, {
    type: "plain",
    translated,
  });
  if (Result.isError(applied)) {
    captureError(
      applied.error,
      handlerErrorContext("bilingual.executeRun.applied_error", {
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      }),
    );
    return "apply_failed";
  }
  if (applied.value.skipped.length > 0) {
    logger.warn("bilingual_run.operations_skipped", {
      count: String(applied.value.skipped.length),
      runId: actor.runId,
      workspaceId: actor.workspaceId,
    });
    if (applied.value.applied.length === 0) {
      return "none_applied";
    }
  }

  const validation = await validateDocxBuffer(applied.value.buffer);
  if (!validation.valid) {
    captureError(
      new Error(validation.error),
      handlerErrorContext("bilingual.executeRun", {
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      }),
    );
    return "apply_failed";
  }
  const scanResult = await scanFile({
    buffer: new Uint8Array(applied.value.buffer),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: loaded.value.fileName,
  });
  if (Result.isError(scanResult) || scanResult.value.verdict === "reject") {
    return "apply_failed";
  }

  await authorizeModelDispatch(actor);
  const cleared = await linkedWrites.clear({
    writer,
    entityId: run.entityId,
    expectedCurrentVersionId: run.entityVersionId,
    filePropertyId: loaded.value.filePropertyId,
    bytes: new Uint8Array(applied.value.buffer),
    now: new Date(),
  });
  if (Result.isError(cleared)) {
    const { error } = cleared;
    if (LinkedWriteRefusedError.is(error)) {
      return LINKED_WRITE_RUN_ERRORS[error.refusal.code];
    }
    observeFailure(error, {
      sink: SHAREPOINT_WRITE_FAILED,
      ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
    });
    return "apply_failed";
  }
  const written = await createEntityVersionFromBuffer({
    safeDb: writer.safeDb,
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    entityId: run.entityId,
    userId: actor.userId,
    recordAuditEvent: writer.recordAuditEvent,
    buffer: applied.value.buffer,
    fileName: loaded.value.fileName,
    mimeType: DOCX_MIME_TYPE,
    encryption: serverBuiltFileEncryption(),
    source: null,
    writePolicy: {
      type: "automatic-docx-edit",
      expectedCurrentVersionId: run.entityVersionId,
      filePropertyId: loaded.value.filePropertyId,
      replacedFileFieldId: run.fileFieldId,
      linkedWrite: cleared.value,
    },
    scanWarnings: getScanWarnings(scanResult.value) ?? undefined,
    authority: writer.authority,
    afterWrite: async (tx, writtenOutput) => {
      // audit: skip — completion bookkeeping committed atomically with the
      // audited version, preventing a completed file with a stuck run.
      const completed = await tx
        .update(bilingualTranslationRuns)
        .set({
          status: "completed",
          finishedAt: new Date(),
          outputEntityVersionId: writtenOutput.entityVersionId,
        })
        .where(
          and(
            eq(bilingualTranslationRuns.id, actor.runId),
            eq(bilingualTranslationRuns.status, "running"),
          ),
        )
        .returning({ id: bilingualTranslationRuns.id });
      if (!completed.at(0)) {
        panic("Bilingual translation completion returned no run");
      }
    },
  });
  if (Result.isError(written)) {
    captureError(
      written.error,
      handlerErrorContext("bilingual.executeRun.written_error", {
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      }),
    );
    return "apply_failed";
  }

  return null;
};

const failActiveRun = async (
  tx: Transaction,
  {
    runId,
    workspaceId,
  }: Pick<EnqueueBilingualRunArgs, "runId" | "workspaceId">,
  failure: RunFailure,
) =>
  await transitionBatch({
    tx,
    spec: BILINGUAL_RUN_TRANSITIONS,
    ids: [runId],
    options: {
      // An enqueue failure cannot take a run already claimed by a worker.
      from: failure === "enqueue_failed" ? ["queued"] : ["queued", "running"],
      to: "failed",
      guard: eq(bilingualTranslationRuns.workspaceId, workspaceId),
      set: {
        errorCode: failure === "none_applied" ? "apply_failed" : failure,
        ...(failure === "none_applied" ? { completed: 0 } : {}),
        finishedAt: new Date(),
      },
    },
    // audit: skip — status bookkeeping on the run row audited at insert.
    recordTransitionAuditEvent: () => undefined,
  });

const setRunFailed = async (
  actor: RunActor,
  failure: RunFailure,
): Promise<void> => {
  await actor.writeDb(async (tx) => {
    const [failed] = await failActiveRun(tx, actor, failure);
    if (failed && failure === "none_applied") {
      // audit: skip — row bookkeeping inside the same failed run.
      await tx
        .update(bilingualTranslationRows)
        .set({
          status: "failed",
          targetText: null,
          warnings: [],
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(bilingualTranslationRows.runId, failed.id),
            eq(bilingualTranslationRows.workspaceId, actor.workspaceId),
            eq(bilingualTranslationRows.status, "translated"),
          ),
        );
    }
  });
};
