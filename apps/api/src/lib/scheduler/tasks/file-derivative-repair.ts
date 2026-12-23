import { panic, Result } from "better-result";
import { and, asc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Temporal } from "@stll/time";
import { isUuid } from "@stll/uuid-codec";

import {
  entities,
  entityVersions,
  fields,
  schedulerJobs,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { DERIVATIVE_FAILURE_REASON } from "@/api/db/schema-validators";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FileDerivativeRepairError,
  UnrecognizedDerivativeStateError,
} from "@/api/lib/errors/tagged-errors";
import {
  FILE_DERIVATIVE_KIND,
  FILE_DERIVATIVE_REQUEUE_OUTCOME,
  requeueFileDerivative,
} from "@/api/lib/file-derivative-queue";
import type { FileDerivativeKind } from "@/api/lib/file-derivative-queue";
import { shouldGenerateImageThumbnail } from "@/api/lib/files/image-derivative";
import { shouldGeneratePdfDerivative } from "@/api/lib/files/pdf-derivative-policy";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  brandPersistedFieldId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { SchedulerTaskFailure } from "@/api/lib/scheduler/types";

export const REPAIR_FILE_DERIVATIVES_TASK = "files.repairDerivatives" as const;

/** Fields read per tick. The cursor below carries the scan across ticks. */
const SCAN_PAGE_SIZE = 200;

/** Jobs re-added per tick, so a large backlog drains without a queue storm. */
const REQUEUE_LIMIT = 50;

/**
 * How long a derivative may stay `pending` before it counts as stuck. It has
 * to outlast the queue's own retries (3 attempts, exponential backoff from
 * 30s) plus one conversion, or the sweep would race a job that is still
 * working.
 */
const SETTLE_MS = 15 * 60 * 1000;

type FileFieldContent = Extract<FieldContent, { type: "file" }>;
type DerivativeState = FileFieldContent["pdfDerivative"];

const DERIVATIVE_RETRY_VERDICT = {
  RETRYABLE: "retryable",
  TERMINAL: "terminal",
  /** Corrupt JSONB, or a status this build does not know. */
  UNRECOGNIZED: "unrecognized",
} as const;

type DerivativeRetryVerdict =
  (typeof DERIVATIVE_RETRY_VERDICT)[keyof typeof DERIVATIVE_RETRY_VERDICT];

const UNRECOGNIZED_STATE = { status: "unrecognized" } as const;

/**
 * The stored shape, parsed. Typing the parser's output as the column's own
 * union binds the two: a status the parser accepts but the column does not
 * fails to compile here, and a status added to the column reaches the switch
 * below without a case.
 */
type ReadDerivativeState =
  NonNullable<DerivativeState> | typeof UNRECOGNIZED_STATE;

const storedDerivativeStateSchema = v.union([
  v.object({ status: v.literal("not-required") }),
  v.object({ status: v.literal("pending") }),
  v.object({ status: v.literal("ready") }),
  v.object({
    status: v.literal("failed"),
    // `exactOptional`, not `optional`: the column's type has no `undefined` in
    // the property, and under exactOptionalPropertyTypes the two differ.
    reason: v.exactOptional(
      v.picklist([
        DERIVATIVE_FAILURE_REASON.ENQUEUE,
        DERIVATIVE_FAILURE_REASON.PROCESSING,
        DERIVATIVE_FAILURE_REASON.TOO_LARGE,
      ]),
    ),
  }),
]);

/**
 * `fields.content` is unvalidated JSONB, so a state written by a buggy build
 * (the bare-`::jsonb` string casts `file-derivative-queue` documents) or a
 * newer one reaches this sweep as-is, whatever the Drizzle type says. Parse it
 * here, at the read: what comes back is either a status this build knows or the
 * `unrecognized` tag, and nothing downstream has to second-guess the column.
 *
 * Absent is `pending`: that is the default every file field is written with.
 */
