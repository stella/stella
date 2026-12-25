/**
 * Carries out background writes to SharePoint as the member who started them.
 * What the member may do is checked again when the run starts, and what they
 * can read is read under their membership as it stands then.
 */
import { panic, Result } from "better-result";
import { and, eq, or, sql } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_STATUS,
  type SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";
import type { PermissionInput } from "@stll/permissions";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointFileLinks,
  sharepointPushAttempts,
  sharepointWriteRuns,
} from "@/api/db/schema";
import type { RlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { pushVersion } from "@/api/handlers/sharepoint/sync/push-current-version";
import {
  type NewFileFolder,
  saveAsNewFile,
} from "@/api/handlers/sharepoint/sync/save-as-new-file";
import {
  HEARTBEAT_INTERVAL_MS,
  RUN_TIMEOUT_MS,
  SHAREPOINT_WRITE_RUN_QUEUE_NAME,
  type SharepointWriteRunJobData,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import {
  type AuditExecutionContext,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import {
  hasCurrentActiveWorkspaceMemberPermission,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { startNonOverlappingInterval } from "@/api/lib/non-overlapping-interval";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { runBackgroundJob } from "@/api/lib/rate-limit/queued-action-admission";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedSharepointWriteRunId } from "@/api/lib/safe-id-boundaries";

/** Uploads mostly wait for SharePoint; each run holds one file in memory. */
const WORKER_CONCURRENCY = 4;
/** A document has one open push and one open save at most. */
const OPEN_UPLOADS_MAX = 10;
const ERROR_TEXT_MAX_CHARS = 1000;
const INTERNAL_ERROR_STATUS = 500;

const SHAREPOINT_WRITE_RUN_PERMISSIONS = {
  workspace: ["read"],
  entity: ["update"],
} as const satisfies PermissionInput;

const RUN_FAILED_SINK = failureSink({
  event: "sharepoint_write_run.failed",
  expected: [],
});

const HEARTBEAT_FAILED_SINK = failureSink({
  event: "sharepoint_write_run.heartbeat_failed",
  expected: [],
});

export type SharepointWriteRunActor = RootRunActor<"sharepointWriteRun">;

export const sharepointWriteRunActor = (
  data: SharepointWriteRunJobData,
  database?: RlsDatabase<Transaction>,
): SharepointWriteRunActor =>
  createRootRunActor(data, brandPersistedSharepointWriteRunId, database);

const memberAuthority = (actor: SharepointWriteRunActor, db: Transaction) => ({
  db,
  organizationId: actor.organizationId,
  userId: actor.userId,
  workspaceId: actor.workspaceId,
  permissions: SHAREPOINT_WRITE_RUN_PERMISSIONS,
});

const mayWrite = async (actor: SharepointWriteRunActor): Promise<boolean> =>
  await actor.writeDb(
    async (tx) =>
      await hasCurrentActiveWorkspaceMemberPermission(
        memberAuthority(actor, tx),
      ),
  );

/** The columns a refused run answers with. */
const refusalColumns = (error: HandlerError) => ({
  errorHttpCode: error.status,
  errorCode: error.code ?? null,
  errorMessage: error.message.slice(0, ERROR_TEXT_MAX_CHARS),
  errorHint: error.hint?.slice(0, ERROR_TEXT_MAX_CHARS) ?? null,
});

type Run = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  kind: typeof sharepointWriteRuns.$inferSelect.kind;
  driveId: string | null;
  parentItemId: string | null;
  siblingItemId: string | null;
  fileName: string | null;
  accessWarningConfirmed: boolean;
};

/**
 * Takes a queued run once. A member who may no longer change the document has
 * it refused here, before anything is read or sent. Null when there is nothing
 * to carry out: the run has ended, was deleted with its document, or an
 * earlier delivery took it. That one may still be uploading, so only the
 * sweep, which reads its heartbeat, says whether it lost its worker.
 */
const claimRun = async (actor: SharepointWriteRunActor): Promise<Run | null> =>
  await actor.writeDb(async (tx) => {
    const authorized = await hasCurrentActiveWorkspaceMemberPermission(
      memberAuthority(actor, tx),
    );
    const now = new Date();
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointWriteRuns,
      id: actor.runId,
      options: authorized
        ? {
            from: [SHAREPOINT_WRITE_RUN_STATUS.queued],
            to: SHAREPOINT_WRITE_RUN_STATUS.running,
            set: { startedAt: now, heartbeatAt: now },
          }
        : {
            from: [SHAREPOINT_WRITE_RUN_STATUS.queued],
            to: SHAREPOINT_WRITE_RUN_STATUS.refused,
            set: {
              finishedAt: now,
              ...refusalColumns(
                documentWriteRefusalHandlerError(
                  documentWriteRefusal("forbidden"),
                ),
              ),
            },
          },
      // audit: skip - bookkeeping on the run; nothing is read or sent yet
      recordTransitionAuditEvent: async () => undefined,
    });
    if (!authorized || moved.type !== "transitioned") {
      return null;
    }
    const rows = await tx
      .select({
        entityId: sharepointWriteRuns.entityId,
        entityVersionId: sharepointWriteRuns.entityVersionId,
        kind: sharepointWriteRuns.kind,
        driveId: sharepointWriteRuns.driveId,
        parentItemId: sharepointWriteRuns.parentItemId,
        siblingItemId: sharepointWriteRuns.siblingItemId,
        fileName: sharepointWriteRuns.fileName,
        accessWarningConfirmed: sharepointWriteRuns.accessWarningConfirmed,
      })
      .from(sharepointWriteRuns)
      .where(
        and(
          eq(sharepointWriteRuns.id, actor.runId),
          eq(sharepointWriteRuns.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1);
    return rows.at(0) ?? panic("A claimed SharePoint write run has its row");
  });

/** Renews the run's heartbeat; false once the run has ended. */
const renewHeartbeat = async (
  actor: SharepointWriteRunActor,
): Promise<boolean> =>
  await actor.writeDb(async (tx) => {
    // audit: skip - bookkeeping on the run; the document is unchanged by it
    const renewed = await tx
      .update(sharepointWriteRuns)
      .set({ heartbeatAt: sql`now()` })
      .where(
        and(
          eq(sharepointWriteRuns.id, actor.runId),
          eq(sharepointWriteRuns.workspaceId, actor.workspaceId),
          eq(sharepointWriteRuns.status, SHAREPOINT_WRITE_RUN_STATUS.running),
        ),
      )
      .returning({ id: sharepointWriteRuns.id });
    return renewed.length > 0;
  });

type WithHeartbeatOptions<T> = {
  actor: SharepointWriteRunActor;
  signal: AbortSignal;
  intervalMs: number;
  /** Its signal also aborts once the sweep has ended the run. */
  run: (signal: AbortSignal) => Promise<T>;
};

const withHeartbeat = async <T>({
  actor,
  signal,
  intervalMs,
  run,
}: WithHeartbeatOptions<T>): Promise<T> => {
  const ended = new AbortController();
  const stop = startNonOverlappingInterval({
    initialDelayMs: intervalMs,
    intervalMs,
    run: async () => {
      if (!(await renewHeartbeat(actor))) {
        ended.abort();
      }
    },
    // The next renewal may land before the sweep takes the run for a lost one.
    onError: (error) =>
      observeFailure(error, {
        sink: HEARTBEAT_FAILED_SINK,
        ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
      }),
  });
  try {
    return await run(AbortSignal.any([signal, ended.signal]));
  } finally {
    await stop();
  }
};

/** The folder a `create` run names; the row's checks require one of the two. */
const folderOf = ({
  driveId,
  parentItemId,
  siblingItemId,
}: Run): NewFileFolder => {
  if (driveId !== null && parentItemId !== null) {
    return { type: "folder", driveId, parentItemId };
  }
  if (driveId !== null && siblingItemId !== null) {
    return { type: "beside", driveId, siblingItemId };
  }
  return panic("A SharePoint save has no destination");
};

type CarryOutOptions = {
  actor: SharepointWriteRunActor;
  run: Run;
  signal: AbortSignal;
};

const carryOut = async ({
  actor,
  run,
  signal,
}: CarryOutOptions): Promise<
  Result<SharepointWriteRunOutcome, HandlerError | SafeDbError>
> => {
  const available = requireSharepointSync();
  if (Result.isError(available)) {
    return Result.err(available.error);
  }
  const { organizationId, userId, workspaceId } = actor;
  const execution: AuditExecutionContext = {
    performer: {
      type: "service",
      id: SHAREPOINT_WRITE_RUN_QUEUE_NAME,
      name: null,
    },
    trigger: { type: "user_dispatch", userId, source: "action" },
    runId: actor.runId,
  };
  const audit = { organizationId, userId, execution };
  const writer = {
    // An upload that landed is recorded even if the member lost the matter
    // while it ran.
    safeDb: actor.writeSafeDb,
    organizationId,
    workspaceId,
    userId,
    recordAuditEvent: createBackgroundAuditRecorder({ ...audit, workspaceId }),
  };
  const shared = {
    inputSafeDb: actor.inputSafeDb,
    recordConnectionEvent: createBackgroundAuditRecorder({
      ...audit,
      workspaceId: null,
    }),
    entityId: run.entityId,
    entityVersionId: run.entityVersionId,
    signal,
  };
  switch (run.kind) {
    case SHAREPOINT_WRITE_RUN_KIND.create:
      return await saveAsNewFile({
        ...shared,
        writer,
        fileName: run.fileName ?? panic("A SharePoint save has no file name"),
        folder: folderOf(run),
        accessWarningConfirmed: run.accessWarningConfirmed,
      });
    case SHAREPOINT_WRITE_RUN_KIND.update:
      return await pushVersion({
        ...shared,
        writer: {
          ...writer,
          authority: {
            type: "current-member",
            authorize: async (tx) => {
              await requireCurrentActiveWorkspaceMemberPermission(
                memberAuthority(actor, tx),
              );
            },
          },
        },
        mayWriteVersion: async () => await mayWrite(actor),
      });
    default:
      run.kind satisfies never;
      return panic("Unhandled SharePoint write run");
  }
};

/**
 * The document's uploads without an outcome, each named by its attempt and
 * when that started: an attempt row commits before its upload and settles
 * after it, and one that starts again gets a new time.
 */
const openUploads = async (
  actor: SharepointWriteRunActor,
  entityId: SafeId<"entity">,
): Promise<string[]> =>
  await actor.writeDb(async (tx) => {
    const open = await tx
      .select({
        id: sharepointPushAttempts.id,
        start: timestampCasToken(sharepointPushAttempts.updatedAt),
      })
      .from(sharepointPushAttempts)
      .leftJoin(
        sharepointFileLinks,
        eq(sharepointFileLinks.id, sharepointPushAttempts.linkId),
      )
      .where(
        and(
          eq(sharepointPushAttempts.workspaceId, actor.workspaceId),
          eq(sharepointPushAttempts.actorUserId, actor.userId),
          eq(
            sharepointPushAttempts.status,
            SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
          ),
          or(
            eq(sharepointPushAttempts.entityId, entityId),
            eq(sharepointFileLinks.entityId, entityId),
          ),
        ),
      )
      .limit(OPEN_UPLOADS_MAX);
    return open.map(({ id, start }) => `${id}@${start}`);
  });

type Ending =
  | {
      to: typeof SHAREPOINT_WRITE_RUN_STATUS.completed;
      outcome: SharepointWriteRunOutcome;
    }
  | { to: typeof SHAREPOINT_WRITE_RUN_STATUS.refused; error: HandlerError }
  | { to: typeof SHAREPOINT_WRITE_RUN_STATUS.unknown };

const endingColumns = (ending: Ending) => {
  switch (ending.to) {
    case SHAREPOINT_WRITE_RUN_STATUS.completed:
      return { outcome: ending.outcome };
    case SHAREPOINT_WRITE_RUN_STATUS.refused:
      return refusalColumns(ending.error);
    case SHAREPOINT_WRITE_RUN_STATUS.unknown:
      return {};
    default:
      ending satisfies never;
      return panic("Unhandled SharePoint write run ending");
  }
};

const endRun = async (actor: SharepointWriteRunActor, ending: Ending) => {
  await actor.writeDb(
    async (tx) =>
      await transition({
        tx,
        spec: TRANSITIONS.sharepointWriteRuns,
        id: actor.runId,
        options: {
          from: [SHAREPOINT_WRITE_RUN_STATUS.running],
          to: ending.to,
          set: { finishedAt: new Date(), ...endingColumns(ending) },
        },
        // audit: skip - what the write did to the document is audited where it settles
        recordTransitionAuditEvent: async () => undefined,
      }),
  );
};

const endingOf = async (options: CarryOutOptions): Promise<Ending> => {
  const { actor, run } = options;
  const ctx = { runId: actor.runId, workspaceId: actor.workspaceId };
  const written = await Result.tryPromise({
    try: async () => ({
      openBefore: await openUploads(actor, run.entityId),
      result: await carryOut(options),
    }),
    catch: (cause) => cause,
  });
  if (Result.isError(written)) {
    // Nothing says how far it came.
    observeFailure(written.error, { sink: RUN_FAILED_SINK, ctx });
    return { to: SHAREPOINT_WRITE_RUN_STATUS.unknown };
  }
  const { openBefore, result } = written.value;
  if (Result.isOk(result)) {
    return {
      to: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: result.value,
    };
  }
  const { error } = result;
  const refusal = HandlerError.is(error)
    ? error
    : new HandlerError({
        status: INTERNAL_ERROR_STATUS,
        code: "internal_error",
        message: "The document was not written to SharePoint",
        cause: error,
      });
  if (refusal.status >= INTERNAL_ERROR_STATUS) {
    observeFailure(refusal, { sink: RUN_FAILED_SINK, ctx });
  }
  // An upload that was open before this run is another write's.
  const openAfter = await openUploads(actor, run.entityId);
  return openAfter.some((upload) => !openBefore.includes(upload))
    ? { to: SHAREPOINT_WRITE_RUN_STATUS.unknown }
    : { to: SHAREPOINT_WRITE_RUN_STATUS.refused, error: refusal };
};

type ProcessSharepointWriteRunOptions = {
  actor: SharepointWriteRunActor;
  signal: AbortSignal;
  heartbeatIntervalMs?: number;
};

export const processSharepointWriteRun = async ({
  actor,
  signal,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
}: ProcessSharepointWriteRunOptions): Promise<void> => {
  const run = await claimRun(actor);
  if (run === null) {
    return;
  }
  await withHeartbeat({
    actor,
    signal,
    intervalMs: heartbeatIntervalMs,
    run: async (runSignal) =>
      await endRun(actor, await endingOf({ actor, run, signal: runSignal })),
  });
  // Whatever the ending, the link may have moved, and a refused push may have
  // made SharePoint's file the current version: open views read them again.
  for (const type of [
    RESOURCE_TYPE.ENTITY,
    RESOURCE_TYPE.ENTITY_VERSION,
    RESOURCE_TYPE.USER_FILE,
  ]) {
    broadcastWorkspaceResourceSetUpdated(actor.workspaceId, type);
  }
};

type SharepointWriteRunJob = Parameters<typeof runBackgroundJob>[0]["job"];

type ProcessSharepointWriteRunJobOptions = {
  actor: SharepointWriteRunActor;
  job: SharepointWriteRunJob;
  admission?: Parameters<typeof runBackgroundJob>[0]["admission"];
};

/**
 * Carries a run out in one of its organization's background slots. While none
 * is free the job waits and the run stays `queued`.
 */
export const processSharepointWriteRunJob = async ({
  actor,
  job,
  admission,
}: ProcessSharepointWriteRunJobOptions): Promise<void> =>
  await runBackgroundJob({
    actionKind: "sharepoint-write.background",
    organizationId: actor.organizationId,
    userId: actor.userId,
    organizationStateDb: actor.writeDb,
    job,
    signal: new AbortController().signal,
    // The run's time starts with its slot, not with its wait for one.
    run: async (signal) =>
      await processSharepointWriteRun({
        actor,
        signal: AbortSignal.any([signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]),
      }),
    ...(admission === undefined ? {} : { admission }),
  });

export const initSharepointWriteRunWorker = () => {
  const worker = new BullMqWorker<SharepointWriteRunJobData>(
    SHAREPOINT_WRITE_RUN_QUEUE_NAME,
    async (job) => {
      await processSharepointWriteRunJob({
        actor: sharepointWriteRunActor(job.data),
        job,
      });
    },
    {
      errorLog: { event: "sharepoint_write_run.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: WORKER_CONCURRENCY,
    },
  );

  // A job fails only when its run's row could not be written. The sweep hands
  // an unclaimed run over again and closes a claimed one as unknown.
  worker.on("failed", (job, error) => {
    observeFailure(error, {
      sink: RUN_FAILED_SINK,
      ctx: {
        runId: job?.data.runId ?? "",
        workspaceId: job?.data.workspaceId ?? "",
      },
    });
  });

  logger.info("sharepoint_write_run.worker_started", {
    concurrency: String(WORKER_CONCURRENCY),
  });

  return {
    queues: [SHAREPOINT_WRITE_RUN_QUEUE_NAME] as const,
    close: async () => {
      await worker.close();
    },
  };
};
