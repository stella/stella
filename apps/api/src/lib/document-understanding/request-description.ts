/**
 * Request the description of processed files for a member: one `description`
 * processing run per file and description version. A run still queued,
 * running or due for a scheduled retry is waited on as it is, except that a
 * queued one no member asked for yet is now asked for by this one. A run that
 * ended is queued again for the member who asks now, except one whose
 * retries ran out less than `DESCRIPTION_FAILURE_HOLD_MS` ago: asking again
 * then waits for nothing, so a failing file is not retried on every request.
 */
import { panic } from "better-result";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { documentProcessingRuns } from "@/api/db/schema";
import type { DocumentProcessingStatus } from "@/api/db/schema";
import type { RootDatabase, Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { transition } from "@/api/lib/db/transitions";
import { DOCUMENT_PROCESSING_RETRY_TRANSITIONS } from "@/api/lib/document-processing-retry";
import { DOCUMENT_DESCRIPTION_VERSION } from "@/api/lib/document-understanding/layers";

export type DescriptionRunRequest = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  sourceFileId: string;
  sourceSha256Hex: string;
  requestedBy: SafeId<"user">;
};

/**
 * How long a run whose retries ran out keeps its failure before a request
 * queues it again. The failure and its time stay on the run (`errorAt`,
 * `finishedAt`) meanwhile.
 */
export const DESCRIPTION_FAILURE_HOLD_MS = 60 * 60 * 1000;

const DESCRIPTION_SOURCE_TARGET = [
  documentProcessingRuns.organizationId,
  documentProcessingRuns.kind,
  documentProcessingRuns.entityVersionId,
  documentProcessingRuns.fieldId,
  documentProcessingRuns.sourceFileId,
  documentProcessingRuns.sourceSha256Hex,
  documentProcessingRuns.processorVersion,
];

/** The conflict identity above, less the kind and version every row shares. */
const sourceKey = (run: {
  organizationId: string;
  entityVersionId: string;
  fieldId: string;
  sourceFileId: string;
  sourceSha256Hex: string;
}) =>
  JSON.stringify([
    run.organizationId,
    run.entityVersionId,
    run.fieldId,
    run.sourceFileId,
    run.sourceSha256Hex,
  ]);

type ExistingRunAction = "wait" | "requeue" | "hold";

const existingRunAction = (
  run: { status: DocumentProcessingStatus; finishedAt: Date | null },
  now: Date,
): ExistingRunAction => {
  switch (run.status) {
    case "queued":
    case "running":
      return "wait";
    case "failed":
      // A failure with a retry scheduled has not finished: the reconciler
      // queues it again, and requeueing here would reset its retry budget.
      if (run.finishedAt === null) {
        return "wait";
      }
      return now.getTime() - run.finishedAt.getTime() <
        DESCRIPTION_FAILURE_HOLD_MS
        ? "hold"
        : "requeue";
    case "succeeded":
    case "cancelled":
      return "requeue";
    default:
      run.status satisfies never;
      return panic("Unknown document processing status", {
        status: run.status,
      });
  }
};

export type RequestedDescriptionRuns = {
  /** Every run that will describe a requested file, new or not. */
  runIds: SafeId<"documentProcessingRun">[];
  /** The runs inserted or queued again, to hand to the processing queue. */
  queuedRunIds: SafeId<"documentProcessingRun">[];
};

export const requestDocumentDescriptionRuns = async ({
  requests,
  tx,
  now,
}: {
  requests: readonly DescriptionRunRequest[];
  tx: Transaction;
  now: Date;
}): Promise<RequestedDescriptionRuns> => {
  if (requests.length === 0) {
    return { runIds: [], queuedRunIds: [] };
  }
  // audit: skip - worker bookkeeping; the member's own request is audited by its caller
  const inserted = await tx
    .insert(documentProcessingRuns)
    .values(
      requests.map((request) => ({
        ...request,
        id: createSafeId<"documentProcessingRun">(),
        kind: "description" as const,
        // Scheduled now: if handing the run to its queue fails after this
        // commits, the delivery phase hands it over again.
        nextAttemptAt: now,
        processorVersion: DOCUMENT_DESCRIPTION_VERSION,
        requestSource: "manual" as const,
      })),
    )
    .onConflictDoNothing({ target: DESCRIPTION_SOURCE_TARGET })
    .returning({ id: documentProcessingRuns.id });
  const requested = new Map(
    requests.map((request) => [sourceKey(request), request]),
  );
  const existing = (
    await tx
      .select({
        id: documentProcessingRuns.id,
        organizationId: documentProcessingRuns.organizationId,
        entityVersionId: documentProcessingRuns.entityVersionId,
        fieldId: documentProcessingRuns.fieldId,
        sourceFileId: documentProcessingRuns.sourceFileId,
        sourceSha256Hex: documentProcessingRuns.sourceSha256Hex,
        status: documentProcessingRuns.status,
        finishedAt: documentProcessingRuns.finishedAt,
        requestedBy: documentProcessingRuns.requestedBy,
      })
      .from(documentProcessingRuns)
      .where(
        and(
          inArray(documentProcessingRuns.organizationId, [
            ...new Set(requests.map((request) => request.organizationId)),
          ]),
          eq(documentProcessingRuns.kind, "description"),
          eq(
            documentProcessingRuns.processorVersion,
            DOCUMENT_DESCRIPTION_VERSION,
          ),
          inArray(
            documentProcessingRuns.entityVersionId,
            requests.map((request) => request.entityVersionId),
          ),
        ),
      )
  ).filter((run) => requested.has(sourceKey(run)));
  const insertedIds = new Set(inserted.map(({ id }) => id));
  const runIds: SafeId<"documentProcessingRun">[] = [];
  const requeued: SafeId<"documentProcessingRun">[] = [];
  for (const run of existing) {
    const action = existingRunAction(run, now);
    if (action === "hold") {
      continue;
    }
    runIds.push(run.id);
    const request =
      requested.get(sourceKey(run)) ??
      panic("A selected description run matches a request", { runId: run.id });
    if (action === "wait") {
      if (run.status === "queued" && run.requestedBy === null) {
        // audit: skip - worker bookkeeping; the member's own request is audited by its caller
        // db-await-in-loop: at most one per file asked for
        await tx
          .update(documentProcessingRuns)
          .set({ requestedBy: request.requestedBy, updatedAt: now })
          .where(
            and(
              eq(documentProcessingRuns.id, run.id),
              eq(documentProcessingRuns.status, "queued"),
              isNull(documentProcessingRuns.requestedBy),
            ),
          );
      }
      continue;
    }
    // db-await-in-loop: one transition per ended run, at most one per file asked for
    const changed = await transition({
      tx,
      spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
      id: run.id,
      options: {
        from: ["failed", "succeeded", "cancelled"],
        to: "queued",
        set: {
          attemptCount: 0,
          claimedAt: null,
          claimedBy: null,
          errorAt: null,
          errorCode: null,
          errorMessage: null,
          finishedAt: null,
          nextAttemptAt: now,
          nextDeliveryAt: null,
          requestedBy: request.requestedBy,
          startedAt: null,
          updatedAt: now,
        },
      },
      // Worker bookkeeping; the member's own request is audited by its caller.
      recordTransitionAuditEvent: async () => await Promise.resolve(),
    });
    if (changed.type === "transitioned") {
      requeued.push(run.id);
    }
  }
  return {
    runIds,
    queuedRunIds: [...insertedIds, ...requeued],
  };
};