const readDerivativeState = (state: DerivativeState): ReadDerivativeState => {
  if (state === undefined) {
    return { status: "pending" };
  }
  const parsed = v.safeParse(storedDerivativeStateSchema, state);
  return parsed.success ? parsed.output : UNRECOGNIZED_STATE;
};

/**
 * Whether this derivative state can still be retried. A `failed` state is
 * retryable only when the job never entered the queue; once the worker has
 * run and exhausted its attempts the verdict is terminal, and re-adding the
 * job would replay a conversion that has already been proven to fail.
 *
 * A state the parser above could not read is `unrecognized`: this standing
 * sweep must judge it without dying, and replaying a verdict it cannot read is
 * the costlier mistake.
 */
const derivativeRetryVerdict = (
  state: DerivativeState,
): DerivativeRetryVerdict => {
  const read = readDerivativeState(state);
  switch (read.status) {
    case "pending": {
      return DERIVATIVE_RETRY_VERDICT.RETRYABLE;
    }
    case "failed": {
      return read.reason === DERIVATIVE_FAILURE_REASON.ENQUEUE
        ? DERIVATIVE_RETRY_VERDICT.RETRYABLE
        : DERIVATIVE_RETRY_VERDICT.TERMINAL;
    }
    case "ready":
    case "not-required": {
      return DERIVATIVE_RETRY_VERDICT.TERMINAL;
    }
    case "unrecognized": {
      return DERIVATIVE_RETRY_VERDICT.UNRECOGNIZED;
    }
    default: {
      read satisfies never;
      return panic(`Unhandled derivative state: ${String(read)}`);
    }
  }
};

type FileDerivativeTriage = {
  /** Nothing is driving these anymore; hand them back to the queue. */
  stuck: FileDerivativeKind[];
  /** Reported by the caller so an unreadable state cannot rot silently. */
  unrecognized: FileDerivativeKind[];
};

/**
 * Which derivatives of one file field nothing is driving anymore. This is the
 * authority; the SQL below only narrows the scan, and deliberately selects a
 * superset of what this returns.
 */
const triageFileDerivatives = (
  content: FileFieldContent,
): FileDerivativeTriage => {
  const triage: FileDerivativeTriage = { stuck: [], unrecognized: [] };
  const judge = (
    kind: FileDerivativeKind,
    derivativeFileId: string | null,
    state: DerivativeState,
    required: boolean,
  ): void => {
    if (derivativeFileId !== null || !required) {
      return;
    }
    const verdict = derivativeRetryVerdict(state);
    if (verdict === DERIVATIVE_RETRY_VERDICT.RETRYABLE) {
      triage.stuck.push(kind);
    } else if (verdict === DERIVATIVE_RETRY_VERDICT.UNRECOGNIZED) {
      triage.unrecognized.push(kind);
    }
  };
  judge(
    FILE_DERIVATIVE_KIND.PDF,
    content.pdfFileId,
    content.pdfDerivative,
    shouldGeneratePdfDerivative({
      encrypted: content.encrypted,
      mimeType: content.mimeType,
    }),
  );
  judge(
    FILE_DERIVATIVE_KIND.THUMBNAIL,
    content.thumbnailFileId ?? null,
    content.thumbnailDerivative,
    shouldGenerateImageThumbnail({
      encrypted: content.encrypted,
      mimeType: content.mimeType,
    }),
  );
  return triage;
};

const repairCursor = (
  payload: Record<string, unknown> | null,
): SafeId<"field"> | null => {
  const cursor = payload?.["cursor"];
  if (cursor === undefined || cursor === null) {
    return null;
  }
  if (typeof cursor !== "string" || !isUuid(cursor)) {
    return panic("File-derivative repair cursor must be a UUID");
  }
  return brandPersistedFieldId(cursor);
};

/**
 * A derivative that reached `ready` or `not-required` is done; everything
 * else is a candidate the JS predicate then judges. Written as an exclusion
 * so a new retryable state cannot be filtered out here by omission.
 *
 * `fields_derivative_repair_candidate_idx` is this expression: change one and
 * the other stops matching, and the sweep quietly falls back to scanning the
 * table.
 */
