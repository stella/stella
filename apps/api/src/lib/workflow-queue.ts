import { panic, Result, TaggedError } from "better-result";
import { Queue } from "bullmq";
import type { Job } from "bullmq";
import { sleep } from "bun";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { type AiCellSettlement, RESOURCE_TYPE } from "@stll/api-contract";
import { pushEach } from "@stll/collections";
import { drainFanOut } from "@stll/concurrency";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { Temporal } from "@stll/time";

import { jsonField } from "@/api/db/json-utils";
import { allOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  cellMetadata,
  entityVersions,
  fields,
  justifications,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { AIRequestServiceTier } from "@/api/lib/ai-config";
import {
  loadOrgAISettings,
  loadOrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { BullMqWorker, requireCommittedEnqueues } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { acquireCellLocks } from "@/api/lib/cell-lock";
import {
  recordTableRunDocumentRead,
  recordTableRunVerdicts,
} from "@/api/lib/document-review/table-run-findings";
import type { RecordTableRunVerdictsArgs } from "@/api/lib/document-review/table-run-findings";
import {
  DocumentTooLargeError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import {
  connectionErrorFields,
  errorSystemFields,
  errorTag,
} from "@/api/lib/errors/utils";
import type { ExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import {
  entityIdsInOrder,
  extractionRunScope,
} from "@/api/lib/extraction-runs/scope";
import {
  createExtractionRunStore,
  joinActiveRun,
} from "@/api/lib/extraction-runs/store";
import type {
  ExtractionRunKey,
  ExtractionRunStartStore,
  ExtractionRunStore,
} from "@/api/lib/extraction-runs/store";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { markPropertiesFresh } from "@/api/lib/properties/property-status";
import {
  BACKGROUND_ACTION_KIND,
  QUEUED_ACTION_KIND,
} from "@/api/lib/rate-limit/action-kinds";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  runBackgroundJob,
  runQueuedKickoff,
} from "@/api/lib/rate-limit/queued-action-admission";
import {
  createBullMqConnection,
  isRecoverableRedisPollError,
  isTransientRedisConnectionError,
} from "@/api/lib/redis-client";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import {
  brandPersistedEntityId,
  brandPersistedExtractionRunId,
  brandPersistedOrganizationId,
  brandPersistedPropertyId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { broadcast } from "@/api/lib/sse";
import { collectWorkflowTargets } from "@/api/lib/workflow-target-queries";
import {
  authorizeExtractionStart,
  extractionStartIdentity,
} from "@/api/lib/workflow/extraction-start-authority";
import type { ExtractionStartAuthority } from "@/api/lib/workflow/extraction-start-authority";
import { getBatchGenerator } from "@/api/lib/workflow/generate-batch-provider";
import { readBatch } from "@/api/lib/workflow/generate-batch-shared";
import type {
  AIJustification,
  AIResult,
} from "@/api/lib/workflow/generate-batch-shared";
import type {
  AIBatchProperty,
  BatchProperty,
  ExecutionLevel,
  PropertyBatch,
  VerdictBatchProperty,
} from "@/api/lib/workflow/get-execution-plan";
import {
  getExecutionPlanData,
  getPropertyExecutionPlan,
} from "@/api/lib/workflow/get-execution-plan";
import {
  readHeldColumns,
  resolveDocTypeClassifier,
} from "@/api/lib/workflow/materialize-playbook-run";
import {
  errorPendingCell,
  selectPendingCellPage,
} from "@/api/lib/workflow/orphan-cells";
import type {
  OrphanCellsDatabase,
  PendingCellRow,
} from "@/api/lib/workflow/orphan-cells";
import { reconcilePendingCells } from "@/api/lib/workflow/orphan-recovery";
import { settle } from "@/api/lib/workflow/owned-state";
import {
  WORKFLOW_QUEUE_NAMES,
  WORKFLOW_WORKER_SPECS,
  type WorkflowQueueClass,
  workflowQueueClassForServiceTier,
  type WorkflowWorkerSpec,
} from "@/api/lib/workflow/queue-topology";
import { getRootWorkflowRunStateStore } from "@/api/lib/workflow/root-run-state-store";
import {
  classifierParticipatedInPlan,
  routeClassifiedDocuments,
} from "@/api/lib/workflow/route-playbooks";
import {
  computeWorkflowJobTimeoutMs,
  computeWorkflowRunLockTtlSec,
  getWorkflowBatchAITimeoutMs,
  runWorkflowBatchGenerationWithRetry,
  WORKFLOW_ENTITY_JOB_ATTEMPTS,
  WORKFLOW_ENTITY_JOB_BACKOFF_DELAY_MS,
} from "@/api/lib/workflow/run-logic";
import {
  coveredPropertyIds,
  requireWorkflowFinalizationManifest,
} from "@/api/lib/workflow/run-state-store";
import { runWaitingStarts } from "@/api/lib/workflow/run-waiting-starts";
import type { PartialAnswerUpdate } from "@/api/lib/workflow/streaming-answer";
import { undecidedAnswers } from "@/api/lib/workflow/undecided-cells";
import { prepareBatch } from "@/api/lib/workflow/utils";
import { computeVerdictBatch } from "@/api/lib/workflow/verdict-engine";

const EXTRACTION_PREVIEW_EVENT_TYPE = "workflow-extraction-preview";
const EXTRACTION_PREVIEW_THROTTLE_MS = 500;

type ExtractionPreviewPayload = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  propertyId: SafeId<"property">;
  answer: string | null;
  status: "streaming" | "clear";
};

// ── Entity processing ──────────────────────────────────

type EntityJobData = {
  workspaceId: string;
  organizationId: string;
  userId: string;
  entityId: string;
  executionPlan: ExecutionLevel[];
  requestId: string;
  runLockTtlSec?: number;
  serviceTier?: AIRequestServiceTier;
  /**
   * Property IDs the caller wants processed even if their current
   * content would normally cause `prepareBatch` to skip them (e.g. a
   * `fresh` cell with a real value). Used by single-cell retry so a
   * user can re-run an extraction over an already-populated cell.
   */
  forcePropertyIds?: string[];
  recoveryAttempt?: 1;
};

/**
 * The member a workflow run acts for. Its fields, documents and cell state are
 * read through `inputDb`, under the requester's membership when the job runs;
 * its cells, run state and successor bookkeeping are written through `writeDb`.
 */
type WorkflowRunActor = RootRunActor<"extractionRun">;

const workflowRunActor = (data: EntityJobData): WorkflowRunActor =>
  createRootRunActor(
    {
      organizationId: data.organizationId,
      workspaceId: data.workspaceId,
      userId: data.userId,
      runId: data.requestId,
    },
    brandPersistedExtractionRunId,
  );

/** Recorded on a run whose requester can no longer open its matter. */
const INPUTS_UNAVAILABLE_ERROR_CODE = "ExtractionRunInputsUnavailable";

/**
 * Whether the requester can still open the run's matter. The workspace row is
 * read through `inputDb`, so a requester who lost the matter or left the
 * organization reads nothing.
 */
const requesterCanOpenMatter = async (
  actor: WorkflowRunActor,
): Promise<boolean> =>
  (await actor.inputDb(
    async (tx) =>
      await tx.query.workspaces.findFirst({
        where: { id: { eq: actor.workspaceId } },
        columns: { id: true },
      }),
  )) !== undefined;

const WORKFLOW_ENTITY_JOB_NAME = "process-entity" as const;
type WorkflowEntityJobName = typeof WORKFLOW_ENTITY_JOB_NAME;
type WorkflowEntityQueue = Queue<EntityJobData, void, WorkflowEntityJobName>;
type WorkflowEntityWorker = BullMqWorker<
  EntityJobData,
  void,
  WorkflowEntityJobName
>;
type WorkflowEntityJob = Job<EntityJobData, void, WorkflowEntityJobName>;

// ── Public API ─────────────────────────────────────────

const queues = new Map<WorkflowQueueClass, WorkflowEntityQueue>();
let queueConnection: ReturnType<typeof createBullMqConnection> | null = null;

const getQueueConnection = () => {
  queueConnection ??= createBullMqConnection({
    storeClass: "durable-coordination",
  });
  return queueConnection;
};

const getQueueForClass = (
  queueClass: WorkflowQueueClass,
): WorkflowEntityQueue => {
  const existing = queues.get(queueClass);
  if (existing) {
    return existing;
  }

  const queue = new Queue<EntityJobData, void, WorkflowEntityJobName>(
    WORKFLOW_QUEUE_NAMES[queueClass],
    {
      connection: getQueueConnection(),
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 500,
        // Retry once with backoff so a single transient failure (network
        // blip, AI provider 5xx) doesn't leave the cell empty. Stays low
        // enough that genuine logic errors surface quickly.
        attempts: WORKFLOW_ENTITY_JOB_ATTEMPTS,
        backoff: {
          type: "exponential",
          delay: WORKFLOW_ENTITY_JOB_BACKOFF_DELAY_MS,
        },
      },
    },
  );
  requireCommittedEnqueues(queue, WORKFLOW_QUEUE_NAMES[queueClass]);
  queues.set(queueClass, queue);
  return queue;
};

const isCurrentWorkflowRequest = async ({
  requestId,
  workspaceId,
}: {
  requestId: string;
  workspaceId: SafeId<"workspace">;
}): Promise<boolean> =>
  await getRootWorkflowRunStateStore().isCurrentRequest({
    requestId,
    workspaceId,
  });

// Self-heal levers. Tuned conservatively so the happy path is never
// disrupted, but a stuck job/worker can't block the workspace.
//
// LOCK_DURATION_MS: how long a worker holds a job's lock before BullMQ
// considers it stalled (worker auto-extends every half this window).
// AI extraction can take a few minutes per entity; 5 minutes covers
// the slowest legitimate case with headroom.
//
// STALLED_INTERVAL_MS: how often BullMQ scans for stalled jobs.
//
// MAX_STALLED_COUNT: a job that stalls this many times moves to
// failed (and then retries via `attempts`).
//
// computeWorkflowJobTimeoutMs: process-level ceiling per entity job, scaled
// with the execution plan's depth. A flat 6-minute cap would
// deterministically abort entities with several slow dependency
// levels even when each batch stays within its own AI timeout.
const LOCK_DURATION_MS = 5 * 60 * 1000;
const STALLED_INTERVAL_MS = 30 * 1000;
const MAX_STALLED_COUNT = 2;

// Workflow-level Redis lock TTL. Long enough to outlast a single batch
// even on big workspaces, short enough to self-heal an uncleanly-killed
// worker without stranding the workspace for hours. The lock is also
// extended on each entity completion below, so a long-running workflow
// keeps the TTL fresh regardless of this initial value.
const RUNNING_LOCK_TTL_SEC = 60 * 60;

/**
 * Check if a workflow is currently running for a workspace.
 */
export const isWorkflowRunning = async (
  workspaceId: SafeId<"workspace">,
): Promise<boolean> =>
  await getRootWorkflowRunStateStore().isRunning(workspaceId);

type StartWorkflowArgs = {
  /** Who starts it, in which matter and tier: from `authorizeExtractionStart`. */
  authority: ExtractionStartAuthority;
  scopedDb: ScopedDb;
  entityIds?: SafeId<"entity">[];
  entityIdsOrder?: SafeId<"entity">[];
  /**
   * Restrict the execution plan to these property IDs only. Used by
   * single-cell retry to re-run one property for one entity without
   * touching the rest of the entity's cells. Properties outside the
   * filter are dropped from every level of the plan.
   */
  propertyIds?: SafeId<"property">[];
  runStateStore?: ReturnType<typeof getRootWorkflowRunStateStore> | undefined;
  /**
   * Where the run's lifecycle row is written. A request passes the request
   * door's store; a worker passes the store its host built, so a run it
   * starts is recorded on the connection the worker was handed.
   */
  extractionRunStore: ExtractionRunStartStore;
  kickoff?: typeof runQueuedKickoff;
  queue?: WorkflowEntityQueue;
  /** Internal orphan recovery preserves the bounded second attempt. */
  recoveryAttempt?: 1;
  /** The run's id, when the start was kept under it; a new one otherwise. */
  runId?: SafeId<"extractionRun">;
  /**
   * What happens to a start another run, or a long change of the matter, is in
   * the way of. `keep` records it as asked, answers `already-running`, and it
   * runs once that has ended.
   * `refuse` answers `refused`: for a caller that tells the person so, or that
   * comes back by itself.
   */
  whenBusy?: "keep" | "refuse";
  /** Records a kept start; the request's own recorder where there is one. */
  recordAuditEvent?: AuditRecorder;
};

/**
 * Every way a start attempt ends. Exported as a list so a caller can classify
 * the whole set exhaustively instead of testing one status and treating the
 * rest as success: `failed` in particular is an enqueue failure reported in
 * band, not an exception, and reads as success to anyone who ignores it.
 */
export const WORKFLOW_START_STATUSES = [
  "started",
  "already-running",
  "skipped",
  "failed",
  /** Another run is in the way, and this start is not kept for later. */
  "refused",
  /** Another run is in the way, and the matter keeps no more starts. */
  "waiting-list-full",
] as const;

export type WorkflowStartStatus = (typeof WORKFLOW_START_STATUSES)[number];

type StartWorkflowResult = {
  status: WorkflowStartStatus;
};

type EnqueueEntityJobsArgs = {
  entityIds: readonly SafeId<"entity">[];
  executionPlan: ExecutionLevel[];
  jobIds: readonly string[];
  organizationId: SafeId<"organization">;
  q: WorkflowEntityQueue;
  requestId: string;
  runLockTtlSec: number;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  serviceTier: AIRequestServiceTier;
  forcePropertyIds?: readonly SafeId<"property">[];
  recoveryAttempt: 0 | 1;
};

const workflowEntityJobId = ({
  entityId,
  requestId,
}: {
  entityId: SafeId<"entity">;
  requestId: string;
}): string => `workflow-${requestId}-${entityId}`;

const enqueueEntityJobs = async ({
  entityIds,
  executionPlan,
  jobIds,
  organizationId,
  q,
  requestId,
  runLockTtlSec,
  serviceTier,
  userId,
  workspaceId,
  forcePropertyIds,
  recoveryAttempt,
}: EnqueueEntityJobsArgs): Promise<void> => {
  if (entityIds.length === 0) {
    return;
  }
  if (entityIds.length !== jobIds.length) {
    panic("Workflow job IDs must match entity IDs");
  }

  await q.addBulk(
    entityIds.map((entityId, index) => {
      const jobId = jobIds.at(index) ?? panic("Missing workflow job ID");
      return {
        name: WORKFLOW_ENTITY_JOB_NAME,
        data: {
          workspaceId,
          organizationId,
          userId,
          entityId,
          executionPlan,
          requestId,
          runLockTtlSec,
          serviceTier,
          ...(forcePropertyIds &&
            forcePropertyIds.length > 0 && {
              forcePropertyIds: [...forcePropertyIds],
            }),
          ...(recoveryAttempt === 1 && { recoveryAttempt }),
        } satisfies EntityJobData,
        opts: { jobId },
      };
    }),
  );
};

const removeQueuedWorkflowJobs = async (
  q: WorkflowEntityQueue,
  jobIds: readonly string[],
): Promise<void> => {
  for (const chunk of chunkItems(jobIds, LIMITS.workflowEntityBatchSize)) {
    await Promise.all(
      chunk.map(async (jobId) => {
        try {
          await q.remove(jobId);
        } catch (error: unknown) {
          captureError(
            error,
            handlerErrorContext("lib.removeQueuedWorkflowJobs", {
              workflowJobId: jobId,
            }),
          );
        }
      }),
    );
  }
};

type EnqueueInBatchesArgs = Omit<EnqueueEntityJobsArgs, "jobIds"> & {
  /** `take-back`: nobody comes back for the rest, so no job may stay. */
  onError: "keep-queued" | "take-back";
  signal: AbortSignal | undefined;
};

const enqueueInBatches = async ({
  entityIds,
  onError,
  signal,
  ...job
}: EnqueueInBatchesArgs): Promise<void> => {
  const queuedJobIds: string[] = [];
  try {
    for (const chunk of chunkItems(entityIds, LIMITS.workflowEntityBatchSize)) {
      const jobIds = chunk.map((entityId) =>
        workflowEntityJobId({ entityId, requestId: job.requestId }),
      );
      pushEach(queuedJobIds, jobIds);
      signal?.throwIfAborted();
      await enqueueEntityJobs({ ...job, entityIds: chunk, jobIds });
    }
  } catch (error: unknown) {
    if (onError === "take-back") {
      await removeQueuedWorkflowJobs(job.q, queuedJobIds);
    }
    throw error;
  }
};

const filterPlan = (
  plan: ExecutionLevel[],
  isIncluded: (propertyId: string) => boolean,
): ExecutionLevel[] => {
  const filteredPlan: ExecutionLevel[] = [];
  for (const level of plan) {
    const filteredLevel: ExecutionLevel = [];
    for (const batch of level) {
      const filteredProperties = batch.properties.filter((p) =>
        isIncluded(p.id),
      );
      if (filteredProperties.length > 0) {
        filteredLevel.push({ ...batch, properties: filteredProperties });
      }
    }
    if (filteredLevel.length > 0) {
      filteredPlan.push(filteredLevel);
    }
  }
  return filteredPlan;
};

/**
 * What of the plan a start may run: the columns it names (all when it names
 * none, an empty list included) without those held back for their document type
 * name, which stay stale and keep their answers. A start that waited is held
 * to the names the matter offers now.
 */
const runnablePlan = async ({
  dependencies,
  organizationId,
  plan,
  propertyIds,
  scopedDb,
  workspaceId,
}: {
  dependencies: readonly { condition: unknown }[];
  organizationId: SafeId<"organization">;
  plan: ExecutionLevel[];
  propertyIds: readonly SafeId<"property">[] | undefined;
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
}): Promise<ExecutionLevel[]> => {
  const named =
    propertyIds !== undefined && propertyIds.length > 0
      ? new Set<string>(propertyIds)
      : null;
  const asked = filterPlan(plan, (id) => named?.has(id) ?? true);
  if (
    asked.length === 0 ||
    dependencies.every(({ condition }) => condition === null)
  ) {
    return asked;
  }
  const held = await scopedDb(
    async (tx) =>
      await readHeldColumns({ tx, workspaceId, organizationId, propertyIds }),
  );
  const heldIds = new Set<string>(held.map(({ propertyId }) => propertyId));
  return filterPlan(asked, (id) => !heldIds.has(id));
};

type PlanAndEnqueueWorkflowOptions = Omit<
  StartWorkflowArgs,
  "authority" | "kickoff" | "recordAuditEvent" | "runStateStore" | "whenBusy"
> & {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  requestId: SafeId<"extractionRun">;
  runStateStore: ReturnType<typeof getRootWorkflowRunStateStore>;
  serviceTier: AIRequestServiceTier;
  /**
   * Who comes back to the run when this try does not queue all of it.
   * `one-off`: nobody. `kept`: the start that waited for it. `held`: that start
   * is back, and the matter was still held for the run.
   */
  claim: "one-off" | "kept" | "held";
  releaseClaim: () => Promise<void>;
  releaseClaimAndFail: (cause: unknown) => Promise<StartWorkflowResult>;
};

/**
 * A long change holds the matter, so the run was not recorded. Only then: a
 * start kept once its run is recorded would run twice.
 */
class MatterHeldError extends TaggedError("MatterHeldError")<{
  message: string;
  cause: unknown;
}> {}

const heldMatterOr = (cause: unknown): unknown =>
  isPgError(cause, PG_ERROR.LOCK_NOT_AVAILABLE)
    ? new MatterHeldError({ message: "The matter is being changed", cause })
    : cause;

const normalizeRecoveryAttempt = (attempt: 1 | undefined): 0 | 1 =>
  attempt === 1 ? 1 : 0;

const executionPlanInput = ({
  data,
  inputEntityIds,
  inputPropertyIds,
}: {
  data: Parameters<typeof getPropertyExecutionPlan>[0];
  inputEntityIds: readonly SafeId<"entity">[] | undefined;
  inputPropertyIds: readonly SafeId<"property">[] | undefined;
}) =>
  (inputEntityIds && inputEntityIds.length > 0) ||
  (inputPropertyIds && inputPropertyIds.length > 0)
    ? {
        ...data,
        properties: data.properties.map((property) => ({
          ...property,
          status: "stale" as const,
        })),
      }
    : data;

/** `extraction_runs.error_code` of a run a new one replaces. */
const RUN_NOT_CONTINUED_ERROR_CODE = "ExtractionRunNotContinued";

type SettledStartOptions = Pick<
  PlanAndEnqueueWorkflowOptions,
  "claim" | "extractionRunStore" | "releaseClaim" | "releaseClaimAndFail"
> & {
  phase: ExtractionRunPhase;
  runKey: ExtractionRunKey;
};

/**
 * The answer to a start whose run may not be planned any more; `null` when its
 * jobs, or the rest of them, are still to be queued.
 */
const settledStart = async ({
  claim,
  extractionRunStore,
  phase,
  releaseClaim,
  releaseClaimAndFail,
  runKey,
}: SettledStartOptions): Promise<StartWorkflowResult | null> => {
  switch (phase) {
    case "planning":
      return null;
    case "begun":
      // A matter still held for the run is held by its jobs.
      if (claim !== "held") {
        await releaseClaim();
      }
      return { status: "started" };
    case "part-queued": {
      if (claim === "held") {
        return null;
      }
      // The record of the documents it has done went with its hold on the
      // matter, so it cannot be continued: it ends, and a new run follows.
      const ended = await Result.tryPromise({
        try: async () =>
          await extractionRunStore.fail({
            ...runKey,
            errorCode: RUN_NOT_CONTINUED_ERROR_CODE,
          }),
        catch: (cause) => cause,
      });
      if (Result.isError(ended)) {
        return await releaseClaimAndFail(ended.error);
      }
      await releaseClaim();
      return { status: "failed" };
    }
    case "not-begun":
      await releaseClaim();
      return { status: "failed" };
    default:
      phase satisfies never;
      return panic("Unknown extraction run phase");
  }
};

type EarlierWork = {
  documents: ReadonlySet<string>;
  /** The columns every document of the run has been queued for so far. */
  propertyIds: ReadonlySet<SafeId<"property">>;
};

/** What a run that is continued has done; null before it queued anything. */
const readEarlierWork = async ({
  requestId,
  runStateStore,
  workspaceId,
}: Pick<
  PlanAndEnqueueWorkflowOptions,
  "requestId" | "runStateStore" | "workspaceId"
>): Promise<EarlierWork | null> => {
  // The record can be an earlier run's until this one wrote its own manifest.
  const own = await runStateStore.readFinalizationState({
    requestId,
    workspaceId,
  });
  if (Result.isError(own)) {
    throw own.error;
  }
  if (own.value.status !== "available") {
    return null;
  }
  return {
    documents: await runStateStore.readCompletedEntityIds(workspaceId),
    propertyIds: new Set(coveredPropertyIds(own.value.manifest)),
  };
};

/**
 * A run that came back for the rest of its jobs when there is no rest any more
 * (its documents or its columns were deleted): it has what it has done.
 */
const closePartQueuedRun = async ({
  extractionRunStore,
  runKey,
  runStateStore,
}: Pick<
  PlanAndEnqueueWorkflowOptions,
  "extractionRunStore" | "runStateStore"
> & { runKey: ExtractionRunKey }): Promise<StartWorkflowResult> => {
  const { id: requestId, workspaceId } = runKey;
  const earlier = await readEarlierWork({
    requestId,
    runStateStore,
    workspaceId,
  });
  if (earlier === null) {
    return { status: "failed" };
  }
  const total = earlier.documents.size;
  await runStateStore.setTotal({
    runLockTtlSec: RUNNING_LOCK_TTL_SEC,
    total,
    workspaceId,
  });
  await extractionRunStore.start({ ...runKey, total });
  return { status: "started" };
};

/** End a run nobody comes back to; the matter is free again. */
const failPlannedRun = async ({
  cause,
  extractionRunStore,
  runKey,
  runStateStore,
}: Pick<
  PlanAndEnqueueWorkflowOptions,
  "extractionRunStore" | "runStateStore"
> & { cause: unknown; runKey: ExtractionRunKey }): Promise<void> => {
  const { id: requestId, workspaceId } = runKey;
  await extractionRunStore
    .fail({ ...runKey, errorCode: errorTag(cause) })
    .catch((runError: unknown) =>
      captureError(
        runError,
        handlerErrorContext("lib.planAndEnqueueWorkflow.runError", {
          workspaceId,
        }),
      ),
    );
  await runStateStore.endRun({ requestId, workspaceId });
  broadcastWorkflowStatus(workspaceId);
};

const planAndEnqueueWorkflow = async (
  {
    workspaceId,
    organizationId,
    userId,
    scopedDb,
    entityIds: inputEntityIds,
    entityIdsOrder: inputOrder,
    propertyIds: inputPropertyIds,
    serviceTier,
    runStateStore,
    extractionRunStore,
    queue,
    requestId,
    claim,
    releaseClaim,
    releaseClaimAndFail,
    recoveryAttempt,
  }: PlanAndEnqueueWorkflowOptions,
  signal?: AbortSignal,
): Promise<StartWorkflowResult> => {
  const runKey = { id: requestId, organizationId, workspaceId };
  const requestIdSet = await Result.tryPromise({
    try: async () =>
      await runStateStore.setRequestId({
        requestId,
        runLockTtlSec: RUNNING_LOCK_TTL_SEC,
        workspaceId,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(requestIdSet)) {
    return await releaseClaimAndFail(requestIdSet.error);
  }

  // Every run that plans or enqueues work has its lifecycle row, so a start
  // that cannot record its run dispatches nothing.
  const runCreated = await Result.tryPromise({
    try: async () =>
      await extractionRunStore.create({
        ...runKey,
        requestedBy: userId,
        scope: extractionRunScope({
          entityIds: inputEntityIds,
          propertyIds: inputPropertyIds,
        }),
      }),
    catch: heldMatterOr,
  });
  if (Result.isError(runCreated)) {
    if (MatterHeldError.is(runCreated.error)) {
      // Out of the kickoff, which gives the action back.
      throw runCreated.error;
    }
    return await releaseClaimAndFail(runCreated.error);
  }
  // Only a kept start comes back to a run that exists.
  const settled = await settledStart({
    claim,
    extractionRunStore,
    phase: runCreated.value,
    releaseClaim,
    releaseClaimAndFail,
    runKey,
  });
  if (settled !== null) {
    return settled;
  }
  // Once a job of a run somebody comes back to may be at work, the run and its
  // state stay as they are: the next try queues what is missing.
  let goesOn = claim === "held";
  const skipRun = async (): Promise<StartWorkflowResult> => {
    if (runCreated.value === "part-queued") {
      return await closePartQueuedRun({
        extractionRunStore,
        runKey,
        runStateStore,
      });
    }
    await extractionRunStore
      .skip(runKey)
      .catch((error: unknown) =>
        captureError(
          error,
          handlerErrorContext("workflowPlan.skipRun", { workspaceId }),
        ),
      );
    await runStateStore.endRun({ requestId, workspaceId });
    return { status: "skipped" };
  };

  try {
    signal?.throwIfAborted();
    const executionPlanData = await getExecutionPlanData(workspaceId, scopedDb);
    signal?.throwIfAborted();

    // Property-status freshness is an optimization for full-workspace
    // runs ("nothing changed, skip"). It must be bypassed when the
    // caller is asking for an explicit re-run: entity backfills
    // ("backfill these new rows") and column reruns ("re-extract this
    // column") both need the property in the plan even if it is
    // marked fresh. The per-entity / per-property targeting below
    // still scopes the actual computation correctly.
    const planInput = executionPlanInput({
      data: executionPlanData,
      inputEntityIds,
      inputPropertyIds,
    });

    const planned = getPropertyExecutionPlan(planInput);
    if (Result.isError(planned)) {
      return await releaseClaimAndFail(planned.error);
    }
    const executionPlan = await runnablePlan({
      dependencies: executionPlanData.dependencies,
      organizationId,
      plan: planned.value,
      propertyIds: inputPropertyIds,
      scopedDb,
      workspaceId,
    });
    signal?.throwIfAborted();
    if (executionPlan.length === 0) {
      return await skipRun();
    }
    const runLockTtlSec = computeWorkflowRunLockTtlSec(
      executionPlan,
      serviceTier,
    );
    await runStateStore.extendPlanningLease({ runLockTtlSec, workspaceId });

    const { freshnessScope, targetEntityIds } = await collectWorkflowTargets({
      inputEntityIds,
      inputOrder,
      scopedDb,
      workspaceId,
    });

    if (targetEntityIds.length === 0) {
      return await skipRun();
    }

    // Finalization requires one request-bound snapshot. Keeping the scope,
    // properties, and service tier in one versioned value prevents partial
    // expiry from silently widening a run's freshness scope.
    const planPropertyIds = executionPlan.flatMap((level) =>
      level.flatMap((batch) => batch.properties.map((p) => p.id)),
    );
    const earlier =
      claim === "held"
        ? await readEarlierWork({ requestId, runStateStore, workspaceId })
        : null;
    // A column added since is missing from the documents already queued, so it
    // stays stale for the start that asks for it.
    const uncoveredPropertyIds =
      earlier === null
        ? []
        : planPropertyIds.filter((id) => !earlier.propertyIds.has(id));
    const entityIdsToQueue = targetEntityIds.filter(
      (entityId) => earlier?.documents.has(entityId) !== true,
    );
    const targetCount =
      (earlier?.documents.size ?? 0) + entityIdsToQueue.length;
    await runStateStore.initializeCompletion({
      continued: earlier !== null,
      manifest: {
        version: 1,
        requestId,
        freshnessScope,
        propertyIds: planPropertyIds,
        ...(uncoveredPropertyIds.length > 0 && { uncoveredPropertyIds }),
        serviceTier,
      },
      runLockTtlSec,
      targetCount,
      workspaceId,
    });

    // Select once for the whole workflow. The same queue instance owns every
    // chunk and any partial-enqueue cleanup, so one request cannot straddle
    // queue classes even during a rolling routing change.
    const q =
      queue ?? getQueueForClass(workflowQueueClassForServiceTier(serviceTier));
    goesOn ||= claim === "kept";
    await enqueueInBatches({
      entityIds: entityIdsToQueue,
      executionPlan,
      onError: goesOn ? "keep-queued" : "take-back",
      organizationId,
      q,
      requestId,
      runLockTtlSec,
      serviceTier,
      signal,
      userId,
      workspaceId,
      ...(inputPropertyIds &&
        inputPropertyIds.length > 0 && {
          forcePropertyIds: inputPropertyIds,
        }),
      recoveryAttempt: normalizeRecoveryAttempt(recoveryAttempt),
    });

    // Only now is every job in the queue: a start that comes back to a run
    // without this queues what is missing.
    await extractionRunStore
      .start({ ...runKey, total: targetCount })
      .catch((error: unknown) =>
        captureError(
          error,
          handlerErrorContext("workflowPlan.startRun", { workspaceId }),
        ),
      );
    broadcastWorkflowStatus(workspaceId);

    return { status: "started" };
  } catch (error: unknown) {
    captureError(
      error,
      handlerErrorContext("workflowPlan.enqueue", { workspaceId }),
    );
    if (goesOn) {
      return { status: "failed" };
    }
    await failPlannedRun({
      cause: error,
      extractionRunStore,
      runKey,
      runStateStore,
    });
    return { status: "failed" };
  }
};

/**
 * Start a workflow: build execution plan, enqueue entity jobs.
 *
 * A start that ends without a run (nothing to do, a failure) releases the
 * workspace here; what others asked for meanwhile is started by the next
 * reconciliation, within a minute.
 */
export const startWorkflow = async ({
  authority,
  scopedDb,
  entityIds: inputEntityIds,
  entityIdsOrder: inputOrder,
  propertyIds: inputPropertyIds,
  runStateStore = getRootWorkflowRunStateStore(),
  extractionRunStore,
  kickoff = runQueuedKickoff,
  queue,
  recoveryAttempt,
  runId,
  whenBusy = "keep",
  recordAuditEvent,
}: StartWorkflowArgs): Promise<StartWorkflowResult> => {
  const { organizationId, serviceTier, userId, workspaceId } =
    extractionStartIdentity(authority);
  const requestId = runId ?? createSafeId<"extractionRun">();

  // Check if already running (atomic check-and-set). The TTL is the
  // safety net for an uncleanly-killed worker; tuned tight enough that
  // a recovered workspace doesn't sit blocked for hours.
  const claimed = await runStateStore.tryClaim({
    requestId,
    runLockTtlSec: RUNNING_LOCK_TTL_SEC,
    workspaceId,
  });
  // A kept start may come back to its own run: the process that began it died
  // and left the matter held for it.
  const isHeld =
    !claimed &&
    runId !== undefined &&
    (await runStateStore.getRunningValue(workspaceId)) === runId;
  const keepForLater = async (): Promise<StartWorkflowResult> => {
    const kept = await Result.tryPromise({
      try: async () =>
        await extractionRunStore.waitingStarts.keep({
          organizationId,
          workspaceId,
          userId,
          serviceTier,
          entityIds: entityIdsInOrder(inputEntityIds, inputOrder),
          propertyIds: inputPropertyIds,
          recordAuditEvent:
            recordAuditEvent ??
            createBackgroundAuditRecorder({
              organizationId,
              workspaceId,
              userId,
              execution: {
                performer: { type: "user", id: userId },
                trigger: { type: "user_dispatch", source: "action", userId },
              },
            }),
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(kept)) {
      observeFailure(kept.error, {
        sink: START_NOT_KEPT,
        ctx: { workspaceId },
      });
      return { status: "failed" };
    }
    return {
      status: kept.value === "kept" ? "already-running" : "waiting-list-full",
    };
  };
  const settleBusy = async (): Promise<StartWorkflowResult> =>
    whenBusy === "refuse" ? { status: "refused" } : await keepForLater();
  if (!claimed && !isHeld) {
    return await settleBusy();
  }

  // Recording a claimed run can fail before planning starts. Release only
  // this request's claim and report the same in-band failure as enqueueing.
  // Release is best-effort on a failed connection; the claim TTL and orphan
  // reconciliation remain the backstop.
  const releaseClaim = async (): Promise<void> => {
    // Compare-and-delete on this request's own id: the release runs after a
    // failure, so by the time it lands the claim's TTL may have lapsed and a
    // replacement run may hold the workspace. Releasing that one would hand a
    // third caller a workspace two runs believe they own.
    await runStateStore
      .releaseClaim({ requestId, workspaceId })
      .catch((releaseError: unknown) =>
        captureError(
          releaseError,
          handlerErrorContext("lib.releaseClaimAndFail.releaseError", {
            workspaceId,
          }),
        ),
      );
  };
  const releaseClaimAndFail = async (
    cause: unknown,
  ): Promise<StartWorkflowResult> => {
    captureError(
      cause,
      handlerErrorContext("lib.releaseClaimAndFail.cause", { workspaceId }),
    );
    // Jobs of a run that was held may be at work: it stays held for the next
    // try of its start.
    if (!isHeld) {
      await releaseClaim();
    }
    return { status: "failed" };
  };

  const firstClaim = runId === undefined ? "one-off" : "kept";
  const claim = isHeld ? "held" : firstClaim;
  const planAndEnqueue = async (signal?: AbortSignal) =>
    await planAndEnqueueWorkflow(
      {
        workspaceId,
        organizationId,
        userId,
        scopedDb,
        serviceTier,
        runStateStore,
        extractionRunStore,
        requestId,
        claim,
        releaseClaim,
        releaseClaimAndFail,
        ...(inputEntityIds !== undefined && { entityIds: inputEntityIds }),
        ...(inputOrder !== undefined && { entityIdsOrder: inputOrder }),
        ...(inputPropertyIds !== undefined && {
          propertyIds: inputPropertyIds,
        }),
        ...(queue !== undefined && { queue }),
        ...(recoveryAttempt !== undefined && { recoveryAttempt }),
      },
      signal,
    );
  const started = await Result.tryPromise({
    try: async () =>
      await kickoff({
        organizationId,
        userId,
        organizationStateDb: scopedDb,
        actionKind: QUEUED_ACTION_KIND.extraction,
        logicalPhaseId: requestId,
        notStarted: (error) => MatterHeldError.is(error),
        run: planAndEnqueue,
      }),
    catch: (cause) => cause,
  });
  if (Result.isOk(started)) {
    return started.value;
  }
  if (MatterHeldError.is(started.error)) {
    // In the way like another run; a run that was held stays so.
    if (!isHeld) {
      await releaseClaim();
    }
    return await settleBusy();
  }
  return await releaseClaimAndFail(started.error);
};

// ── Orphan reconciliation ──────────────────────────────
//
// A workflow's Redis run-state can outlive the worker that owns it when
// the API process dies mid-job — a `bun --watch` hot-reload on save, an
// OOM, a `kill -9`, or SIGTERM on deploy. The job is abandoned after its
// cells were set to `pending` but before `finishWorkflow` clears the
// lock, and a hard kill emits no BullMQ `failed` event, so neither the
// `running` lock nor the `pending` cells self-heal: every retry is
// rejected with a 409 until the hour-long lock TTL lapses, and the cells
// spin forever. The reconciler closes that gap. Any workspace holding a
// `running` lock or owning `pending` cells with no in-flight queue job is
// orphaned; its pending cells are flipped to `error` (still re-runnable)
// and its run-state cleared. Death-cause-agnostic: the next worker boot
// heals whatever the previous one left behind.

const RECONCILE_INTERVAL_MS = 60 * 1000;
const PENDING_CELL_PAGE_SIZE = 100;
const START_NOT_KEPT = failureSink({
  event: "workflow.waiting_start.not_kept",
  expected: [],
});
/** Matters whose waiting starts one pass tries; a busy one goes to the back. */
const WAITING_MATTERS_PER_PASS = 100;
/** Untouched this long a run is looked at; its claims decide whether it is over. */
const ABANDONED_RUN_AGE = { minutes: 60 } as const;
const ABANDONED_RUNS_PER_PASS = 100;

/** What scheduled cell reconciliation needs from the worker host. */
type OrphanReconciliationWorker = {
  database: OrphanCellsDatabase;
  extractionRuns: ExtractionRunStore;
};

/** Settle only recovery starts that cannot make progress on a later tick. */
export const settlePendingCellRecoveryStart = async (
  result: StartWorkflowResult,
  error: () => Promise<void>,
): Promise<void> => {
  if (
    result.status === "started" ||
    result.status === "already-running" ||
    result.status === "refused" ||
    result.status === "waiting-list-full"
  ) {
    return;
  }
  await error();
};

export type PendingCellRecoveryStartParams = {
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  attempt: 1;
};

type ExecutePendingCellRecoveryRetryOptions = {
  cell: PendingCellRow;
  attempt: 1;
  delayMs: number;
  database: OrphanCellsDatabase;
  sleepFn?: (ms: number) => Promise<void>;
  startRetry: (
    params: PendingCellRecoveryStartParams,
  ) => Promise<StartWorkflowResult>;
};

export const executePendingCellRecoveryRetry = async ({
  cell,
  attempt,
  delayMs,
  database,
  sleepFn = sleep,
  startRetry,
}: ExecutePendingCellRecoveryRetryOptions): Promise<void> => {
  // A retry must retain the original requester: root recovery may write
  // lifecycle state, but planning still reads through that member's scope.
  if (cell.organizationId === null || cell.requestedBy === null) {
    await errorPendingCell(database, cell);
    return;
  }
  await sleepFn(delayMs);
  const result = await startRetry({
    workspaceId: brandPersistedWorkspaceId(cell.workspaceId),
    organizationId: brandPersistedOrganizationId(cell.organizationId),
    userId: brandPersistedUserId(cell.requestedBy),
    entityId: brandPersistedEntityId(cell.entityId),
    propertyId: brandPersistedPropertyId(cell.propertyId),
    attempt,
  });
  await settlePendingCellRecoveryStart(result, async () => {
    await errorPendingCell(database, cell);
  });
};

const requesterAISettings = async ({
  organizationId,
  userId,
  writeDb,
}: Pick<
  WorkflowRunActor,
  "organizationId" | "userId" | "writeDb"
>): Promise<OrgSettingsForAuth> =>
  await writeDb(
    async (tx) => await loadOrgSettingsForAuth(tx, { organizationId, userId }),
  );

/** Whether a worker may start another extraction for this person now. */
const authorizeSuccessorStart = async (actor: WorkflowRunActor) =>
  await authorizeExtractionStart({
    db: actor.writeDb,
    getOrgAISettings: async () => await requesterAISettings(actor),
    organizationId: actor.organizationId,
    serviceTier: "standard",
    userId: actor.userId,
    workspaceId: actor.workspaceId,
  });

/** Start what waits for this workspace, as each requester asked for it. */
export const startWaitingWorkflows = async (
  {
    organizationId,
    workspaceId,
  }: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  },
  extractionRuns: ExtractionRunStore,
): Promise<void> => {
  await runWaitingStarts({
    organizationId,
    workspaceId,
    waitingStarts: extractionRuns.waitingStarts,
    announce: () => broadcastWorkflowStatus(workspaceId),
    releaseMatter: async ({ id }) => {
      await getRootWorkflowRunStateStore().endRun({
        requestId: id,
        workspaceId,
      });
    },
    aiSettingsOf: requesterAISettings,
    requesterOf: (waiting) =>
      createRootRunActor(
        {
          organizationId,
          workspaceId,
          userId: waiting.userId,
          runId: waiting.id,
        },
        brandPersistedExtractionRunId,
      ),
    start: async ({ entityIds, propertyIds }, requester, authority) => {
      const { status } = await startWorkflow({
        authority,
        scopedDb: requester.inputDb,
        extractionRunStore: extractionRuns,
        ...(entityIds !== null && { entityIds }),
        ...(propertyIds !== null && { propertyIds }),
        runId: requester.runId,
        // It stays kept until a run takes it over.
        whenBusy: "refuse",
      });
      // A run that came back for its missing jobs may have none to wait for.
      if (
        status === "started" &&
        (await getRootWorkflowRunStateStore().hasCompletedAll({
          requestId: requester.runId,
          workspaceId,
        }))
      ) {
        await finishWorkflow(requester, extractionRuns);
      }
      return status;
    },
  });
};

/**
 * Reconcile pending cells independently. Queue backlog and unrelated live jobs
 * are deliberately irrelevant: ownership and deadline on each cell are the
 * complete recovery signal.
 */
export const reconcileOrphanedWorkflows = async (
  _options: Record<string, never>,
  { database, extractionRuns }: OrphanReconciliationWorker,
): Promise<void> => {
  const runStateStore = getRootWorkflowRunStateStore();
  await reconcilePendingCells({
    now: new Date(Temporal.Now.instant().epochMilliseconds),
    pageSize: PENDING_CELL_PAGE_SIZE,
    selectPage: async (cursor, limit) =>
      await selectPendingCellPage(database, cursor, limit),
    currentRunId: async (workspaceKey) =>
      await runStateStore.getRequestId(brandPersistedWorkspaceId(workspaceKey)),
    error: async (cell) => {
      await errorPendingCell(database, cell);
    },
    retry: async (cell, attempt, delayMs) => {
      await executePendingCellRecoveryRetry({
        cell,
        attempt,
        delayMs,
        database,
        startRetry: async (params) => {
          const recoveryActor = createRootRunActor(
            {
              organizationId: params.organizationId,
              workspaceId: params.workspaceId,
              userId: params.userId,
              runId: createSafeId<"extractionRun">(),
            },
            brandPersistedExtractionRunId,
          );
          const authorized = await authorizeSuccessorStart(recoveryActor);
          if (Result.isError(authorized)) {
            // The server's own trouble passes, so the next pass tries again.
            return {
              status:
                authorized.error.answer.status >= 500 ? "refused" : "failed",
            };
          }
          return await startWorkflow({
            authority: authorized.value,
            scopedDb: recoveryActor.inputDb,
            entityIds: [params.entityId],
            propertyIds: [params.propertyId],
            extractionRunStore: extractionRuns,
            recoveryAttempt: params.attempt,
            // The next pass meets the same cell again.
            whenBusy: "refuse",
          });
        },
      });
    },
  });
  // Starts left behind by a run that ended outside `finishWorkflow`: skipped,
  // failed, or gone with its process.
  const dueMatters = await extractionRuns.waitingStarts.listDueMatters(
    WAITING_MATTERS_PER_PASS,
  );
  for (const matter of dueMatters) {
    await startWaitingWorkflows(matter, extractionRuns);
  }
  const count = await extractionRuns.endAbandoned({
    announce: broadcastWorkflowStatus,
    before: new Date(
      Temporal.Now.instant().subtract(ABANDONED_RUN_AGE).epochMilliseconds,
    ),
    holdsMatter: async (run) =>
      await runStateStore.isCurrentRequest({
        requestId: run.id,
        workspaceId: run.workspaceId,
      }),
    limit: ABANDONED_RUNS_PER_PASS,
  });
  if (count > 0) {
    logger.info("workflow.abandoned_runs_ended", { count });
  }
};

// ── Worker ─────────────────────────────────────────────

const processWorkflowJob = async (
  job: WorkflowEntityJob,
  extractionRuns: ExtractionRunStore,
): Promise<void> => {
  // Hard process-level timeout. A hung AI provider, a runaway batch, or a
  // broken external call would otherwise keep the job "active" indefinitely.
  // The signal reaches the provider, so a retry cannot race abandoned work.
  const controller = new AbortController();
  const jobTimeoutMs = computeWorkflowJobTimeoutMs(
    job.data.executionPlan,
    job.data.serviceTier ?? "standard",
  );
  const timeoutHandle = setTimeout(() => {
    controller.abort(
      new TimeoutError({
        label: "workflow.job",
        message: `workflow.job_timeout: entity ${job.data.entityId} exceeded ${jobTimeoutMs}ms`,
        timeoutMs: jobTimeoutMs,
      }),
    );
  }, jobTimeoutMs);
  const actor = workflowRunActor(job.data);
  try {
    await runBackgroundJob({
      actionKind: BACKGROUND_ACTION_KIND.extraction,
      organizationId: actor.organizationId,
      userId: actor.userId,
      organizationStateDb: actor.writeDb,
      job,
      signal: controller.signal,
      run: async (signal, admission) =>
        await processWorkflowEntityRun({
          actor,
          admission,
          data: job.data,
          signal,
          extractionRuns,
        }),
    });
    controller.signal.throwIfAborted();
  } finally {
    clearTimeout(timeoutHandle);
  }
};

const pendingFailedJobFinalizations = new Set<Promise<void>>();

const trackFailedJobFinalization = (work: Promise<void>): void => {
  const tracked = work.finally(() => {
    pendingFailedJobFinalizations.delete(tracked);
  });
  pendingFailedJobFinalizations.add(tracked);
};

const handleWorkflowJobFailed = (
  job: WorkflowEntityJob | undefined,
  error: Error,
  extractionRuns: ExtractionRunStore,
): void => {
  if (!job) {
    return;
  }
  const data = job.data;
  logger.error("workflow.entity_failed", {
    workspaceId: data.workspaceId,
    entityId: data.entityId,
    attemptsMade: String(job.attemptsMade),
    "error.type": errorTag(error),
  });

  // With `attempts: 2` enabled on the queue, the failed event fires for
  // transient first-attempt failures too. Only count the entity once BullMQ
  // has exhausted retries, or the workflow could finalize mid-retry.
  const totalAttempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < totalAttempts) {
    return;
  }

  const actor = workflowRunActor(data);
  trackFailedJobFinalization(
    (async () => {
      const finalization = await Result.tryPromise({
        try: async () => {
          const isCurrentRequest = await isCurrentWorkflowRequest({
            requestId: actor.runId,
            workspaceId: actor.workspaceId,
          });
          if (!isCurrentRequest) {
            await markPendingPlannedFieldsErrored(actor, data);
            return;
          }

          await failEntity({
            actor,
            data,
            errorCode: errorTag(error),
            extractionRuns,
          });
        },
        catch: (cause) => cause,
      });
      if (Result.isError(finalization)) {
        captureError(
          finalization.error,
          handlerErrorContext("lib.handleWorkflowJobFailed.completionError", {
            workspaceId: data.workspaceId,
            entityId: data.entityId,
          }),
        );
      }
    })(),
  );
};

// The Bun-adapter poll blip (see `isRecoverableRedisPollError`) recurs every
// few seconds, so warn once per interval rather than per occurrence, carrying
// the tally so a rising real problem is still visible.
const REDIS_POLL_WARN_INTERVAL_MS = 60 * 1000;

const createWorkflowWorker = (
  { concurrency, queueClass }: WorkflowWorkerSpec,
  extractionRuns: ExtractionRunStore,
): WorkflowEntityWorker => {
  const queueName = WORKFLOW_QUEUE_NAMES[queueClass];
  // Per-worker rate-limit state for the recoverable Bun-adapter poll blip:
  // count every occurrence but emit at most one warn per interval, carrying
  // the tally so a rising real problem is still visible.
  let redisPollBlipsSinceWarn = 0;
  let redisPollLastWarnAtMs = 0;
  const claimRedisPollBlip = (error: Error): boolean => {
    if (!isRecoverableRedisPollError(error)) {
      return false;
    }
    redisPollBlipsSinceWarn += 1;
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    if (nowMs - redisPollLastWarnAtMs < REDIS_POLL_WARN_INTERVAL_MS) {
      return true;
    }
    redisPollLastWarnAtMs = nowMs;
    logger.warn("workflow.worker_redis_poll_blip", {
      ...connectionErrorFields(error),
      queueClass,
      queue: queueName,
      blipsSinceLastWarn: String(redisPollBlipsSinceWarn),
    });
    redisPollBlipsSinceWarn = 0;
    return true;
  };
  // Every BullMQ Worker uses blocking commands, so each queue needs its own
  // dedicated connection rather than the producer's shared connection.
  const worker = new BullMqWorker<EntityJobData, void, WorkflowEntityJobName>(
    queueName,
    async (job) => {
      await processWorkflowJob(job, extractionRuns);
    },
    {
      errorLog: {
        event: "workflow.worker_error",
        fields: { queueClass, queue: queueName },
        claim: claimRedisPollBlip,
      },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency,
      lockDuration: LOCK_DURATION_MS,
      stalledInterval: STALLED_INTERVAL_MS,
      maxStalledCount: MAX_STALLED_COUNT,
    },
  );

  worker.on("failed", (job, error) => {
    handleWorkflowJobFailed(job, error, extractionRuns);
  });
  logger.info("workflow.worker_started", {
    concurrency: String(concurrency),
    queueClass,
    queue: queueName,
  });
  return worker;
};

/**
 * Grade one reconcile tick's failure.
 *
 * The tick opens on a Redis scan, which rejects with a closed-connection code
 * when the socket dropped while idle. The client reconnects without an attempt
 * cap and its holder replaces a client that closed anyway, so the next tick
 * runs against a live connection and that rejection is an expected operational
 * transient rather than a defect. Anything else is a fault the tick could not
 * recover from and stays a captured exception. Same split the
 * document-processing reconcile applies to its own tick.
 *
 * Exported for the test that pins the split.
 */
export const handleWorkflowReconcileFailure = (error: unknown): void => {
  if (isTransientRedisConnectionError(error)) {
    logger.warn("workflow.reconcile_disrupted", {
      "error.type": errorTag(error),
    });
    return;
  }
  captureError(
    error,
    handlerErrorContext("lib.handleWorkflowReconcileFailure"),
  );
  logger.error("workflow.reconcile_failed", errorSystemFields(error));
};

/**
 * Drive the reconcile cadence.
 *
 * Every accepted tick runs the same bounded keyset scan. A tick arriving while
 * that scan is active is skipped, so an overlong scan cannot overlap itself.
 */
export const createWorkflowReconcileRunner = (
  reconcile: (options: Record<string, never>) => Promise<void>,
) => {
  let running = false;
  return (): void => {
    if (running) {
      return;
    }
    running = true;
    detached(
      async () =>
        reconcile({})
          .catch(handleWorkflowReconcileFailure)
          .finally(() => {
            running = false;
          }),
      "workflow-queue.reconcile",
    );
  };
};

/**
 * Initialize every workflow worker. Call once at API startup. The run
 * lifecycle store is built once, over the connection the host hands in, and
 * shared by every worker and the orphan reconciler for their lifetime.
 */
export const initWorkflowWorkers = ({ db }: BullMqWorkerContext) => {
  const extractionRuns = createExtractionRunStore(db);
  const workers = WORKFLOW_WORKER_SPECS.map((spec) =>
    createWorkflowWorker(spec, extractionRuns),
  );

  // Heal whatever a previously-killed worker left orphaned. Boot runs a
  // thorough pass (also sweeping the DB for pending cells whose lock has
  // already lapsed); the interval then catches orphans that form at
  // runtime — e.g. a job exhausts its retries while the lock is held —
  // without waiting for a restart.
  const runReconcile = createWorkflowReconcileRunner(
    async (options) =>
      await reconcileOrphanedWorkflows(options, {
        database: db,
        extractionRuns,
      }),
  );
  runReconcile();
  const reconcileTimer = setInterval(runReconcile, RECONCILE_INTERVAL_MS);
  // The reconcile cadence must not keep the process alive at shutdown.
  reconcileTimer.unref();

  return {
    queues: WORKFLOW_WORKER_SPECS.map(
      (spec) => WORKFLOW_QUEUE_NAMES[spec.queueClass],
    ),
    close: async (): Promise<void> => {
      clearInterval(reconcileTimer);
      const closeResults = await Promise.allSettled(
        workers.map(async (worker) => await worker.close()),
      );
      for (const result of closeResults) {
        if (result.status === "rejected") {
          captureError(
            result.reason,
            handlerErrorContext("lib.initWorkflowWorkers.result_reason"),
          );
        }
      }
      await Promise.allSettled([...pendingFailedJobFinalizations]);
    },
  };
};

// ── Entity processing ──────────────────────────────────

const getPlanPropertyIds = (
  executionPlan: ExecutionLevel[],
): SafeId<"property">[] => {
  const propertyIds = new Set<SafeId<"property">>();

  for (const level of executionPlan) {
    for (const batch of level) {
      for (const property of batch.properties) {
        propertyIds.add(brandPersistedPropertyId(property.id));
      }
    }
  }

  return [...propertyIds];
};

const markPendingPlannedFieldsErrored = async (
  actor: WorkflowRunActor,
  data: EntityJobData,
) => {
  const entityId = brandPersistedEntityId(data.entityId);
  const propertyIds = getPlanPropertyIds(data.executionPlan);
  if (propertyIds.length === 0) {
    return;
  }

  await actor.writeDb((tx) =>
    tx
      .update(fields)
      .set({
        content: { type: "error", version: 1 },
        aiSettlement: {
          type: "failed",
          runId: actor.runId,
          settledAt: Temporal.Now.instant().toString(),
        } satisfies AiCellSettlement,
        ownerRunId: null,
        ownerBatchId: null,
        deadlineAt: null,
        attempt: null,
      })
      .where(
        and(
          eq(fields.workspaceId, actor.workspaceId),
          eq(fields.ownerRunId, actor.runId),
          inArray(
            fields.entityVersionId,
            tx
              .select({ id: entityVersions.id })
              .from(entityVersions)
              .where(
                and(
                  eq(entityVersions.entityId, entityId),
                  isNull(entityVersions.deletedAt),
                ),
              ),
          ),
          inArray(fields.propertyId, propertyIds),
          sql`${fields.content}->>'type' = 'pending'`,
        ),
      ),
  );

  broadcastWorkspaceResourceSetUpdated(actor.workspaceId, RESOURCE_TYPE.ENTITY);
};

type FailEntityOptions = {
  actor: WorkflowRunActor;
  data: EntityJobData;
  errorCode: string;
  extractionRuns: ExtractionRunStore;
};

/**
 * End one entity of the run in error: its pending cells become `error`, the
 * run records the failure, and the entity counts as done so the run still
 * finalizes.
 */
const failEntity = async ({
  actor,
  data,
  errorCode,
  extractionRuns,
}: FailEntityOptions): Promise<void> => {
  await markPendingPlannedFieldsErrored(actor, data).catch(
    (pendingFieldsError: unknown) => {
      captureError(
        pendingFieldsError,
        handlerErrorContext("lib.failEntity.pendingFieldsError", {
          workspaceId: data.workspaceId,
          entityId: data.entityId,
        }),
      );
    },
  );
  await extractionRuns
    .recordFailure({
      id: actor.runId,
      organizationId: actor.organizationId,
      workspaceId: actor.workspaceId,
      errorCode,
    })
    .catch((runError: unknown) =>
      captureError(
        runError,
        handlerErrorContext("lib.failEntity.runError", {
          workspaceId: data.workspaceId,
          entityId: data.entityId,
        }),
      ),
    );
  await onEntityCompleted({
    actor,
    extractionRuns,
    entityId: brandPersistedEntityId(data.entityId),
    // Not read to its end, so its columns stay for the next run.
    readVersionId: null,
    runLockTtlSec: data.runLockTtlSec ?? RUNNING_LOCK_TTL_SEC,
  });
};

type ProcessWorkflowEntityRunOptions = {
  actor: WorkflowRunActor;
  /** The background job's admission; the run's period action was drawn at kickoff. */
  admission: ModelDispatchAdmission;
  data: EntityJobData;
  signal: AbortSignal;
  extractionRuns: ExtractionRunStore;
  now?: () => string;
};

/**
 * Run one entity's share of a workflow as its requester. A requester who can
 * no longer open the matter ends the entity in error before any input is read
 * or any model is called.
 */
export const processWorkflowEntityRun = async ({
  actor,
  admission,
  data,
  signal,
  extractionRuns,
  now = () => Temporal.Now.instant().toString(),
}: ProcessWorkflowEntityRunOptions) => {
  const {
    entityId,
    executionPlan,
    serviceTier = "standard",
    forcePropertyIds,
    recoveryAttempt,
  } = data;
  const forcedPropertyIds: ReadonlySet<string> = new Set(forcePropertyIds);
  const brandedEntityId = brandPersistedEntityId(entityId);

  const isCurrentRequest = await isCurrentWorkflowRequest({
    requestId: actor.runId,
    workspaceId: actor.workspaceId,
  });
  if (!isCurrentRequest) {
    return;
  }

  // A document is done once in a run, even when its job reached the queue again
  // after the queue forgot the first one. Its completion is still counted: an
  // earlier try may have stopped before it ended the run.
  if (
    await getRootWorkflowRunStateStore().hasCompletedEntity({
      entityId: brandedEntityId,
      workspaceId: actor.workspaceId,
    })
  ) {
    await onEntityCompleted({
      actor,
      extractionRuns,
      entityId: brandedEntityId,
      // Noted with the completion this repeats.
      readVersionId: null,
      runLockTtlSec: data.runLockTtlSec ?? RUNNING_LOCK_TTL_SEC,
    });
    return;
  }

  if (!(await requesterCanOpenMatter(actor))) {
    await failEntity({
      actor,
      data,
      errorCode: INPUTS_UNAVAILABLE_ERROR_CODE,
      extractionRuns,
    });
    return;
  }

  // One version for the whole document: every level reads and fills it, and it
  // is what the run says it has read. One that becomes current meanwhile is for
  // the next run.
  const document = await actor.inputDb((tx) =>
    tx.query.entities.findFirst({
      columns: { currentVersionId: true },
      where: { id: { eq: brandedEntityId } },
    }),
  );
  const entityVersionId = document?.currentVersionId ?? null;
  if (entityVersionId === null) {
    // The document was deleted, so there is nothing to read.
    await onEntityCompleted({
      actor,
      extractionRuns,
      entityId: brandedEntityId,
      readVersionId: null,
      runLockTtlSec: data.runLockTtlSec ?? RUNNING_LOCK_TTL_SEC,
    });
    return;
  }

  for (const [level, batches] of executionPlan.entries()) {
    const isStillCurrentRequest = await isCurrentWorkflowRequest({
      requestId: actor.runId,
      workspaceId: actor.workspaceId,
    });
    if (!isStillCurrentRequest) {
      await markPendingPlannedFieldsErrored(actor, data);
      return;
    }

    // Honour the worker-level timeout. Throwing here ensures we don't
    // start a new batch (or call onEntityCompleted) after the abort.
    signal.throwIfAborted();

    if (batches.length === 0) {
      continue;
    }

    // Each level reads anew, so access is settled again before it; level 0
    // was settled above.
    // db-await-in-loop: one access check per dependency level, which must run before that level's reads
    if (level > 0 && !(await requesterCanOpenMatter(actor))) {
      signal.throwIfAborted();
      await failEntity({
        actor,
        data,
        errorCode: INPUTS_UNAVAILABLE_ERROR_CODE,
        extractionRuns,
      });
      return;
    }

    // Process all batches at this level in parallel
    // (same level = independent dependencies)
    const drained = await drainFanOut({
      items: batches,
      signal,
      operation: async (batch, batchSignal) =>
        await processOneBatch({
          actor,
          admission,
          entityId: brandedEntityId,
          entityVersionId,
          batch,
          level,
          signal: batchSignal,
          serviceTier,
          forcedPropertyIds,
          recoveryAttempt: normalizeRecoveryAttempt(recoveryAttempt),
          now,
        }),
    });
    if (Result.isError(drained)) {
      throw drained.error;
    }
    if (drained.value.includes("run-over")) {
      logger.warn("workflow.run_over", {
        entityId,
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      });
      // Not read to its end, so its columns stay for the next run.
      await onEntityCompleted({
        actor,
        extractionRuns,
        entityId: brandedEntityId,
        readVersionId: null,
        runLockTtlSec: data.runLockTtlSec ?? RUNNING_LOCK_TTL_SEC,
      });
      return;
    }
  }

  // Final checkpoint — if abort fired between the last batch and
  // here, skip the broadcast + completion increment so the retry
  // owns the finalization.
  signal.throwIfAborted();

  broadcastWorkspaceResourceSetUpdated(actor.workspaceId, RESOURCE_TYPE.ENTITY);

  await onEntityCompleted({
    actor,
    extractionRuns,
    entityId: brandedEntityId,
    readVersionId: entityVersionId,
    runLockTtlSec: data.runLockTtlSec ?? RUNNING_LOCK_TTL_SEC,
  });
};

type ProcessOneBatchArgs = {
  actor: WorkflowRunActor;
  admission: ModelDispatchAdmission;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  batch: PropertyBatch;
  level: number;
  signal: AbortSignal;
  serviceTier: AIRequestServiceTier;
  forcedPropertyIds: ReadonlySet<string>;
  recoveryAttempt: 0 | 1;
  now: () => string;
};

type BatchPreviewPublisherArgs = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  propertyIds: SafeId<"property">[];
};

const createBatchPreviewPublisher = ({
  workspaceId,
  entityId,
  entityVersionId,
  propertyIds,
}: BatchPreviewPublisherArgs) => {
  const propertyIdSet = new Set(propertyIds);
  const lastAnswers = new Map<SafeId<"property">, string>();
  const lastSentAt = new Map<SafeId<"property">, number>();

  const broadcastPreview = (payload: ExtractionPreviewPayload) => {
    broadcast(workspaceId, {
      type: EXTRACTION_PREVIEW_EVENT_TYPE,
      data: payload,
    });
  };

  const publish = (update: PartialAnswerUpdate): void => {
    const propertyId = brandPersistedPropertyId(update.propertyId);
    if (!propertyIdSet.has(propertyId)) {
      return;
    }

    const answer = update.answer.trim();
    if (answer.length === 0 || lastAnswers.get(propertyId) === answer) {
      return;
    }

    const now = Temporal.Now.instant().epochMilliseconds;
    const previousSentAt = lastSentAt.get(propertyId);
    if (
      previousSentAt !== undefined &&
      now - previousSentAt < EXTRACTION_PREVIEW_THROTTLE_MS
    ) {
      return;
    }

    lastAnswers.set(propertyId, answer);
    lastSentAt.set(propertyId, now);

    const payload: ExtractionPreviewPayload = {
      entityId,
      entityVersionId,
      propertyId,
      answer,
      status: "streaming",
    };

    broadcastPreview(payload);
  };

  const clear = (): void => {
    for (const propertyId of propertyIds) {
      broadcastPreview({
        entityId,
        entityVersionId,
        propertyId,
        answer: null,
        status: "clear",
      });
    }
  };

  return { clear, publish };
};

/**
 * Commits a batch's verdicts as durable findings on this document's review run,
 * if the playbook that started them created one. The cells are the table's
 * projection; the findings are the record that outlives the columns, so a
 * failure here must not fail the extraction that produced them: it is reported
 * and the batch continues.
 */
const recordVerdictsOnReview = async ({
  batchId,
  ...verdicts
}: RecordTableRunVerdictsArgs & { batchId: string }): Promise<void> => {
  const { workspaceId, entityId } = verdicts;
  const recorded = await Result.tryPromise({
    try: async () => await recordTableRunVerdicts(verdicts),
    catch: (cause) => cause,
  });
  if (Result.isError(recorded)) {
    captureError(
      recorded.error,
      handlerErrorContext("lib.processOneBatch.recorded_error", {
        workspaceId,
        entityId,
        batchId,
        operation: "document_review_run.table_findings",
      }),
    );
  } else if (recorded.value.type === "failed") {
    logger.warn("document_review_run.table_run_failed", {
      entityId,
      "error.code": recorded.value.errorCode,
      workspaceId,
    });
  }
};

const processOneBatch = async ({
  actor,
  admission,
  entityId,
  entityVersionId,
  batch: rawBatch,
  level,
  signal,
  serviceTier,
  forcedPropertyIds,
  recoveryAttempt,
  now,
}: ProcessOneBatchArgs): Promise<"done" | "run-over"> => {
  const { workspaceId, organizationId, userId, runId: requestId } = actor;
  signal.throwIfAborted();
  const isCurrentRequest = await isCurrentWorkflowRequest({
    requestId,
    workspaceId,
  });
  if (!isCurrentRequest) {
    return "done";
  }

  const version = await actor.inputDb((tx) =>
    tx.query.entityVersions.findFirst({
      columns: { id: true },
      where: {
        id: { eq: entityVersionId },
        entityId: { eq: entityId },
        deletedAt: { isNull: true },
      },
    }),
  );

  if (!version) {
    return "done"; // The document, or this version of it, was deleted mid-workflow
  }

  const propertyIds = rawBatch.properties.map((p) => p.id);

  // Get existing field content for skip logic
  const batchFields = await actor.inputDb((tx) =>
    tx
      .select({
        propertyId: fields.propertyId,
        contentType: jsonField(fields.content, "v1")("type"),
      })
      .from(fields)
      .where(
        and(
          eq(fields.entityVersionId, entityVersionId),
          inArray(fields.propertyId, propertyIds),
        ),
      ),
  );

  const fieldContentMap = new Map<SafeId<"property">, FieldContent["type"]>(
    batchFields.map((f) => [f.propertyId, f.contentType]),
  );

  const lockedCellRows = await actor.inputDb((tx) =>
    tx
      .select({
        propertyId: cellMetadata.propertyId,
        metadata: cellMetadata.metadata,
      })
      .from(cellMetadata)
      .where(
        and(
          eq(cellMetadata.entityVersionId, entityVersionId),
          inArray(cellMetadata.propertyId, propertyIds),
        ),
      ),
  );
  const lockedPropertyIds = new Set<string>();
  for (const row of lockedCellRows) {
    if (row.metadata.locked === true) {
      lockedPropertyIds.add(row.propertyId);
    }
  }

  const prepared = prepareBatch(
    rawBatch,
    fieldContentMap,
    lockedPropertyIds,
    forcedPropertyIds,
  );
  if (prepared.properties.length === 0) {
    return "done";
  }

  const reading = await readBatch({
    organizationId,
    workspaceId,
    entityVersionId,
    scopedDb: actor.inputDb,
    batch: prepared,
  });
  const undecided = undecidedAnswers({
    batch: prepared,
    reading,
    contentTypes: fieldContentMap,
  });
  const batch: PropertyBatch = {
    ...prepared,
    properties: prepared.properties.filter(({ id }) => !undecided.has(id)),
  };
  const undecidedVerdicts = prepared.properties.filter(
    ({ id, tool }) => tool.type === "playbook-verdict" && undecided.has(id),
  );
  if (undecidedVerdicts.length > 0) {
    await recordVerdictsOnReview({
      scopedDb: actor.writeDb,
      organizationId,
      workspaceId,
      entityId,
      entityVersionId,
      batchId: prepared.id,
      graded: [],
      ungraded: [],
      unresolvedPropertyIds: undecidedVerdicts.map(({ id }) => id),
    });
  }

  if (batch.properties.length === 0) {
    return "done";
  }

  const previewPublisher = createBatchPreviewPublisher({
    workspaceId,
    entityId,
    entityVersionId,
    propertyIds: batch.properties.map((property) => property.id),
  });

  try {
    // Set fields to "pending"
    const claimed = await claimPendingCells({
      workspaceId,
      entityVersionId,
      batch,
      contentType: "pending",
      owner: {
        runId: requestId,
        batchId: batch.id,
        deadlineAt: new Date(
          Temporal.Now.instant().add({
            milliseconds: getWorkflowBatchAITimeoutMs(serviceTier) + 30_000,
          }).epochMilliseconds,
        ),
        attempt: recoveryAttempt,
      },
      writeDb: actor.writeDb,
    });
    if (claimed === "run-over") {
      return claimed;
    }

    // Broadcast so the frontend shows pending state.
    broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.ENTITY);

    const settings = await actor.writeDb(
      async (tx) => await loadOrgAISettings(tx, { organizationId, userId }),
    );
    if (Result.isError(settings)) {
      throw settings.error;
    }
    const { orgAIConfig, managedAIResidency, promptCachingEnabled } =
      settings.value;
    const generateFn = getBatchGenerator();

    // Dispatch on tool type: ai-model columns run the LLM extraction; verdict
    // columns are graded by the verdict engine from their ASK property's
    // already-written value. A level rarely mixes both (their dependency
    // signatures differ), but split defensively so each path only sees the
    // properties it can process.
    const aiModelProperties = batch.properties.filter(
      (property): property is AIBatchProperty =>
        property.tool.type === "ai-model",
    );
    const verdictProperties = batch.properties.filter(
      (property): property is VerdictBatchProperty =>
        property.tool.type === "playbook-verdict",
    );

    const aiResults: AIResult[] = [];
    const aiJustifications: AIJustification[] = [];
    const skippedPropertyIds: SafeId<"property">[] = [];
    const unsupportedPropertyIds: SafeId<"property">[] = [];
    const erroredProperties: BatchProperty[] = [];
    const terminalSettlements = new Map<SafeId<"property">, AiCellSettlement>();
    const usageMetering = {
      actionType: "background" as const,
      organizationId,
      safeDb: actor.writeSafeDb,
      serviceTier,
      userId,
      workspaceId,
    };

    if (aiModelProperties.length > 0) {
      const aiBatch: PropertyBatch = {
        ...batch,
        properties: aiModelProperties,
      };
      // generateBatch returns a Result<T, E> directly. Only the worker-level
      // per-job timeout is applied here: a batch is no longer one model
      // request, because `generateWorkflowData` splits it into as many
      // requests as the provider's schema budget allows. It applies the
      // per-request AI timeout to each of those, which is the only place the
      // request count is known; applying it to the whole batch here would
      // abort a large batch partway through its first minutes.
      const batchResult = await runWorkflowBatchGenerationWithRetry({
        generate: async () =>
          await generateFn({
            abortSignal: signal,
            admission,
            batch: aiBatch,
            reading,
            entityVersionId,
            organizationId,
            workspaceId,
            scopedDb: actor.inputDb,
            orgAIConfig,
            managedAIResidency,
            promptCachingEnabled,
            serviceTier,
            usageMetering,
            onPartialAnswer: previewPublisher.publish,
          }),
        onRetryError: (error, attempt) => {
          captureError(
            error,
            handlerErrorContext("lib.batchResult", {
              workspaceId,
              entityId,
              batchId: batch.id,
              level: String(level),
              requestId,
              attempt: String(attempt),
              retry: "true",
            }),
          );
        },
        sleep,
        throwIfAborted: () => signal.throwIfAborted(),
      });

      if (Result.isError(batchResult)) {
        captureError(
          batchResult.error,
          handlerErrorContext("lib.processOneBatch.batchResult_error", {
            workspaceId,
            entityId,
            batchId: batch.id,
            level: String(level),
            requestId,
          }),
        );
        pushEach(erroredProperties, aiModelProperties);
        if (DocumentTooLargeError.is(batchResult.error)) {
          await recordTableRunDocumentRead({
            scopedDb: actor.writeDb,
            workspaceId,
            entityId,
            entityVersionId,
            propertyIds: aiModelProperties.map(({ id }) => id),
            read: { type: "tooLarge" },
          });
        }
      } else {
        if (batchResult.value.withheld.length > 0) {
          await recordTableRunDocumentRead({
            scopedDb: actor.writeDb,
            workspaceId,
            entityId,
            entityVersionId,
            propertyIds: aiModelProperties.map(({ id }) => id),
            read: { type: "cut", withheld: batchResult.value.withheld },
          });
        }
        pushEach(aiResults, batchResult.value.aiResults);
        pushEach(aiJustifications, batchResult.value.aiJustifications);
        pushEach(skippedPropertyIds, batchResult.value.skippedPropertyIds);
        pushEach(
          unsupportedPropertyIds,
          batchResult.value.unsupportedPropertyIds,
        );
        for (const { id: propertyId } of aiModelProperties) {
          const outcome = batchResult.value.settlements.get(propertyId);
          switch (outcome) {
            case "answered":
              terminalSettlements.set(propertyId, {
                type: "value",
                runId: requestId,
                settledAt: now(),
              });
              break;
            case "notStated":
              terminalSettlements.set(propertyId, {
                type: "notStated",
                runId: requestId,
                settledAt: now(),
              });
              skippedPropertyIds.push(propertyId);
              break;
            case "notFoundInCutDocument":
              terminalSettlements.set(propertyId, {
                type: "notFoundInCutDocument",
                runId: requestId,
                settledAt: now(),
              });
              skippedPropertyIds.push(propertyId);
              break;
            case "refused":
              terminalSettlements.set(propertyId, {
                type: "refused",
                reason: "modelRefusal",
                runId: requestId,
                settledAt: now(),
              });
              skippedPropertyIds.push(propertyId);
              break;
            case "unsupported":
              break;
            case undefined:
              if (!skippedPropertyIds.includes(propertyId)) {
                panic(`AI property ${propertyId} was not settled`);
              }
              break;
            default:
              outcome satisfies never;
              panic(`Unhandled AI settlement: ${String(outcome)}`);
          }
        }
      }
    }

    if (verdictProperties.length > 0) {
      signal.throwIfAborted();
      const verdictOutput = await computeVerdictBatch({
        admission,
        // One budget for the whole verdict batch (several waves of model
        // calls), not a per-call deadline: each call would get it afresh.
        abortSignal: AbortSignal.any([
          AbortSignal.timeout(getWorkflowBatchAITimeoutMs(serviceTier)),
          signal,
        ]),
        organizationId,
        workspaceId,
        scopedDb: actor.inputDb,
        entityVersionId,
        verdictProperties,
        reading,
        orgAIConfig,
        managedAIResidency,
        promptCachingEnabled,
        serviceTier,
        usageMetering,
      });
      pushEach(aiResults, verdictOutput.aiResults);
      pushEach(aiJustifications, verdictOutput.aiJustifications);
      for (const property of verdictProperties) {
        const settlement =
          verdictOutput.settlements.get(property.id) ??
          panic(`Verdict property ${property.id} was not settled`);
        switch (settlement) {
          case "answered":
            terminalSettlements.set(property.id, {
              type: "value",
              runId: requestId,
              settledAt: now(),
            });
            break;
          case "notStated":
            terminalSettlements.set(property.id, {
              type: "notStated",
              runId: requestId,
              settledAt: now(),
            });
            skippedPropertyIds.push(property.id);
            break;
          case "failedTransient":
            erroredProperties.push(property);
            break;
          default:
            settlement satisfies never;
            panic(`Unhandled verdict settlement: ${String(settlement)}`);
        }
      }

      await recordVerdictsOnReview({
        scopedDb: actor.writeDb,
        organizationId,
        workspaceId,
        entityId,
        entityVersionId,
        batchId: batch.id,
        graded: verdictOutput.gradedVerdicts,
        ungraded: verdictOutput.ungradedVerdicts,
        unresolvedPropertyIds: [
          ...verdictOutput.skippedPropertyIds,
          ...verdictOutput.erroredPropertyIds,
        ],
      });
    }

    const isStillCurrentRequest = await isCurrentWorkflowRequest({
      requestId,
      workspaceId,
    });
    if (!isStillCurrentRequest) {
      await settleOwnedCells({
        workspaceId,
        entityVersionId,
        batch,
        contentType: "error",
        ownerRunId: requestId,
        writeDb: actor.writeDb,
      });
      return "done";
    }

    if (erroredProperties.length > 0) {
      await settleOwnedCells({
        workspaceId,
        entityVersionId,
        batch: { ...batch, properties: erroredProperties },
        contentType: "error",
        ownerRunId: requestId,
        writeDb: actor.writeDb,
      });
    }

    const processedFields = {
      aiResults,
      aiJustifications,
      skippedPropertyIds,
      unsupportedPropertyIds,
    };

    // Write AI results to DB
    const candidatePropertyIds = [
      ...processedFields.aiResults.map((r) => r.propertyId),
      ...processedFields.unsupportedPropertyIds,
      ...processedFields.skippedPropertyIds,
    ];

    await actor.writeDb(async (tx) => {
      // Acquire per-cell advisory locks before re-checking lock state.
      // `SELECT FOR UPDATE` alone cannot block a manual edit that
      // inserts a brand-new `cell_metadata` row (READ COMMITTED takes
      // no gap lock); `acquireCellLocks` serializes with
      // `acquireCellLock` in lockCellOnManualEdit on a key derived
      // from (entityVersionId, propertyId), so we either see the new
      // lock here or the manual edit waits for our COMMIT.
      await acquireCellLocks({
        tx,
        entityVersionId,
        propertyIds: candidatePropertyIds,
      });
      const lockedRowsAtWrite =
        candidatePropertyIds.length > 0
          ? await tx
              .select({
                propertyId: cellMetadata.propertyId,
                metadata: cellMetadata.metadata,
              })
              .from(cellMetadata)
              .where(
                and(
                  eq(cellMetadata.entityVersionId, entityVersionId),
                  inArray(cellMetadata.propertyId, candidatePropertyIds),
                ),
              )
              .for("update")
          : [];
      const lockedAtWrite = new Set<string>();
      for (const row of lockedRowsAtWrite) {
        if (row.metadata.locked === true) {
          lockedAtWrite.add(row.propertyId);
        }
      }
      const allPropertyIds = candidatePropertyIds.filter(
        (id) => !lockedAtWrite.has(id),
      );

      let ownedPropertyIds = new Set<string>();
      if (allPropertyIds.length > 0) {
        const deleted = await tx
          .delete(fields)
          .where(
            and(
              eq(fields.entityVersionId, entityVersionId),
              inArray(fields.propertyId, allPropertyIds),
              eq(fields.ownerRunId, requestId),
            ),
          )
          .returning({ propertyId: fields.propertyId });
        ownedPropertyIds = new Set(deleted.map(({ propertyId }) => propertyId));
      }

      const fieldValues = [];
      for (const {
        fieldId,
        propertyId,
        content,
      } of processedFields.aiResults) {
        if (ownedPropertyIds.has(propertyId)) {
          fieldValues.push({
            id: fieldId,
            workspaceId,
            propertyId,
            entityVersionId,
            content,
            aiSettlement: terminalSettlements.get(propertyId),
          });
        }
      }
      for (const propertyId of processedFields.unsupportedPropertyIds) {
        if (ownedPropertyIds.has(propertyId)) {
          fieldValues.push({
            id: createSafeId<"field">(),
            workspaceId,
            propertyId,
            entityVersionId,
            content: { type: "unsupported" as const, version: 1 as const },
          });
        }
      }
      for (const [propertyId, aiSettlement] of terminalSettlements) {
        if (ownedPropertyIds.has(propertyId) && aiSettlement.type !== "value") {
          fieldValues.push({
            id: createSafeId<"field">(),
            workspaceId,
            propertyId,
            entityVersionId,
            content: { type: "unsupported" as const, version: 1 as const },
            aiSettlement,
          });
        }
      }

      if (fieldValues.length > 0) {
        await tx.insert(fields).values(fieldValues);
      }

      if (processedFields.aiJustifications.length > 0) {
        const aiResultFieldIdsForLockedProps = new Set<string>();
        for (const { fieldId, propertyId } of processedFields.aiResults) {
          if (!ownedPropertyIds.has(propertyId)) {
            aiResultFieldIdsForLockedProps.add(fieldId);
          }
        }
        const liveJustifications = processedFields.aiJustifications.filter(
          (j) => !aiResultFieldIdsForLockedProps.has(j.fieldId),
        );
        if (liveJustifications.length > 0) {
          await tx.insert(justifications).values(
            liveJustifications.map((j) => ({
              id: j.justificationId,
              workspaceId,
              fieldId: j.fieldId,
              content: j.content,
              fileFieldIds: j.fileFieldIds,
            })),
          );
        }
      }
    });

    // Broadcast so the frontend shows updated fields.
    broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.ENTITY);
    return "done";
  } finally {
    previewPublisher.clear();
  }
};

// ── Completion tracking ────────────────────────────────

type OnEntityCompletedArgs = {
  actor: WorkflowRunActor;
  extractionRuns: ExtractionRunStore;
  entityId: SafeId<"entity">;
  /** The version read to its end; null where the document was not. */
  readVersionId: SafeId<"entityVersion"> | null;
  runLockTtlSec: number;
};

const onEntityCompleted = async ({
  actor,
  extractionRuns,
  entityId,
  readVersionId,
  runLockTtlSec,
}: OnEntityCompletedArgs) => {
  const { workspaceId, organizationId, runId: requestId } = actor;
  const runStateStore = getRootWorkflowRunStateStore();

  // Atomically re-check that this job still belongs to the active workflow
  // request AND record this entity's completion in the same Redis command
  // (see `COMPLETE_ENTITY_SCRIPT`). The check-and-write bundling closes the
  // stale-run window (a check could otherwise pass just before the run it
  // belongs to finishes); the SADD/SCARD set makes the write idempotent per
  // entity, so a re-driven entity (timeout after completion, stalled-job
  // reclaim, exhausted-retry failure handler) cannot double-count and push
  // the run to finalize while an entity is still mid-flight.
  const result = await runStateStore.recordEntityCompletion({
    entityId,
    readVersionId,
    requestId,
    runLockTtlSec,
    workspaceId,
  });
  if (!result.matched) {
    return;
  }

  await extractionRuns
    .syncProgress({
      completed: result.completed,
      id: requestId,
      organizationId,
      total: result.total,
      workspaceId,
    })
    .catch((error: unknown) =>
      captureError(
        error,
        handlerErrorContext("lib.onEntityCompleted", { workspaceId }),
      ),
    );

  if (result.completed >= result.total) {
    await finishWorkflow(actor, extractionRuns);
    return;
  }

  // Long workflows can outlast the initial TTL. Refresh the request-bound
  // manifest with the lock and total; the completion set refreshes atomically
  // inside the completion script above.
  await runStateStore.refreshActiveLease({ runLockTtlSec, workspaceId });
};

// A starter a worker binds to its host's run store before handing it on, so
// the runs it starts cannot be recorded anywhere else.
type StartSuccessorWorkflow = (
  args: Omit<StartWorkflowArgs, "extractionRunStore">,
) => Promise<StartWorkflowResult>;

type MaybeRouteClassifiedDocumentsArgs = {
  actor: WorkflowRunActor;
  planPropertyIds: readonly SafeId<"property">[];
  startSuccessorWorkflow: StartSuccessorWorkflow;
};

// Route classified documents into `onClassified` playbooks, but only when the
// just-finished workflow actually computed the workspace's Document Type
// classifier (its id is in the plan). This is the recursion guard: a playbook
// run materializes ASK/verdict columns whose later completion must not re-route,
// and none of those columns is the classifier, so its id is absent from their
// plan and this short-circuits.
const maybeRouteClassifiedDocuments = async ({
  actor,
  planPropertyIds,
  startSuccessorWorkflow,
}: MaybeRouteClassifiedDocumentsArgs): Promise<void> => {
  if (planPropertyIds.length === 0) {
    return;
  }
  const classifier = await actor.inputDb(
    async (tx) => await resolveDocTypeClassifier(tx, actor.workspaceId),
  );
  if (
    !classifier ||
    !classifierParticipatedInPlan({
      classifierPropertyId: classifier.id,
      planPropertyIds,
    })
  ) {
    return;
  }

  const authorized = await authorizeSuccessorStart(actor);
  if (Result.isError(authorized)) {
    // Nobody waits for an answer here, and nothing was opened yet.
    return;
  }

  await routeClassifiedDocuments({
    authority: authorized.value,
    scopedDb: actor.inputDb,
    startWorkflow: startSuccessorWorkflow,
    // Reuse the classifier already resolved above rather than having
    // resolveApplicablePlaybooks look it up a second time.
    classifier,
  });
};

/**
 * End the run as failed before finalization: its lock is released, nothing is
 * freshened, and only what others asked for meanwhile is started after it.
 */
const failRunBeforeFinalizing = async (
  actor: WorkflowRunActor,
  extractionRuns: ExtractionRunStore,
  errorCode: string,
): Promise<void> => {
  const { workspaceId } = actor;
  await extractionRuns
    .fail({
      id: actor.runId,
      organizationId: actor.organizationId,
      workspaceId,
      errorCode,
    })
    .catch((error: unknown) =>
      captureError(
        error,
        handlerErrorContext("lib.failRunBeforeFinalizing", { workspaceId }),
      ),
    );
  const ended = await getRootWorkflowRunStateStore().endRun({
    requestId: actor.runId,
    workspaceId,
  });
  if (!ended) {
    return;
  }
  broadcastWorkflowStatus(workspaceId);
  broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.PROPERTY);
  detached(
    async () => await startWaitingWorkflows(actor, extractionRuns),
    "workflow-queue.waiting-starts",
  );
};

const finishWorkflow = async (
  actor: WorkflowRunActor,
  extractionRuns: ExtractionRunStore,
) => {
  const { workspaceId, organizationId, runId: requestId } = actor;
  const isCurrentRequest = await isCurrentWorkflowRequest({
    requestId,
    workspaceId,
  });
  if (!isCurrentRequest) {
    return;
  }

  // Successor runs act for the same requester, so they start only while the
  // requester can still open the matter; each one's planning reads go through
  // `inputDb` again.
  if (!(await requesterCanOpenMatter(actor))) {
    await failRunBeforeFinalizing(
      actor,
      extractionRuns,
      INPUTS_UNAVAILABLE_ERROR_CODE,
    );
    return;
  }

  const runStateStore = getRootWorkflowRunStateStore();
  const startSuccessorWorkflow: StartSuccessorWorkflow = async (args) =>
    await startWorkflow({ ...args, extractionRunStore: extractionRuns });

  const finalizationResult = await runStateStore.readFinalizationState({
    requestId,
    workspaceId,
  });
  if (Result.isError(finalizationResult)) {
    // A transient Redis failure leaves the run intact so BullMQ can retry it.
    // It must never be reinterpreted as an empty or workspace-wide snapshot.
    captureError(
      finalizationResult.error,
      handlerErrorContext("lib.finishWorkflow.finalizationResult_error", {
        workspaceId,
      }),
    );
    throw finalizationResult.error;
  }
  const manifestResult = requireWorkflowFinalizationManifest({
    state: finalizationResult.value,
    workspaceId,
  });
  if (Result.isError(manifestResult)) {
    const invalidStateError = manifestResult.error;
    captureError(
      invalidStateError,
      handlerErrorContext("lib.finishWorkflow.invalidStateError", {
        workspaceId,
      }),
    );
    await failRunBeforeFinalizing(
      actor,
      extractionRuns,
      errorTag(invalidStateError),
    );
    return;
  }

  const manifest = manifestResult.value;
  // Scope gates freshening and nothing else. A run for some of the documents
  // must not declare its columns fresh for the whole matter: that would hide
  // every cell it did not touch from the next sweep.
  const wasScopedRun = manifest.freshnessScope === "cells";
  const { propertyIds: planPropertyIds } = manifest;

  if (!wasScopedRun) {
    // Freshen only the properties that were part of this workflow's
    // plan. Properties created mid-workflow are not in the snapshot, so they
    // stay stale for the start that asks for them, and so does the plan when a
    // document or a version came after the run read the matter.
    try {
      const readVersionIds = await runStateStore.readReadVersionIds({
        requestId,
        workspaceId,
      });
      if (readVersionIds !== null) {
        await actor.writeDb(async (tx) => {
          await markPropertiesFresh({
            tx,
            workspaceId,
            propertyIds: coveredPropertyIds(manifest),
            readVersionIds,
          });
        });
      }
    } catch (error: unknown) {
      captureError(
        error,
        handlerErrorContext("workflowFinish.flushSearch", { workspaceId }),
      );
    }
  }

  await extractionRuns
    .complete({
      id: requestId,
      organizationId,
      workspaceId,
    })
    .catch((error: unknown) =>
      captureError(
        error,
        handlerErrorContext("workflowFinish.completeRun", { workspaceId }),
      ),
    );

  // Two workers may meet here for one run. Only the one that ends it starts
  // what follows, and neither clears the state of the next run.
  if (!(await runStateStore.endRun({ requestId, workspaceId }))) {
    return;
  }

  // Broadcast completion
  broadcastWorkflowStatus(workspaceId);
  broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.PROPERTY);

  // Classification-driven routing. If this workflow (re)computed the Document
  // Type classifier, materialize + run any `onClassified` org playbooks now that
  // the run lock is released. Fire-and-forget with structured capture: a routing
  // failure must never fail (or block) the classification workflow. The
  // recursion guard inside — a playbook run's materialized columns are never the
  // classifier, so they cannot re-trigger routing — keeps this from looping.
  detached(
    async () =>
      maybeRouteClassifiedDocuments({
        actor,
        planPropertyIds,
        startSuccessorWorkflow,
      }).catch((error: unknown) =>
        captureError(
          error,
          handlerErrorContext("workflowFinish.routeDocuments", { workspaceId }),
        ),
      ),
    "workflow-queue.maybe-route-classified-documents",
  );

  // Every finished run does this, a cell-scoped one too: nothing else is
  // coming for a start it was in the way of. A stale column alone is no reason
  // to run: a person who ran one page of it left the rest on purpose.
  detached(
    async () => await startWaitingWorkflows(actor, extractionRuns),
    "workflow-queue.waiting-starts",
  );
};

// ── Helpers ────────────────────────────────────────────

type SetFieldsStatusArgs = {
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  batch: PropertyBatch;
  writeDb: WorkflowRunActor["writeDb"];
} & (
  | {
      contentType: "pending";
      ownerRunId?: never;
      owner: {
        runId: SafeId<"extractionRun">;
        batchId: string;
        deadlineAt: Date;
        attempt: 0 | 1;
      };
    }
  | {
      contentType: "error" | "unsupported";
      owner?: never;
      ownerRunId: string;
    }
);

const setFieldsStatus = async ({
  workspaceId,
  entityVersionId,
  batch,
  contentType,
  owner,
  ownerRunId,
  writeDb,
}: SetFieldsStatusArgs): Promise<"written" | "run-over"> => {
  const propertyIds = batch.properties.map((p) => p.id);

  return await writeDb(async (tx) => {
    if (owner) {
      const joined = await joinActiveRun(tx, owner.runId);
      if (Result.isError(joined)) {
        throw joined.error;
      }
      if (!joined.value) {
        return "run-over";
      }
    }
    // Re-check locks under the per-cell advisory lock. The
    // lockedPropertyIds snapshot above (line ~1007) is taken
    // outside any lock, so a manual edit that lands between that
    // snapshot and this write would otherwise have its field value
    // clobbered by the `pending` placeholder before the final AI
    // write tx gets a chance to filter it out.
    await acquireCellLocks({ tx, entityVersionId, propertyIds });
    const lockedRows = await tx
      .select({
        propertyId: cellMetadata.propertyId,
        metadata: cellMetadata.metadata,
      })
      .from(cellMetadata)
      .where(
        and(
          eq(cellMetadata.entityVersionId, entityVersionId),
          inArray(cellMetadata.propertyId, propertyIds),
        ),
      );
    const lockedNow = new Set<string>();
    for (const row of lockedRows) {
      if (row.metadata.locked === true) {
        lockedNow.add(row.propertyId);
      }
    }
    const writablePropertyIds = propertyIds.filter((id) => !lockedNow.has(id));

    if (writablePropertyIds.length === 0) {
      return "written";
    }

    const deleted = await tx
      .delete(fields)
      .where(
        allOf([
          eq(fields.entityVersionId, entityVersionId),
          inArray(fields.propertyId, writablePropertyIds),
          ...(contentType === "pending"
            ? []
            : [eq(fields.ownerRunId, ownerRunId)]),
        ]),
      )
      .returning({ propertyId: fields.propertyId });

    const settledPropertyIds =
      contentType === "pending"
        ? writablePropertyIds
        : deleted.map(({ propertyId }) => propertyId);

    const fieldValues = settledPropertyIds.map((propertyId) => ({
      id: createSafeId<"field">(),
      workspaceId,
      propertyId,
      entityVersionId,
      content: { type: contentType, version: 1 as const },
      ownerRunId: owner?.runId ?? null,
      ownerBatchId: owner?.batchId ?? null,
      deadlineAt: owner?.deadlineAt ?? null,
      attempt: owner?.attempt ?? null,
      aiSettlement:
        contentType === "error"
          ? ({
              type: "failed",
              runId: ownerRunId,
              settledAt: Temporal.Now.instant().toString(),
            } satisfies AiCellSettlement)
          : null,
    }));

    await tx.insert(fields).values(fieldValues);
    return "written";
  });
};

const claimPendingCells = async (
  args: Extract<SetFieldsStatusArgs, { contentType: "pending" }>,
) => await setFieldsStatus(args);

const settleOwnedCells = async (
  args: Extract<SetFieldsStatusArgs, { contentType: "error" | "unsupported" }>,
): Promise<void> => {
  // Keep the database transition coupled to the total lifecycle primitive.
  // Adding a settlement outcome therefore requires an explicit persisted
  // representation before this writer can compile.
  const settled = settle(
    {
      state: "pending",
      owner: { runId: args.ownerRunId, batchId: args.batch.id },
      deadlineAt: new Date(0),
      attempt: 1,
      actions: ["restart"],
    },
    args.contentType === "unsupported" ? "unsupported" : "failedTransient",
  );
  const contentType = settled.state === "unsupported" ? "unsupported" : "error";
  await setFieldsStatus({ ...args, contentType });
};

const broadcastWorkflowStatus = (workspaceId: SafeId<"workspace">) => {
  broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.FLOW_RUN);
};