type DescriptionRunsUnderWayOptions = {
  runIds: readonly SafeId<"documentProcessingRun">[];
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
  now: Date;
  /** How long the caller still waits. */
  withinMs: number;
};

/**
 * Whether any of these runs may still describe its file while the caller
 * waits: one that runs, or whose next attempt is due by then. A run that settled in any way,
 * or that waits for something later, is not under way.
 */
export const descriptionRunsUnderWay = async ({
  runIds,
  tx,
  workspaceId,
  now,
  withinMs,
}: DescriptionRunsUnderWayOptions): Promise<boolean> => {
  const until = new Date(now.getTime() + withinMs);
  const rows = await tx
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.workspaceId, workspaceId),
        inArray(documentProcessingRuns.id, [...runIds]),
        or(
          eq(documentProcessingRuns.status, "running"),
          and(
            eq(documentProcessingRuns.status, "queued"),
            isNull(documentProcessingRuns.nextAttemptAt),
          ),
          and(
            inArray(documentProcessingRuns.status, ["queued", "failed"]),
            isNotNull(documentProcessingRuns.nextAttemptAt),
            sql`${documentProcessingRuns.nextAttemptAt} <= ${until}::timestamptz`,
          ),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/** What a run keeps while it waits for a place on the member's computer. */
export const COMPUTER_BUSY_CODE = "computer_busy";

/** Concurrent releases may pick the same run; each then looks for another. */
const RELEASE_TRIES = 3;

type ReleaseNextDescriptionRunOptions = {
  database: Pick<RootDatabase, "select" | "update">;
  now: Date;
  organizationId: SafeId<"organization">;
  requestedBy: string | null;
};

/**
 * Make the member's longest waiting description due now that a place on their
 * computer is free, and return it to be handed to the queue; null when none
 * waits.
 */
export const releaseNextDescriptionRun = async ({
  database,
  now,
  organizationId,
  requestedBy,
}: ReleaseNextDescriptionRunOptions): Promise<SafeId<"documentProcessingRun"> | null> => {
  if (requestedBy === null) {
    return null;
  }
  const waiting = and(
    eq(documentProcessingRuns.organizationId, organizationId),
    eq(documentProcessingRuns.requestedBy, requestedBy),
    eq(documentProcessingRuns.kind, "description"),
    eq(documentProcessingRuns.status, "queued"),
    eq(documentProcessingRuns.errorCode, COMPUTER_BUSY_CODE),
    sql`${documentProcessingRuns.nextAttemptAt} > ${now}::timestamptz`,
  );
  for (let attempt = 0; attempt < RELEASE_TRIES; attempt += 1) {
    // db-await-in-loop: bounded by RELEASE_TRIES; a second pass only after a lost race
    const [next] = await database
      .select({ id: documentProcessingRuns.id })
      .from(documentProcessingRuns)
      .where(waiting)
      .orderBy(
        asc(documentProcessingRuns.createdAt),
        asc(documentProcessingRuns.id),
      )
      .limit(1);
    if (next === undefined) {
      return null;
    }
    // audit: skip - worker bookkeeping; the member's own request is audited by its caller
    // db-await-in-loop: bounded by RELEASE_TRIES
    const released = await database
      .update(documentProcessingRuns)
      .set({ nextAttemptAt: now, nextDeliveryAt: null, updatedAt: now })
      .where(and(eq(documentProcessingRuns.id, next.id), waiting))
      .returning({ id: documentProcessingRuns.id });
    if (released.length > 0) {
      return next.id;
    }
  }
  return null;
};