const DERIVATIVE_UNSETTLED = sql`(
  coalesce(${fields.content}->'pdfDerivative'->>'status', 'pending')
    not in ('ready', 'not-required')
  or coalesce(${fields.content}->'thumbnailDerivative'->>'status', 'pending')
    not in ('ready', 'not-required')
)`;

type RepairDependencies = {
  requeue?: typeof requeueFileDerivative;
};

const selectRepairPage = async (
  cursor: SafeId<"field"> | null,
  db: Pick<SchedulerDb, "select" | "update">,
) =>
  // due-rows: the job stores the cursor the next page starts at
  await db
    .select({
      content: fields.content,
      createdBy: entities.createdBy,
      entityId: entities.id,
      fieldId: fields.id,
      organizationId: workspaces.organizationId,
      workspaceId: fields.workspaceId,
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
      ),
    )
    .innerJoin(workspaces, eq(workspaces.id, fields.workspaceId))
    .where(
      and(
        cursor === null ? undefined : gt(fields.id, cursor),
        lt(
          entityVersions.createdAt,
          new Date(Temporal.Now.instant().epochMilliseconds - SETTLE_MS),
        ),
        eq(workspaces.status, WORKSPACE_STATUS.active),
        sql`${fields.content}->>'type' = 'file'`,
        DERIVATIVE_UNSETTLED,
      ),
    )
    .orderBy(asc(fields.id))
    .limit(SCAN_PAGE_SIZE);

type RepairPageRow = Awaited<ReturnType<typeof selectRepairPage>>[number];

type RowRepairResult = {
  requeued: number;
  /** Kinds skipped as unreadable, for the caller's per-row audit record. */
  unrecognized: FileDerivativeKind[];
};

const requeueRow = async (
  row: RepairPageRow,
  requeue: typeof requeueFileDerivative,
): Promise<RowRepairResult> => {
  if (row.content.type !== "file") {
    return { requeued: 0, unrecognized: [] };
  }
  const userId =
    row.createdBy === null ? null : brandPersistedUserId(row.createdBy);
  const { stuck, unrecognized } = triageFileDerivatives(row.content);
  for (const kind of unrecognized) {
    captureError(
      new UnrecognizedDerivativeStateError({
        message: `Persisted ${kind} derivative state is unreadable to this build`,
      }),
      handlerErrorContext("tasks.requeueRow", {
        fieldId: row.fieldId,
        kind,
        workspaceId: row.workspaceId,
      }),
    );
  }
  let requeued = 0;

  // Sequential by recursion: a field has at most two derivatives, and one
  // queue write at a time keeps a tick's Redis traffic proportional to the
  // bound rather than to the page.
  const requeueFrom = async (index: number): Promise<void> => {
    const kind = stuck.at(index);
    if (kind === undefined) {
      return;
    }
    const outcome = await requeue({
      entityId: row.entityId,
      fieldId: row.fieldId,
      kind,
      organizationId: row.organizationId,
      userId,
      workspaceId: row.workspaceId,
    });
    if (outcome === FILE_DERIVATIVE_REQUEUE_OUTCOME.REQUEUED) {
      requeued += 1;
    }
    await requeueFrom(index + 1);
  };

  await requeueFrom(0);
  return { requeued, unrecognized };
};

const persistCursor = async ({
  jobId,
  leaseToken,
  nextCursor,
  db,
}: {
  db: Pick<SchedulerDb, "select" | "update">;
  jobId: string;
  leaseToken: string;
  nextCursor: SafeId<"field"> | null;
}): Promise<void> => {
  await db
    .update(schedulerJobs)
    .set({ payload: { cursor: nextCursor } })
    .where(
      and(eq(schedulerJobs.id, jobId), eq(schedulerJobs.lockedBy, leaseToken)),
    );
};

/**
 * Re-drive file derivatives nothing owns anymore.
 *
 * A derivative whose enqueue threw, or whose `failed` write threw after it,
 * leaves the field with no queued job and no way back: the preview is lost
 * for the life of the row and only a new upload produces another one. This
 * sweep walks the current-version file fields on a durable cursor, and hands
 * every derivative still stuck past the settle window back to the queue.
 * Resetting the cursor after a full pass is what makes it a standing
 * reconciler rather than a one-time backfill.
 */
export const createRepairFileDerivativesTask =
  ({
    requeue = requeueFileDerivative,
  }: RepairDependencies = {}): SchedulerTask =>
  async ({ db, job, logger, signal }) => {
    signal.throwIfAborted();
    const leaseToken =
      job.lockedBy ??
      panic("File-derivative repair requires a scheduler lease");
    const cursor = repairCursor(job.payload);
    const page = await selectRepairPage(cursor, db);

    if (page.length === 0) {
      if (cursor !== null) {
        await persistCursor({
          db,
          jobId: job.id,
          leaseToken,
          nextCursor: null,
        });
      }
      return Result.ok(undefined);
    }

    let requeued = 0;
    let scanned = 0;
    let unrecognized = 0;

    const repairFrom = async (
      index: number,
    ): Promise<Result<void, FileDerivativeRepairError>> => {
      const row = page.at(index);
      if (row === undefined || signal.aborted || requeued >= REQUEUE_LIMIT) {
        return Result.ok(undefined);
      }
      const outcome = await Result.tryPromise(
        async () => await requeueRow(row, requeue),
      );
      // A canceled tick keeps its cursor. Replays use deterministic
      // (workspace, field, kind) job IDs and retain a live job's ownership.
      signal.throwIfAborted();
      // The row counts as scanned either way: the cursor must advance past a
      // row whose repair fails deterministically, or the sweep pins itself
      // there, re-captures every tick, and starves every field after it.
      scanned += 1;
      if (Result.isError(outcome)) {
        // The queue is unreachable, or this one row cannot be repaired. Stop
        // the tick; the next full pass retries the row.
        const error = new FileDerivativeRepairError({
          message: "Requeueing one stuck file derivative failed",
          cause: outcome.error,
        });
        // The runner owns the exception capture and failed-run ERROR.
        logger.warn("file_derivative.repair_failed", {
          entityId: row.entityId,
          fieldId: row.fieldId,
          jobId: job.id,
          stage: "requeue",
          workspaceId: row.workspaceId,
        });
        return Result.err(error);
      }
      requeued += outcome.value.requeued;
      unrecognized += outcome.value.unrecognized.length;
      // Capture dedups identical errors inside its window, so with several
      // unreadable rows in one page only the first field id reaches
      // analytics. This log line is the per-row audit record; the rows also
      // stay enumerable in SQL by their unreadable state.
      for (const kind of outcome.value.unrecognized) {
        logger.error("file_derivative.unrecognized_state", {
          fieldId: row.fieldId,
          kind,
          workspaceId: row.workspaceId,
        });
      }
      return await repairFrom(index + 1);
    };

    const repair = await repairFrom(0);

    // Advance only over rows this tick actually visited, so a page cut short
    // by the requeue bound or an unreachable queue is resumed, not skipped.
    const lastScanned = scanned === 0 ? undefined : page.at(scanned - 1);
    await persistCursor({
      db,
      jobId: job.id,
      leaseToken,
      nextCursor: lastScanned?.fieldId ?? cursor,
    });

    logger.info("scheduler.file_derivatives_repaired", {
      "fileDerivatives.requeued": requeued,
      "fileDerivatives.scanned": scanned,
      "fileDerivatives.unrecognized": unrecognized,
      "fileDerivatives.failed": Result.isError(repair) ? 1 : 0,
    });
    if (Result.isError(repair)) {
      return Result.err(
        new SchedulerTaskFailure({
          message: repair.error.message,
          cause: repair.error,
        }),
      );
    }
    return Result.ok(undefined);
  };

export const repairFileDerivatives = createRepairFileDerivativesTask();
